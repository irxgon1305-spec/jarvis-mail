// Gmail API access. Every call goes through gmailFetch, which only permits
// read endpoints, draft creation and label changes (organize: labels, archive,
// spam). There is deliberately no delete or trash code path, and sending is
// reachable only from the owner's approval page.
import { b64Encode, b64urlDecode, b64urlEncode } from "./crypto";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";

const ALLOWED: Array<{ method: string; path: RegExp }> = [
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/profile$/ },
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/messages$/ },
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]+$/ },
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/threads\/[A-Za-z0-9_-]+$/ },
  { method: "POST", path: /^\/gmail\/v1\/users\/me\/drafts$/ },
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/drafts\/[A-Za-z0-9_-]+$/ },
  // Organize (gmail.modify): list/create labels, change labels on messages/threads.
  { method: "GET", path: /^\/gmail\/v1\/users\/me\/labels$/ },
  { method: "POST", path: /^\/gmail\/v1\/users\/me\/labels$/ },
  { method: "POST", path: /^\/gmail\/v1\/users\/me\/messages\/batchModify$/ },
  { method: "POST", path: /^\/gmail\/v1\/users\/me\/threads\/[A-Za-z0-9_-]+\/modify$/ },
];

const MODIFY_PATH = /\/(messages\/batchModify|threads\/[A-Za-z0-9_-]+\/modify)$/;
// Label changes may never move mail to Trash (or fake Sent/Draft state).
const FORBIDDEN_LABELS = new Set(["TRASH", "SENT", "DRAFT", "CHAT"]);

// Sending is only reachable with an ApprovedSend, which only src/approve.ts
// creates, after the owner signed in and pressed Send on the approval page.
const SEND = { method: "POST", path: /^\/gmail\/v1\/users\/me\/drafts\/send$/ };
declare const approvedBrand: unique symbol;
export type ApprovedSend = { readonly [approvedBrand]: true; draftId: string };

export class BlockedCallError extends Error {}

const BATCH_URL = "https://www.googleapis.com/batch/gmail/v1";

export function assertAllowed(method: string, url: string, approved?: ApprovedSend): void {
  const u = new URL(url);
  const m = method.toUpperCase();
  // The batch endpoint is allowed only as a wrapper; batchGet checks every inner request.
  if (m === "POST" && `${u.origin}${u.pathname}` === BATCH_URL && !u.search) return;
  const isSend = approved !== undefined && m === SEND.method && SEND.path.test(u.pathname);
  if (u.origin !== "https://gmail.googleapis.com" || (!isSend && !ALLOWED.some((a) => a.method === m && a.path.test(u.pathname)))) {
    throw new BlockedCallError(`Blocked Gmail call: ${m} ${u.pathname}. Jarvis Mail can only read, create drafts and change labels.`);
  }
}

/** Label changes are checked by body too: nothing may add or remove TRASH (no deleting by the back door). */
export function assertSafeBody(url: string, body: unknown): void {
  if (!MODIFY_PATH.test(new URL(url).pathname)) return;
  const b = (body ?? {}) as { addLabelIds?: unknown; removeLabelIds?: unknown };
  for (const list of [b.addLabelIds, b.removeLabelIds]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new BlockedCallError("Blocked Gmail call: label lists must be arrays.");
    for (const id of list) {
      if (typeof id !== "string" || FORBIDDEN_LABELS.has(id.toUpperCase())) {
        throw new BlockedCallError(`Blocked Gmail call: Jarvis Mail cannot add or remove the ${String(id)} label.`);
      }
    }
  }
}

export async function gmailFetch<T>(accessToken: string, method: "GET" | "POST", url: string, body?: unknown, approved?: ApprovedSend): Promise<T> {
  assertAllowed(method, url, approved);
  assertSafeBody(url, body);
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${accessToken}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 500);
    if (res.status === 403 && /insufficient|scope/i.test(text)) {
      throw new Error("This mailbox was linked before sorting was added. Re-link it on the connector's /accounts page to grant the new permission.");
    }
    throw new Error(`Gmail API ${res.status}: ${text}`);
  }
  // batchModify and threads.modify can return an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Fetch many read-only Gmail GETs in one HTTP call (Gmail batch API), so a
 * search across several mailboxes stays under Cloudflare's per-request
 * subrequest limit. Every inner request must pass the same allowlist.
 */
