import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { WebSocketServer, WebSocket, type RawData } from "ws";

import { Authenticator, type Role } from "./auth.ts";
import { RelayCore, parsePermissionRequest, type ChannelLink } from "./core.ts";
import { LIMITS } from "./limits.ts";
import { consoleLogger, type Logger } from "./log.ts";
import { NoopPushSender, isApnsDeviceToken, isPushEnvironment, type PushSender } from "./push.ts";
import { PROTOCOL_VERSION, type ActionResult, type RelayToDevice, type RelayToPlugin } from "./types.ts";
import { isBoundedString, isId, isObj, isRequestId, parseJson } from "./validate.ts";

export interface RelayOptions {
  computerToken: string;
  deviceToken: string;
  push?: PushSender;
  log?: Logger;
  now?: () => number;
  /** Interval for the ended-session sweep and WebSocket pings. */
  sweepIntervalMs?: number;
  pingIntervalMs?: number;
  helloTimeoutMs?: number;
}

export interface Relay {
  core: RelayCore;
  server: Server;
  listen(port: number, host: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendEmpty(res: ServerResponse, status: number): void {
  res.writeHead(status, { "content-length": 0, "cache-control": "no-store" });
  res.end();
}

/** Read a JSON body with a hard size cap. */
function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const type = req.headers["content-type"] ?? "";
    if (!/^application\/json\b/i.test(type)) {
      reject(new HttpError(415, "content-type must be application/json"));
      req.resume();
      return;
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new HttpError(413, "body too large"));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > maxBytes) {
        failed = true;
        reject(new HttpError(413, "body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (failed) return;
      const v = parseJson(Buffer.concat(chunks).toString("utf8"));
      if (v === undefined) reject(new HttpError(400, "invalid JSON"));
      else resolve(v);
    });
    req.on("error", () => {
      if (!failed) reject(new HttpError(400, "request error"));
      failed = true;
    });
  });
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

/** Validates device instruction input; returns an error code or undefined. */
function checkInstruction(sessionId: unknown, text: unknown): string | undefined {
  if (!isId(sessionId, LIMITS.idChars)) return "bad_request";
  if (typeof text !== "string" || text.trim().length === 0 || text.length > LIMITS.instructionChars) {
    return "bad_request";
  }
  return undefined;
}

function checkVerdict(sessionId: unknown, requestId: unknown, behavior: unknown): string | undefined {
  if (!isId(sessionId, LIMITS.idChars)) return "bad_request";
  if (!isRequestId(requestId)) return "bad_request";
  if (behavior !== "allow" && behavior !== "deny") return "bad_request";
  return undefined;
}

