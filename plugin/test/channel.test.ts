// End-to-end tests of the channel server: spawned as a subprocess, driven over
// stdio with the MCP SDK client, connected to a mock relay WebSocket server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";
import { ChannelHarness, MockRelay, TOKEN, baseEnv, listeningSockets, serverCommand, sleep, waitFor } from "./helpers.ts";

const SESSION = "0d9d4c1e-2f6a-4c55-9a51-5c0f7b0f0f11";
const PROJECT = "/tmp/g1-test-project";

function envFor(relay: MockRelay | string, extra: Record<string, string | undefined> = {}) {
  return {
    G1_RELAY_URL: typeof relay === "string" ? relay : relay.url,
    G1_COMPUTER_TOKEN: TOKEN,
    CLAUDE_CODE_SESSION_ID: SESSION,
    CLAUDE_PROJECT_DIR: PROJECT,
    G1_RECONNECT_MIN_MS: "50",
    G1_RECONNECT_MAX_MS: "400",
    G1_HEARTBEAT_MS: "0",
    G1_CHANNEL: "1", // the test runner is the parent, not a claude started with the channel flag
    ...extra,
  };
}

let harnesses: ChannelHarness[] = [];
let relays: MockRelay[] = [];

async function startRelay(opts?: { port?: number; autoPong?: boolean }) {
  const r = await MockRelay.start(opts);
  relays.push(r);
  return r;
}
async function startChannel(env: Record<string, string | undefined>) {
  const h = await ChannelHarness.start(env);
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  for (const h of harnesses) {
    h.assertStdoutClean();
    assert.ok(!h.stderr.includes(TOKEN), "token must never be logged");
    await h.stop();
  }
  for (const r of relays) await r.close();
  harnesses = [];
  relays = [];
});

describe("MCP surface", () => {
  it("declares channel and permission capabilities, the reply tool, and glasses instructions", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const caps = h.client.getServerCapabilities();
    assert.deepEqual(caps?.experimental?.["claude/channel"], {});
    assert.deepEqual(caps?.experimental?.["claude/channel/permission"], {});
    assert.ok(caps?.tools, "tools capability");
    const instructions = h.client.getInstructions() ?? "";
    assert.match(instructions, /glasses/i);
    assert.match(instructions, /five/i);
    assert.match(instructions, /plain text/i);
    assert.match(instructions, /reply tool/i);

    const { tools } = await h.client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "reply");
    assert.deepEqual(tools[0].inputSchema.required, ["text"]);
  });

  it("does not negotiate MCP revision 2026-07-28, which cannot carry channel messages", async () => {
    const { cmd, args } = serverCommand();
    const child = spawn(cmd, args, { env: baseEnv({}), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }) + "\n",
    );
    await waitFor(() => out.includes("\n"), "initialize result");
    child.stdin.end();
    const res = JSON.parse(out.split("\n")[0]);
    assert.notEqual(res.result.protocolVersion, "2026-07-28");
    assert.match(res.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
    await waitFor(() => child.exitCode !== null, "exit after stdin closes");
  });
});

describe("relay connection", () => {
  it("connects out to /v1/channel with the bearer token and sends hello", async () => {
    const relay = await startRelay();
    await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    assert.equal(conn.path, "/v1/channel");
    assert.equal(conn.auth, `Bearer ${TOKEN}`);
    const hello = conn.frames[0];
    assert.equal(hello.type, "hello");
    assert.equal(hello.protocol, 1);
    assert.match(hello.channel_id, /^[0-9a-f-]{36}$/);
    assert.equal(hello.cwd, PROJECT);
    assert.equal(hello.session_id, SESSION);
  });

  it("omits session_id when Claude Code gives none, and keeps a relay path prefix", async () => {
    const relay = await startRelay();
    await startChannel(envFor(`${relay.url}/prefix/`, { CLAUDE_CODE_SESSION_ID: undefined }));
    const conn = await relay.connection(1);
    assert.equal(conn.path, "/prefix/v1/channel");
    assert.ok(!("session_id" in conn.frames[0]));
  });

  it("opens no listening port", async (t) => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    await relay.connection(1);
    const sockets = listeningSockets(h.child.pid!);
    if (sockets === null) return t.skip("needs Linux /proc");
    assert.deepEqual(sockets, []);
  });
});

