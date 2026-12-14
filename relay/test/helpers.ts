import { WebSocket } from "ws";

import { RelayCore, type ChannelLink } from "../src/core.ts";
import { silentLogger } from "../src/log.ts";
import type { PushRegistration, PushSender } from "../src/push.ts";
import { createRelay, type Relay } from "../src/server.ts";
import type { Alert, RelayToPlugin } from "../src/types.ts";

export const COMPUTER = "computer-token-0123456789";
export const DEVICE = "device-token-abcdefghijkl";

export class RecordingPush implements PushSender {
  readonly name = "recording";
  sent: Alert[] = [];
  regs: PushRegistration[] = [];
  register(reg: PushRegistration): void {
    this.regs.push(reg);
  }
  async send(alert: Alert): Promise<void> {
    this.sent.push(alert);
  }
  close(): void {}
}

/** Fake clock for core tests. */
export function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export function makeCore(now?: () => number) {
  const push = new RecordingPush();
  let n = 0;
  const core = new RelayCore({ push, log: silentLogger, now, newId: () => `id-${++n}` });
  const events: unknown[] = [];
  core.subscribe((m) => events.push(m));
  return { core, push, events };
}

export class FakeLink implements ChannelLink {
  sent: RelayToPlugin[] = [];
  closed?: { code: number; reason: string };
  open = true;
  send(msg: RelayToPlugin): boolean {
    if (!this.open) return false;
    this.sent.push(msg);
    return true;
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
    this.open = false;
  }
  last(): RelayToPlugin | undefined {
    return this.sent[this.sent.length - 1];
  }
}

export function hook(event: string, sessionId: string, cwd: string, extra: Record<string, unknown> = {}) {
  return { hook_event_name: event, session_id: sessionId, cwd, transcript_path: "/x.jsonl", ...extra };
}

// ------------------------------------------------------------------- network

export async function startRelay(extra: Partial<Parameters<typeof createRelay>[0]> = {}) {
  const push = new RecordingPush();
  const relay: Relay = createRelay({
    computerToken: COMPUTER,
    deviceToken: DEVICE,
    push,
    log: silentLogger,
    ...extra,
  });
  const addr = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  return { relay, push, base, wsBase };
}

export async function postJson(url: string, token: string | undefined, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? (JSON.parse(text) as any) : undefined };
}

export async function getJson(url: string, token?: string) {
  const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as any) : undefined };
}

/** WebSocket client that queues messages and lets tests await specific ones. */
export class Client {
  readonly ws: WebSocket;
  readonly messages: any[] = [];
  #waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
  closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, token?: string) {
    this.ws = new WebSocket(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    this.ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const i = this.#waiters.findIndex((w) => w.pred(m));
      if (i >= 0) {
        const [w] = this.#waiters.splice(i, 1);
        w!.resolve(m);
      } else {
        this.messages.push(m);
      }
    });
    this.closed = new Promise((resolve) => {
      this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
      this.ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
  }

  send(m: unknown): void {
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }

  next(pred: (m: any) => boolean = () => true, timeoutMs = 2000): Promise<any> {
    const i = this.messages.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.messages.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m: any) => (clearTimeout(t), resolve(m)) };
      const t = setTimeout(() => {
        this.#waiters = this.#waiters.filter((x) => x !== w);
        reject(new Error("timed out waiting for message"));
      }, timeoutMs);
      this.#waiters.push(w);
    });
  }

  ofType(type: string, extra: (m: any) => boolean = () => true, timeoutMs?: number) {
    return this.next((m) => m.type === type && extra(m), timeoutMs);
  }

  close(): void {
    this.ws.close();
  }
}

/** Resolve the HTTP status of a rejected upgrade. */
export function upgradeStatus(url: string, token?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => {
      resolve(101);
      ws.close();
    });
    ws.on("error", (e) => {
      if (!/Unexpected server response/.test(String(e))) reject(e);
    });
  });
}
