import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveSession, wsUrl, httpUrl } from "../src/client.ts";
import { Glasses } from "../src/glasses.ts";
import type { Alert, Session } from "../src/protocol.ts";
import { LINES, age, frame, paginate, sessionLine, wrap } from "../src/render.ts";

const S = (over: Partial<Session> = {}): Session => ({
  session_id: "s1",
  name: "api-server",
  cwd: "/p/api-server",
  state: "working",
  updated_at: 1000,
  controllable: true,
  ...over,
});

describe("render", () => {
  it("wraps words to the column width and hard-breaks long words", () => {
    assert.deepEqual(wrap("the quick brown fox jumps", 10), ["the quick", "brown fox", "jumps"]);
    assert.deepEqual(wrap("abcdefghijklmnop", 5), ["abcde", "fghij", "klmno", "p"]);
    assert.deepEqual(wrap("a\n\nb", 10), ["a", "", "b"]);
    assert.deepEqual(wrap("", 10), [""]);
    for (const l of wrap("x ".repeat(300) + "y".repeat(97), 40)) assert.ok([...l].length <= 40);
  });

  it("strips control characters", () => {
    assert.deepEqual(wrap("a\u001b[31mb", 20), ["a[31mb"]);
  });

  it("paginates into pages of five lines", () => {
    const pages = paginate(Array.from({ length: 12 }, (_, i) => `l${i}`));
    assert.equal(pages.length, 3);
    assert.equal(pages[0]!.length, LINES);
    assert.deepEqual(pages[2], ["l10", "l11"]);
  });

  it("frames exactly five content lines of fixed width", () => {
    const f = frame(["hello"], 20, "footer").split("\n");
    assert.equal(f.length, 1 + LINES + 1 + 1);
    for (const l of f.slice(0, LINES + 2)) assert.equal(l.length, 22);
    assert.equal(f[1], "|hello               |");
  });

  it("formats status lines within the width", () => {
    const line = sessionLine(S({ name: "a-very-long-session-name-that-overflows" }), 1000 + 180_000, true, 40);
    assert.equal([...line].length, 40);
    assert.match(line, /^>\* a-very-long/);
    assert.match(line, /working\s+3m$/);
    assert.equal(age(59_000), "59s");
    assert.equal(age(3 * 3600_000), "3h");
    assert.equal(age(72 * 3600_000), "3d");
  });
});

describe("client helpers", () => {
  it("builds URLs", () => {
    assert.equal(wsUrl("http://localhost:8787"), "ws://localhost:8787/v1/device");
    assert.equal(wsUrl("https://relay.example.com/base/"), "wss://relay.example.com/base/v1/device");
    assert.equal(httpUrl("https://r.example.com", "/v1/alerts?since=5"), "https://r.example.com/v1/alerts?since=5");
    assert.throws(() => wsUrl("ftp://x"));
  });

  it("resolves sessions by id, prefix or name", () => {
    const list = [S(), S({ session_id: "s2-abc", name: "web" }), S({ session_id: "s3-abc", name: "web" })];
    assert.equal((resolveSession(list, "s1") as Session).session_id, "s1");
    assert.equal((resolveSession(list, "s2") as Session).session_id, "s2-abc");
    assert.equal((resolveSession(list, "api-server") as Session).session_id, "s1");
    assert.match(resolveSession(list, "web") as string, /ambiguous/);
    assert.match(resolveSession(list, "nope") as string, /no session/);
  });
});

