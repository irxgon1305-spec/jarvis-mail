import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAccount } from "../src/accounts";
import { mcpApiHandler } from "../src/mcp";
import { fakeEnv } from "./helpers";

const BIZ = "owner@business.example";
const PERSONAL = "owner.personal@gmail.example";
const b64u = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const calls: Array<{ method: string; url: string; body?: string }> = [];

function batchMock(body: string): Promise<Response> {
  const paths = [...body.matchAll(/^GET (\S+)$/gm)].map((m) => m[1]);
  const parts = paths.map((p, i) => {
    const inner = p.includes("/messages/m1") ? m1 : { error: "nope" };
    return `--resp\r\nContent-Type: application/http\r\nContent-ID: <response-item${i}>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(inner)}\r\n`;
  });
  return Promise.resolve(new Response(parts.join("") + "--resp--", { status: 200, headers: { "content-type": "multipart/mixed; boundary=resp" } }));
}

const m1 = {
  id: "m1",
  threadId: "t1",
  labelIds: ["INBOX", "UNREAD"],
  snippet: "Can you confirm the date? It&#39;s Saturday",
  payload: {
    mimeType: "text/plain",
    headers: [
      { name: "From", value: "Ben Smith <ben@venue.example>" },
      { name: "To", value: "owner@business.example, dana@venue.example" },
      { name: "Subject", value: "Saturday event" },
      { name: "Date", value: "Mon, 7 Dec 2026 10:00:00 -0500" },
      { name: "Message-ID", value: "<orig@mail.example>" },
    ],
    body: { data: Buffer.from("Can you confirm the date?", "utf8").toString("base64url") },
  },
};

function gmailMock(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url === "https://www.googleapis.com/batch/gmail/v1") {
    calls.push({ method, url, body: String(init?.body) });
    return batchMock(String(init?.body));
  }
  calls.push({ method, url, body: init?.body ? String(init.body) : undefined });
  const ok = (v: unknown) => Promise.resolve(new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } }));
  if (url === "https://oauth2.googleapis.com/token") return ok({ access_token: "at-" + calls.length, expires_in: 3600 });
  const u = new URL(url);
  if (u.pathname.endsWith("/messages") && method === "GET") return ok({ messages: [{ id: "m1" }], resultSizeEstimate: 1 });
  if (/\/messages\/m1$/.test(u.pathname)) {
    return ok({
      id: "m1",
      threadId: "t1",
      labelIds: ["INBOX", "UNREAD"],
      snippet: "Can you confirm the date?",
      payload: {
        mimeType: "text/plain",
        headers: [
          { name: "From", value: "Ben Smith <ben@venue.example>" },
          { name: "To", value: `${BIZ}, dana@venue.example` },
          { name: "Subject", value: "Saturday event" },
          { name: "Date", value: "Mon, 7 Dec 2026 10:00:00 -0500" },
          { name: "Message-ID", value: "<orig@mail.example>" },
        ],
        body: { data: b64u("Can you confirm the date?") },
      },
    });
  }
  if (u.pathname.endsWith("/labels") && method === "GET") {
    return ok({ labels: [
      { id: "INBOX", name: "INBOX", type: "system" },
      { id: "SPAM", name: "SPAM", type: "system" },
      { id: "TRASH", name: "TRASH", type: "system" },
      { id: "UNREAD", name: "UNREAD", type: "system" },
      { id: "Label_7", name: "Jobs/Rejections", type: "user" },
    ] });
  }
  if (u.pathname.endsWith("/labels") && method === "POST") return ok({ id: "Label_9", name: JSON.parse(String(init?.body)).name, type: "user" });
  if (u.pathname.endsWith("/messages/batchModify")) return Promise.resolve(new Response(null, { status: 204 }));
  if (/\/threads\/[^/]+\/modify$/.test(u.pathname)) return ok({ id: "t1" });
  if (u.pathname.endsWith("/drafts") && method === "POST") return ok({ id: "d1", message: { id: "m2", threadId: "t1" } });
  return Promise.resolve(new Response("unexpected " + url, { status: 500 }));
}