export function createRelay(opts: RelayOptions): Relay {
  const log = opts.log ?? consoleLogger;
  const push = opts.push ?? new NoopPushSender();
  const auth = new Authenticator(opts.computerToken, opts.deviceToken);
  const core = new RelayCore({ push, log, now: opts.now });
  const helloTimeoutMs = opts.helloTimeoutMs ?? LIMITS.helloTimeoutMs;

  const channelWss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.channelFrameBytes });
  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.deviceFrameBytes });
  const devices = new Set<WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();

  core.subscribe((msg: RelayToDevice) => {
    const text = JSON.stringify(msg);
    for (const ws of devices) if (ws.readyState === WebSocket.OPEN) ws.send(text);
  });

  // ------------------------------------------------------------------ HTTP

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/healthz") {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, "method not allowed");
      sendJson(res, 200, { ok: true });
      return;
    }

    const route = `${method} ${path}`;
    const role: Role | undefined =
      path === "/v1/hooks"
        ? "computer"
        : path === "/v1/sessions" || path === "/v1/alerts" || path.startsWith("/v1/device/")
          ? "device"
          : undefined;
    if (!role) throw new HttpError(404, "not found");
    if (!auth.check(role, req.headers.authorization)) {
      req.resume();
      throw new HttpError(401, "unauthorized");
    }

    switch (route) {
      case "POST /v1/hooks": {
        const body = await readJson(req, LIMITS.hookBodyBytes);
        const out = core.applyHook(body);
        if (!out.ok) throw new HttpError(400, out.error);
        sendEmpty(res, 200); // empty body: never alters Claude's behaviour
        return;
      }
      case "GET /v1/sessions":
        sendJson(res, 200, { sessions: core.snapshot() });
        return;
      case "GET /v1/alerts": {
        const sinceText = url.searchParams.get("since");
        let since = 0;
        if (sinceText !== null) {
          if (!/^\d{1,16}$/.test(sinceText)) throw new HttpError(400, "since must be Unix ms");
          since = Number(sinceText);
        }
        sendJson(res, 200, { alerts: core.alertsSince(since) });
        return;
      }
      case "POST /v1/device/instruction": {
        const b = await readJson(req, LIMITS.deviceBodyBytes);
        if (!isObj(b)) throw new HttpError(400, "body must be a JSON object");
        const bad = checkInstruction(b.session_id, b.text);
        const out: ActionResult = bad
          ? { ok: false, error: "bad_request" }
          : core.instruct(b.session_id as string, b.text as string);
        sendJson(res, bad ? 400 : 200, out);
        return;
      }
      case "POST /v1/device/verdict": {
        const b = await readJson(req, LIMITS.deviceBodyBytes);
        if (!isObj(b)) throw new HttpError(400, "body must be a JSON object");
        const bad = checkVerdict(b.session_id, b.request_id, b.behavior);
        const out: ActionResult = bad
          ? { ok: false, error: "bad_request" }
          : core.verdict(b.session_id as string, b.request_id as string, b.behavior as "allow" | "deny");
        sendJson(res, bad ? 400 : 200, out);
        return;
      }
      case "POST /v1/device/push-token": {
        const b = await readJson(req, LIMITS.deviceBodyBytes);
        if (!isObj(b) || !isApnsDeviceToken(b.token) || !isPushEnvironment(b.environment)) {
          throw new HttpError(400, "expected { token: hex, environment: sandbox|production }");
        }
        push.register({ token: b.token, environment: b.environment });
        log(`push token registered (${b.environment})`);
        sendEmpty(res, 204);
        return;
      }
      default: {
        const known = ["/v1/hooks", "/v1/sessions", "/v1/alerts", "/v1/device/instruction", "/v1/device/verdict", "/v1/device/push-token"];
        throw new HttpError(known.includes(path) ? 405 : 404, known.includes(path) ? "method not allowed" : "not found");
      }
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    handle(req, res).catch((err: unknown) => {
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof HttpError ? err.message : "internal error";
      if (status === 500) log("internal error handling request");
      if (!res.headersSent) {
        // Close the connection for oversized bodies so we stop reading.
        if (status === 413) res.setHeader("connection", "close");
        sendJson(res, status, { error: message });
      }
    });
  });

  // ------------------------------------------------------------ WebSockets

  function reject(socket: Duplex, status: number, text: string): void {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
    const role: Role | undefined =
      path === "/v1/channel" ? "computer" : path === "/v1/device" ? "device" : undefined;
    if (!role) return reject(socket, 404, "Not Found");
    if (!auth.check(role, req.headers.authorization)) return reject(socket, 401, "Unauthorized");
    if (role === "device" && devices.size >= LIMITS.maxDevices) {
      return reject(socket, 503, "Service Unavailable");
    }
    const wss = role === "computer" ? channelWss : deviceWss;
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.set(ws, true);
      ws.on("pong", () => alive.set(ws, true));
      if (role === "computer") onChannel(ws);
      else onDevice(ws);
    });
  });

  function onChannel(ws: WebSocket): void {
    const send = (msg: RelayToPlugin): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(msg));
      return true;
    };
    const link: ChannelLink = {
      send,
      close: (code, reason) => ws.close(code, reason),
    };
    const fail = (code: number, message: string): void => {
      send({ type: "error", message });
      ws.close(code, message.slice(0, 100));
    };
    const helloTimer = setTimeout(() => {
      if (!core.isHello(link)) fail(4000, "hello timeout");
    }, helloTimeoutMs);

    ws.on("message", (data, isBinary) => {
      if (isBinary) return fail(4003, "binary frames not supported");
      const msg = parseJson(rawToString(data));
      if (!isObj(msg) || typeof msg.type !== "string") {
        send({ type: "error", message: "invalid message" });
        return;
      }
      if (!core.isHello(link)) {
        if (msg.type !== "hello") return fail(4000, "expected hello");
        clearTimeout(helloTimer);
        if (msg.protocol !== PROTOCOL_VERSION) return fail(4000, "unsupported protocol version");
        if (!isId(msg.channel_id, LIMITS.idChars)) return fail(4000, "invalid channel_id");
        if (!isBoundedString(msg.cwd, LIMITS.cwdChars)) return fail(4000, "invalid cwd");
        if (msg.session_id !== undefined && !isId(msg.session_id, LIMITS.idChars)) {
          return fail(4000, "invalid session_id");
        }
        const out = core.channelHello(link, {
          channel_id: msg.channel_id,
          cwd: msg.cwd,
          session_id: msg.session_id as string | undefined,
        });
        if (!out.ok) return fail(out.code, out.message);
        send(out.sessionId ? { type: "hello_ok", session_id: out.sessionId } : { type: "hello_ok" });
        return;
      }
      switch (msg.type) {
        case "hello":
          send({ type: "error", message: "duplicate hello" });
          return;
        case "reply": {
          if (!isBoundedString(msg.text, LIMITS.replyChars)) {
            send({ type: "error", message: "invalid reply" });
            return;
          }
          const out = core.channelReply(link, msg.text);
          if (!out.ok) send({ type: "error", message: out.error ?? "reply rejected" });
          return;
        }
        case "permission_request": {
          const req = parsePermissionRequest(msg.request);
          if (!req) {
            send({ type: "error", message: "invalid permission_request" });
            return;
          }
          const out = core.channelPermissionRequest(link, req);
          if (!out.ok) send({ type: "error", message: out.error ?? "permission_request rejected" });
          return;
        }
        case "ack":
          if (isId(msg.message_id, LIMITS.idChars)) core.channelAck(link, msg.message_id);
          return;
        default:
          send({ type: "error", message: "unknown message type" });
      }
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      core.channelClosed(link);
    });
    ws.on("error", () => ws.terminate());
  }

  function onDevice(ws: WebSocket): void {
    devices.add(ws);
    log(`device connected (${devices.size})`);
    ws.send(JSON.stringify({ type: "snapshot", sessions: core.snapshot() } satisfies RelayToDevice));
    const result = (ref: string, out: ActionResult): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const msg: RelayToDevice = out.ok
        ? { type: "result", ref, ok: true }
        : { type: "result", ref, ok: false, error: out.error ?? "bad_request" };
      ws.send(JSON.stringify(msg));
    };
    ws.on("message", (data, isBinary) => {
      if (isBinary) return result("", { ok: false, error: "bad_request" });
      const msg = parseJson(rawToString(data));
      if (!isObj(msg)) return result("", { ok: false, error: "bad_request" });
      const ref = isId(msg.ref, LIMITS.refChars) ? msg.ref : "";
      if (ref === "") return result("", { ok: false, error: "bad_request" });
      if (msg.type === "instruction") {
        if (checkInstruction(msg.session_id, msg.text)) return result(ref, { ok: false, error: "bad_request" });
        return result(ref, core.instruct(msg.session_id as string, msg.text as string));
      }
      if (msg.type === "verdict") {
        if (checkVerdict(msg.session_id, msg.request_id, msg.behavior)) {
          return result(ref, { ok: false, error: "bad_request" });
        }
        return result(
          ref,
          core.verdict(msg.session_id as string, msg.request_id as string, msg.behavior as "allow" | "deny"),
        );
      }
      return result(ref, { ok: false, error: "bad_request" });
    });
    ws.on("close", () => {
      devices.delete(ws);
      log(`device disconnected (${devices.size})`);
    });
    ws.on("error", () => ws.terminate());
  }

  // --------------------------------------------------------------- timers

  const sweepTimer = setInterval(() => core.sweep(), opts.sweepIntervalMs ?? 30_000);
  sweepTimer.unref();
  const pingTimer = setInterval(() => {
    for (const wss of [channelWss, deviceWss]) {
      for (const ws of wss.clients) {
        if (alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        alive.set(ws, false);
        ws.ping();
      }
    }
  }, opts.pingIntervalMs ?? LIMITS.pingIntervalMs);
  pingTimer.unref();

  return {
    core,
    server,
    listen(port, host) {
      return new Promise((resolve, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          resolve(server.address() as AddressInfo);
        });
      });
    },
    close() {
      clearInterval(sweepTimer);
      clearInterval(pingTimer);
      for (const wss of [channelWss, deviceWss]) {
        for (const ws of wss.clients) ws.terminate();
        wss.close();
      }
      push.close();
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