describe("glasses screen model", () => {
  const permAlert = (body: string): Alert => ({
    id: "a1",
    kind: "permission",
    session_id: "s1",
    title: "api-server",
    body,
    request_id: "abcde",
    created_at: 1,
  });

  it("shows the board and moves the selection", () => {
    const g = new Glasses(40);
    g.update({ type: "snapshot", sessions: [S(), S({ session_id: "s2", name: "web", updated_at: 2000 })] });
    assert.equal(g.sessions[0]!.name, "web"); // newest first
    assert.match(g.screen(3000), /^\|>. web/m);
    g.key("down");
    assert.match(g.screen(3000), /^\|>. api-server/m);
  });

  it("an alert interrupts the board; further alerts queue", () => {
    const g = new Glasses(40);
    g.update({ type: "snapshot", sessions: [S()] });
    g.update({ type: "alert", alert: { ...permAlert("x"), kind: "finished", id: "f1" } });
    assert.equal(g.view.kind, "alert");
    g.update({ type: "alert", alert: { ...permAlert("y"), kind: "reply", id: "r1" } });
    assert.equal(g.queue.length, 1);
    assert.match(g.screen(), /\+1 alert/);
    g.key("b");
    assert.equal((g.view as any).alert.id, "r1");
    g.key("b");
    assert.equal(g.view.kind, "board");
  });

  it("allow is only offered after paging through the whole request; deny any time", () => {
    const g = new Glasses(40);
    g.update({ type: "snapshot", sessions: [S({ state: "waiting_permission" })] });
    const longCmd = "Bash: run it\n" + "rm -rf ./build && ".repeat(30);
    g.update({ type: "alert", alert: permAlert(longCmd) });
    assert.equal(g.key("a"), undefined);
    assert.match(g.status, /page to the end/);
    assert.match(g.screen(), /page to end to allow/);
    assert.deepEqual(g.key("d"), { type: "verdict", sessionId: "s1", requestId: "abcde", behavior: "deny" });
    for (let i = 0; i < 20; i++) g.key("n");
    assert.deepEqual(g.key("a"), { type: "verdict", sessionId: "s1", requestId: "abcde", behavior: "allow" });
  });

  it("a short permission alert can be allowed straight away", () => {
    const g = new Glasses(40);
    g.update({ type: "alert", alert: permAlert("Bash: ls") });
    assert.equal(g.key("a")?.type, "verdict");
  });

  it("a permission alert with request_id replaces one without it for the same session", () => {
    const g = new Glasses(40);
    const bare = permAlert("Needs permission");
    delete bare.request_id;
    g.update({ type: "alert", alert: bare });
    g.update({ type: "alert", alert: { ...permAlert("Bash: ls"), id: "a2" } });
    assert.equal((g.view as any).alert.id, "a2");
    assert.equal(g.queue.length, 0);
    assert.equal(g.key("d")?.type, "verdict");
    // Queued bare alerts are replaced too.
    const g2 = new Glasses(40);
    g2.update({ type: "alert", alert: { ...permAlert("x"), kind: "finished", id: "f" } });
    g2.update({ type: "alert", alert: { ...bare, id: "b" } });
    g2.update({ type: "alert", alert: { ...permAlert("Bash: ls"), id: "a3" } });
    assert.deepEqual(g2.queue.map((q) => q.id), ["a3"]);
  });

  it("back() after a verdict returns to the board", () => {
    const g = new Glasses(40);
    g.update({ type: "alert", alert: permAlert("Bash: ls") });
    assert.equal(g.key("a")?.type, "verdict");
    g.back();
    assert.equal(g.view.kind, "board");
  });

  it("a permission alert without request_id cannot be answered", () => {
    const g = new Glasses(40);
    const a = permAlert("Needs permission");
    delete a.request_id;
    g.update({ type: "alert", alert: a });
    assert.equal(g.key("d"), undefined);
    assert.match(g.status, /terminal/);
  });

  it("detail view answers the session's pending permission and composes instructions", () => {
    const g = new Glasses(40);
    g.update({
      type: "snapshot",
      sessions: [S({ pending_permission: { request_id: "qwert", tool_name: "Bash", description: "d", input_preview: "ls" } })],
    });
    g.key("return");
    assert.equal(g.view.kind, "detail");
    assert.deepEqual(g.key("a"), { type: "verdict", sessionId: "s1", requestId: "qwert", behavior: "allow" });
    assert.deepEqual(g.key("i"), { type: "compose", sessionId: "s1" });
  });

  it("does not compose for sessions without a channel", () => {
    const g = new Glasses(40);
    g.update({ type: "snapshot", sessions: [S({ controllable: false })] });
    assert.equal(g.key("i"), undefined);
    assert.match(g.status, /no channel/);
    assert.deepEqual(g.key("q"), { type: "quit" });
  });
});
