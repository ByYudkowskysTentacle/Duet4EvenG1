// Static checks of the plugin's files, the hooks generator, and (where the
// `claude` CLI is installed) `claude plugin validate`. An opt-in test drives the
// real CLI against a mock model API to check the hooks fire and never block.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { detectChannelActive, loadConfig, toChannelUrl } from "../src/config.ts";
import { PLUGIN_ROOT, TOKEN } from "./helpers.ts";

const REQUIRED_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Notification",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SessionEnd",
];
const CONFIGURE = join(PLUGIN_ROOT, "scripts", "configure-hooks.mjs");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "g1-plugin-test-"));
}

function generateHooks(url: string, out: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CONFIGURE, "--url", url, "--out", out], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A copy of the plugin (without node_modules) with hooks generated for `relayUrl`. */
function configuredCopy(relayUrl: string): string {
  const dir = join(tempDir(), "g1");
  cpSync(PLUGIN_ROOT, dir, {
    recursive: true,
    filter: (src) => !src.includes("node_modules") && !src.endsWith(join("hooks", "hooks.json")),
  });
  const r = generateHooks(relayUrl, join(dir, "hooks", "hooks.json"));
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

function hasClaude(): boolean {
  return spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0;
}

describe("channel config", () => {
  it("derives the channel WebSocket URL from G1_RELAY_URL", () => {
    assert.equal(toChannelUrl("https://relay.example.com"), "wss://relay.example.com/v1/channel");
    assert.equal(toChannelUrl("https://relay.example.com/"), "wss://relay.example.com/v1/channel");
    assert.equal(toChannelUrl("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/v1/channel");
    assert.equal(toChannelUrl("https://h.example/base/"), "wss://h.example/base/v1/channel");
    assert.equal(toChannelUrl("wss://h.example"), "wss://h.example/v1/channel");
    assert.throws(() => toChannelUrl("ftp://h.example"));
  });

  it("reports missing settings instead of throwing", () => {
    const c = loadConfig({}, null);
    assert.equal(c.channelUrl, null);
    assert.equal(c.problems.length, 2);
    const ok = loadConfig({ G1_RELAY_URL: "https://r.example", G1_COMPUTER_TOKEN: "t0ken" }, null);
    assert.deepEqual(ok.problems, []);
    assert.equal(ok.sessionId, undefined);
    assert.equal(ok.reconnectMaxMs, 30_000);
  });
});

describe("channel opt-in", () => {
  it("is on only when the session was started with the g1 channel", () => {
    const on = (args: string | null, env: Record<string, string> = {}) => detectChannelActive(env, args).active;
    assert.equal(on("claude --dangerously-load-development-channels plugin:g1@g1-local"), true);
    assert.equal(on("/usr/local/bin/claude --dangerously-load-development-channels=plugin:g1@g1-local --debug"), true);
    assert.equal(on("claude --channels plugin:telegram@claude-plugins-official plugin:g1@g1-local"), true);
    assert.equal(on("claude --dangerously-load-development-channels server:g1"), true);
    assert.equal(on("claude"), false);
    assert.equal(on("claude --plugin-dir ./g1"), false);
    assert.equal(on("claude --dangerously-load-development-channels plugin:g10@x"), false);
    assert.equal(on("claude --dangerously-load-development-channels server:webhook"), false);
    assert.equal(on(null), true, "unknown parent: fail open");
    assert.equal(on("claude", { G1_CHANNEL: "1" }), true);
    assert.equal(on("claude --dangerously-load-development-channels plugin:g1@x", { G1_CHANNEL: "0" }), false);
  });
});

describe("hooks", () => {
  it("generates hooks.json with the relay URL written in literally", () => {
    const out = join(tempDir(), "hooks.json");
    const r = generateHooks("https://relay.example.com/", out);
    assert.equal(r.status, 0, r.stderr);
    const text = readFileSync(out, "utf8");
    assert.ok(!text.includes("__G1_RELAY_URL__"));
    assert.ok(!text.includes("${G1_RELAY_URL"), "Claude Code does not interpolate env vars into a hook url");
    const check = spawnSync(process.execPath, [CONFIGURE, "--check", "--out", out], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
  });

  it("follows the documented hook schema and stays a pure observer", () => {
    const out = join(tempDir(), "hooks.json");
    assert.equal(generateHooks("https://relay.example.com", out).status, 0);
    const doc = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(Object.keys(doc.hooks).sort(), [...REQUIRED_EVENTS].sort());
    for (const event of REQUIRED_EVENTS) {
      const groups = doc.hooks[event];
      assert.equal(groups.length, 1, event);
      assert.equal(groups[0].matcher, undefined, `${event}: no matcher, fires for everything`);
      assert.equal(groups[0].hooks.length, 1);
      const h = groups[0].hooks[0];
      if (event === "SessionStart") {
        // SessionStart runs only command and mcp_tool hooks, so it gets an async command hook.
        assert.deepEqual(h, {
          type: "command",
          command: "node",
          args: ["${CLAUDE_PLUGIN_ROOT}/scripts/post-hook.mjs", "https://relay.example.com/v1/hooks"],
          async: true,
          timeout: 5,
        });
        continue;
      }
      assert.deepEqual(
        Object.keys(h).sort(),
        ["allowedEnvVars", "headers", "timeout", "type", "url"],
        `${event}: only documented fields, and no onFailure/if`,
      );
      assert.equal(h.type, "http");
      assert.equal(h.url, "https://relay.example.com/v1/hooks");
      assert.doesNotThrow(() => new URL(h.url));
      assert.deepEqual(h.headers, { Authorization: "Bearer ${G1_COMPUTER_TOKEN}" });
      assert.deepEqual(h.allowedEnvVars, ["G1_COMPUTER_TOKEN"]);
      assert.ok(Number.isInteger(h.timeout) && h.timeout >= 1 && h.timeout <= 3, `${event} timeout ${h.timeout}`);
    }
    // SessionEnd hooks share a 1.5 s budget that a longer timeout would raise.
    assert.ok(doc.hooks.SessionEnd[0].hooks[0].timeout <= 1.5);
  });

  it("post-hook.mjs forwards the payload with the token, and exits 0 silently when the relay is down", async () => {
    const mock = await mockRelayAndApi();
    try {
      const script = join(PLUGIN_ROOT, "scripts", "post-hook.mjs");
      const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", cwd: "/x", source: "startup" });
      // Asynchronous spawn: the mock relay runs in this process and must keep answering.
      const run = (url: string) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, [script, url], {
            env: { PATH: process.env.PATH, G1_COMPUTER_TOKEN: TOKEN },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.stderr.on("data", (d) => (stderr += d));
          child.on("exit", (status) => resolve({ status, stdout, stderr }));
          child.stdin.end(payload);
        });
      const ok = await run(`${mock.url}/v1/hooks`);
      assert.equal(ok.status, 0);
      assert.equal(ok.stdout, "");
      assert.equal(mock.seen.length, 1);
      assert.equal(mock.seen[0].auth, `Bearer ${TOKEN}`);
      assert.equal(mock.seen[0].path, "/v1/hooks");
      assert.deepEqual(mock.seen[0].body, JSON.parse(payload));

      const down = await run("http://127.0.0.1:9/v1/hooks");
      assert.equal(down.status, 0);
      assert.equal(down.stdout, "");
      assert.match(down.stderr, /unreachable/);
      assert.ok(!down.stderr.includes(TOKEN));
    } finally {
      await mock.close();
    }
  });

  it("rejects unusable relay URLs", () => {
    const out = join(tempDir(), "hooks.json");
    for (const bad of ["", "not a url", "ftp://relay.example.com", "https://u:p@relay.example.com", "https://r.example/?a=1"]) {
      const r = generateHooks(bad, out);
      assert.notEqual(r.status, 0, `should reject ${JSON.stringify(bad)}`);
    }
    const plain = generateHooks("http://relay.example.com", out);
    assert.equal(plain.status, 0);
    assert.match(plain.stderr, /plain http/);
  });
});

describe("plugin layout", () => {
  it("has a manifest named g1 and a local marketplace that lists it", () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "g1");
    const market = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
    assert.deepEqual(market.plugins.map((p: any) => [p.name, p.source]), [["g1", "./"]]);
  });

  it("starts the bundled channel server with node and passes only the relay settings", () => {
    const mcp = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".mcp.json"), "utf8"));
    const g1 = mcp.mcpServers.g1;
    assert.equal(g1.command, "node");
    assert.deepEqual(g1.args, ["${CLAUDE_PLUGIN_ROOT}/dist/channel.cjs"]);
    assert.deepEqual(Object.keys(g1.env).sort(), ["G1_COMPUTER_TOKEN", "G1_RELAY_URL"]);
    assert.ok(existsSync(join(PLUGIN_ROOT, "dist", "channel.cjs")));
  });

  it("ships a dist/channel.cjs built from the current source", () => {
    const out = join(tempDir(), "channel.cjs");
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
    const cmd = pkg.scripts.build.replace("--outfile=dist/channel.cjs", `--outfile=${out}`);
    execFileSync("sh", ["-c", `npx ${cmd}`], { cwd: PLUGIN_ROOT, stdio: "pipe" });
    assert.ok(
      readFileSync(out).equals(readFileSync(join(PLUGIN_ROOT, "dist", "channel.cjs"))),
      "dist/channel.cjs is stale: run npm run build",
    );
  });
});

