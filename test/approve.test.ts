import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAccount } from "../src/accounts";
import { approveGet, approvePost, createApproval } from "../src/approve";
import { signPayload } from "../src/crypto";
import { assertAllowed, BlockedCallError } from "../src/gmail";
import { mcpApiHandler } from "../src/mcp";
import { SESSION_COOKIE } from "../src/session";
import { fakeEnv } from "./helpers";

const BIZ = "owner@business.example";
const b64u = (s: string) => Buffer.from(s, "utf8").toString("base64url");
let draftBody = "Confirmed for Saturday.";
const calls: Array<{ method: string; url: string; body?: string }> = [];

function mock(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const method = init?.method ?? "GET";
  calls.push({ method, url, body: init?.body ? String(init.body) : undefined });
  const ok = (v: unknown) => Promise.resolve(new Response(JSON.stringify(v), { status: 200 }));
  if (url.startsWith("https://oauth2.googleapis.com/token")) return ok({ access_token: "at", expires_in: 3600 });
  const u = new URL(url);
  if (u.pathname.endsWith("/drafts") && method === "POST") return ok({ id: "d1", message: { id: "m2", threadId: "t1" } });
  if (u.pathname.endsWith("/drafts/d1") && method === "GET") {
    return ok({
      id: "d1",
      message: {
        id: "m2",
        threadId: "t1",
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: BIZ },
            { name: "To", value: "Consul <consul@embassy.example>" },
            { name: "Subject", value: "Re: Reception" },
          ],
          body: { data: b64u(draftBody) },
        },
      },
    });
  }
  if (u.pathname.endsWith("/drafts/send") && method === "POST") return ok({ id: "sent1", threadId: "t1" });
  return Promise.resolve(new Response("unexpected " + url, { status: 500 }));
}

async function ownerCookie(env: ReturnType<typeof fakeEnv>) {
  return `${SESSION_COOKIE}=${await signPayload(env.MASTER_KEY, { email: "owner@gmail.com", exp: Date.now() + 60_000 })}`;
}
async function csrf(env: ReturnType<typeof fakeEnv>, cookie: string) {
  const { csrfFor } = await import("../src/session");
  const payload = JSON.parse(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString());
  return csrfFor(env, payload);
}
const tokenOf = (url: string) => url.split("/approve/")[1];

