// Approve-to-send. Jarvis can only *request* a send: it gets a one-time link.
// The email goes out only when the owner opens that link, is signed in with
// Google, sees the exact draft, and presses Send. This module is the only
// place that can create an ApprovedSend, so it is the only path to sending.
import { accessTokenFor, listAccounts } from "./accounts";
import { randomToken, sha256b64url } from "./crypto";
import type { Env } from "./env";
import { type ApprovedSend, type DraftView, addressOf, getDraft, sendDraft, splitAddresses } from "./gmail";
import { esc, page } from "./html";
import { csrfFor, session } from "./session";

const APPROVAL_TTL_SEC = 72 * 3600;

interface Approval { email: string; label: string; draftId: string; createdAt: string; requestedBy: string }

const key = async (token: string) => `approval:${await sha256b64url(token)}`;

export async function createApproval(env: Env, a: { email: string; label: string }, draftId: string, requestedBy: string): Promise<{ url: string; expiresAt: string }> {
  const token = randomToken(32);
  const rec: Approval = { email: a.email, label: a.label, draftId, createdAt: new Date().toISOString(), requestedBy };
  await env.ACCOUNTS_KV.put(await key(token), JSON.stringify(rec), { expirationTtl: APPROVAL_TTL_SEC });
  const base = env.PUBLIC_URL.replace(/\/+$/, "");
  return { url: `${base}/approve/${token}`, expiresAt: new Date(Date.now() + APPROVAL_TTL_SEC * 1000).toISOString() };
}

function strategicHits(env: Env, d: DraftView): string[] {
  const domains = (env.STRATEGIC_DOMAINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!domains.length) return [];
  const addrs = [d.to, d.cc, d.bcc].flatMap((h) => (h ? splitAddresses(h) : [])).map(addressOf);
  return addrs.filter((a) => domains.some((dom) => a === dom || a.endsWith("@" + dom) || a.endsWith("." + dom)));
}

function signInPage(token: string): Response {
  return page(
    "Review email",
    `<h1>Review an email before it's sent</h1><p>Sign in with one of your Google accounts to see it.</p>
<form method="post" action="/accounts/login"><input type="hidden" name="next" value="/approve/${esc(token)}"><button class="primary">Sign in with Google</button></form>`,
  );
}

const gone = () =>
  page("Link expired", "<h1>This approval link has expired or was already used.</h1><p>Nothing was sent. Ask Jarvis for a new link if you still want to send it.</p>", 410);

export async function approveGet(req: Request, env: Env, token: string): Promise<Response> {
  const s = await session(req, env);
  if (!s) return signInPage(token);
  const rec = await env.ACCOUNTS_KV.get<Approval>(await key(token), "json");
  if (!rec) return gone();
  let d: DraftView;
  try {
    d = await getDraft(await accessTokenFor(env, rec.email), rec.draftId);
  } catch {
    return page("Draft not found", "<h1>That draft no longer exists.</h1><p>It may have been sent or deleted from the mailbox already. Nothing was sent from here.</p>", 404);
  }
  const csrf = await csrfFor(env, s);
  const hits = strategicHits(env, d);
  const row = (k: string, v: string) => (v ? `<tr><th>${k}</th><td>${esc(v)}</td></tr>` : "");
  return page(
    "Approve email",
    `<h1>Send this email?</h1>
${hits.length ? `<p class="warn" style="background:#fde2e2"><strong>Strategic Account:</strong> ${esc(hits.join(", "))}. Double-check every word.</p>` : ""}
<table>${row("From", `${rec.label} (${d.from || rec.email})`)}${row("To", d.to)}${row("Cc", d.cc)}${row("Bcc", d.bcc)}${row("Subject", d.subject)}</table>
<pre style="white-space:pre-wrap;font:inherit;background:#f6f6f6;padding:12px;border-radius:6px">${esc(d.body)}</pre>
${d.attachments.length ? `<p class="muted">Attachments: ${esc(d.attachments.map((a) => a.filename).join(", "))}</p>` : ""}
<p class="muted">If you edit the draft in Gmail first, reload this page before sending.</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="fp" value="${esc(d.fingerprint)}">
<p><button class="primary" name="decision" value="send">Send now</button> <button name="decision" value="cancel">Don't send</button></p></form>`,
  );
}

export async function approvePost(req: Request, env: Env, token: string): Promise<Response> {
  const s = await session(req, env);
  if (!s) return signInPage(token);
  const form = await req.formData();
  if (form.get("csrf") !== (await csrfFor(env, s))) return page("Expired", "<h1>This page expired.</h1><p>Reload it and try again. Nothing was sent.</p>", 403);
  const k = await key(token);
  const rec = await env.ACCOUNTS_KV.get<Approval>(k, "json");
  if (!rec) return gone();
  if (form.get("decision") !== "send") {
    await env.ACCOUNTS_KV.delete(k);
    return page("Not sent", "<h1>Not sent.</h1><p>The draft stays in your Drafts folder.</p>");
  }
  // The mailbox must still be linked, and the draft must be exactly what was shown.
  if (!(await listAccounts(env)).some((a) => a.email === rec.email)) return page("Mailbox unlinked", "<h1>That mailbox is no longer linked. Nothing was sent.</h1>", 409);
  const accessToken = await accessTokenFor(env, rec.email);
  let d: DraftView;
  try {
    d = await getDraft(accessToken, rec.draftId);
  } catch {
    await env.ACCOUNTS_KV.delete(k);
    return page("Draft not found", "<h1>That draft no longer exists. Nothing was sent from here.</h1>", 404);
  }
  if (d.fingerprint !== form.get("fp")) {
    return page("Draft changed", `<h1>The draft changed since you opened this page.</h1><p><a href="/approve/${esc(token)}">Review it again</a>. Nothing was sent.</p>`, 409);
  }
  await env.ACCOUNTS_KV.delete(k); // single use, before sending
  const approved = { draftId: rec.draftId } as ApprovedSend;
  const sent = await sendDraft(accessToken, approved);
  await env.ACCOUNTS_KV.put(
    `sent:${new Date().toISOString()}:${sent.id}`,
    JSON.stringify({ account: rec.email, to: d.to, cc: d.cc, subject: d.subject, approvedBy: s.email, requestedBy: rec.requestedBy }),
    { expirationTtl: 180 * 24 * 3600 },
  );
  return page("Sent", `<h1>Sent from ${esc(rec.email)}.</h1><p>Subject: ${esc(d.subject)}</p>`);
}