describe("relay -> Claude", () => {
  it("turns an instruction into a channel notification, then acks it", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    relay.send(conn, { type: "hello_ok", session_id: SESSION });
    relay.send(conn, { type: "instruction", message_id: "m-1", text: "run the tests and tell me" });

    const ack = await waitFor(() => conn.frames.find((f) => f.type === "ack"), "ack");
    assert.deepEqual(ack, { type: "ack", message_id: "m-1" });
    assert.equal(h.channelEvents.length, 1);
    assert.equal(h.channelEvents[0].content, "run the tests and tell me");
    assert.equal(h.channelEvents[0].meta?.message_id, "m-1");
    for (const k of Object.keys(h.channelEvents[0].meta ?? {})) assert.match(k, /^[A-Za-z0-9_]+$/);
  });

  it("re-acks a repeated message_id without delivering it twice", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    relay.send(conn, { type: "instruction", message_id: "m-dup", text: "once" });
    relay.send(conn, { type: "instruction", message_id: "m-dup", text: "once" });
    await waitFor(() => conn.frames.filter((f) => f.type === "ack").length === 2, "two acks");
    assert.equal(h.channelEvents.length, 1);
  });

  it("turns a permission_verdict into a permission notification", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    relay.send(conn, { type: "permission_verdict", request_id: "abcde", behavior: "allow" });
    relay.send(conn, { type: "permission_verdict", request_id: "QWXYZ", behavior: "deny" });
    await waitFor(() => h.verdicts.length === 2, "two verdicts");
    assert.deepEqual(h.verdicts, [
      { request_id: "abcde", behavior: "allow" },
      { request_id: "qwxyz", behavior: "deny" },
    ]);
  });

  it("ignores malformed and invalid frames and keeps working", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    relay.send(conn, "not json");
    relay.send(conn, { type: "mystery" });
    relay.send(conn, { type: "instruction", text: "no id" });
    relay.send(conn, { type: "permission_verdict", request_id: "abcdl", behavior: "allow" }); // 'l' is not in the id alphabet
    relay.send(conn, { type: "permission_verdict", request_id: "abcde", behavior: "maybe" });
    relay.send(conn, { type: "error", message: "something the relay disliked" });
    relay.send(conn, { type: "instruction", message_id: "m-ok", text: "still alive?" });
    await waitFor(() => h.channelEvents.length === 1, "valid instruction after junk");
    assert.equal(h.verdicts.length, 0);
    assert.match(h.stderr, /something the relay disliked/);
    assert.equal(h.exited, null);
  });
});

describe("Claude -> relay", () => {
  it("sends the reply tool's text as a reply frame", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    const res: any = await h.reply("Done. 14 tests pass, 2 fail in auth.");
    assert.ok(!res.isError);
    assert.match(res.content[0].text, /sent/);
    const frame = await waitFor(() => conn.frames.find((f) => f.type === "reply"), "reply frame");
    assert.deepEqual(frame, { type: "reply", text: "Done. 14 tests pass, 2 fail in auth." });
  });

  it("rejects an empty reply and an unknown tool", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    await relay.connection(1);
    const empty: any = await h.reply("   ");
    assert.equal(empty.isError, true);
    const unknown: any = await h.client.callTool({ name: "nope", arguments: {} });
    assert.equal(unknown.isError, true);
  });

  it("forwards permission_request notifications to the relay", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    const request = {
      request_id: "fghij",
      tool_name: "Bash",
      description: "Publish the package",
      input_preview: '{"command": "npm publish"}',
    };
    await h.permissionRequest(request);
    const frame = await waitFor(() => conn.frames.find((f) => f.type === "permission_request"), "permission_request");
    assert.deepEqual(frame, { type: "permission_request", request });
  });
});