describe("approve-to-send", () => {
  let env: ReturnType<typeof fakeEnv>;
  beforeEach(async () => {
    calls.length = 0;
    draftBody = "Confirmed for Saturday.";
    vi.stubGlobal("fetch", vi.fn(mock));
    env = { ...fakeEnv(), STRATEGIC_DOMAINS: "embassy.example" };
    await saveAccount(env, { email: BIZ, label: "business", linkedAt: "2026-12-08T00:00:00Z", scopes: "" }, "rt");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("create_draft returns an approval link and sends nothing", async () => {
    const req = new Request("https://x/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_draft", arguments: { account: "business", to: ["consul@embassy.example"], subject: "Reception", body: "Hi" } } }),
    });
    const res = await mcpApiHandler.fetch(req, env, { props: { owner: "owner@gmail.com" }, waitUntil() {} } as never);
    const out = JSON.parse(((await res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text);
    expect(out.sent).toBe(false);
    expect(out.approve_url).toMatch(/^https:\/\/jarvis-mail\.test\.workers\.dev\/approve\/[A-Za-z0-9_-]{40,}$/);
    expect(calls.some((c) => c.url.includes("/send"))).toBe(false);
  });

  it("asks a signed-out visitor to sign in and shows nothing", async () => {
    const { url } = await createApproval(env, { email: BIZ, label: "business" }, "d1", "owner@gmail.com");
    const res = await approveGet(new Request(url), env, tokenOf(url));
    const html = await res.text();
    expect(html).toContain("Sign in with Google");
    expect(html).not.toContain("Reception");
    const post = await approvePost(new Request(url, { method: "POST", body: new URLSearchParams({ decision: "send" }) }), env, tokenOf(url));
    expect(await post.text()).toContain("Sign in with Google");
    expect(calls.some((c) => c.url.includes("/send"))).toBe(false);
  });

  it("shows the exact draft with a Strategic Account warning, then sends once on approval", async () => {
    const { url } = await createApproval(env, { email: BIZ, label: "business" }, "d1", "owner@gmail.com");
    const ck = await ownerCookie(env);
    const page = await (await approveGet(new Request(url, { headers: { cookie: ck } }), env, tokenOf(url))).text();
    expect(page).toContain("Strategic Account");
    expect(page).toContain("Confirmed for Saturday.");
    expect(page).toContain("consul@embassy.example");
    const fp = /name="fp" value="([^"]+)"/.exec(page)![1];
    const body = new URLSearchParams({ csrf: await csrf(env, ck), fp, decision: "send" });
    const res = await approvePost(new Request(url, { method: "POST", headers: { cookie: ck }, body }), env, tokenOf(url));
    expect(await res.text()).toContain("Sent from");
    expect(calls.filter((c) => c.url.endsWith("/drafts/send"))).toHaveLength(1);
    // Single use.
    const again = await approvePost(new Request(url, { method: "POST", headers: { cookie: ck }, body }), env, tokenOf(url));
    expect(again.status).toBe(410);
    expect(calls.filter((c) => c.url.endsWith("/drafts/send"))).toHaveLength(1);
  });

  it("refuses to send if the draft changed after it was shown", async () => {
    const { url } = await createApproval(env, { email: BIZ, label: "business" }, "d1", "owner@gmail.com");
    const ck = await ownerCookie(env);
    const page = await (await approveGet(new Request(url, { headers: { cookie: ck } }), env, tokenOf(url))).text();
    const fp = /name="fp" value="([^"]+)"/.exec(page)![1];
    draftBody = "Something else entirely";
    const res = await approvePost(new Request(url, { method: "POST", headers: { cookie: ck }, body: new URLSearchParams({ csrf: await csrf(env, ck), fp, decision: "send" }) }), env, tokenOf(url));
    expect(res.status).toBe(409);
    expect(calls.some((c) => c.url.endsWith("/drafts/send"))).toBe(false);
  });

  it("rejects a forged form without the CSRF token", async () => {
    const { url } = await createApproval(env, { email: BIZ, label: "business" }, "d1", "owner@gmail.com");
    const ck = await ownerCookie(env);
    const res = await approvePost(new Request(url, { method: "POST", headers: { cookie: ck }, body: new URLSearchParams({ decision: "send", fp: "x" }) }), env, tokenOf(url));
    expect(res.status).toBe(403);
    expect(calls.some((c) => c.url.endsWith("/drafts/send"))).toBe(false);
  });

  it("Don't send keeps the draft and burns the link", async () => {
    const { url } = await createApproval(env, { email: BIZ, label: "business" }, "d1", "owner@gmail.com");
    const ck = await ownerCookie(env);
    const res = await approvePost(new Request(url, { method: "POST", headers: { cookie: ck }, body: new URLSearchParams({ csrf: await csrf(env, ck), decision: "cancel" }) }), env, tokenOf(url));
    expect(await res.text()).toContain("Not sent");
    expect((await approveGet(new Request(url, { headers: { cookie: ck } }), env, tokenOf(url))).status).toBe(410);
  });

  it("the send endpoint is blocked without an approval, and the MCP layer never references it", () => {
    expect(() => assertAllowed("POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send")).toThrow(BlockedCallError);
    expect(() => assertAllowed("POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send")).toThrow(BlockedCallError);
    const mcpSrc = readFileSync(new URL("../src/mcp.ts", import.meta.url), "utf8");
    expect(mcpSrc).not.toMatch(/sendDraft|ApprovedSend|drafts\/send/);
  });
});
