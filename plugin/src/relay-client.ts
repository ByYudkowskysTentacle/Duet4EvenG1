import WebSocket from "ws";
import { log } from "./log.ts";
import { MAX_FRAME_BYTES, PROTOCOL_VERSION, parseInbound } from "./protocol.ts";
import type { InboundFrame, OutboundFrame } from "./protocol.ts";

export interface RelayClientOptions {
  url: string;
  token: string;
  channelId: string;
  cwd: string;
  sessionId?: string;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  heartbeatMs: number;
  maxQueue: number;
  onFrame: (frame: InboundFrame) => void;
}

export type SendResult = "sent" | "queued" | "too_large";

/** Close codes the relay uses on purpose (relay/README.md, "Behaviour notes"). */
const CLOSE_CODES: Record<number, string> = {
  4000: "bad or missing hello",
  4001: "replaced by a newer connection with the same channel_id",
  4002: "duplicate hello",
  4003: "binary frame",
  4008: "too many unbound channels",
  4009: "session already has a channel (another Claude Code process is attached to it)",
  1009: "frame too large",
};

/**
 * Outbound-only WebSocket client for the relay's /v1/channel endpoint.
 *
 * - Connects out with the computer token as a Bearer header; never listens on a port.
 * - Sends `hello` first on every connection, then flushes frames queued while offline.
 * - Reconnects forever with capped, jittered exponential backoff.
 * - Pings on an interval and drops a connection that stops answering.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastSeen = 0;
  private queue: OutboundFrame[] = [];
  private stopped = false;
  private lastFailure = "";
  private readonly opts: RelayClientOptions;

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {
        // already closed
      }
    }
  }

  /** Send now if connected, otherwise keep it for the next connection. */
  send(frame: OutboundFrame): SendResult {
    const text = JSON.stringify(frame);
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) {
      // The relay would close the socket with 1009; drop this frame instead.
      log.warn(`dropping ${frame.type} frame of ${Buffer.byteLength(text)} bytes (limit ${MAX_FRAME_BYTES})`);
      return "too_large";
    }
    if (this.connected && this.ws) {
      this.ws.send(text);
      return "sent";
    }
    this.queue.push(frame);
    if (this.queue.length > this.opts.maxQueue) {
      const dropped = this.queue.shift();
      log.warn(`outbound queue full; dropped oldest ${dropped?.type} frame`);
    }
    return "queued";
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.opts.url, {
      headers: { Authorization: `Bearer ${this.opts.token}` },
      handshakeTimeout: 10_000,
      // Never follow redirects: a redirect could carry the token to another host.
      followRedirects: false,
    });
    this.ws = ws;

    ws.on("open", () => {
      log.debug(`connected to relay ${this.opts.url}`);
      this.lastSeen = Date.now();
      const hello: OutboundFrame = {
        type: "hello",
        protocol: PROTOCOL_VERSION,
        channel_id: this.opts.channelId,
        cwd: this.opts.cwd,
        ...(this.opts.sessionId ? { session_id: this.opts.sessionId } : {}),
      };
      ws.send(JSON.stringify(hello));
      const pending = this.queue;
      this.queue = [];
      for (const f of pending) ws.send(JSON.stringify(f));
      if (pending.length) log.info(`flushed ${pending.length} queued frame(s)`);
      this.startHeartbeat(ws);
    });

    ws.on("message", (data, isBinary) => {
      this.lastSeen = Date.now();
      if (isBinary) {
        log.warn("ignoring binary frame from relay");
        return;
      }
      const parsed = parseInbound(data.toString());
      if ("error" in parsed) {
        log.warn(`ignoring frame from relay: ${parsed.error}`);
        return;
      }
      if (parsed.frame.type === "hello_ok") {
        // The relay accepted us: the next outage starts again from the shortest
        // delay, and its first failure is logged again.
        if (this.attempt > 0 || this.lastFailure) log.info(`connected to relay ${this.opts.url}`);
        this.attempt = 0;
        this.lastFailure = "";
      }
      try {
        this.opts.onFrame(parsed.frame);
      } catch (e) {
        log.error("frame handler failed:", e);
      }
    });

    ws.on("pong", () => {
      this.lastSeen = Date.now();
    });

    // Only the first failure of each attempt is reported (ws can raise several).
    let failed = false;
    const fail = (msg: string) => {
      if (failed) return;
      failed = true;
      this.noteFailure(msg);
    };

    ws.on("unexpected-response", (_req, res) => {
      fail(
        `relay refused the WebSocket upgrade with HTTP ${res.statusCode}` +
          (res.statusCode === 401 ? " (check G1_COMPUTER_TOKEN)" : ""),
      );
      res.resume();
      ws.terminate();
    });

    ws.on("error", (err) => {
      fail(`relay connection error: ${err.message}`);
    });

    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return; // superseded or stopped
      this.stopHeartbeat();
      this.ws = null;
      if (this.stopped) return;
      const meaning = CLOSE_CODES[code];
      if (meaning) {
        // The relay closed us on purpose: report it (once per kind) and back off as usual.
        this.noteFailure(`relay closed the channel: ${code} ${meaning}${reason.length ? ` (${reason.toString()})` : ""}`);
      } else {
        log.debug(`relay connection closed (code ${code})`);
      }
      this.scheduleReconnect();
    });
  }

  /** Log a failure once per distinct message, so a long outage does not flood stderr. */
  private noteFailure(msg: string): void {
    if (msg !== this.lastFailure) log.warn(msg);
    this.lastFailure = msg;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const { reconnectMinMs: min, reconnectMaxMs: max } = this.opts;
    const base = Math.min(max, min * 2 ** Math.min(this.attempt, 30));
    const delay = Math.min(max, Math.round(base * (0.75 + Math.random() * 0.5)));
    this.attempt++;
    log.debug(`reconnecting in ${delay} ms (attempt ${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    const every = this.opts.heartbeatMs;
    if (!every) return;
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastSeen > every * 2.5) {
        log.warn("relay stopped answering pings; reconnecting");
        ws.terminate();
        return;
      }
      try {
        ws.ping();
      } catch {
        // close handler will reconnect
      }
    }, every);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}