describe("reconnect", () => {
  it("reconnects after the relay drops, says hello again with the same channel_id, and flushes queued frames", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const first = await relay.connection(1);
    first.ws.terminate();
    await waitFor(() => first.closed, "first connection closed");

    // While disconnected (or reconnecting), Claude replies: the frame must survive.
    const res: any = await h.reply("queued while offline");
    assert.ok(!res.isError);

    const second = await relay.connection(2);
    assert.equal(second.frames[0].type, "hello", "hello comes first");
    assert.equal(second.frames[0].channel_id, first.frames[0].channel_id);
    await waitFor(() => relay.allFrames().some((f) => f.type === "reply" && f.text === "queued while offline"), "reply delivered");

    // And traffic works on the new connection.
    relay.send(second, { type: "instruction", message_id: "m-after", text: "after reconnect" });
    await waitFor(() => second.frames.some((f) => f.type === "ack" && f.message_id === "m-after"), "ack on new connection");
  });

  it("keeps serving MCP while the relay is down and connects once it comes up", async () => {
    const probe = await MockRelay.start();
    const port = probe.port;
    await probe.close(); // free port: nothing listens there now

    const h = await startChannel(envFor(`http://127.0.0.1:${port}`));
    const { tools } = await h.client.listTools();
    assert.equal(tools[0].name, "reply");
    const res: any = await h.reply("relay is down");
    assert.match(res.content[0].text, /queued/);
    await sleep(300);

    const relay = await startRelay({ port });
    const conn = await relay.connection(1);
    await waitFor(() => conn.frames.some((f) => f.type === "reply" && f.text === "relay is down"), "queued reply flushed");
  });

  it("retries a rejected upgrade (401) with backoff capped at G1_RECONNECT_MAX_MS", async () => {
    const relay = await startRelay();
    relay.rejectWith = 401;
    const h = await startChannel(envFor(relay, { G1_RECONNECT_MIN_MS: "20", G1_RECONNECT_MAX_MS: "150" }));
    await waitFor(() => relay.attempts.length >= 8, "8 attempts", 6000);
    const gaps = relay.attempts.slice(1).map((a, i) => a.at - relay.attempts[i].at);
    // Exponential growth from ~20 ms, never beyond the 150 ms cap (plus scheduling slack).
    assert.ok(Math.max(...gaps) <= 150 + 60, `gaps ${gaps.join(",")}`);
    assert.ok(gaps[gaps.length - 1] >= 100, `backoff grew: ${gaps.join(",")}`);
    assert.match(h.stderr, /HTTP 401/);
    assert.equal(h.stderr.match(/HTTP 401/g)?.length, 1, "repeated failure logged once");

    relay.rejectWith = null;
    const conn = await relay.connection(1);
    assert.equal(conn.auth, `Bearer ${TOKEN}`);
  });

  it("drops a connection whose relay stops answering pings, then reconnects", async () => {
    const relay = await startRelay({ autoPong: false });
    await startChannel(envFor(relay, { G1_HEARTBEAT_MS: "100" }));
    const first = await relay.connection(1);
    await waitFor(() => first.closed, "silent connection dropped", 3000);
    await relay.connection(2);
  });
});

describe("relay behaviours beyond docs/PROTOCOL.md (relay/README.md)", () => {
  it("treats repeated hello_ok, with and without session_id, as status updates", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    relay.send(conn, { type: "hello_ok" });
    relay.send(conn, { type: "hello_ok", session_id: SESSION });
    relay.send(conn, { type: "hello_ok" });
    relay.send(conn, { type: "hello_ok", session_id: "after-clear" });
    relay.send(conn, { type: "instruction", message_id: "m-x", text: "works" });
    await waitFor(() => h.channelEvents.length === 1, "instruction after hello_oks");
    assert.match(h.stderr, /holds channel, not yet bound/);
    assert.match(h.stderr, /bound channel to session after-clear/);
    assert.doesNotMatch(h.stderr, / error /);
    assert.equal(relay.conns.length, 1, "no reconnect");
  });

  it("backs off on deliberate close codes such as 4009 and reports each kind once", async () => {
    const relay = await startRelay();
    relay.onHello = (conn) => conn.ws.close(4009, "session already has a channel");
    const h = await startChannel(envFor(relay, { G1_RECONNECT_MIN_MS: "20", G1_RECONNECT_MAX_MS: "200" }));
    await waitFor(() => relay.conns.length >= 6, "6 attempts", 6000);
    const gaps = relay.attempts.slice(1).map((a, i) => a.at - relay.attempts[i].at);
    assert.ok(gaps[gaps.length - 1] >= 100, `backoff grew: ${gaps.join(",")}`);
    assert.equal(h.stderr.match(/4009/g)?.length, 1);
    // Every reconnect keeps the same channel_id, so the relay can keep the binding.
    const ids = new Set(relay.conns.map((c) => c.frames[0]?.channel_id));
    assert.equal(ids.size, 1);
  });

  it("keeps frames under the relay's size limits", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    const res: any = await h.reply("x".repeat(10_000));
    assert.match(res.content[0].text, /cut to 4000/);
    const reply = await waitFor(() => conn.frames.find((f) => f.type === "reply"), "reply");
    assert.equal(reply.text.length, 4000);
    await h.permissionRequest({ request_id: "vwxyz", tool_name: "Write", description: "d".repeat(9000), input_preview: "p".repeat(20_000) });
    const pr = await waitFor(() => conn.frames.find((f) => f.type === "permission_request"), "permission_request");
    assert.equal(pr.request.input_preview.length, 8000);
    assert.equal(pr.request.description.length, 8000);
    assert.equal(conn.closed, false);
  });
});

