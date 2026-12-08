// Jarvis Mail: one Cloudflare Worker that is
//   1. an OAuth 2.1 authorization server for Claude (owner signs in with Google), and
//   2. a remote MCP server at /mcp reading several Gmail mailboxes, and
//   3. a small /accounts page where the owner links or unlinks mailboxes.
import OAuthProvider, { AuthorizationError, CimdFetchError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { deleteAccount, listAccounts, normalizeLabel, saveAccount } from "./accounts";
import { randomToken, sha256b64url, signPayload, verifyPayload } from "./crypto";
import type { Env, OwnerProps } from "./env";
import { isOwner } from "./env";
import { MAILBOX_SCOPES, SIGN_IN_SCOPES, emailFromIdToken, exchangeCode, googleAuthUrl, revokeToken } from "./google";
import { esc, page } from "./html";
import { mcpApiHandler } from "./mcp";

const SESSION_COOKIE = "__Host-jm_session";
const STATE_COOKIE = "__Host-jm_state";
const SESSION_MS = 12 * 60 * 60 * 1000;

function cookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

const setCookie = (name: string, value: string, maxAgeSec: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;

function redirect(to: string, headers = new Headers()): Response {
  headers.set("location", to);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers });
}

// ---------------- Claude sign-in (/authorize -> Google -> /callback) ----------------

