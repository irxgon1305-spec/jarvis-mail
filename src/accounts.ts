// Linked mailboxes, stored in ACCOUNTS_KV. Refresh tokens are encrypted with
// a key derived from MASTER_KEY and bound (AAD) to the mailbox address.
import { decryptString, encryptString } from "./crypto";
import type { Env } from "./env";
import { refreshAccessToken } from "./google";

export interface LinkedAccount {
  email: string;
  label: string;
  linkedAt: string;
  scopes: string;
}

interface StoredAccount extends LinkedAccount {
  refreshTokenEnc: string;
}

const KEY = (email: string) => `acct:${email.toLowerCase()}`;

export function normalizeLabel(label: string): string {
  const clean = label.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (!clean) throw new Error("Label must contain letters or numbers");
  if (clean === "all") throw new Error('"all" is reserved');
  return clean;
}

export async function listAccounts(env: Env): Promise<LinkedAccount[]> {
  const out: LinkedAccount[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.ACCOUNTS_KV.list({ prefix: "acct:", cursor });
    for (const k of page.keys) {
      const v = await env.ACCOUNTS_KV.get<StoredAccount>(k.name, "json");
      if (v) out.push({ email: v.email, label: v.label, linkedAt: v.linkedAt, scopes: v.scopes });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export async function saveAccount(env: Env, a: LinkedAccount, refreshToken: string): Promise<void> {
  const stored: StoredAccount = { ...a, email: a.email.toLowerCase(), refreshTokenEnc: await encryptString(env.MASTER_KEY, refreshToken, a.email.toLowerCase()) };
  await env.ACCOUNTS_KV.put(KEY(a.email), JSON.stringify(stored));
}

export async function deleteAccount(env: Env, email: string): Promise<string | null> {
  const v = await env.ACCOUNTS_KV.get<StoredAccount>(KEY(email), "json");
  if (!v) return null;
  await env.ACCOUNTS_KV.delete(KEY(email));
  return decryptString(env.MASTER_KEY, v.refreshTokenEnc, v.email);
}

/** Resolve "personal", "irving@x.com" etc. to linked accounts. "all" or empty returns every account. */
export async function resolveAccounts(env: Env, selector: string | undefined): Promise<LinkedAccount[]> {
  const all = await listAccounts(env);
  if (all.length === 0) throw new Error("No mailboxes are linked yet. Open this connector's /accounts page to link them.");
  const s = (selector ?? "all").trim().toLowerCase();
  if (s === "" || s === "all") return all;
  const wanted = s.split(",").map((x) => x.trim()).filter(Boolean);
  const hits = all.filter((a) => wanted.includes(a.label) || wanted.includes(a.email));
  if (hits.length === 0) {
    throw new Error(`Unknown account "${selector}". Linked: ${all.map((a) => `${a.label} (${a.email})`).join(", ")}`);
  }
  return hits;
}

// Access tokens are cached per isolate; refresh tokens never leave this module.
const tokenCache = new Map<string, { token: string; exp: number }>();

export async function accessTokenFor(env: Env, email: string): Promise<string> {
  const key = email.toLowerCase();
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const v = await env.ACCOUNTS_KV.get<StoredAccount>(KEY(key), "json");
  if (!v) throw new Error(`Mailbox ${email} is not linked`);
  const refresh = await decryptString(env.MASTER_KEY, v.refreshTokenEnc, v.email);
  const t = await refreshAccessToken(env, refresh);
  tokenCache.set(key, { token: t.access_token, exp: Date.now() + t.expires_in * 1000 });
  return t.access_token;
}
