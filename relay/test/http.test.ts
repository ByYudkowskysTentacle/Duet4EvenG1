import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, describe, it } from "node:test";

import { LIMITS } from "../src/limits.ts";
import { COMPUTER, DEVICE, getJson, hook, postJson, startRelay, upgradeStatus } from "./helpers.ts";

describe("HTTP endpoints", () => {
  let ctx: Awaited<ReturnType<typeof startRelay>>;
  before(async () => {
    ctx = await startRelay();
  });
  after(async () => {
    await ctx.relay.close();
  });

  it("GET /healthz needs no token", async () => {
    const r = await getJson(`${ctx.base}/healthz`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });

  it("POST /v1/hooks answers 200 with an empty body, including unknown events", async () => {
    const r = await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("SessionStart", "h1", "/p/h1"));
    assert.equal(r.status, 200);
    assert.equal(r.text, "");
    const u = await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("SomethingNew", "h1", "/p/h1"));
    assert.equal(u.status, 200);
    assert.equal(u.text, "");
  });

  it("rejects missing, wrong and cross-role tokens with 401", async () => {
    const body = hook("SessionStart", "h2", "/p/h2");
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, undefined, body)).status, 401);
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, "wrong-token-xxxxxxxxxx", body)).status, 401);
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, DEVICE, body)).status, 401);
    assert.equal((await getJson(`${ctx.base}/v1/sessions`, COMPUTER)).status, 401);
    assert.equal((await getJson(`${ctx.base}/v1/alerts`, COMPUTER)).status, 401);
    assert.equal((await getJson(`${ctx.base}/v1/sessions`)).status, 401);
    for (const p of ["instruction", "verdict", "push-token"]) {
      assert.equal((await postJson(`${ctx.base}/v1/device/${p}`, COMPUTER, {})).status, 401, p);
    }
    assert.equal(ctx.relay.core.getSession("h2"), undefined);
  });

  it("rejects cross-role tokens on WebSocket upgrades", async () => {
    assert.equal(await upgradeStatus(`${ctx.wsBase}/v1/channel`, DEVICE), 401);
    assert.equal(await upgradeStatus(`${ctx.wsBase}/v1/device`, COMPUTER), 401);
    assert.equal(await upgradeStatus(`${ctx.wsBase}/v1/device`), 401);
    assert.equal(await upgradeStatus(`${ctx.wsBase}/v1/nope`, DEVICE), 404);
    assert.equal(await upgradeStatus(`${ctx.wsBase}/v1/device`, DEVICE), 101);
  });

  it("validates hook bodies", async () => {
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, COMPUTER, "{not json")).status, 400);
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, COMPUTER, { hook_event_name: "Stop" })).status, 400);
    assert.equal((await postJson(`${ctx.base}/v1/hooks`, COMPUTER, [1, 2])).status, 400);
    const wrongType = await postJson(`${ctx.base}/v1/hooks`, COMPUTER, "{}", { "content-type": "text/plain" });
    assert.equal(wrongType.status, 415);
  });

  it("rejects oversized bodies with 413", async () => {
    const big = hook("Stop", "h3", "/p/h3", { last_assistant_message: "x".repeat(LIMITS.hookBodyBytes) });
    const r = await postJson(`${ctx.base}/v1/hooks`, COMPUTER, big);
    assert.equal(r.status, 413);
    const d = await postJson(`${ctx.base}/v1/device/instruction`, DEVICE, { session_id: "h1", text: "x".repeat(LIMITS.deviceBodyBytes) });
    assert.equal(d.status, 413);
  });

  it("rejects an oversized chunked body without a content-length", async () => {
    const port = new URL(ctx.base).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, method: "POST", path: "/v1/hooks", headers: { authorization: `Bearer ${COMPUTER}`, "content-type": "application/json" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      const chunk = "x".repeat(64 * 1024);
      let sent = 0;
      const pump = () => {
        while (sent < LIMITS.hookBodyBytes + 128 * 1024) {
          sent += chunk.length;
          if (!req.write(chunk)) return req.once("drain", pump);
        }
        req.end();
      };
      pump();
    }).catch(() => 413); // the server may also drop the connection
    assert.equal(status, 413);
  });

  it("GET /v1/sessions and /v1/alerts?since", async () => {
    await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("Stop", "h4", "/p/h4", { last_assistant_message: "first" }));
    await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("Stop", "h4", "/p/h4", { last_assistant_message: "second" }));
    const s = await getJson(`${ctx.base}/v1/sessions`, DEVICE);
    assert.equal(s.status, 200);
    const h4 = s.json.sessions.find((x: any) => x.session_id === "h4");
    assert.equal(h4.state, "done");
    assert.equal(h4.last_message, "second");

    const all = await getJson(`${ctx.base}/v1/alerts`, DEVICE);
    const mine = all.json.alerts.filter((a: any) => a.session_id === "h4");
    assert.equal(mine.length, 2);
    const since = await getJson(`${ctx.base}/v1/alerts?since=${mine[0].created_at}`, DEVICE);
    assert.deepEqual(since.json.alerts.filter((a: any) => a.session_id === "h4").map((a: any) => a.body), ["second"]);
    assert.equal((await getJson(`${ctx.base}/v1/alerts?since=abc`, DEVICE)).status, 400);
    assert.equal((await getJson(`${ctx.base}/v1/alerts?since=-1`, DEVICE)).status, 400);
  });

  it("POST /v1/device/instruction and /verdict return { ok, error }", async () => {
    const i = await postJson(`${ctx.base}/v1/device/instruction`, DEVICE, { session_id: "h4", text: "go" });
    assert.equal(i.status, 200);
    assert.deepEqual(i.json, { ok: false, error: "not_controllable" });
    const u = await postJson(`${ctx.base}/v1/device/instruction`, DEVICE, { session_id: "zzz", text: "go" });
    assert.deepEqual(u.json, { ok: false, error: "unknown_session" });
    const v = await postJson(`${ctx.base}/v1/device/verdict`, DEVICE, { session_id: "zzz", request_id: "abcde", behavior: "allow" });
    assert.deepEqual(v.json, { ok: false, error: "unknown_session" });
  });

  it("validates device bodies", async () => {
    const cases: Array<[string, unknown]> = [
      ["instruction", { session_id: "h4" }],
      ["instruction", { session_id: "h4", text: "" }],
      ["instruction", { session_id: "h4", text: "   " }],
      ["instruction", { session_id: "h4", text: "x".repeat(LIMITS.instructionChars + 1) }],
      ["instruction", { session_id: 5, text: "x" }],
      ["verdict", { session_id: "h4", request_id: "abc", behavior: "allow" }],
      ["verdict", { session_id: "h4", request_id: "abcde", behavior: "maybe" }],
      ["push-token", { token: "not-hex", environment: "sandbox" }],
      ["push-token", { token: "ab".repeat(32), environment: "staging" }],
    ];
    for (const [p, body] of cases) {
      const r = await postJson(`${ctx.base}/v1/device/${p}`, DEVICE, body);
      assert.equal(r.status, 400, `${p} ${JSON.stringify(body).slice(0, 60)}`);
    }
    const ok = await postJson(`${ctx.base}/v1/device/instruction`, DEVICE, { session_id: "h4", text: "x".repeat(LIMITS.instructionChars) });
    assert.equal(ok.status, 200);
  });

  it("POST /v1/device/push-token registers with the push sender and returns 204", async () => {
    const token = "ab".repeat(32);
    const r = await postJson(`${ctx.base}/v1/device/push-token`, DEVICE, { token, environment: "sandbox" });
    assert.equal(r.status, 204);
    assert.deepEqual(ctx.push.regs.at(-1), { token, environment: "sandbox" });
  });

  it("every alert reaches the push sender", async () => {
    const before = ctx.push.sent.length;
    await postJson(`${ctx.base}/v1/hooks`, COMPUTER, hook("Stop", "h5", "/p/h5", { last_assistant_message: "pushed" }));
    assert.equal(ctx.push.sent.length, before + 1);
    assert.equal(ctx.push.sent.at(-1)!.body, "pushed");
  });

  it("unknown paths are 404 and wrong methods 405", async () => {
    assert.equal((await getJson(`${ctx.base}/nope`)).status, 404);
    assert.equal((await getJson(`${ctx.base}/v1/hooks`, COMPUTER)).status, 405);
    assert.equal((await postJson(`${ctx.base}/v1/sessions`, DEVICE, {})).status, 405);
    assert.equal((await postJson(`${ctx.base}/healthz`, undefined, {})).status, 405);
  });

  it("does not echo request content or tokens in error responses", async () => {
    const r = await postJson(`${ctx.base}/v1/hooks`, `${COMPUTER}x`, { secret: "s3cr3t" });
    assert.equal(r.status, 401);
    assert.ok(!r.text.includes("s3cr3t"));
    assert.ok(!r.text.includes(COMPUTER));
  });
});