async function rpc(env: ReturnType<typeof fakeEnv>, body: unknown, owner = "owner@gmail.com") {
  const req = new Request("https://jarvis-mail.test.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify(body),
  });
  const ctx = { props: { owner }, waitUntil() {}, passThroughOnException() {} } as never;
  return mcpApiHandler.fetch(req, env, ctx);
}

describe("MCP endpoint", () => {
  let env: ReturnType<typeof fakeEnv>;
  beforeEach(async () => {
    calls.length = 0;
    vi.stubGlobal("fetch", vi.fn(gmailMock));
    env = fakeEnv();
    await saveAccount(env, { email: BIZ, label: "business", linkedAt: "2026-12-08T00:00:00Z", scopes: "" }, "rt-business");
    await saveAccount(env, { email: PERSONAL, label: "personal", linkedAt: "2026-12-08T00:00:00Z", scopes: "" }, "rt-personal");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("rejects a non-owner token", async () => {
    const res = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "stranger@gmail.com");
    expect(res.status).toBe(403);
  });

  it("initializes and lists exactly the read/draft/organize tools", async () => {
    const init = await rpc(env, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const ij = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(ij.result.serverInfo.name).toBe("jarvis-mail");
    const res = await rpc(env, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const j = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(j.result.tools.map((t) => t.name).sort()).toEqual([
      "archive_email", "create_draft", "create_label", "label_email", "list_accounts", "list_labels",
      "mark_spam", "read_email", "read_thread", "request_send", "search_email",
    ]);
  });

  it("searches all mailboxes, labelled per account", async () => {
    const res = await rpc(env, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_email", arguments: { query: "is:unread" } } });
    const j = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(j.result.isError).toBeFalsy();
    const data = JSON.parse(j.result.content[0].text) as Array<{ account: string; messages: Array<{ subject: string; unread: boolean }> }>;
    expect(data.map((d) => d.account)).toEqual(["business", "personal"]);
    expect(data[0].messages[0]).toMatchObject({ subject: "Saturday event", unread: true, snippet: "Can you confirm the date? It's Saturday" });
    // One batch call per mailbox instead of one call per message.
    expect(calls.filter((c) => c.url.includes("/batch/"))).toHaveLength(2);
    const refreshBodies = calls.filter((c) => c.url.includes("oauth2")).map((c) => new URLSearchParams(c.body).get("refresh_token"));
    expect(refreshBodies.sort()).toEqual(["rt-business", "rt-personal"]);
  });

  it("saves a reply-all draft in the right mailbox and never sends", async () => {
    const res = await rpc(env, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "create_draft", arguments: { account: "business", reply_to_message_id: "m1", reply_all: true, body: "Confirmed for Saturday." } },
    });
    const j = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(j.result.isError, j.result.content[0].text).toBeFalsy();
    const out = JSON.parse(j.result.content[0].text);
    expect(out).toMatchObject({ saved: "draft", sent: false, from: BIZ, subject: "Re: Saturday event", threadId: "t1" });
    const draftCall = calls.find((c) => c.url.endsWith("/drafts"))!;
    const payload = JSON.parse(draftCall.body!);
    expect(payload.message.threadId).toBe("t1");
    const raw = Buffer.from(payload.message.raw, "base64url").toString("utf8");
    expect(raw).toContain(`From: ${BIZ}`);
    expect(raw).toContain("To: Ben Smith <ben@venue.example>");
    expect(raw).toContain("Cc: dana@venue.example");
    expect(raw).not.toMatch(/Cc:.*owner@business\.example/);
    expect(raw).toContain("In-Reply-To: <orig@mail.example>");
    expect(calls.some((c) => /send|trash|modify|delete/i.test(c.url))).toBe(false);
  });

  it("explains unknown accounts", async () => {
    const res = await rpc(env, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_email", arguments: { account: "nope", message_id: "m1" } } });
    const j = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(j.result.isError).toBe(true);
    expect(j.result.content[0].text).toContain(`business (${BIZ})`);
  });

  describe("organize", () => {
    const MODIFY = "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify";
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await rpc(env, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } });
      const j = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      return { isError: !!j.result.isError, text: j.result.content[0].text };
    };
    const modifyBodies = () => calls.filter((c) => /modify$/i.test(c.url)).map((c) => ({ url: c.url, body: JSON.parse(c.body!) }));
    beforeEach(async () => {
      await saveAccount(env, { email: BIZ, label: "business", linkedAt: "2026-12-20T00:00:00Z", scopes: MODIFY }, "rt-business");
    });

    it("asks to re-link a mailbox linked before sorting existed", async () => {
      const r = await call("archive_email", { account: "personal", message_ids: ["m1"] });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/re-link/i);
      expect(modifyBodies()).toHaveLength(0);
      const accts = JSON.parse((await call("list_accounts", {})).text) as Array<{ label: string; can_organize: boolean }>;
      expect(accts).toEqual(expect.arrayContaining([expect.objectContaining({ label: "business", can_organize: true }), expect.objectContaining({ label: "personal", can_organize: false })]));
    });

    it("archives messages by id with batchModify", async () => {
      const r = await call("archive_email", { account: "business", message_ids: ["m1", "m2"] });
      expect(r.isError, r.text).toBe(false);
      expect(modifyBodies()).toEqual([{ url: expect.stringContaining("/messages/batchModify"), body: { ids: ["m1", "m2"], addLabelIds: [], removeLabelIds: ["INBOX"] } }]);
    });

    it("marks a thread as spam and back", async () => {
      expect((await call("mark_spam", { account: "business", thread_ids: ["t1"] })).isError).toBe(false);
      expect((await call("mark_spam", { account: "business", thread_ids: ["t1"], undo: true })).isError).toBe(false);
      expect(modifyBodies().map((m) => m.body)).toEqual([
        { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] },
        { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] },
      ]);
    });

    it("applies labels by name and marks read", async () => {
      const r = await call("label_email", { account: "business", message_ids: ["m1"], add: ["jobs/rejections"], remove: ["UNREAD"] });
      expect(r.isError, r.text).toBe(false);
      expect(modifyBodies()[0].body).toMatchObject({ addLabelIds: ["Label_7"], removeLabelIds: ["UNREAD"] });
    });

    it("refuses to trash through labels, and unknown labels", async () => {
      const t = await call("label_email", { account: "business", message_ids: ["m1"], add: ["TRASH"] });
      expect(t.isError).toBe(true);
      const u = await call("label_email", { account: "business", message_ids: ["m1"], add: ["Nope"] });
      expect(u.text).toMatch(/create_label/);
      expect(modifyBodies()).toHaveLength(0);
    });

    it("previews a search and changes nothing until apply: true", async () => {
      const p = JSON.parse((await call("archive_email", { account: "business", query: "from:ben@venue.example" })).text);
      expect(p).toMatchObject({ preview: true, applied: false, matched: 1 });
      expect(modifyBodies()).toHaveLength(0);
      const a = JSON.parse((await call("archive_email", { account: "business", query: "from:ben@venue.example", apply: true })).text);
      expect(a).toMatchObject({ applied: true, messages_changed: 1 });
      expect(modifyBodies()).toHaveLength(1);
    });

    it("creates a label once", async () => {
      const r = JSON.parse((await call("create_label", { account: "business", name: "Jobs/Rejections" })).text);
      expect(r.created).toBe(false);
      const n = JSON.parse((await call("create_label", { account: "business", name: "Newsletters" })).text);
      expect(n).toMatchObject({ created: true, label: { id: "Label_9", name: "Newsletters" } });
    });

    it("never calls trash, delete or send", async () => {
      await call("archive_email", { account: "business", message_ids: ["m1"] });
      expect(calls.some((c) => /trash|delete|send/i.test(c.url))).toBe(false);
    });
  });
});
