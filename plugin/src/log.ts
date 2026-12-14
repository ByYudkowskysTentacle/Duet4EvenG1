// Logging for the channel server.
//
// stdout belongs to the MCP stdio transport: anything else written there
// corrupts the protocol stream and Claude Code drops the server. Every log line
// therefore goes to stderr, and the console methods that default to stdout are
// redirected to stderr as a guard against a stray console.log in a dependency.

let secrets: string[] = [];

/** Register values (the computer token) that must never appear in a log line. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4 && !secrets.includes(value)) secrets.push(value);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  return out;
}

function write(level: string, parts: unknown[]): void {
  const text = parts
    .map((p) => (typeof p === "string" ? p : p instanceof Error ? p.message : safeJson(p)))
    .join(" ");
  process.stderr.write(`[g1-channel] ${level} ${redact(text)}\n`);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = {
  info: (...parts: unknown[]) => write("info", parts),
  warn: (...parts: unknown[]) => write("warn", parts),
  error: (...parts: unknown[]) => write("error", parts),
  debug: (...parts: unknown[]) => {
    if (process.env.G1_DEBUG) write("debug", parts);
  },
};

/** Send console.log/info/debug to stderr so nothing but MCP frames reaches stdout. */
export function guardStdout(): void {
  const toStderr = (...args: unknown[]) => write("console", args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}
