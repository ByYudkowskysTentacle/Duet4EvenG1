import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Client, COMPUTER, DEVICE, hook, postJson, startRelay } from "./helpers.ts";

describe("logging hygiene", () => {
  it("never logs tokens, message text, commands or full ids", async () => {
    const lines: string[] = [];
    const ctx = await startRelay({ log: (m) => lines.push(m) });
    const SID = "0123456789abcdef-session-id-secretish";
    try {
      await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("SessionStart", SID, "/p/x"));
      const plugin = new Client(`${ctx.wsBase}/v1/channel`, COMPUTER);
      await plugin.opened();
      plugin.send({ type: "hello", protocol: 1, channel_id: "chan-log", cwd: "/p/x" });
      await plugin.ofType("hello_ok");
      const device = new Client(`${ctx.wsBase}/v1/device`, DEVICE);
      await device.opened();
      await device.ofType("snapshot");
      device.send({ type: "instruction", ref: "r", session_id: SID, text: "INSTRUCTION-TEXT" });
      await plugin.ofType("instruction");
      plugin.send({ type: "permission_request", request: { request_id: "abcde", tool_name: "Bash", description: "DESC-TEXT", input_preview: "rm -rf PREVIEW" } });
      await device.ofType("alert");
      plugin.send({ type: "reply", text: "REPLY-TEXT" });
      await device.ofType("alert", (m) => m.alert.kind === "reply");
      await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("Stop", SID, "/p/x", { last_assistant_message: "LAST-MESSAGE" }));
      await postJson(`${ctx.base}/v1/hooks`, `${COMPUTER}-wrong`, hook("Stop", SID, "/p/x"));
      plugin.close();
      device.close();
    } finally {
      await ctx.relay.close();
    }
    const all = lines.join("\n");
    assert.ok(lines.length > 5, "something was logged");
    for (const secret of [COMPUTER, DEVICE, SID, "INSTRUCTION-TEXT", "DESC-TEXT", "PREVIEW", "REPLY-TEXT", "LAST-MESSAGE"]) {
      assert.ok(!all.includes(secret), `log contains ${secret}`);
    }
  });
});
