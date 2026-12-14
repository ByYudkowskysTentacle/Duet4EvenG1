// Integration test: the channel server against the real relay in ../relay
// (started as a subprocess), with a device WebSocket playing the phone.
// Skipped when ../relay or its node_modules are missing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { ChannelHarness, PLUGIN_ROOT, TOKEN, waitFor } from "./helpers.ts";

const RELAY_DIR = join(PLUGIN_ROOT, "..", "relay");
const DEVICE_TOKEN = "test-device-token-91ab7e3d";
const SESSION = "7c1e9a52-0b8d-4f43-9d0e-3a6c2b1f4e77";
const PROJECT = "/tmp/g1-integration-project";
const available = existsSync(join(RELAY_DIR, "src", "main.ts")) && existsSync(join(RELAY_DIR, "node_modules", "ws"));

describe("channel server against the real relay", { skip: available ? false : "../relay not installed" }, () => {
  let relay: ChildProcess;
  let base = "";
  let relayOut = "";

  before(async () => {
    relay = spawn(process.execPath, [join(RELAY_DIR, "src", "main.ts")], {
      cwd: RELAY_DIR,
      env: { PATH: process.env.PATH, PORT: "0", HOST: "127.0.0.1", G1_COMPUTER_TOKEN: TOKEN, G1_DEVICE_TOKEN: DEVICE_TOKEN },
      stdio: ["ignore", "pipe", "pipe"],
    });
    relay.stdout!.on("data", (d) => (relayOut += d));
    relay.stderr!.on("data", (d) => (relayOut += d));
    const m = await waitFor(() => /listening on (http:\/\/[\d.]+:\d+)/.exec(relayOut), "relay to listen", 10_000);
    base = m[1];
  });

  after(() => {
    relay?.kill("SIGTERM");
  });

  async function postHook(body: Record<string, unknown>) {
    const res = await fetch(`${base}/v1/hooks`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "", "relay answers hooks with an empty body");
  }

  it("delivers instructions, replies, permission requests and verdicts end to end", async () => {
    await postHook({ hook_event_name: "SessionStart", session_id: SESSION, cwd: PROJECT, source: "startup" });

    const device = new WebSocket(`${base.replace("http", "ws")}/v1/device`, {
      headers: { authorization: `Bearer ${DEVICE_TOKEN}` },
    });
    const fromRelay: any[] = [];
    device.on("message", (d) => fromRelay.push(JSON.parse(d.toString())));
    await new Promise((r, j) => (device.once("open", r), device.once("error", j)));

    const h = await ChannelHarness.start({
      G1_RELAY_URL: base,
      G1_COMPUTER_TOKEN: TOKEN,
      CLAUDE_CODE_SESSION_ID: SESSION,
      CLAUDE_PROJECT_DIR: PROJECT,
      G1_RECONNECT_MIN_MS: "50",
      G1_RECONNECT_MAX_MS: "500",
      G1_CHANNEL: "1",
    });
    try {
      // Bound: the session becomes controllable.
      await waitFor(
        () => fromRelay.find((f) => f.type === "session" && f.session.session_id === SESSION && f.session.controllable),
        "session controllable",
      );
      await waitFor(() => /bound channel to session/.test(h.stderr), "hello_ok with session_id");

      // Device instruction -> channel event -> ack -> result ok.
      device.send(JSON.stringify({ type: "instruction", ref: "r1", session_id: SESSION, text: "status please" }));
      await waitFor(() => h.channelEvents.length === 1, "channel event");
      assert.equal(h.channelEvents[0].content, "status please");
      const r1 = await waitFor(() => fromRelay.find((f) => f.type === "result" && f.ref === "r1"), "result r1");
      assert.equal(r1.ok, true);

      // Reply tool -> alert of kind reply.
      await h.reply("All good, tests green.");
      const alert = await waitFor(
        () => fromRelay.find((f) => f.type === "alert" && f.alert.kind === "reply"),
        "reply alert",
      );
      assert.equal(alert.alert.body, "All good, tests green.");

      // Permission request -> pending on the session -> device verdict -> notification to Claude Code.
      await h.permissionRequest({
        request_id: "pqrst",
        tool_name: "Bash",
        description: "Run the deploy",
        input_preview: '{"command":"npm run deploy"}',
      });
      await waitFor(
        () => fromRelay.find((f) => f.type === "session" && f.session.pending_permission?.request_id === "pqrst"),
        "pending permission",
      );
      device.send(
        JSON.stringify({ type: "verdict", ref: "r2", session_id: SESSION, request_id: "pqrst", behavior: "deny" }),
      );
      await waitFor(() => h.verdicts.length === 1, "verdict notification");
      assert.deepEqual(h.verdicts[0], { request_id: "pqrst", behavior: "deny" });
      const r2 = await waitFor(() => fromRelay.find((f) => f.type === "result" && f.ref === "r2"), "result r2");
      assert.equal(r2.ok, true);

      // A second Claude Code process claiming the same session is refused (4009) and backs off.
      const intruder = await ChannelHarness.start({
        G1_RELAY_URL: base,
        G1_COMPUTER_TOKEN: TOKEN,
        CLAUDE_CODE_SESSION_ID: SESSION,
        CLAUDE_PROJECT_DIR: PROJECT,
        G1_RECONNECT_MIN_MS: "50",
        G1_RECONNECT_MAX_MS: "400",
        G1_CHANNEL: "1",
      });
      try {
        await waitFor(() => /4009/.test(intruder.stderr), "4009 close reported", 5000);
        await new Promise((r) => setTimeout(r, 1500));
        assert.equal(intruder.stderr.match(/4009/g)?.length, 1, "repeated 4009 logged once");
        intruder.assertStdoutClean();
      } finally {
        await intruder.stop();
      }

      // The original channel still works after the intruder.
      device.send(JSON.stringify({ type: "instruction", ref: "r3", session_id: SESSION, text: "still there?" }));
      await waitFor(() => fromRelay.find((f) => f.type === "result" && f.ref === "r3" && f.ok), "result r3");

      h.assertStdoutClean();
      assert.ok(!h.stderr.includes(TOKEN));
    } finally {
      device.close();
      await h.stop();
    }
  });
});
