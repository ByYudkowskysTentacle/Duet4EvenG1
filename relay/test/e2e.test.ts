import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { Client, COMPUTER, DEVICE, hook, postJson, startRelay } from "./helpers.ts";

const CWD = "/home/me/api-server";

describe("WebSocket end to end: fake plugin + fake device", () => {
  let ctx: Awaited<ReturnType<typeof startRelay>>;
  const clients: Client[] = [];
  const open = async (path: string, token?: string) => {
    const c = new Client(`${ctx.wsBase}${path}`, token);
    clients.push(c);
    await c.opened();
    return c;
  };
  const postHook = (event: string, sid: string, extra: Record<string, unknown> = {}) =>
    postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook(event, sid, CWD, extra));

  before(async () => {
    ctx = await startRelay({ helloTimeoutMs: 300 });
  });
  after(async () => {
    for (const c of clients) c.close();
    await ctx.relay.close();
  });

  it("full flow: status, instruction, ack, permission, verdict, reply, finish", async () => {
    const device = await open("/v1/device", DEVICE);
    const snap = await device.ofType("snapshot");
    assert.deepEqual(snap.sessions, []);

    // Session starts via hook; device sees it.
    await postHook("SessionStart", "e2e-1", { source: "startup" });
    let upd = await device.ofType("session", (m) => m.session.session_id === "e2e-1");
    assert.equal(upd.session.state, "idle");
    assert.equal(upd.session.controllable, false);

    // Plugin connects and binds by cwd.
    const plugin = await open("/v1/channel", COMPUTER);
    plugin.send({ type: "hello", protocol: 1, channel_id: "chan-1", cwd: CWD });
    assert.deepEqual(await plugin.ofType("hello_ok"), { type: "hello_ok", session_id: "e2e-1" });
    upd = await device.ofType("session", (m) => m.session.controllable === true);
    assert.equal(upd.session.session_id, "e2e-1");

    // Device sends an instruction; plugin receives it and acks.
    device.send({ type: "instruction", ref: "r1", session_id: "e2e-1", text: "run the tests" });
    const instr = await plugin.ofType("instruction");
    assert.equal(instr.text, "run the tests");
    assert.deepEqual(await device.ofType("result", (m) => m.ref === "r1"), { type: "result", ref: "r1", ok: true });
    plugin.send({ type: "ack", message_id: instr.message_id });
    upd = await device.ofType("session", (m) => m.session.state === "working");

    // Plugin relays a permission prompt; device gets an alert with request_id.
    plugin.send({
      type: "permission_request",
      request: { request_id: "qwert", tool_name: "Bash", description: "Publish", input_preview: '{"command":"npm publish"}' },
    });
    const alert = await device.ofType("alert", (m) => m.alert.kind === "permission");
    assert.equal(alert.alert.request_id, "qwert");
    assert.equal(alert.alert.title, "api-server");
    upd = await device.ofType("session", (m) => m.session.state === "waiting_permission");
    assert.equal(upd.session.pending_permission.request_id, "qwert");

    // A wrong id is refused and nothing reaches the plugin.
    device.send({ type: "verdict", ref: "v0", session_id: "e2e-1", request_id: "asdfg", behavior: "allow" });
    assert.deepEqual(await device.ofType("result", (m) => m.ref === "v0"), {
      type: "result",
      ref: "v0",
      ok: false,
      error: "stale_request",
    });

    // The right id is forwarded once.
    device.send({ type: "verdict", ref: "v1", session_id: "e2e-1", request_id: "qwert", behavior: "deny" });
    assert.deepEqual(await plugin.ofType("permission_verdict"), {
      type: "permission_verdict",
      request_id: "qwert",
      behavior: "deny",
    });
    assert.equal((await device.ofType("result", (m) => m.ref === "v1")).ok, true);

    // Repeating it is stale.
    device.send({ type: "verdict", ref: "v2", session_id: "e2e-1", request_id: "qwert", behavior: "allow" });
    assert.equal((await device.ofType("result", (m) => m.ref === "v2")).error, "stale_request");
    await assert.rejects(plugin.ofType("permission_verdict", () => true, 200));

    // Claude replies through the channel.
    plugin.send({ type: "reply", text: "Denied, so I skipped publishing." });
    const reply = await device.ofType("alert", (m) => m.alert.kind === "reply");
    assert.equal(reply.alert.body, "Denied, so I skipped publishing.");

    // Turn finishes.
    await postHook("Stop", "e2e-1", { last_assistant_message: "Migrated 14 tests, 2 failing" });
    const fin = await device.ofType("alert", (m) => m.alert.kind === "finished");
    assert.equal(fin.alert.body, "Migrated 14 tests, 2 failing");

    // Plugin disconnects: session no longer controllable.
    plugin.close();
    upd = await device.ofType("session", (m) => m.session.session_id === "e2e-1" && m.session.controllable === false);
    device.send({ type: "instruction", ref: "r2", session_id: "e2e-1", text: "more" });
    assert.equal((await device.ofType("result", (m) => m.ref === "r2")).error, "not_controllable");

    // Every alert went to the push sender too.
    const kinds = ctx.push.sent.filter((a) => a.session_id === "e2e-1").map((a) => a.kind);
    assert.deepEqual(kinds, ["permission", "reply", "finished"]);
  });

  it("device snapshot on connect contains existing sessions", async () => {
    await postHook("SessionStart", "e2e-snap");
    const device = await open("/v1/device", DEVICE);
    const snap = await device.ofType("snapshot");
    assert.ok(snap.sessions.some((s: any) => s.session_id === "e2e-snap"));
  });

  it("plugin held until a hook for its cwd arrives, then gets hello_ok with session_id", async () => {
    const plugin = await open("/v1/channel", COMPUTER);
    plugin.send({ type: "hello", protocol: 1, channel_id: "chan-held", cwd: "/home/me/later" });
    assert.deepEqual(await plugin.ofType("hello_ok"), { type: "hello_ok" });
    await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("SessionStart", "e2e-later", "/home/me/later"));
    assert.deepEqual(await plugin.ofType("hello_ok"), { type: "hello_ok", session_id: "e2e-later" });
    plugin.close();
  });

  it("channel protocol errors: non-hello first, bad protocol, hello timeout, invalid frames", async () => {
    const a = await open("/v1/channel", COMPUTER);
    a.send({ type: "reply", text: "x" });
    assert.equal((await a.ofType("error")).message, "expected hello");
    assert.equal((await a.closed).code, 4000);

    const b = await open("/v1/channel", COMPUTER);
    b.send({ type: "hello", protocol: 2, channel_id: "c", cwd: "/x" });
    assert.match((await b.ofType("error")).message, /protocol/);
    assert.equal((await b.closed).code, 4000);

    const c = await open("/v1/channel", COMPUTER);
    assert.equal((await c.closed).code, 4000); // hello timeout (300 ms in this test)

    const d = await open("/v1/channel", COMPUTER);
    d.send({ type: "hello", protocol: 1, channel_id: "chan-d", cwd: "/nowhere" });
    await d.ofType("hello_ok");
    d.send("not json");
    assert.equal((await d.ofType("error")).message, "invalid message");
    d.send({ type: "permission_request", request: { request_id: "BAD!!", tool_name: "x", description: "y" } });
    assert.equal((await d.ofType("error")).message, "invalid permission_request");
    d.send({ type: "reply", text: "unbound" });
    assert.match((await d.ofType("error")).message, /not bound/);
    d.send({ type: "mystery" });
    assert.equal((await d.ofType("error")).message, "unknown message type");
    d.close();
  });

  it("after /clear, a reconnect that sends the old session id binds to the new session; Interrupt goes idle", async () => {
    const cwd = "/home/me/cleared";
    const post = (event: string, sid: string, extra: Record<string, unknown> = {}) =>
      postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook(event, sid, cwd, extra));
    await post("SessionStart", "clr-old");
    const p1 = await open("/v1/channel", COMPUTER);
    p1.send({ type: "hello", protocol: 1, channel_id: "clr-proc", cwd, session_id: "clr-old" });
    assert.equal((await p1.ofType("hello_ok")).session_id, "clr-old");

    await post("SessionEnd", "clr-old", { reason: "clear" });
    assert.deepEqual(await p1.ofType("hello_ok"), { type: "hello_ok" });
    await post("SessionStart", "clr-new", { source: "clear" });
    assert.equal((await p1.ofType("hello_ok")).session_id, "clr-new");

    // The plugin drops and reconnects, still carrying its spawn-time id.
    p1.ws.terminate();
    await p1.closed;
    for (let i = 0; i < 50 && ctx.relay.core.getSession("clr-new")?.controllable; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const p2 = await open("/v1/channel", COMPUTER);
    p2.send({ type: "hello", protocol: 1, channel_id: "clr-proc", cwd, session_id: "clr-old" });
    assert.deepEqual(await p2.ofType("hello_ok"), { type: "hello_ok", session_id: "clr-new" });

    await post("UserPromptSubmit", "clr-new");
    const r = await post("Interrupt", "clr-new", { source: "user", reason: "stop", via: "terminal" });
    assert.equal(r.status, 200);
    assert.equal(r.text, "");
    assert.equal(ctx.relay.core.getSession("clr-new")?.state, "idle");
    p2.close();
  });

  it("second channel for an already-bound session is refused", async () => {
    await postHook("SessionStart", "e2e-dup");
    const p1 = await open("/v1/channel", COMPUTER);
    p1.send({ type: "hello", protocol: 1, channel_id: "dup-1", cwd: CWD, session_id: "e2e-dup" });
    assert.equal((await p1.ofType("hello_ok")).session_id, "e2e-dup");
    const p2 = await open("/v1/channel", COMPUTER);
    p2.send({ type: "hello", protocol: 1, channel_id: "dup-2", cwd: CWD, session_id: "e2e-dup" });
    await p2.ofType("error");
    assert.equal((await p2.closed).code, 4009);
    p1.close();
  });

  it("oversized frames close the socket", async () => {
    const device = await open("/v1/device", DEVICE);
    await device.ofType("snapshot");
    device.send("x".repeat(20 * 1024));
    assert.equal((await device.closed).code, 1009);
  });

  it("device malformed messages get bad_request results", async () => {
    const device = await open("/v1/device", DEVICE);
    await device.ofType("snapshot");
    device.send({ type: "instruction", ref: "m1", session_id: "x" });
    assert.deepEqual(await device.ofType("result", (m) => m.ref === "m1"), { type: "result", ref: "m1", ok: false, error: "bad_request" });
    device.send({ type: "instruction", ref: "m2", session_id: "x", text: "y".repeat(4001) });
    assert.equal((await device.ofType("result", (m) => m.ref === "m2")).error, "bad_request");
    device.send({ type: "dance", ref: "m3" });
    assert.equal((await device.ofType("result", (m) => m.ref === "m3")).error, "bad_request");
    device.send("{");
    assert.equal((await device.ofType("result", (m) => m.ref === "")).error, "bad_request");
  });

  it("REST verdict and instruction work against a live channel", async () => {
    await postHook("SessionStart", "e2e-rest");
    const plugin = await open("/v1/channel", COMPUTER);
    plugin.send({ type: "hello", protocol: 1, channel_id: "rest-1", cwd: CWD, session_id: "e2e-rest" });
    await plugin.ofType("hello_ok");
    plugin.send({ type: "permission_request", request: { request_id: "zxcvb", tool_name: "Write", description: "Write file", input_preview: "" } });
    // Wait until the relay has registered it.
    for (let i = 0; i < 50 && !ctx.relay.core.getSession("e2e-rest")?.pending_permission; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const v = await postJson(`${ctx.base}/v1/device/verdict`, DEVICE, { session_id: "e2e-rest", request_id: "zxcvb", behavior: "allow" });
    assert.deepEqual(v.json, { ok: true });
    assert.equal((await plugin.ofType("permission_verdict")).behavior, "allow");
    const i = await postJson(`${ctx.base}/v1/device/instruction`, DEVICE, { session_id: "e2e-rest", text: "continue" });
    assert.deepEqual(i.json, { ok: true });
    assert.equal((await plugin.ofType("instruction")).text, "continue");
    plugin.close();
  });
});
