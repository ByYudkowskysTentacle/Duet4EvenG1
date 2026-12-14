// Drives the g1sim CLI as a child process against a real relay instance and a
// fake channel plugin.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

import { WebSocket } from "ws";

import { silentLogger } from "../../relay/src/log.ts";
import { createRelay, type Relay } from "../../relay/src/server.ts";

const COMPUTER = "computer-token-0123456789";
const DEVICE = "device-token-abcdefghijkl";
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], opts: { env?: Record<string, string>; stdin?: string; onStderr?: (s: string) => void } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH ?? "", G1_DEVICE_TOKEN: DEVICE, G1_RELAY_URL: base, ...opts.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      opts.onStderr?.(String(d));
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}

let relay: Relay;
let base: string;

async function hook(event: string, sid: string, cwd: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/v1/hooks`, {
    method: "POST",
    headers: { authorization: `Bearer ${COMPUTER}`, "content-type": "application/json" },
    body: JSON.stringify({ hook_event_name: event, session_id: sid, cwd, ...extra }),
  });
  assert.equal(res.status, 200);
}

/** Minimal fake channel plugin. */
async function fakePlugin(sessionId: string, cwd: string) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/v1/channel`, { headers: { authorization: `Bearer ${COMPUTER}` } });
  const inbox: any[] = [];
  const waiters: Array<(m: any) => void> = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    const w = waiters.shift();
    if (w) w(m);
    else inbox.push(m);
  });
  await new Promise((r) => ws.once("open", r));
  const next = (): Promise<any> => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiters.push(r)));
  ws.send(JSON.stringify({ type: "hello", protocol: 1, channel_id: `sim-test-${sessionId}`, cwd, session_id: sessionId }));
  const hello = await next();
  assert.equal(hello.session_id, sessionId);
  return { ws, next, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe("g1sim CLI against a live relay", () => {
  before(async () => {
    relay = createRelay({ computerToken: COMPUTER, deviceToken: DEVICE, log: silentLogger });
    const addr = await relay.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${addr.port}`;
    await hook("SessionStart", "sess-alpha-1", "/home/me/alpha");
    await hook("UserPromptSubmit", "sess-alpha-1", "/home/me/alpha");
    await hook("Stop", "sess-beta-2", "/home/me/beta", { last_assistant_message: "Beta finished the migration." });
  });
  after(async () => {
    await relay.close();
  });

  it("sessions --json lists sessions", async () => {
    const r = await run(["sessions", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const list = JSON.parse(r.stdout);
    assert.deepEqual(list.map((s: any) => s.name).sort(), ["alpha", "beta"]);
  });

  it("sessions renders a 5-line glasses page", async () => {
    const r = await run(["sessions", "--cols", "30"]);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split("\n");
    assert.equal(lines[0], "+" + "-".repeat(30) + "+");
    assert.equal(lines.filter((l) => l.startsWith("|")).length, 5);
    assert.ok(lines.some((l) => /alpha\s+working/.test(l)));
    assert.ok(lines.some((l) => /beta\s+done/.test(l)));
    assert.match(r.stdout, /board page 1\/1/);
  });

  it("show <name> renders the last message", async () => {
    const r = await run(["show", "beta"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Beta finished the migration\./);
  });

  it("alerts --json returns recent alerts over REST", async () => {
    const r = await run(["alerts", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const alerts = JSON.parse(r.stdout);
    assert.ok(alerts.some((a: any) => a.kind === "finished" && a.title === "beta"));
  });

  it("instruct reaches the plugin; verdict follows the request-id rules", async () => {
    const plugin = await fakePlugin("sess-alpha-1", "/home/me/alpha");
    const got = plugin.next();
    const r = await run(["instruct", "alpha", "please", "run", "the", "tests"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /sent to alpha/);
    const instr = await got;
    assert.equal(instr.type, "instruction");
    assert.equal(instr.text, "please run the tests");

    const viaStdin = plugin.next();
    const s = await run(["instruct", "sess-alpha", "-"], { stdin: "from stdin\n" });
    assert.equal(s.code, 0, s.stderr);
    assert.equal((await viaStdin).text, "from stdin");

    plugin.send({ type: "permission_request", request: { request_id: "mnbvc", tool_name: "Bash", description: "Deploy", input_preview: "make deploy" } });
    await new Promise((res) => setTimeout(res, 100));

    const wrong = await run(["verdict", "alpha", "aaaaa", "allow", "--json"]);
    assert.equal(wrong.code, 1);
    assert.deepEqual(JSON.parse(wrong.stdout), { ok: false, error: "stale_request" });

    const verdictMsg = plugin.next();
    const ok = await run(["verdict", "alpha", "mnbvc", "deny"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(await verdictMsg, { type: "permission_verdict", request_id: "mnbvc", behavior: "deny" });

    const again = await run(["verdict", "alpha", "mnbvc", "allow"]);
    assert.equal(again.code, 1);
    assert.match(again.stdout, /stale_request/);
    plugin.ws.close();
  });

  it("instruct to a session without a channel fails with not_controllable", async () => {
    const r = await run(["instruct", "beta", "hello", "--json"]);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.stdout), { ok: false, error: "not_controllable" });
  });

  it("watch --json --count 1 prints the next alert as a JSON line", async () => {
    let ready: () => void;
    const isReady = new Promise<void>((r) => (ready = r));
    const p = run(["watch", "--json", "--count", "1", "--timeout", "10"], {
      onStderr: (s) => s.includes("watching") && ready(),
    });
    await isReady;
    await hook("Notification", "sess-gamma-3", "/home/me/gamma", { notification_type: "idle_prompt", message: "Claude is waiting for your input" });
    const r = await p;
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 1);
    const msg = JSON.parse(lines[0]!);
    assert.equal(msg.type, "alert");
    assert.equal(msg.alert.kind, "needs_input");
    assert.equal(msg.alert.title, "gamma");
  });

  it("watch --timeout exits 1 when --count is not reached", async () => {
    const r = await run(["watch", "--json", "--count", "1", "--timeout", "1"]);
    assert.equal(r.code, 1);
  });

  it("usage and auth errors exit 2 without printing the token", async () => {
    const bad = await run(["sessions"], { env: { G1_DEVICE_TOKEN: COMPUTER } });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /unauthorized/);
    assert.ok(!bad.stderr.includes(COMPUTER));
    assert.equal((await run(["show", "nope"])).code, 2);
    assert.equal((await run(["verdict", "alpha", "abcde", "maybe"])).code, 2);
    assert.equal((await run(["frobnicate"])).code, 2);
    assert.equal((await run(["sessions"], { env: { G1_DEVICE_TOKEN: "" } })).code, 2);
    assert.equal((await run(["--help"])).code, 0);
  });

  it("ui refuses to start without a terminal", async () => {
    const r = await run(["ui"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /needs a terminal/);
  });
});
