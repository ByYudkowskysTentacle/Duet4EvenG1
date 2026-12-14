import { randomUUID } from "node:crypto";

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ChannelConfig {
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

  return {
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
