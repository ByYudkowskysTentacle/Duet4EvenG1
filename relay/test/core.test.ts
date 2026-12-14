import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parsePermissionRequest } from "../src/core.ts";
import { LIMITS } from "../src/limits.ts";
import { FakeLink, clock, hook, makeCore } from "./helpers.ts";

const CWD = "/home/me/api-server";
const PERM = { request_id: "abcde", tool_name: "Bash", description: "Publish package", input_preview: '{"command":"npm publish"}' };

describe("hook state machine", () => {
  it("walks through the states in PROTOCOL.md", () => {
    const { core } = makeCore();
    const state = () => core.getSession("s1")?.state;

    core.applyHook(hook("SessionStart", "s1", CWD, { source: "startup" }));
    assert.equal(state(), "idle");
    assert.equal(core.getSession("s1")?.name, "api-server");
    core.applyHook(hook("UserPromptSubmit", "s1", CWD, { prompt: "hi" }));
    assert.equal(state(), "working");
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "permission_prompt", message: "Claude needs your permission" }));
    assert.equal(state(), "waiting_permission");
    core.applyHook(hook("PostToolUse", "s1", CWD, { tool_name: "Bash" }));
    assert.equal(state(), "working");
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "elicitation_dialog", message: "Pick one" }));
    assert.equal(state(), "waiting_input");
    core.applyHook(hook("Stop", "s1", CWD, { last_assistant_message: "All done", stop_hook_active: false }));
    assert.equal(state(), "done");
    assert.equal(core.getSession("s1")?.last_message, "All done");
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "idle_prompt", message: "Claude is waiting" }));
    assert.equal(state(), "waiting_input");
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("StopFailure", "s1", CWD, { error: "rate_limit", error_details: "429", last_assistant_message: "API Error: Rate limit reached" }));
    assert.equal(state(), "failed");
    assert.equal(core.getSession("s1")?.last_message, "All done", "StopFailure does not overwrite last_message");
    core.applyHook(hook("SessionEnd", "s1", CWD, { reason: "other" }));
    assert.equal(state(), "ended");
  });

  it("Interrupt leaves the session idle, clears the pending request, and raises no alert", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.channelHello(link, { channel_id: "c1", cwd: CWD });
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.channelPermissionRequest(link, PERM);
    const alertsBefore = core.alertsSince(0).length;
    core.applyHook(hook("Interrupt", "s1", CWD, { source: "user", reason: "permission_denied", via: "terminal" }));
    const s = core.getSession("s1")!;
    assert.equal(s.state, "idle");
    assert.equal(s.pending_permission, undefined);
    assert.equal(core.alertsSince(0).length, alertsBefore);
    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "stale_request" });

    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("Interrupt", "s1", CWD, { source: "user", reason: "stop" }));
    assert.equal(core.getSession("s1")?.state, "idle");
  });

  it("Interrupt does not revive an ended session", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionEnd", "s1", CWD));
    core.applyHook(hook("Interrupt", "s1", CWD, { source: "system", reason: "other" }));
    assert.equal(core.getSession("s1")?.state, "ended");
  });

  it("PermissionDenied clears a matching pending request and returns to working", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.channelHello(link, { channel_id: "c1", cwd: CWD });
    core.channelPermissionRequest(link, PERM);
    core.applyHook(hook("PermissionDenied", "s1", CWD, { tool_name: "Read", tool_input: {}, tool_use_id: "t1", reason: "[x]" }));
    assert.equal(core.getSession("s1")?.pending_permission?.request_id, "abcde", "other tool: kept");
    assert.equal(core.getSession("s1")?.state, "waiting_permission");
    core.applyHook(hook("PermissionDenied", "s1", CWD, { tool_name: "Bash", tool_input: {}, tool_use_id: "t2", reason: "[Irreversible Local Destruction]" }));
    assert.equal(core.getSession("s1")?.pending_permission, undefined);
    assert.equal(core.getSession("s1")?.state, "working");
    // Without any pending request it just means Claude carries on.
    core.applyHook(hook("Stop", "s1", CWD));
    core.applyHook(hook("PermissionDenied", "s1", CWD, { tool_name: "Bash", reason: "Classifier unavailable" }));
    assert.equal(core.getSession("s1")?.state, "working");
  });

  it("creates a session from any known event for an unknown id", () => {
    const { core } = makeCore();
    core.applyHook(hook("Stop", "new", "/a/b/", { last_assistant_message: "x" }));
    const s = core.getSession("new");
    assert.equal(s?.state, "done");
    assert.equal(s?.name, "b");
    assert.equal(s?.controllable, false);
  });

  it("accepts and ignores unknown events and does not create sessions", () => {
    const { core, events } = makeCore();
    const out = core.applyHook(hook("PreToolUse", "s9", CWD, { tool_name: "Bash" }));
    assert.deepEqual(out, { ok: true, ignored: true });
    assert.equal(core.getSession("s9"), undefined);
    assert.equal(events.length, 0);
  });

  it("ignores notification types that are neither permission nor input", () => {
    const { core, push } = makeCore();
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "auth_success", message: "ok" }));
    assert.equal(core.getSession("s1")?.state, "working");
    assert.equal(push.sent.length, 0);
  });

  it("rejects malformed payloads", () => {
    const { core } = makeCore();
    assert.equal(core.applyHook(null).ok, false);
    assert.equal(core.applyHook([]).ok, false);
    assert.equal(core.applyHook({ session_id: "s" }).ok, false);
    assert.equal(core.applyHook({ hook_event_name: "Stop" }).ok, false);
    assert.equal(core.applyHook({ hook_event_name: "Stop", session_id: "bad id with spaces" }).ok, false);
    assert.equal(core.applyHook({ hook_event_name: "Stop", session_id: "x".repeat(200) }).ok, false);
    assert.equal(core.applyHook({ hook_event_name: "Stop", session_id: "s", cwd: 5 }).ok, false);
    assert.equal(core.applyHook({ hook_event_name: "Stop", session_id: "s", cwd: "x".repeat(5000) }).ok, false);
  });

  it("truncates and strips control characters from last_message", () => {
    const { core } = makeCore();
    core.applyHook(hook("Stop", "s1", CWD, { last_assistant_message: "a\u0007b\r\n" + "z".repeat(5000) }));
    const msg = core.getSession("s1")!.last_message!;
    assert.equal(msg.length, LIMITS.lastMessageChars);
    assert.ok(msg.startsWith("ab\n"));
    assert.ok(msg.endsWith("…"));
  });

  it("SessionStart refreshes cwd and name", () => {
    const { core } = makeCore();
    core.applyHook(hook("Stop", "s1", "/old/one"));
    core.applyHook(hook("SessionStart", "s1", "/new/two", { source: "resume" }));
    assert.equal(core.getSession("s1")?.name, "two");
    assert.equal(core.getSession("s1")?.state, "idle");
  });
});

