import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

export interface ChannelConfig {
  /** ws:// or wss:// URL of the relay's /v1/channel endpoint, or null if G1_RELAY_URL is unusable. */
  channelUrl: string | null;
  token: string | null;
  /** Problems that keep the relay connection from starting. Empty when ready. */
  problems: string[];
  /** Session id Claude Code gives stdio MCP servers (CLAUDE_CODE_SESSION_ID), if any. */
  sessionId?: string;
  cwd: string;
  /** Stable for the life of this process, so the relay can recognise a reconnect. */
  channelId: string;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  /** Interval between WebSocket pings; 0 disables the heartbeat. */
  heartbeatMs: number;
  /** Outbound frames kept while the relay is unreachable. */
  maxQueue: number;
  /** Whether this session opted the g1 channel in, and how that was decided. */
  channelActive: boolean;
  channelActiveReason: string;
}

/**
 * Claude Code starts the plugin's MCP server in every session where the plugin
 * is enabled, but delivers channel events only when the session opted it in with
 * --dangerously-load-development-channels (or --channels). Nothing in the MCP
 * handshake says which, and Claude Code drops undeliverable events silently, so
 * the server checks its parent's command line. Without this, a plain `claude`
 * session would show as controllable and ack instructions that never arrive.
 *
 * G1_CHANNEL=1 forces the channel on, G1_CHANNEL=0 off. If the parent's command
 * line cannot be read, the channel stays on (the old behaviour).
 */
export function detectChannelActive(env: NodeJS.ProcessEnv, parentArgs: string | null): { active: boolean; reason: string } {
  if (env.G1_CHANNEL === "1") return { active: true, reason: "G1_CHANNEL=1" };
  if (env.G1_CHANNEL === "0") return { active: false, reason: "G1_CHANNEL=0" };
  if (parentArgs === null) return { active: true, reason: "parent command line unreadable; assuming the channel is enabled" };
  const flag = /(^|\s)--(dangerously-load-development-channels|channels)(=|\s|$)/.test(parentArgs);
  const names = /(^|[\s=,])(plugin:g1@\S+|server:g1)(?=$|[\s,])/.test(parentArgs);
  if (flag && names) return { active: true, reason: "session started with the g1 channel enabled" };
  return {
    active: false,
    reason: "session was not started with --dangerously-load-development-channels plugin:g1@... (or --channels)",
  };
}

/** Command line of the parent process (Claude Code), or null if it cannot be read. */
export function readParentArgs(ppid: number = process.ppid): string | null {
  try {
    const raw = readFileSync(`/proc/${ppid}/cmdline`, "utf8");
    if (raw) return raw.split("\0").join(" ").trim();
  } catch {
    // not Linux: fall through to ps (macOS)
  }
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(ppid)], { encoding: "utf8", timeout: 2000 }).trim() || null;
  } catch {
    return null;
  }
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Turn G1_RELAY_URL (http(s)://host[/prefix] or ws(s)://...) into the channel
 * WebSocket URL: same host and path prefix, with /v1/channel appended.
 */
export function toChannelUrl(relayUrl: string): string {
  const u = new URL(relayUrl.trim());
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol !== "ws:" && u.protocol !== "wss:") {
    throw new Error(`unsupported scheme ${u.protocol}`);
  }
  u.pathname = u.pathname.replace(/\/+$/, "") + "/v1/channel";
  u.search = "";
  u.hash = "";
  return u.toString();
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  parentArgs: string | null = readParentArgs(),
): ChannelConfig {
  const problems: string[] = [];
  let channelUrl: string | null = null;
  const relay = env.G1_RELAY_URL?.trim();
  if (!relay) {
    problems.push("G1_RELAY_URL is not set");
  } else {
    try {
      channelUrl = toChannelUrl(relay);
    } catch (e) {
      problems.push(`G1_RELAY_URL is not a usable URL (${(e as Error).message})`);
    }
  }
  const token = env.G1_COMPUTER_TOKEN?.trim() || null;
  if (!token) problems.push("G1_COMPUTER_TOKEN is not set");

  const sessionId = env.CLAUDE_CODE_SESSION_ID?.trim() || undefined;
  const cwd = env.CLAUDE_PROJECT_DIR?.trim() || process.cwd();
  const reconnectMinMs = Math.max(1, intEnv(env, "G1_RECONNECT_MIN_MS", 500));
  const reconnectMaxMs = Math.max(reconnectMinMs, intEnv(env, "G1_RECONNECT_MAX_MS", 30_000));

  const { active, reason } = detectChannelActive(env, parentArgs);
  return {
    channelActive: active,
    channelActiveReason: reason,
    channelUrl,
    token,
    problems,
    sessionId,
    cwd,
    channelId: randomUUID(),
    reconnectMinMs,
    reconnectMaxMs,
    heartbeatMs: intEnv(env, "G1_HEARTBEAT_MS", 30_000),
    maxQueue: Math.max(1, intEnv(env, "G1_MAX_QUEUE", 50)),
  };
}
