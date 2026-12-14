import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Authenticator, bearer, safeEqual } from "../src/auth.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { COMPUTER, DEVICE } from "./helpers.ts";

describe("auth", () => {
  it("safeEqual compares exactly", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual("", ""), true);
  });

  it("parses bearer headers strictly", () => {
    assert.equal(bearer("Bearer tok123"), "tok123");
    assert.equal(bearer("bearer tok123"), "tok123");
    assert.equal(bearer("Basic tok123"), undefined);
    assert.equal(bearer("Bearer"), undefined);
    assert.equal(bearer("Bearer a b"), undefined);
    assert.equal(bearer(undefined), undefined);
    assert.equal(bearer(["Bearer x"]), undefined);
  });

  it("accepts each token only for its own role", () => {
    const a = new Authenticator(COMPUTER, DEVICE);
    assert.equal(a.check("computer", `Bearer ${COMPUTER}`), true);
    assert.equal(a.check("device", `Bearer ${DEVICE}`), true);
    assert.equal(a.check("computer", `Bearer ${DEVICE}`), false);
    assert.equal(a.check("device", `Bearer ${COMPUTER}`), false);
    assert.equal(a.check("computer", `Bearer ${COMPUTER}x`), false);
    assert.equal(a.check("computer", `Bearer ${COMPUTER.slice(0, -1)}`), false);
    assert.equal(a.check("computer", undefined), false);
  });
});

describe("config", () => {
  const ok = { G1_COMPUTER_TOKEN: COMPUTER, G1_DEVICE_TOKEN: DEVICE };

  it("loads defaults", () => {
    const c = loadConfig(ok);
    assert.equal(c.port, 8787);
    assert.equal(c.host, "127.0.0.1");
    assert.equal(c.apns, undefined);
  });

  it("refuses missing, short, equal or whitespace tokens", () => {
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ G1_COMPUTER_TOKEN: COMPUTER }), /G1_DEVICE_TOKEN/);
    assert.throws(() => loadConfig({ ...ok, G1_DEVICE_TOKEN: "x".repeat(15) }), /at least 16/);
    assert.throws(() => loadConfig({ ...ok, G1_DEVICE_TOKEN: COMPUTER }), /must differ/);
    assert.throws(() => loadConfig({ ...ok, G1_DEVICE_TOKEN: "a".repeat(10) + " " + "b".repeat(10) }), /whitespace/);
    assert.doesNotThrow(() => loadConfig({ ...ok, G1_DEVICE_TOKEN: "x".repeat(16) }));
  });

  it("validates PORT", () => {
    assert.equal(loadConfig({ ...ok, PORT: "9000" }).port, 9000);
    assert.throws(() => loadConfig({ ...ok, PORT: "abc" }), /PORT/);
    assert.throws(() => loadConfig({ ...ok, PORT: "70000" }), /PORT/);
  });

  it("requires APNs variables all or none", () => {
    assert.throws(() => loadConfig({ ...ok, APNS_KEY_ID: "K" }), /partly configured/);
    const c = loadConfig({
      ...ok,
      APNS_KEY_PATH: "/k.p8",
      APNS_KEY_ID: "K",
      APNS_TEAM_ID: "T",
      APNS_TOPIC: "com.example.g1",
    });
    assert.deepEqual(c.apns, { keyPath: "/k.p8", keyId: "K", teamId: "T", topic: "com.example.g1", includeBody: false });
  });
});