describe("alerts", () => {
  it("generates finished / failed / needs_input alerts and pushes each", () => {
    const { core, push } = makeCore();
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("Stop", "s1", CWD, { last_assistant_message: "Migrated 14 tests" }));
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("StopFailure", "s1", CWD, { error: "server_error" }));
    core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "elicitation_dialog", message: "Which DB?" }));
    const alerts = core.alertsSince(0);
    assert.deepEqual(
      alerts.map((a) => [a.kind, a.body, a.title]),
      [
        ["finished", "Migrated 14 tests", "api-server"],
        ["failed", "server_error", "api-server"],
        ["needs_input", "Which DB?", "api-server"],
      ],
    );
    assert.deepEqual(push.sent.map((a) => a.id), alerts.map((a) => a.id));
  });

  it("does not re-alert on idle_prompt right after a finished turn", () => {
    const { core } = makeCore();
    core.applyHook(hook("Stop", "s1", CWD, { last_assistant_message: "done" }));
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "idle_prompt", message: "waiting" }));
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "idle_prompt", message: "waiting" }));
    assert.deepEqual(core.alertsSince(0).map((a) => a.kind), ["finished"]);
  });

  it("alerts on a hook permission prompt without request_id when none is pending", () => {
    const { core } = makeCore();
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }));
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "permission_prompt", message: "again" }));
    const alerts = core.alertsSince(0);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.kind, "permission");
    assert.equal(alerts[0]!.request_id, undefined);
  });

  it("keeps only the last 50, with strictly increasing created_at", () => {
    const { core } = makeCore(() => 5000); // frozen clock
    for (let i = 0; i < 60; i++) core.applyHook(hook("Stop", "s1", CWD, { last_assistant_message: `m${i}` }));
    const all = core.alertsSince(0);
    assert.equal(all.length, 50);
    assert.equal(all[0]!.body, "m10");
    for (let i = 1; i < all.length; i++) assert.ok(all[i]!.created_at > all[i - 1]!.created_at);
    const since = core.alertsSince(all[47]!.created_at);
    assert.deepEqual(since.map((a) => a.body), ["m58", "m59"]);
  });

  it("caps alert bodies at 2000 chars", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.channelHello(link, { channel_id: "c1", cwd: CWD });
    core.channelReply(link, "r".repeat(10_000));
    assert.equal(core.alertsSince(0)[0]!.body.length, LIMITS.alertBodyChars);
  });
});

