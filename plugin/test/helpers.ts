// Test harness: a mock relay WebSocket server, and an MCP client that spawns the
// channel server as a subprocess and records every raw stdout line.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { z } from "zod";

export const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TOKEN = "test-computer-token-6f1d2c";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(
  fn: () => T | undefined | null | false,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

// ---------------------------------------------------------------- mock relay

export interface RelayConn {
  ws: WebSocket;
  path: string;
  auth: string | undefined;
  frames: any[];
  closed: boolean;
}

export class MockRelay {
  conns: RelayConn[] = [];
  /** Every upgrade attempt, accepted or not, with its time. */
  attempts: { at: number; auth: string | undefined }[] = [];
  rejectWith: number | null = null;
  /** Called when a connection sends hello (e.g. to close it with a relay close code). */
  onHello: ((conn: RelayConn) => void) | null = null;
  private wss!: WebSocketServer;
  port = 0;

  static async start(opts: { port?: number; autoPong?: boolean } = {}): Promise<MockRelay> {
    const r = new MockRelay();
    r.wss = new WebSocketServer({
      host: "127.0.0.1",
      port: opts.port ?? 0,
      autoPong: opts.autoPong ?? true,
      verifyClient: (info: { req: IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
        r.attempts.push({ at: Date.now(), auth: info.req.headers.authorization });
        if (r.rejectWith) return cb(false, r.rejectWith);
        cb(true);
      },
    });
    r.wss.on("connection", (ws, req) => {
      const conn: RelayConn = {
        ws,
        path: req.url ?? "",
        auth: req.headers.authorization,
        frames: [],
        closed: false,
      };
      r.conns.push(conn);
      ws.on("message", (d) => {
        const f = JSON.parse(d.toString());
        conn.frames.push(f);
        if (f.type === "hello") r.onHello?.(conn);
      });
      ws.on("close", () => (conn.closed = true));
    });
    await once(r.wss, "listening");
    r.port = (r.wss.address() as AddressInfo).port;
    return r;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get last(): RelayConn | undefined {
    return this.conns[this.conns.length - 1];
  }

  /** Wait for the n-th accepted connection (1-based) to have sent hello. */
  async connection(n = 1): Promise<RelayConn> {
    const c = await waitFor(() => this.conns[n - 1], `relay connection #${n}`);
    await waitFor(() => c.frames.find((f) => f.type === "hello"), `hello on connection #${n}`);
    return c;
  }

  allFrames(): any[] {
    return this.conns.flatMap((c) => c.frames);
  }

  send(conn: RelayConn, frame: unknown): void {
    conn.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
  }

  async close(): Promise<void> {
    for (const c of this.conns) c.ws.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

// ---------------------------------------------------------------- channel server

/** Stdio transport over a spawned child that keeps every raw stdout line. */
class RecordingStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  stdoutLines: string[] = [];
  private buf = "";
  readonly child: ChildProcess;
  constructor(child: ChildProcess) {
    this.child = child;
  }

  async start(): Promise<void> {
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, "");
        this.buf = this.buf.slice(i + 1);
        this.stdoutLines.push(line);
        try {
          this.onmessage?.(JSON.parse(line));
        } catch (e) {
          this.onerror?.(e as Error);
        }
      }
    });
    this.child.on("exit", () => this.onclose?.());
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.child.stdin!.write(JSON.stringify(message) + "\n");
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
  }

  get trailing(): string {
    return this.buf;
  }
}

const ChannelNotification = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
});
const PermissionNotification = z.object({
  method: z.literal("notifications/claude/channel/permission"),
  params: z.object({ request_id: z.string(), behavior: z.enum(["allow", "deny"]) }),
});

export function serverCommand(): { cmd: string; args: string[] } {
  if (process.env.G1_TEST_RUNTIME === "bun") return { cmd: "bun", args: [join(PLUGIN_ROOT, "src", "channel.ts")] };
  return { cmd: process.execPath, args: [join(PLUGIN_ROOT, "dist", "channel.cjs")] };
}

/** Environment for the child with nothing inherited from a surrounding Claude Code session. */
export function baseEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

export class ChannelHarness {
  client!: Client;
  child!: ChildProcess;
  transport!: RecordingStdioTransport;
  stderr = "";
  channelEvents: { content: string; meta?: Record<string, string> }[] = [];
  verdicts: { request_id: string; behavior: string }[] = [];
  exited: { code: number | null; signal: string | null } | null = null;

  static async start(env: Record<string, string | undefined>): Promise<ChannelHarness> {
    const h = new ChannelHarness();
    const { cmd, args } = serverCommand();
    h.child = spawn(cmd, args, { env: baseEnv(env), stdio: ["pipe", "pipe", "pipe"], cwd: PLUGIN_ROOT });
    h.child.stderr!.on("data", (d: Buffer) => (h.stderr += d.toString()));
    h.child.on("exit", (code, signal) => (h.exited = { code, signal }));
    h.transport = new RecordingStdioTransport(h.child);
    h.client = new Client({ name: "g1-test-client", version: "0.0.0" }, { capabilities: {} });
    h.client.setNotificationHandler(ChannelNotification, async (n) => {
      h.channelEvents.push(n.params);
    });
    h.client.setNotificationHandler(PermissionNotification, async (n) => {
      h.verdicts.push(n.params);
    });
    await h.client.connect(h.transport);
    return h;
  }

  get stdoutLines(): string[] {
    return this.transport.stdoutLines;
  }

  /** Every stdout line must be a JSON-RPC 2.0 message, and nothing may be left unterminated. */
  assertStdoutClean(): void {
    for (const line of this.stdoutLines) {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        throw new Error(`non-JSON line on stdout: ${JSON.stringify(line)}`);
      }
      if (msg?.jsonrpc !== "2.0") throw new Error(`non-JSON-RPC line on stdout: ${line}`);
    }
    if (this.transport.trailing.trim() !== "") {
      throw new Error(`unterminated output on stdout: ${JSON.stringify(this.transport.trailing)}`);
    }
  }

  async permissionRequest(params: Record<string, string>): Promise<void> {
    await this.client.notification({
      method: "notifications/claude/channel/permission_request",
      params,
    } as any);
  }

  async reply(text: string) {
    return this.client.callTool({ name: "reply", arguments: { text } });
  }

  async stop(): Promise<void> {
    if (!this.exited) {
      this.child.stdin!.end();
      const t = setTimeout(() => this.child.kill("SIGKILL"), 3000);
      await waitFor(() => this.exited, "channel server exit", 4000).catch(() => {});
      clearTimeout(t);
    }
  }
}

/**
 * Linux only: TCP sockets in LISTEN state owned by a process.
 * Returns null where /proc is unavailable.
 */
export function listeningSockets(pid: number): string[] | null {
  try {
    const inodes = new Set<string>();
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]);
      } catch {
        // fd closed meanwhile
      }
    }
    const listening: string[] = [];
    for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let text = "";
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const row of text.split("\n").slice(1)) {
        const cols = row.trim().split(/\s+/);
        if (cols.length > 9 && cols[3] === "0A" && inodes.has(cols[9])) listening.push(cols[1]);
      }
    }
    return listening;
  } catch {
    return null;
  }
}