describe("claude plugin validate", () => {
  it("passes for the configured plugin, with every hook accepted", (t) => {
    if (!hasClaude()) return t.skip("claude CLI not on PATH");
    const dir = configuredCopy("https://relay.example.com");
    try {
      const r = spawnSync("claude", ["plugin", "validate", join(dir, ".claude-plugin", "plugin.json")], {
        encoding: "utf8",
        timeout: 60_000,
      });
      const text = r.stdout + r.stderr;
      assert.equal(r.status, 0, text);
      assert.match(text, /Validation passed/);
      assert.doesNotMatch(text, /Invalid http hook|entry ignored/);
      for (const e of REQUIRED_EVENTS.filter((e) => e !== "SessionStart")) {
        assert.match(text, new RegExp(`hooks: ${e} http https://relay\\.example\\.com/v1/hooks`));
      }
      assert.match(text, /hooks: SessionStart command/);
      assert.match(text, /mcpServers: g1 stdio node/);

      const m = spawnSync("claude", ["plugin", "validate", dir], { encoding: "utf8", timeout: 60_000 });
      assert.equal(m.status, 0, m.stdout + m.stderr);
      assert.match(m.stdout + m.stderr, /Validation passed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ opt-in CLI run

interface Seen {
  path: string;
  auth?: string;
  body: any;
}

const MOCK_REPLY = "Mock model reply.";

/** Minimal Messages API answer: one text block, streamed (SSE) or as JSON. */
function answerMessages(body: string, res: http.ServerResponse): void {
  const req = JSON.parse(body || "{}");
  const message = {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: req.model ?? "mock",
    content: [] as unknown[],
    stop_reason: null as string | null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!req.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...message, content: [{ type: "text", text: MOCK_REPLY }], stop_reason: "end_turn" }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: MOCK_REPLY } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
  ev("message_stop", {});
  res.end();
}

/** One server playing both the relay's /v1/hooks and a model API (answering, or always failing with 400). */
async function mockRelayAndApi(
  apiMode: "ok" | "fail" = "fail",
): Promise<{ url: string; seen: Seen[]; apiCalls: () => number; upgrades: () => number; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  let api = 0;
  let upgrades = 0;
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      if (req.url?.startsWith("/v1/messages")) {
        api++;
        if (apiMode === "fail") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "mock" } }));
        } else {
          answerMessages(b, res);
        }
        return;
      }
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
      res.writeHead(200); // empty body, as docs/PROTOCOL.md requires
      res.end();
    });
  });
  server.on("upgrade", (_req, socket) => {
    upgrades++; // a channel WebSocket attempt
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    apiCalls: () => api,
    upgrades: () => upgrades,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function runClaude(pluginDir: string, apiUrl: string): Promise<{ code: number | null; ms: number; out: string }> {
  const home = tempDir();
  const work = join(home, "work");
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: "dumb",
    ANTHROPIC_API_KEY: "sk-ant-test-dummy",
    ANTHROPIC_BASE_URL: apiUrl,
    G1_RELAY_URL: apiUrl,
    G1_COMPUTER_TOKEN: TOKEN,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn("claude", ["-p", "hello from the test", "--plugin-dir", pluginDir], { cwd: work, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const kill = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("exit", (code) => {
      clearTimeout(kill);
      rmSync(home, { recursive: true, force: true });
      resolve({ code, ms: Date.now() - start, out });
    });
  });
}

describe("hooks in a real claude -p run (set G1_TEST_CLAUDE_CLI=1)", () => {
  it("POSTs hook events with the bearer token, and a dead relay changes nothing", async (t) => {
    if (process.env.G1_TEST_CLAUDE_CLI !== "1") return t.skip("opt-in: G1_TEST_CLAUDE_CLI=1");
    if (!hasClaude()) return t.skip("claude CLI not on PATH");

    const mock = await mockRelayAndApi();
    const live = configuredCopy(mock.url);
    try {
      const up = await runClaude(live, mock.url);
      const events = mock.seen.map((s) => s.body?.hook_event_name);
      for (const e of ["SessionStart", "UserPromptSubmit", "StopFailure", "SessionEnd"]) {
        assert.ok(events.includes(e), `${e} not received; got ${events.join(",")}\n${up.out}`);
      }
      for (const s of mock.seen) {
        assert.equal(s.path, "/v1/hooks");
        assert.equal(s.auth, `Bearer ${TOKEN}`);
        assert.equal(typeof s.body.session_id, "string");
        assert.equal(typeof s.body.cwd, "string");
      }
      const apiWithRelay = mock.apiCalls();

      // Same run with the relay unreachable: same exit code, same model traffic.
      const dead = configuredCopy("http://127.0.0.1:9"); // discard port: connection refused
      try {
        const before = mock.apiCalls();
        const down = await runClaude(dead, mock.url);
        assert.equal(down.code, up.code, down.out);
        assert.equal(mock.apiCalls() - before, apiWithRelay, "relay outage must not change the session");
        assert.ok(down.ms < up.ms + 10_000, `run took ${down.ms} ms vs ${up.ms} ms`);
      } finally {
        rmSync(dead, { recursive: true, force: true });
      }
    } finally {
      rmSync(live, { recursive: true, force: true });
      await mock.close();
    }
  });

  it("sends Stop with Claude's last message when a turn completes", async (t) => {
    if (process.env.G1_TEST_CLAUDE_CLI !== "1") return t.skip("opt-in: G1_TEST_CLAUDE_CLI=1");
    if (!hasClaude()) return t.skip("claude CLI not on PATH");
    const mock = await mockRelayAndApi("ok");
    const dir = configuredCopy(mock.url);
    try {
      const run = await runClaude(dir, mock.url);
      assert.equal(run.code, 0, run.out);
      assert.match(run.out, /Mock model reply/);
      const stop = mock.seen.find((s) => s.body?.hook_event_name === "Stop");
      assert.ok(stop, `no Stop event; got ${mock.seen.map((s) => s.body?.hook_event_name).join(",")}`);
      assert.equal(stop.body.last_assistant_message, MOCK_REPLY);
      assert.equal(stop.auth, `Bearer ${TOKEN}`);
      // -p without the channel flag: the channel server must not attach to the relay.
      assert.equal(mock.upgrades(), 0, "channel server connected in a session without the channel flag");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await mock.close();
    }
  });
});
