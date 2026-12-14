// Device client for WS /v1/device, plus the REST equivalents.

import { EventEmitter } from "node:events";

import { WebSocket } from "ws";

import type { Alert, RelayMessage, Result, Session } from "./protocol.ts";

export function wsUrl(base: string): string {
  const u = new URL(base);
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new Error(`unsupported URL scheme ${u.protocol}`);
  u.pathname = u.pathname.replace(/\/+$/, "") + "/v1/device";
  u.search = "";
  return u.toString();
}

export function httpUrl(base: string, path: string): string {
  const u = new URL(base);
  if (u.protocol === "ws:") u.protocol = "http:";
  else if (u.protocol === "wss:") u.protocol = "https:";
  const p = new URL(path, "http://x");
  u.pathname = u.pathname.replace(/\/+$/, "") + p.pathname;
  u.search = p.search;
  return u.toString();
}

export class DeviceClient extends EventEmitter<{ message: [RelayMessage]; close: [number] }> {
  readonly sessions = new Map<string, Session>();
  readonly #ws: WebSocket;
  #refN = 0;
  readonly #pending = new Map<string, (r: Result) => void>();

  private constructor(ws: WebSocket) {
    super();
    this.#ws = ws;
    ws.on("message", (data) => {
      let msg: RelayMessage;
      try {
        msg = JSON.parse(data.toString()) as RelayMessage;
      } catch {
        return;
      }
      if (msg.type === "snapshot") {
        this.sessions.clear();
        for (const s of msg.sessions) this.sessions.set(s.session_id, s);
      } else if (msg.type === "session") {
        this.sessions.set(msg.session.session_id, msg.session);
      } else if (msg.type === "result") {
        const done = this.#pending.get(msg.ref);
        if (done) {
          this.#pending.delete(msg.ref);
          done(msg.error !== undefined ? { ok: msg.ok, error: msg.error } : { ok: msg.ok });
        }
      }
      this.emit("message", msg);
    });
    ws.on("close", (code) => {
      for (const done of this.#pending.values()) done({ ok: false, error: "disconnected" });
      this.#pending.clear();
      this.emit("close", code);
    });
  }

  /** Connect and wait for the initial snapshot. */
  static connect(base: string, token: string, timeoutMs = 5000): Promise<DeviceClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl(base), { headers: { authorization: `Bearer ${token}` }, maxPayload: 1024 * 1024 });
      const client = new DeviceClient(ws);
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("timed out waiting for the relay"));
      }, timeoutMs);
      const onMsg = (m: RelayMessage) => {
        if (m.type !== "snapshot") return;
        clearTimeout(timer);
        client.off("message", onMsg);
        resolve(client);
      };
      client.on("message", onMsg);
      ws.on("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        reject(new Error(res.statusCode === 401 ? "unauthorized (check G1_DEVICE_TOKEN)" : `relay answered HTTP ${res.statusCode}`));
        ws.terminate();
      });
      ws.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  #request(msg: Record<string, unknown>, timeoutMs: number): Promise<Result> {
    const ref = `sim-${process.pid}-${++this.#refN}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(ref);
        resolve({ ok: false, error: "timeout" });
      }, timeoutMs);
      this.#pending.set(ref, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.#ws.send(JSON.stringify({ ...msg, ref }));
    });
  }

  instruct(sessionId: string, text: string, timeoutMs = 5000): Promise<Result> {
    return this.#request({ type: "instruction", session_id: sessionId, text }, timeoutMs);
  }

  verdict(sessionId: string, requestId: string, behavior: "allow" | "deny", timeoutMs = 5000): Promise<Result> {
    return this.#request({ type: "verdict", session_id: sessionId, request_id: requestId, behavior }, timeoutMs);
  }

  sorted(): Session[] {
    return [...this.sessions.values()].sort((a, b) => b.updated_at - a.updated_at);
  }

  close(): void {
    this.#ws.close();
  }
}

/**
 * Find a session by exact id, unique id prefix, or unique name.
 * Returns the session or an error message.
 */
export function resolveSession(sessions: Session[], key: string): Session | string {
  const exact = sessions.find((s) => s.session_id === key);
  if (exact) return exact;
  const byPrefix = sessions.filter((s) => s.session_id.startsWith(key));
  if (byPrefix.length === 1) return byPrefix[0]!;
  const byName = sessions.filter((s) => s.name === key && s.state !== "ended");
  if (byName.length === 1) return byName[0]!;
  const matches = byPrefix.length > 1 ? byPrefix : byName;
  if (matches.length > 1) {
    return `"${key}" is ambiguous: ${matches.map((s) => `${s.name} (${s.session_id.slice(0, 8)})`).join(", ")}`;
  }
  return `no session matches "${key}"`;
}

export async function restGet<T>(base: string, path: string, token: string): Promise<T> {
  const res = await fetch(httpUrl(base, path), { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new Error("unauthorized (check G1_DEVICE_TOKEN)");
  if (!res.ok) throw new Error(`relay answered HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function fetchAlerts(base: string, token: string, since?: number): Promise<{ alerts: Alert[] }> {
  return restGet(base, since !== undefined ? `/v1/alerts?since=${since}` : "/v1/alerts", token);
}