export async function batchGet<T>(accessToken: string, urls: string[]): Promise<T[]> {
  if (urls.length === 0) return [];
  if (urls.length > 50) throw new Error("batchGet: at most 50 requests per batch");
  for (const url of urls) assertAllowed("GET", url);
  const boundary = `jm_${crypto.randomUUID()}`;
  const body =
    urls
      .map((url, i) => {
        const u = new URL(url);
        return `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <item${i}>\r\n\r\nGET ${u.pathname}${u.search}\r\n\r\n`;
      })
      .join("") + `--${boundary}--`;
  assertAllowed("POST", BATCH_URL);
  const res = await fetch(BATCH_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": `multipart/mixed; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Gmail batch ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const respBoundary = /boundary="?([^";]+)"?/i.exec(res.headers.get("content-type") ?? "")?.[1];
  if (!respBoundary) throw new Error("Gmail batch: missing response boundary");
  const text = await res.text();
  const out: T[] = new Array(urls.length);
  for (const part of text.split(`--${respBoundary}`)) {
    const id = /Content-ID:\s*<response-item(\d+)>/i.exec(part)?.[1];
    if (id === undefined) continue;
    const status = /HTTP\/1\.1 (\d{3})/.exec(part)?.[1];
    const start = part.indexOf("{");
    const end = part.lastIndexOf("}");
    if (status !== "200" || start < 0) throw new Error(`Gmail batch item ${id} failed (${status ?? "?"}): ${part.slice(start, start + 200)}`);
    out[Number(id)] = JSON.parse(part.slice(start, end + 1)) as T;
  }
  if (out.some((x) => x === undefined)) throw new Error("Gmail batch: missing responses");
  return out;
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// ---------- types (subset of the Gmail API) ----------
export interface GmailHeader { name: string; value: string }
export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

export function header(part: GmailPart | undefined, name: string): string {
  const h = part?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? "";
}

// ---------- body extraction ----------
function decodePart(part: GmailPart): string {
  if (!part.body?.data) return "";
  const bytes = b64urlDecode(part.body.data);
  const ct = header(part, "Content-Type");
  const charset = /charset="?([^";\s]+)"?/i.exec(ct)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ExtractedBody { text: string; attachments: Array<{ filename: string; mimeType: string; size: number }> }

export function extractBody(payload: GmailPart | undefined): ExtractedBody {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: ExtractedBody["attachments"] = [];
  const walk = (p: GmailPart | undefined) => {
    if (!p) return;
    if (p.filename && (p.body?.attachmentId || p.body?.size)) {
      attachments.push({ filename: p.filename, mimeType: p.mimeType ?? "", size: p.body?.size ?? 0 });
      return;
    }
    if (p.mimeType === "text/plain") plain.push(decodePart(p));
    else if (p.mimeType === "text/html") html.push(decodePart(p));
    p.parts?.forEach(walk);
  };
  walk(payload);
  const text = plain.join("\n").trim() || htmlToText(html.join("\n"));
  return { text, attachments };
}

export function summarize(m: GmailMessage) {
  const p = m.payload;
  return {
    id: m.id,
    threadId: m.threadId,
    date: header(p, "Date") || (m.internalDate ? new Date(Number(m.internalDate)).toISOString() : ""),
    from: header(p, "From"),
    to: header(p, "To"),
    cc: header(p, "Cc") || undefined,
    subject: header(p, "Subject"),
    unread: m.labelIds?.includes("UNREAD") ?? false,
    labels: m.labelIds ?? [],
    snippet: decodeEntities(m.snippet ?? ""),
  };
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} characters]` : text;
}

// ---------- operations ----------
export async function searchMessages(token: string, query: string, max: number) {
  const u = new URL(`${API}/messages`);
  if (query) u.searchParams.set("q", query);
  u.searchParams.set("maxResults", String(max));
  const list = await gmailFetch<{ messages?: Array<{ id: string }>; resultSizeEstimate?: number }>(token, "GET", u.toString());
  const ids = list.messages?.map((m) => m.id) ?? [];
  const msgs = await batchGet<GmailMessage>(
    token,
    ids.map((id) => {
      const mu = new URL(`${API}/messages/${id}`);
      mu.searchParams.set("format", "metadata");
      for (const h of ["From", "To", "Cc", "Subject", "Date"]) mu.searchParams.append("metadataHeaders", h);
      return mu.toString();
    }),
  );
  return { estimate: list.resultSizeEstimate ?? ids.length, messages: msgs.map(summarize) };
}

export async function getMessage(token: string, id: string, maxChars: number) {
  const m = await gmailFetch<GmailMessage>(token, "GET", `${API}/messages/${encodeURIComponent(id)}?format=full`);
  const body = extractBody(m.payload);
  return { ...summarize(m), replyTo: header(m.payload, "Reply-To") || undefined, body: clip(body.text, maxChars), attachments: body.attachments };
}

export async function getThread(token: string, id: string, maxChars: number) {
  const t = await gmailFetch<{ id: string; messages?: GmailMessage[] }>(token, "GET", `${API}/threads/${encodeURIComponent(id)}?format=full`);
  const msgs = t.messages ?? [];
  const per = Math.max(500, Math.floor(maxChars / Math.max(1, msgs.length)));
  return {
    threadId: t.id,
    messages: msgs.map((m) => {
      const b = extractBody(m.payload);
      const { snippet: _s, labels: _l, ...rest } = summarize(m);
      return { ...rest, body: clip(b.text, per), attachments: b.attachments };
    }),
  };
}

// ---------- drafts ----------
const CRLF = /[\r\n]/;

function encodeHeaderValue(v: string): string {
  // RFC 2047 for non-ASCII values.
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${b64Encode(new TextEncoder().encode(v))}?=`;
}

function wrap76(s: string): string {
  return s.replace(/(.{76})/g, "$1\r\n");
}

export interface DraftInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}