async function authorizeGet(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authReq = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  const origin = d.clientDomain
    ? `Published by <strong>${esc(d.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  let redirectOrigin = "";
  try {
    redirectOrigin = new URL(d.redirectUri).origin;
  } catch {
    /* non-URL redirect */
  }
  return page(
    "Allow access to Jarvis Mail",
    `<h1>Allow <em>${esc(d.clientName)}</em> to read your linked mailboxes and save drafts?</h1>
<p>${origin} Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from it.</p>' : ""}
<p class="muted">Jarvis Mail can search and read mail and save drafts. It cannot send, delete or archive anything. You'll confirm with your Google sign-in next.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(consent.handle)}">
<p><button class="primary" name="decision" value="approve">Continue with Google</button> <button name="decision" value="deny">Deny</button></p></form>`,
    200,
    consent.headers,
    redirectOrigin ? [redirectOrigin] : [],
  );
}

async function authorizePost(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle);
  const verifier = randomToken(48);
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  const url = googleAuthUrl(env, {
    redirectUri: new URL("/callback", req.url).toString(),
    scopes: SIGN_IN_SCOPES,
    state,
    codeChallenge: await sha256b64url(verifier),
  });
  return redirect(url, headers);
}

async function callback(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(req.url);
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) return redirect(authorizationErrorRedirect(original, "access_denied"), headers);
  const tokens = await exchangeCode(env, code, new URL("/callback", req.url).toString(), data.verifier);
  const who = emailFromIdToken(env, tokens.id_token);
  if (!who.verified || !isOwner(env, who.email)) {
    return page("Not allowed", `<h1>${esc(who.email)} is not allowed to use this connector.</h1><p>Sign in with an owner account.</p>`, 403, headers);
  }
  const props: OwnerProps = { owner: who.email };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: who.email,
    metadata: { label: "Claude" },
    scope: original.scope,
    props,
  });
  return redirect(redirectTo, headers);
}

// ---------------- Owner admin pages (/accounts) ----------------

interface Session { email: string; exp: number }
interface FlowState { nonce: string; purpose: "login" | "link"; label?: string; verifier: string; exp: number }

async function session(req: Request, env: Env): Promise<Session | null> {
  const s = await verifyPayload<Session>(env.MASTER_KEY, cookie(req, SESSION_COOKIE));
  return s && isOwner(env, s.email) ? s : null;
}

async function startGoogle(req: Request, env: Env, purpose: FlowState["purpose"], label?: string, loginHint?: string): Promise<Response> {
  const verifier = randomToken(48);
  const nonce = randomToken(24);
  const st: FlowState = { nonce, purpose, label, verifier, exp: Date.now() + 10 * 60 * 1000 };
  const headers = new Headers();
  headers.append("set-cookie", setCookie(STATE_COOKIE, await signPayload(env.MASTER_KEY, st), 600));
  const url = googleAuthUrl(env, {
    redirectUri: new URL("/accounts/callback", req.url).toString(),
    scopes: purpose === "link" ? MAILBOX_SCOPES : SIGN_IN_SCOPES,
    state: nonce,
    codeChallenge: await sha256b64url(verifier),
    offline: purpose === "link",
    loginHint,
  });
  return redirect(url, headers);
}

async function accountsCallback(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const st = await verifyPayload<FlowState>(env.MASTER_KEY, cookie(req, STATE_COOKIE));
  const headers = new Headers();
  headers.append("set-cookie", setCookie(STATE_COOKIE, "", 0));
  if (!st || st.nonce !== url.searchParams.get("state")) {
    return page("Expired", '<h1>That sign-in expired or came from another browser.</h1><p><a href="/accounts">Start again</a></p>', 400, headers);
  }
  const code = url.searchParams.get("code");
  if (!code) return page("Cancelled", '<h1>Google sign-in was cancelled.</h1><p><a href="/accounts">Back</a></p>', 400, headers);
  const tokens = await exchangeCode(env, code, new URL("/accounts/callback", req.url).toString(), st.verifier);
  const who = emailFromIdToken(env, tokens.id_token);
  if (!who.verified) return page("Not verified", "<h1>Google says that address is not verified.</h1>", 403, headers);

  if (st.purpose === "login") {
    if (!isOwner(env, who.email)) {
      return page("Not allowed", `<h1>${esc(who.email)} is not an owner of this connector.</h1>`, 403, headers);
    }
    headers.append("set-cookie", setCookie(SESSION_COOKIE, await signPayload(env.MASTER_KEY, { email: who.email, exp: Date.now() + SESSION_MS }), SESSION_MS / 1000));
    return redirect("/accounts", headers);
  }

  // purpose === "link": the owner must already be signed in on this browser.
  const s = await session(req, env);
  if (!s) return page("Sign in first", '<h1>Sign in as the owner first.</h1><p><a href="/accounts">Back</a></p>', 403, headers);
  if (!tokens.refresh_token) {
    return page("No offline access", "<h1>Google did not grant offline access.</h1><p>Remove Jarvis Mail from that Google account's third-party access page and link it again.</p>", 400, headers);
  }
  const granted = (tokens.scope ?? "").split(" ");
  for (const need of MAILBOX_SCOPES.filter((x) => x.startsWith("https://"))) {
    if (!granted.includes(need)) {
      await revokeToken(tokens.refresh_token);
      return page("Missing permission", `<h1>Please tick every permission box.</h1><p>Missing: ${esc(need)}</p><p><a href="/accounts">Back</a></p>`, 400, headers);
    }
  }
  await saveAccount(env, { email: who.email, label: st.label ?? who.email.split("@")[0], linkedAt: new Date().toISOString(), scopes: tokens.scope ?? "" }, tokens.refresh_token);
  return redirect("/accounts?linked=" + encodeURIComponent(who.email), headers);
}

async function csrfFor(env: Env, s: Session): Promise<string> {
  return sha256b64url(`${env.MASTER_KEY}|csrf|${s.email}|${s.exp}`);
}

async function accountsPage(req: Request, env: Env): Promise<Response> {
  const s = await session(req, env);
  if (!s) {
    return page(
      "Jarvis Mail",
      '<h1>Jarvis Mail</h1><p>Sign in with an owner Google account to manage linked mailboxes.</p><form method="post" action="/accounts/login"><button class="primary">Sign in with Google</button></form>',
    );
  }
  const accts = await listAccounts(env);
  const csrf = await csrfFor(env, s);
  const linked = new URL(req.url).searchParams.get("linked");
  const rows = accts.length
    ? accts
        .map(
          (a) => `<tr><td><strong>${esc(a.label)}</strong></td><td>${esc(a.email)}</td><td class="muted">${esc(a.linkedAt.slice(0, 10))}</td>
<td><form method="post" action="/accounts/unlink"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="email" value="${esc(a.email)}"><button>Unlink</button></form></td></tr>`,
        )
        .join("")
    : '<tr><td colspan="4" class="muted">No mailboxes linked yet.</td></tr>';
  return page(
    "Jarvis Mail: mailboxes",
    `<h1>Linked mailboxes</h1><p class="muted">Signed in as ${esc(s.email)}.</p>
${linked ? `<p class="warn">Linked ${esc(linked)}.</p>` : ""}
<table><tr><th>Label</th><th>Address</th><th>Linked</th><th></th></tr>${rows}</table>
<h2>Link a mailbox</h2>
<form method="post" action="/accounts/link"><input type="hidden" name="csrf" value="${csrf}">
<p><label>Short label <input name="label" placeholder="e.g. personal, jobs, prestige, business" required maxlength="32"></label></p>
<p><label>Address (optional hint) <input name="hint" type="email" placeholder="name@example.com"></label></p>
<p><button class="primary">Link with Google</button></p></form>
<p class="muted">Linking again with the same address replaces its label and token. Unlinking also revokes the Google token.</p>
<form method="post" action="/accounts/logout"><input type="hidden" name="csrf" value="${csrf}"><button>Sign out</button></form>`,
  );
}

async function accountsPost(req: Request, env: Env, action: string): Promise<Response> {
  if (action === "login") return startGoogle(req, env, "login");
  const s = await session(req, env);
  if (!s) return redirect("/accounts");
  const form = await req.formData();
  if (form.get("csrf") !== (await csrfFor(env, s))) return page("Expired", '<h1>That page expired.</h1><p><a href="/accounts">Reload</a></p>', 403);
  if (action === "link") {
    let label: string;
    try {
      label = normalizeLabel(String(form.get("label") ?? ""));
    } catch (e) {
      return page("Bad label", `<h1>${esc((e as Error).message)}</h1><p><a href="/accounts">Back</a></p>`, 400);
    }
    const hint = String(form.get("hint") ?? "").trim() || undefined;
    return startGoogle(req, env, "link", label, hint);
  }
  if (action === "unlink") {
    const token = await deleteAccount(env, String(form.get("email") ?? ""));
    if (token) await revokeToken(token);
    return redirect("/accounts");
  }
  if (action === "logout") {
    const h = new Headers();
    h.append("set-cookie", setCookie(SESSION_COOKIE, "", 0));
    return redirect("/accounts", h);
  }
  return new Response("Not found", { status: 404 });
}

// ---------------- Router ----------------

const defaultHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/authorize") return req.method === "POST" ? await authorizePost(req, env) : await authorizeGet(req, env);
      if (url.pathname === "/callback") return await callback(req, env);
      if (url.pathname === "/accounts" && req.method === "GET") return await accountsPage(req, env);
      if (url.pathname === "/accounts/callback" && req.method === "GET") return await accountsCallback(req, env);
      const m = /^\/accounts\/(login|link|unlink|logout)$/.exec(url.pathname);
      if (m && req.method === "POST") return await accountsPost(req, env, m[1]);
      if (url.pathname === "/privacy") {
        return page(
          "Jarvis Mail privacy",
          "<h1>Jarvis Mail privacy</h1><p>Jarvis Mail is a private tool used only by its owner. It reads the owner's own Gmail mailboxes and saves drafts in them when the owner's Claude assistant asks. It does not send, delete or share mail, sell data, or serve anyone else. Google refresh tokens are stored encrypted on Cloudflare and can be revoked at any time from the /accounts page or the Google account's security settings. Use of Google user data follows the Google API Services User Data Policy, including the Limited Use requirements.</p>",
        );
      }
      if (url.pathname === "/") return page("Jarvis Mail", '<h1>Jarvis Mail</h1><p>Private connector. <a href="/accounts">Manage mailboxes</a>.</p>');
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const msg = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
        return page("Error", `<h1>${esc(msg)}</h1><p>Start again from Claude.</p>`, 400);
      }
      console.error(error);
      return page("Error", "<h1>Something went wrong.</h1><p>Check the Worker logs.</p>", 500);
    }
  },
};

let provider: OAuthProvider<Env> | undefined;

function getProvider(env: Env): OAuthProvider<Env> {
  if (provider) return provider;
  const base = (env.PUBLIC_URL || "").replace(/\/+$/, "");
  if (!base.startsWith("https://") && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) throw new Error("Set PUBLIC_URL in wrangler.jsonc to this Worker's https URL");
  provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApiHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["mail"],
    accessTokenTTL: 3600,
    refreshTokenTTL: 365 * 24 * 3600,
    resourceMetadata: {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      resource_name: "Jarvis Mail",
    },
  });
  return provider;
}

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return getProvider(env).fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
