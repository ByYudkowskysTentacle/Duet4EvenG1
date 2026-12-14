import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";

import { buildApnsPayload, makeApnsJwt } from "../src/apns.ts";
import { isApnsDeviceToken } from "../src/push.ts";
import type { Alert } from "../src/types.ts";

describe("APNs helpers (no network)", () => {
  it("makes a verifiable ES256 provider token", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwt = makeApnsJwt(privateKey, "KEY123", "TEAM456", 1_700_000_000);
    const [h, c, s] = jwt.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { alg: "ES256", kid: "KEY123" });
    assert.deepEqual(JSON.parse(Buffer.from(c!, "base64url").toString()), { iss: "TEAM456", iat: 1_700_000_000 });
    const sig = Buffer.from(s!, "base64url");
    assert.equal(sig.length, 64);
    assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig));
  });

  it("builds a payload without message text unless enabled", () => {
    const alert: Alert = { id: "a1", kind: "permission", session_id: "s1", title: "api-server", body: "Bash: secret command", request_id: "abcde", created_at: 1 };
    const quiet = JSON.parse(buildApnsPayload(alert, false));
    assert.equal(quiet.aps.alert.title, "api-server");
    assert.equal(quiet.aps.alert.body, "wants permission");
    assert.equal(quiet.alert_id, "a1");
    assert.ok(!JSON.stringify(quiet).includes("secret"));
    const loud = JSON.parse(buildApnsPayload({ ...alert, body: "x".repeat(500) }, true));
    assert.equal(loud.aps.alert.body.length, 200);
  });

  it("validates device tokens", () => {
    assert.equal(isApnsDeviceToken("ab".repeat(32)), true);
    assert.equal(isApnsDeviceToken("zz".repeat(32)), false);
    assert.equal(isApnsDeviceToken("ab"), false);
    assert.equal(isApnsDeviceToken(5), false);
  });
});
