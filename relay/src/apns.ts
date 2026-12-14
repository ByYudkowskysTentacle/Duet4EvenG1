// APNs push sender: token-based (.p8) auth over HTTP/2.
// Only constructed when all APNS_* variables are set. Not testable against
// Apple from here; the JWT and payload builders are unit-tested.

import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, constants, type ClientHttp2Session } from "node:http2";

import type { ApnsConfig } from "./config.ts";
import type { Logger } from "./log.ts";
import type { PushRegistration, PushSender } from "./push.ts";
import { LIMITS } from "./limits.ts";
import type { Alert, PushEnvironment } from "./types.ts";
import { truncate } from "./validate.ts";

const HOSTS: Record<PushEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** Apple accepts a provider token for up to 60 minutes; refresh at 50. */
const JWT_TTL_MS = 50 * 60 * 1000;

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

export function makeApnsJwt(key: KeyObject, keyId: string, teamId: string, nowSec: number): string {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: nowSec }));
  const input = `${header}.${claims}`;
  // ieee-p1363 gives the raw r||s signature JWS expects.
  const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

const KIND_TEXT: Record<Alert["kind"], string> = {
  finished: "finished",
  failed: "failed",
  needs_input: "needs your input",
  permission: "wants permission",
  reply: "replied",
};

export function buildApnsPayload(alert: Alert, includeBody: boolean): string {
  const body = includeBody ? truncate(alert.body, 200) : KIND_TEXT[alert.kind];
  return JSON.stringify({
    aps: {
      alert: { title: truncate(alert.title, 100), body },
      sound: "default",
      "content-available": 1,
    },
    alert_id: alert.id,
    kind: alert.kind,
    session_id: alert.session_id,
  });
}

export class ApnsPushSender implements PushSender {
  readonly name = "apns";
  readonly #cfg: ApnsConfig;
  readonly #key: KeyObject;
  readonly #log: Logger;
  #tokens: PushRegistration[] = [];
  #jwt?: { value: string; at: number };
  #sessions = new Map<PushEnvironment, ClientHttp2Session>();

  constructor(cfg: ApnsConfig, log: Logger) {
    this.#cfg = cfg;
    this.#log = log;
    this.#key = createPrivateKey(readFileSync(cfg.keyPath, "utf8"));
  }

  register(reg: PushRegistration): void {
    this.#tokens = this.#tokens.filter((t) => t.token !== reg.token);
    this.#tokens.push(reg);
    while (this.#tokens.length > LIMITS.maxPushTokens) this.#tokens.shift();
  }

  #token(): string {
    const now = Date.now();
    if (!this.#jwt || now - this.#jwt.at > JWT_TTL_MS) {
      this.#jwt = {
        value: makeApnsJwt(this.#key, this.#cfg.keyId, this.#cfg.teamId, Math.floor(now / 1000)),
        at: now,
      };
    }
    return this.#jwt.value;
  }

  #session(env: PushEnvironment): ClientHttp2Session {
    const existing = this.#sessions.get(env);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = connect(HOSTS[env]);
    s.on("error", () => this.#sessions.delete(env));
    s.on("close", () => this.#sessions.delete(env));
    s.unref();
    this.#sessions.set(env, s);
    return s;
  }

  async send(alert: Alert): Promise<void> {
    const payload = buildApnsPayload(alert, this.#cfg.includeBody);
    await Promise.all(this.#tokens.map((reg) => this.#sendOne(reg, payload)));
  }

  #sendOne(reg: PushRegistration, payload: string): Promise<void> {
    return new Promise((resolve) => {
      let req;
      try {
        req = this.#session(reg.environment).request({
          [constants.HTTP2_HEADER_METHOD]: "POST",
          [constants.HTTP2_HEADER_PATH]: `/3/device/${reg.token}`,
          authorization: `bearer ${this.#token()}`,
          "apns-topic": this.#cfg.topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "content-type": "application/json",
        });
      } catch {
        this.#log("apns: request failed to start");
        resolve();
        return;
      }
      let status = 0;
      let body = "";
      req.setEncoding("utf8");
      req.setTimeout(10_000, () => req.close(constants.NGHTTP2_CANCEL));
      req.on("response", (h) => (status = Number(h[constants.HTTP2_HEADER_STATUS])));
      req.on("data", (c: string) => {
        if (body.length < 1000) body += c;
      });
      req.on("error", () => {
        this.#log("apns: stream error");
        resolve();
      });
      req.on("close", () => {
        if (status !== 200) {
          let reason = "";
          try {
            reason = String((JSON.parse(body) as { reason?: unknown }).reason ?? "");
          } catch {}
          this.#log(`apns: status ${status} ${reason.slice(0, 40)}`);
          if (status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") {
            this.#tokens = this.#tokens.filter((t) => t.token !== reg.token);
          }
        }
        resolve();
      });
      req.end(payload);
    });
  }

  close(): void {
    for (const s of this.#sessions.values()) s.close();
    this.#sessions.clear();
  }
}