describe("channel binding", () => {
  it("binds by explicit session_id", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.applyHook(hook("SessionStart", "s2", CWD));
    const out = core.channelHello(new FakeLink(), { channel_id: "c1", cwd: "/elsewhere", session_id: "s1" });
    assert.deepEqual(out, { ok: true, sessionId: "s1" });
    assert.equal(core.getSession("s1")?.controllable, true);
    assert.equal(core.getSession("s2")?.controllable, false);
  });

  it("binds to the most recently updated non-ended session with the same cwd and no channel", () => {
    const c = clock();
    const { core } = makeCore(c.now);
    core.applyHook(hook("SessionStart", "old", CWD));
    c.advance(10);
    core.applyHook(hook("SessionStart", "newer", CWD));
    c.advance(10);
    core.applyHook(hook("SessionStart", "other", "/x/other"));
    c.advance(10);
    core.applyHook(hook("SessionStart", "ended", CWD));
    core.applyHook(hook("SessionEnd", "ended", CWD));

    assert.deepEqual(core.channelHello(new FakeLink(), { channel_id: "c1", cwd: CWD }), { ok: true, sessionId: "newer" });
    // Next channel for the same cwd skips the one that already has a channel.
    assert.deepEqual(core.channelHello(new FakeLink(), { channel_id: "c2", cwd: CWD }), { ok: true, sessionId: "old" });
    // No candidates left: held.
    assert.deepEqual(core.channelHello(new FakeLink(), { channel_id: "c3", cwd: CWD }), { ok: true });
  });

  it("holds a channel and binds when a hook for that cwd arrives", () => {
    const { core, events } = makeCore();
    const link = new FakeLink();
    assert.deepEqual(core.channelHello(link, { channel_id: "c1", cwd: CWD }), { ok: true });
    core.applyHook(hook("SessionStart", "other", "/x/other"));
    assert.equal(core.getSession("other")?.controllable, false);
    core.applyHook(hook("SessionStart", "s1", CWD));
    assert.equal(core.getSession("s1")?.controllable, true);
    assert.deepEqual(link.last(), { type: "hello_ok", session_id: "s1" });
    const last = events[events.length - 1] as any;
    assert.equal(last.type, "session");
    assert.equal(last.session.controllable, true);
  });

  it("holds a channel with an unknown session_id and binds when that session's hook arrives", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    assert.deepEqual(core.channelHello(link, { channel_id: "c1", cwd: CWD, session_id: "future" }), { ok: true });
    core.applyHook(hook("SessionStart", "future", "/somewhere/else"));
    assert.equal(core.getSession("future")?.controllable, true);
    assert.deepEqual(link.last(), { type: "hello_ok", session_id: "future" });
  });

  it("a held channel with an unknown session_id binds by cwd fallback, then moves when the named session appears", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: CWD, session_id: "future" });
    core.applyHook(hook("SessionStart", "same-cwd", CWD));
    assert.equal(core.getSession("same-cwd")?.controllable, true, "fallback binding");
    assert.deepEqual(link.last(), { type: "hello_ok", session_id: "same-cwd" });
    core.applyHook(hook("SessionStart", "future", CWD));
    assert.equal(core.getSession("future")?.controllable, true, "explicit id wins");
    assert.equal(core.getSession("same-cwd")?.controllable, false);
    assert.deepEqual(link.last(), { type: "hello_ok", session_id: "future" });
    // Hooks for the old one no longer steal it back.
    core.applyHook(hook("UserPromptSubmit", "same-cwd", CWD));
    assert.equal(core.getSession("future")?.controllable, true);
  });

  it("a channel bound exactly is not moved by later hooks", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: CWD, session_id: "s1" });
    core.applyHook(hook("SessionStart", "s2", CWD));
    assert.equal(core.getSession("s1")?.controllable, true);
    assert.equal(core.getSession("s2")?.controllable, false);
  });

  describe("stale session_id in hello (channel keeps its spawn-time id after /clear)", () => {
    it("ended named session: binds at once to a live unbound session in the same cwd", () => {
      const c = clock();
      const { core } = makeCore(c.now);
      core.applyHook(hook("SessionStart", "old", CWD));
      core.applyHook(hook("SessionEnd", "old", CWD, { reason: "clear" }));
      c.advance(1);
      core.applyHook(hook("SessionStart", "new", CWD, { source: "clear" }));
      const out = core.channelHello(new FakeLink(), { channel_id: "c1", cwd: CWD, session_id: "old" });
      assert.deepEqual(out, { ok: true, sessionId: "new" });
      assert.equal(core.getSession("new")?.controllable, true);
    });

    it("dropped (unknown) named session: binds at once by cwd", () => {
      const { core } = makeCore();
      core.applyHook(hook("SessionStart", "new", CWD));
      const out = core.channelHello(new FakeLink(), { channel_id: "c1", cwd: CWD, session_id: "gone-long-ago" });
      assert.deepEqual(out, { ok: true, sessionId: "new" });
    });

    it("ended named session and no live candidate: held, then binds when a session appears in that cwd", () => {
      const { core } = makeCore();
      core.applyHook(hook("SessionStart", "old", CWD));
      core.applyHook(hook("SessionEnd", "old", CWD));
      const link = new FakeLink();
      assert.deepEqual(core.channelHello(link, { channel_id: "c1", cwd: CWD, session_id: "old" }), { ok: true });
      core.applyHook(hook("SessionStart", "elsewhere", "/x/other"));
      assert.equal(core.getSession("elsewhere")?.controllable, false);
      core.applyHook(hook("SessionStart", "new", CWD));
      assert.equal(core.getSession("new")?.controllable, true);
      assert.deepEqual(link.last(), { type: "hello_ok", session_id: "new" });
    });

    it("never steals a session that already has a live channel", () => {
      const { core } = makeCore();
      core.applyHook(hook("SessionStart", "old", CWD));
      core.applyHook(hook("SessionEnd", "old", CWD));
      core.applyHook(hook("SessionStart", "new", CWD));
      const owner = new FakeLink();
      assert.deepEqual(core.channelHello(owner, { channel_id: "owner", cwd: CWD }), { ok: true, sessionId: "new" });
      const stale = new FakeLink();
      assert.deepEqual(core.channelHello(stale, { channel_id: "stale", cwd: CWD, session_id: "old" }), { ok: true });
      core.applyHook(hook("UserPromptSubmit", "new", CWD));
      assert.equal(core.instruct("new", "x").ok, true);
      assert.equal(owner.last()?.type, "instruction");
      assert.equal(stale.sent.length, 0);
    });

    it("reconnect after /clear with the old id keeps the binding to the new session", () => {
      const c = clock();
      const { core } = makeCore(c.now);
      core.applyHook(hook("SessionStart", "old", CWD));
      const a = new FakeLink();
      core.channelHello(a, { channel_id: "proc-1", cwd: CWD, session_id: "old" });
      core.applyHook(hook("SessionEnd", "old", CWD, { reason: "clear" }));
      core.applyHook(hook("SessionStart", "new", CWD, { source: "clear" }));
      assert.equal(core.getSession("new")?.controllable, true);
      // Another unbound live session in the same cwd, more recently updated.
      c.advance(5);
      core.applyHook(hook("SessionStart", "other", CWD));
      const b = new FakeLink();
      const out = core.channelHello(b, { channel_id: "proc-1", cwd: CWD, session_id: "old" });
      assert.deepEqual(out, { ok: true, sessionId: "new" }, "inherits the replaced connection's session");
      assert.equal(a.closed?.code, 4001);
    });

    it("a live named session still binds exactly and is refused when it has a channel", () => {
      const { core } = makeCore();
      core.applyHook(hook("SessionStart", "s1", CWD));
      core.channelHello(new FakeLink(), { channel_id: "c1", cwd: CWD, session_id: "s1" });
      const out = core.channelHello(new FakeLink(), { channel_id: "c2", cwd: CWD, session_id: "s1" });
      assert.equal((out as any).code, 4009);
    });
  });

  it("allows one channel per session", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.channelHello(new FakeLink(), { channel_id: "c1", cwd: CWD, session_id: "s1" });
    const out = core.channelHello(new FakeLink(), { channel_id: "c2", cwd: CWD, session_id: "s1" });
    assert.equal(out.ok, false);
    assert.equal((out as any).code, 4009);
  });

  it("a reconnect with the same channel_id replaces the old link and keeps the binding", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    core.applyHook(hook("SessionStart", "s2", CWD));
    const a = new FakeLink();
    core.channelHello(a, { channel_id: "c1", cwd: CWD, session_id: "s1" });
    const b = new FakeLink();
    assert.deepEqual(core.channelHello(b, { channel_id: "c1", cwd: CWD }), { ok: true, sessionId: "s1" });
    assert.equal(a.closed?.code, 4001);
    core.channelClosed(a); // late close event of the old socket must not unbind the new one
    assert.equal(core.getSession("s1")?.controllable, true);
    assert.equal(core.instruct("s1", "hi").ok, true);
    assert.equal(b.last()?.type, "instruction");
  });

  it("disconnect makes the session uncontrollable", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: CWD });
    core.channelClosed(link);
    assert.equal(core.getSession("s1")?.controllable, false);
    assert.deepEqual(core.instruct("s1", "hi"), { ok: false, error: "not_controllable" });
  });

  it("SessionEnd releases the channel, which rebinds to the next session in that cwd (/clear)", () => {
    const { core } = makeCore();
    core.applyHook(hook("SessionStart", "s1", CWD));
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: CWD, session_id: "s1" });
    core.applyHook(hook("SessionEnd", "s1", CWD, { reason: "clear" }));
    assert.equal(core.getSession("s1")?.controllable, false);
    assert.deepEqual(link.last(), { type: "hello_ok" });
    core.applyHook(hook("SessionStart", "s2", CWD, { source: "clear" }));
    assert.equal(core.getSession("s2")?.controllable, true);
    assert.deepEqual(link.last(), { type: "hello_ok", session_id: "s2" });
  });

  it("rejects a duplicate hello on the same link and limits held channels", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: "/nowhere" });
    assert.equal(core.channelHello(link, { channel_id: "c1", cwd: "/nowhere" }).ok, false);
    for (let i = 2; i <= LIMITS.maxPendingChannels; i++) {
      assert.equal(core.channelHello(new FakeLink(), { channel_id: `c${i}`, cwd: "/nowhere" }).ok, true);
    }
    const out = core.channelHello(new FakeLink(), { channel_id: "overflow", cwd: "/nowhere" });
    assert.equal(out.ok, false);
  });

  it("reply and permission_request from an unbound channel are rejected", () => {
    const { core } = makeCore();
    const link = new FakeLink();
    core.channelHello(link, { channel_id: "c1", cwd: "/nowhere" });
    assert.equal(core.channelReply(link, "x").ok, false);
    assert.equal(core.channelPermissionRequest(link, PERM).ok, false);
  });
});

