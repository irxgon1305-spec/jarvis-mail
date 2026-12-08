// Cookies, owner session and CSRF helpers shared by the admin and approval pages.
import { sha256b64url, verifyPayload } from "./crypto";
import type { Env } from "./env";
import { isOwner } from "./env";

export const SESSION_COOKIE = "__Host-jm_session";
export const STATE_COOKIE = "__Host-jm_state";
export const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

export interface Session { email: string; exp: number }

export function cookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie") ?? "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

export const setCookie = (name: string, value: string, maxAgeSec: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;

export function redirect(to: string, headers = new Headers()): Response {
  headers.set("location", to);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers });
}

export async function session(req: Request, env: Env): Promise<Session | null> {
  const s = await verifyPayload<Session>(env.MASTER_KEY, cookie(req, SESSION_COOKIE));
  return s && isOwner(env, s.email) ? s : null;
}

export async function csrfFor(env: Env, s: Session): Promise<string> {
  return sha256b64url(`${env.MASTER_KEY}|csrf|${s.email}|${s.exp}`);
}

/** Only same-site approval pages may be a post-login destination. */
export function safeNext(next: string | null | undefined): string | undefined {
  return next && /^\/approve\/[A-Za-z0-9_-]{20,}$/.test(next) ? next : undefined;
}