describe("channel opt-in detection", () => {
  // Spawn the server under a bash parent whose command line does or does not carry
  // the development-channels flag, as Claude Code's own command line would.
  async function underParent(parentArgs: string[], relay: MockRelay) {
    const { cmd, args } = serverCommand();
    const quoted = [cmd, ...args].map((a) => `'${a}'`).join(" ");
    const env = baseEnv({ ...envFor(relay), G1_CHANNEL: undefined });
    const child = spawn("bash", ["-c", `${quoted}; true`, ...parentArgs], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }) + "\n",
    );
    return { child, stderr: () => stderr };
  }

  it("connects when the parent was started with --dangerously-load-development-channels plugin:g1@...", async () => {
    const relay = await startRelay();
    const p = await underParent(["claude", "--dangerously-load-development-channels", "plugin:g1@g1-local"], relay);
    try {
      await relay.connection(1);
    } finally {
      p.child.stdin.end();
    }
  });

  it("stays off the relay in a session started without the channel flag", async () => {
    const relay = await startRelay();
    const p = await underParent(["claude", "--plugin-dir", "/x"], relay);
    try {
      await waitFor(() => /not connecting to the relay/.test(p.stderr()), "opt-out log line");
      await sleep(300);
      assert.equal(relay.attempts.length, 0);
    } finally {
      p.child.stdin.end();
    }
  });
});

describe("configuration and lifecycle", () => {
  it("runs without relay settings, and the reply tool explains what is missing", async () => {
    const h = await startChannel({ CLAUDE_PROJECT_DIR: PROJECT, G1_CHANNEL: "1" });
    const res: any = await h.reply("hello");
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /G1_RELAY_URL/);
    assert.match(res.content[0].text, /G1_COMPUTER_TOKEN/);
    assert.match(h.stderr, /relay connection disabled/);
  });

  it("exits when Claude Code closes stdin", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay));
    const conn = await relay.connection(1);
    h.child.stdin!.end();
    await waitFor(() => h.exited, "process exit", 3000);
    assert.equal(h.exited?.code, 0);
    await waitFor(() => conn.closed, "relay socket closed", 3000);
  });

  it("writes only MCP frames to stdout across a busy session", async () => {
    const relay = await startRelay();
    const h = await startChannel(envFor(relay, { G1_DEBUG: "1" }));
    const conn = await relay.connection(1);
    for (let i = 0; i < 5; i++) relay.send(conn, { type: "instruction", message_id: `b-${i}`, text: `line ${i}` });
    relay.send(conn, "garbage");
    await h.reply("ok");
    await h.permissionRequest({ request_id: "mnopq", tool_name: "Write", description: "d", input_preview: "{}" });
    relay.send(conn, { type: "permission_verdict", request_id: "mnopq", behavior: "deny" });
    conn.ws.terminate();
    await relay.connection(2);
    await waitFor(() => h.channelEvents.length === 5 && h.verdicts.length === 1, "all events");
    assert.ok(h.stdoutLines.length >= 7);
    h.assertStdoutClean();
    assert.ok(h.stderr.length > 0, "logs go to stderr");
  });
});
