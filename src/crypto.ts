// Small crypto helpers built on WebCrypto. One Worker secret (MASTER_KEY) is
// stretched with HKDF into separate keys for encryption and for signing.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64urlEncode(bytes: Uint8Array): string {
  return b64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 ? "=".repeat(4 - (norm.length % 4)) : "";
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function hkdf(master: string, info: string, usage: "encrypt" | "sign"): Promise<CryptoKey> {
  if (!master || master.length < 32) throw new Error("MASTER_KEY secret is missing or shorter than 32 characters");
  const base = await crypto.subtle.importKey("raw", enc.encode(master), "HKDF", false, ["deriveKey"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: enc.encode("jarvis-mail/v1"), info: enc.encode(info) };
  if (usage === "encrypt") {
    return crypto.subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  return crypto.subtle.deriveKey(params, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
}

/** AES-GCM encrypt a string. Output: base64url(iv || ciphertext). `aad` binds it to a context (e.g. the account email). */
export async function encryptString(master: string, plaintext: string, aad: string): Promise<string> {
  const key = await hkdf(master, "token-encryption", "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext)),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64urlEncode(out);
}

export async function decryptString(master: string, blob: string, aad: string): Promise<string> {
  const key = await hkdf(master, "token-encryption", "encrypt");
  const raw = b64urlDecode(blob);
  const iv = raw.slice(0, 12);
  const ct = raw.slice(12);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, ct);
  return dec.decode(pt);
}

/** Sign a JSON payload: base64url(json).base64url(hmac). */
export async function signPayload(master: string, payload: unknown): Promise<string> {
  const key = await hkdf(master, "cookie-signing", "sign");
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `${body}.${b64urlEncode(sig)}`;
}

/** Verify and parse a signed payload. Returns null if tampered, malformed or expired (payload.exp in ms). */
export async function verifyPayload<T extends { exp: number }>(master: string, token: string | null | undefined): Promise<T | null> {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const key = await hkdf(master, "cookie-signing", "sign");
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sig), enc.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    const parsed = JSON.parse(dec.decode(b64urlDecode(body))) as T;
    if (typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function sha256b64url(input: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(input))));
}
