// Google OAuth helpers (authorization-code flow for a "Web application" client).
import { b64urlDecode } from "./crypto";
import type { Env } from "./env";

export const SIGN_IN_SCOPES = ["openid", "email"];
// Read everything; create drafts; change labels (organize). gmail.compose and
// gmail.modify would technically allow sending and trashing, but gmailFetch's
// allowlist permits neither (sending only from the owner's approval page).
// None of these scopes allows permanent deletion.
export const MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const MAILBOX_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  MODIFY_SCOPE,
];

export function googleAuthUrl(
  env: Env,
  opts: { redirectUri: string; scopes: string[]; state: string; codeChallenge: string; offline?: boolean; loginHint?: string },
): string {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", opts.scopes.join(" "));
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (opts.offline) {
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent select_account"); // always return a refresh token
  } else {
    u.searchParams.set("prompt", "select_account");
  }
  if (opts.loginHint) u.searchParams.set("login_hint", opts.loginHint);
  return u.toString();
}

export interface GoogleTokens {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

export async function exchangeCode(env: Env, code: string, redirectUri: string, verifier: string): Promise<GoogleTokens> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as GoogleTokens;
}

export class RevokedError extends Error {}

export async function refreshAccessToken(env: Env, refreshToken: string): Promise<{ access_token: string; expires_in: number }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 400 && text.includes("invalid_grant")) {
      throw new RevokedError("Google access for this mailbox was revoked or expired. Re-link it on the /accounts page.");
    }
    throw new Error(`Google token refresh failed (${res.status}): ${text}`);
  }
  return (await res.json()) as { access_token: string; expires_in: number };
}

export async function revokeToken(token: string): Promise<void> {
  await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  }).catch(() => undefined);
}

/**
 * Read the email from an id_token. The token came straight from Google's token
 * endpoint over TLS in exchange for our client secret, so (per Google's OIDC
 * docs) its signature does not need re-verifying; we still check aud and iss.
 */
export function emailFromIdToken(env: Env, idToken: string | undefined): { email: string; verified: boolean } {
  if (!idToken) throw new Error("Google did not return an id_token");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed id_token");
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1]))) as {
    email?: string;
    email_verified?: boolean;
    aud?: string;
    iss?: string;
  };
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw new Error("id_token audience mismatch");
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") throw new Error("id_token issuer mismatch");
  if (!claims.email) throw new Error("id_token has no email");
  return { email: claims.email.toLowerCase(), verified: claims.email_verified === true };
}