describe("verdicts and instructions", () => {
  function bound() {
    const ctx = makeCore();
    const link = new FakeLink();
    ctx.core.applyHook(hook("SessionStart", "s1", CWD));
    ctx.core.applyHook(hook("UserPromptSubmit", "s1", CWD));
    ctx.core.channelHello(link, { channel_id: "c1", cwd: CWD });
    return { ...ctx, link };
  }

  it("permission_request sets pending, alerts with request_id, and verdict forwards and clears", () => {
    const { core, link } = bound();
    assert.equal(core.channelPermissionRequest(link, PERM).ok, true);
    const s = core.getSession("s1")!;
    assert.equal(s.state, "waiting_permission");
    assert.deepEqual(s.pending_permission, PERM);
    const alert = core.alertsSince(0).at(-1)!;
    assert.equal(alert.kind, "permission");
    assert.equal(alert.request_id, "abcde");
    assert.match(alert.body, /^Bash: Publish package\n\{"command":"npm publish"\}$/);

    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: true });
    assert.deepEqual(link.last(), { type: "permission_verdict", request_id: "abcde", behavior: "allow" });
    assert.equal(core.getSession("s1")?.pending_permission, undefined);
    assert.equal(core.getSession("s1")?.state, "working");
  });

  it("a hook permission prompt after the channel request does not duplicate the alert", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    core.applyHook(hook("Notification", "s1", CWD, { notification_type: "permission_prompt", message: "m" }));
    assert.equal(core.alertsSince(0).filter((a) => a.kind === "permission").length, 1);
    assert.equal(core.getSession("s1")?.pending_permission?.request_id, "abcde");
  });

  it("rejects verdicts for unknown sessions, uncontrollable sessions, and missing requests", () => {
    const { core } = bound();
    assert.deepEqual(core.verdict("nope", "abcde", "allow"), { ok: false, error: "unknown_session" });
    core.applyHook(hook("SessionStart", "plain", "/x/plain"));
    assert.deepEqual(core.verdict("plain", "abcde", "allow"), { ok: false, error: "not_controllable" });
    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "no_pending_request" });
  });

  it("rejects mismatched and stale request ids without forwarding", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    const before = link.sent.length;
    assert.deepEqual(core.verdict("s1", "zzzzz", "allow"), { ok: false, error: "stale_request" });
    assert.equal(link.sent.length, before);

    assert.deepEqual(core.verdict("s1", "abcde", "deny"), { ok: true });
    // Same id again after it was resolved: stale, not forwarded.
    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "stale_request" });
    assert.equal(link.sent.length, before + 1);
  });

  it("a newer request supersedes the old one; the old id becomes stale", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    core.channelPermissionRequest(link, { ...PERM, request_id: "fghij" });
    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "stale_request" });
    assert.deepEqual(core.verdict("s1", "fghij", "allow"), { ok: true });
  });

  it("duplicate permission_request with the same id does not re-alert", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    core.channelPermissionRequest(link, PERM);
    assert.equal(core.alertsSince(0).filter((a) => a.kind === "permission").length, 1);
  });

  it("hooks that show the prompt was resolved elsewhere clear the pending request", () => {
    for (const [event, extra] of [
      ["PostToolUse", { tool_name: "Bash" }],
      ["PostToolUseFailure", { tool_name: "Bash" }],
      ["UserPromptSubmit", {}],
      ["Stop", { last_assistant_message: "x" }],
      ["StopFailure", { error: "unknown" }],
      ["SessionEnd", { reason: "other" }],
    ] as const) {
      const { core, link } = bound();
      core.channelPermissionRequest(link, PERM);
      core.applyHook(hook(event, "s1", CWD, extra));
      assert.equal(core.getSession("s1")?.pending_permission, undefined, event);
      if (event !== "SessionEnd") {
        assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "stale_request" }, event);
      }
    }
  });

  it("PostToolUse for a different tool does not clear the pending request", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    core.applyHook(hook("PostToolUse", "s1", CWD, { tool_name: "Read" }));
    assert.equal(core.getSession("s1")?.state, "waiting_permission");
    assert.equal(core.getSession("s1")?.pending_permission?.request_id, "abcde");
  });

  it("verdict fails with delivery_failed if the channel cannot send", () => {
    const { core, link } = bound();
    core.channelPermissionRequest(link, PERM);
    link.open = false;
    assert.deepEqual(core.verdict("s1", "abcde", "allow"), { ok: false, error: "delivery_failed" });
    assert.equal(core.getSession("s1")?.pending_permission?.request_id, "abcde");
  });

  it("instructions are forwarded with a message_id; ack marks the session working", () => {
    const { core, link } = bound();
    core.applyHook(hook("Stop", "s1", CWD));
    assert.deepEqual(core.instruct("s1", "run the tests"), { ok: true });
    const msg = link.last() as any;
    assert.equal(msg.type, "instruction");
    assert.equal(msg.text, "run the tests");
    assert.equal(typeof msg.message_id, "string");
    core.channelAck(link, "unknown-id");
    assert.equal(core.getSession("s1")?.state, "done");
    core.channelAck(link, msg.message_id);
    assert.equal(core.getSession("s1")?.state, "working");
  });

  it("instructions to unknown or uncontrollable sessions fail", () => {
    const { core } = bound();
    assert.deepEqual(core.instruct("nope", "x"), { ok: false, error: "unknown_session" });
    core.applyHook(hook("SessionStart", "plain", "/x/plain"));
    assert.deepEqual(core.instruct("plain", "x"), { ok: false, error: "not_controllable" });
  });

  it("reply updates last_message and raises a reply alert", () => {
    const { core, link } = bound();
    core.channelReply(link, "Tests pass now");
    assert.equal(core.getSession("s1")?.last_message, "Tests pass now");
    const a = core.alertsSince(0).at(-1)!;
    assert.equal(a.kind, "reply");
    assert.equal(a.body, "Tests pass now");
  });
});