export function buildMime(d: DraftInput): string {
  if (CRLF.test(d.subject)) throw new Error("Line breaks are not allowed in the Subject field");
  const fields: Array<[string, string]> = [
    ["From", d.from],
    ["To", d.to.join(", ")],
  ];
  if (d.cc?.length) fields.push(["Cc", d.cc.join(", ")]);
  if (d.bcc?.length) fields.push(["Bcc", d.bcc.join(", ")]);
  fields.push(["Subject", encodeHeaderValue(d.subject)]);
  if (d.inReplyTo) fields.push(["In-Reply-To", d.inReplyTo]);
  if (d.references) fields.push(["References", d.references]);
  fields.push(["MIME-Version", "1.0"], ["Content-Type", 'text/plain; charset="UTF-8"'], ["Content-Transfer-Encoding", "base64"]);
  for (const [k, v] of fields) if (CRLF.test(v)) throw new Error(`Line breaks are not allowed in the ${k} field`);
  const head = fields.map(([k, v]) => `${k}: ${v}`).join("\r\n");
  const bodyB64 = b64Encode(new TextEncoder().encode(d.body.replace(/\r?\n/g, "\r\n")));
  return `${head}\r\n\r\n${wrap76(bodyB64)}`;
}

/** Split an address list header ("A <a@x>, b@y") into entries, respecting quoted commas. */
export function splitAddresses(v: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  let angle = 0;
  for (const ch of v) {
    if (ch === '"') q = !q;
    if (!q && ch === "<") angle++;
    if (!q && ch === ">") angle = Math.max(0, angle - 1);
    if (ch === "," && !q && angle === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function addressOf(entry: string): string {
  const m = /<([^>]+)>/.exec(entry);
  return (m ? m[1] : entry).trim().toLowerCase();
}

export interface ReplyContext { threadId: string; to: string[]; cc: string[]; subject: string; inReplyTo: string; references: string }

export async function replyContext(token: string, messageId: string, self: string, replyAll: boolean): Promise<ReplyContext> {
  const u = new URL(`${API}/messages/${encodeURIComponent(messageId)}`);
  u.searchParams.set("format", "metadata");
  for (const h of ["From", "To", "Cc", "Reply-To", "Subject", "Message-ID", "References"]) u.searchParams.append("metadataHeaders", h);
  const m = await gmailFetch<GmailMessage>(token, "GET", u.toString());
  const p = m.payload;
  const me = self.toLowerCase();
  const fromSelf = addressOf(header(p, "From")) === me;
  // Replying to your own sent message goes back to its recipients.
  const primary = fromSelf ? splitAddresses(header(p, "To")) : splitAddresses(header(p, "Reply-To") || header(p, "From"));
  let cc: string[] = [];
  if (replyAll) {
    const seen = new Set(primary.map(addressOf).concat(me));
    for (const e of [...(fromSelf ? [] : splitAddresses(header(p, "To"))), ...splitAddresses(header(p, "Cc"))]) {
      const a = addressOf(e);
      if (!seen.has(a)) {
        seen.add(a);
        cc.push(e);
      }
    }
  }
  const subj = header(p, "Subject");
  const msgId = header(p, "Message-ID");
  const refs = [header(p, "References"), msgId].filter(Boolean).join(" ").trim();
  return { threadId: m.threadId, to: primary, cc, subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`, inReplyTo: msgId, references: refs };
}

export async function createDraft(token: string, raw: string, threadId?: string) {
  const res = await gmailFetch<{ id: string; message: { id: string; threadId: string } }>(token, "POST", `${API}/drafts`, {
    message: { raw: b64urlEncode(new TextEncoder().encode(raw)), ...(threadId ? { threadId } : {}) },
  });
  return { draftId: res.id, messageId: res.message.id, threadId: res.message.threadId };
}

// ---------- reading a draft, and sending one (approval page only) ----------
export interface DraftView {
  draftId: string;
  messageId: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  attachments: ExtractedBody["attachments"];
  /** Changes whenever the draft is edited; the approval page re-checks it before sending. */
  fingerprint: string;
}

export async function getDraft(token: string, draftId: string): Promise<DraftView> {
  const d = await gmailFetch<{ id: string; message: GmailMessage }>(token, "GET", `${API}/drafts/${encodeURIComponent(draftId)}?format=full`);
  const p = d.message.payload;
  const b = extractBody(p);
  const fpSource = JSON.stringify([d.id, d.message.id, p?.headers, b.text, b.attachments]);
  const fp = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fpSource)));
  return {
    draftId: d.id,
    messageId: d.message.id,
    threadId: d.message.threadId,
    from: header(p, "From"),
    to: header(p, "To"),
    cc: header(p, "Cc"),
    bcc: header(p, "Bcc"),
    subject: header(p, "Subject"),
    body: b.text,
    attachments: b.attachments,
    fingerprint: b64urlEncode(fp),
  };
}

export async function sendDraft(token: string, approved: ApprovedSend): Promise<{ id: string; threadId: string }> {
  return gmailFetch(token, "POST", `${API}/drafts/send`, { id: approved.draftId }, approved);
}

// ---------- organize: labels, archive, spam ----------
export interface GmailLabel { id: string; name: string; type?: "system" | "user"; messagesTotal?: number; messagesUnread?: number }

export async function listLabels(token: string): Promise<GmailLabel[]> {
  const r = await gmailFetch<{ labels?: GmailLabel[] }>(token, "GET", `${API}/labels`);
  return (r.labels ?? []).map(({ id, name, type }) => ({ id, name, type }));
}

export async function createLabel(token: string, name: string): Promise<GmailLabel> {
  const clean = name.trim();
  if (!clean || clean.length > 225 || CRLF.test(clean)) throw new Error("Label name must be 1-225 characters on one line.");
  const r = await gmailFetch<GmailLabel>(token, "POST", `${API}/labels`, { name: clean, labelListVisibility: "labelShow", messageListVisibility: "show" });
  return { id: r.id, name: r.name, type: r.type };
}

// System labels the label tool may touch directly. INBOX and SPAM go through archive/spam tools.
const SETTABLE_SYSTEM = new Set(["UNREAD", "STARRED", "IMPORTANT", "INBOX", "SPAM", "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);

/** Map label names (case-insensitive) or ids to ids. Unknown names throw with a hint. */
export function resolveLabelIds(labels: GmailLabel[], wanted: string[]): string[] {
  return wanted.map((w) => {
    const key = w.trim();
    const hit = labels.find((l) => l.id === key) ?? labels.find((l) => l.name.toLowerCase() === key.toLowerCase());
    if (!hit) throw new Error(`No label named "${w}" in this mailbox. Create it with create_label first, or use list_labels.`);
    if (hit.type === "system" && !SETTABLE_SYSTEM.has(hit.id)) throw new Error(`The ${hit.id} label can't be changed by Jarvis Mail.`);
    return hit.id;
  });
}

/** Collect message ids matching a Gmail search, up to max. */
export async function idsForQuery(token: string, query: string, max: number): Promise<{ ids: string[]; more: boolean }> {
  if (!query.trim()) throw new Error("A search query is required (an empty query would match the whole mailbox).");
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const u = new URL(`${API}/messages`);
    u.searchParams.set("q", query);
    u.searchParams.set("maxResults", String(Math.min(500, max - ids.length)));
    if (pageToken) u.searchParams.set("pageToken", pageToken);
    const r = await gmailFetch<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(token, "GET", u.toString());
    ids.push(...(r.messages ?? []).map((m) => m.id));
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < max);
  return { ids: ids.slice(0, max), more: !!pageToken };
}

export async function modifyMessages(token: string, ids: string[], add: string[], remove: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 1000) {
    await gmailFetch(token, "POST", `${API}/messages/batchModify`, { ids: ids.slice(i, i + 1000), addLabelIds: add, removeLabelIds: remove });
  }
}

export async function modifyThread(token: string, threadId: string, add: string[], remove: string[]): Promise<void> {
  await gmailFetch(token, "POST", `${API}/threads/${encodeURIComponent(threadId)}/modify`, { addLabelIds: add, removeLabelIds: remove });
}