describe("retention", () => {
  it("drops ended sessions after 10 minutes and emits a fresh snapshot", () => {
    const c = clock();
    const { core, events } = makeCore(c.now);
    core.applyHook(hook("SessionStart", "live", CWD));
    core.applyHook(hook("SessionEnd", "gone", CWD));
    c.advance(LIMITS.endedTtlMs - 1);
    assert.equal(core.sweep(), 0);
    c.advance(1);
    assert.equal(core.sweep(), 1);
    assert.equal(core.getSession("gone"), undefined);
    assert.ok(core.getSession("live"));
    const last = events.at(-1) as any;
    assert.equal(last.type, "snapshot");
    assert.deepEqual(last.sessions.map((s: any) => s.session_id), ["live"]);
  });

  it("caps the number of sessions, evicting ended ones first", () => {
    const c = clock();
    const { core } = makeCore(c.now);
    core.applyHook(hook("SessionEnd", "ended-one", CWD));
    for (let i = 0; i < LIMITS.maxSessions + 5; i++) {
      c.advance(1);
      core.applyHook(hook("SessionStart", `s${i}`, CWD));
    }
    assert.equal(core.snapshot().length, LIMITS.maxSessions);
    assert.equal(core.getSession("ended-one"), undefined);
    assert.equal(core.getSession("s0"), undefined);
    assert.ok(core.getSession(`s${LIMITS.maxSessions + 4}`));
  });

  it("snapshot is ordered by updated_at, newest first", () => {
    const c = clock();
    const { core } = makeCore(c.now);
    core.applyHook(hook("SessionStart", "a", CWD));
    c.advance(5);
    core.applyHook(hook("SessionStart", "b", CWD));
    c.advance(5);
    core.applyHook(hook("UserPromptSubmit", "a", CWD));
    assert.deepEqual(core.snapshot().map((s) => s.session_id), ["a", "b"]);
  });
});

describe("parsePermissionRequest", () => {
  it("validates and cleans", () => {
    assert.deepEqual(parsePermissionRequest(PERM), PERM);
    assert.equal(parsePermissionRequest({ ...PERM, request_id: "ABCDE" }), undefined);
    assert.equal(parsePermissionRequest({ ...PERM, request_id: "abcdef" }), undefined);
    assert.equal(parsePermissionRequest({ ...PERM, tool_name: "" }), undefined);
    assert.equal(parsePermissionRequest({ ...PERM, description: 5 }), undefined);
    assert.equal(parsePermissionRequest(null), undefined);
    const big = parsePermissionRequest({ ...PERM, input_preview: "x".repeat(20_000) })!;
    assert.equal(big.input_preview.length, LIMITS.permissionPreviewChars);
    const noPreview = parsePermissionRequest({ request_id: "abcde", tool_name: "Bash", description: "d" })!;
    assert.equal(noPreview.input_preview, "");
  });
});
