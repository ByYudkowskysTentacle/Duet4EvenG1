#!/usr/bin/env node
// g1sim: terminal Even G1 simulator and scriptable device client.

import { readFileSync } from "node:fs";

import { DeviceClient, fetchAlerts, resolveSession } from "./client.ts";
import type { RelayMessage, Session } from "./protocol.ts";
import { DEFAULT_COLS, alertLines, allPages, boardLines, detailLines } from "./render.ts";

const HELP = `g1sim - Even G1 glasses simulator (device client for the g1 relay)

Usage:
  g1sim [ui]                                 interactive glasses screen
  g1sim sessions [--json]                    list sessions (status board)
  g1sim show <session> [--json]              one session's last message
  g1sim alerts [--since <ms>] [--json]       recent alerts (REST)
  g1sim watch [--json] [--all] [--count N] [--timeout S]
                                             stream alerts (--all: session updates too)
  g1sim instruct <session> <text...|->       send an instruction ("-" reads stdin)
  g1sim verdict <session> <request_id> allow|deny

<session> is a session id, a unique id prefix, or a unique session name.

Options:
  --url <url>          relay base URL (env G1_RELAY_URL, default http://127.0.0.1:8787)
  --token-file <path>  read the device token from a file (default: env G1_DEVICE_TOKEN)
  --cols <n>           characters per glasses line (default ${DEFAULT_COLS})
  --json               machine-readable output (JSON, or JSON lines for watch)

Exit codes: 0 ok, 1 relay refused the action or timeout, 2 usage/connection error.
`;

interface Opts {
  positional: string[];
  json: boolean;
  all: boolean;
  url: string;
  tokenFile?: string;
  cols: number;
  count?: number;
  timeout?: number;
  since?: number;
  help: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Opts {
  const o: Opts = {
    positional: [],
    json: false,
    all: false,
    url: env.G1_RELAY_URL ?? "http://127.0.0.1:8787",
    cols: DEFAULT_COLS,
    help: false,
  };
  const num = (flag: string, v: string | undefined, min: number): number => {
    if (v === undefined || !/^\d+$/.test(v) || Number(v) < min) throw new UsageError(`${flag} needs an integer >= ${min}`);
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "--json": o.json = true; break;
      case "--all": o.all = true; break;
      case "-h": case "--help": o.help = true; break;
      case "--url": o.url = argv[++i] ?? ""; if (!o.url) throw new UsageError("--url needs a value"); break;
      case "--token-file": o.tokenFile = argv[++i]; if (!o.tokenFile) throw new UsageError("--token-file needs a value"); break;
      case "--cols": o.cols = num(a, argv[++i], 12); break;
      case "--count": o.count = num(a, argv[++i], 1); break;
      case "--timeout": o.timeout = num(a, argv[++i], 1); break;
      case "--since": o.since = num(a, argv[++i], 0); break;
      case "--": o.positional.push(...argv.slice(i + 1)); i = argv.length; break;
      default:
        if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`);
        o.positional.push(a);
    }
  }
  return o;
}

function readToken(o: Opts, env: NodeJS.ProcessEnv): string {
  const t = o.tokenFile ? readFileSync(o.tokenFile, "utf8").trim() : env.G1_DEVICE_TOKEN;
  if (!t) throw new UsageError("no device token: set G1_DEVICE_TOKEN or pass --token-file");
  return t;
}

const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : s + "\n");

function pick(client: DeviceClient, key: string | undefined): Session {
  if (!key) throw new UsageError("missing <session>");
  const r = resolveSession(client.sorted(), key);
  if (typeof r === "string") throw new UsageError(r);
  return r;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
  const env = process.env;
  const o = parseArgs(argv, env);
  if (o.help) {
    out(HELP);
    return 0;
  }
  const [cmd = "ui", ...rest] = o.positional;
  const token = readToken(o, env);

  if (cmd === "alerts") {
    const { alerts } = await fetchAlerts(o.url, token, o.since);
    if (o.json) out(JSON.stringify(alerts));
    else if (alerts.length === 0) out("no alerts");
    else for (const a of alerts) out(allPages(alertLines(a, o.cols), o.cols, a.kind));
    return 0;
  }

  const known = ["ui", "sessions", "show", "watch", "instruct", "verdict"];
  if (!known.includes(cmd)) throw new UsageError(`unknown command "${cmd}"`);

  const client = await DeviceClient.connect(o.url, token);
  try {
    switch (cmd) {
      case "ui": {
        const { runInteractive } = await import("./ui.ts");
        return await runInteractive(client, o.cols);
      }
      case "sessions": {
        const sessions = client.sorted();
        if (o.json) out(JSON.stringify(sessions));
        else out(allPages(boardLines(sessions, Date.now(), -1, o.cols), o.cols, "board"));
        return 0;
      }
      case "show": {
        const s = pick(client, rest[0]);
        if (o.json) out(JSON.stringify(s));
        else out(allPages(detailLines(s, o.cols), o.cols, "detail"));
        return 0;
      }
      case "instruct": {
        const s = pick(client, rest[0]);
        let text = rest.slice(1).join(" ");
        if (text === "-") text = (await readStdin()).replace(/\n+$/, "");
        if (!text.trim()) throw new UsageError("missing instruction text");
        const r = await client.instruct(s.session_id, text);
        out(o.json ? JSON.stringify(r) : r.ok ? `sent to ${s.name}` : `error: ${r.error}`);
        return r.ok ? 0 : 1;
      }
      case "verdict": {
        const s = pick(client, rest[0]);
        const requestId = rest[1];
        const behavior = rest[2];
        if (!requestId) throw new UsageError("missing <request_id>");
        if (behavior !== "allow" && behavior !== "deny") throw new UsageError("behavior must be allow or deny");
        const r = await client.verdict(s.session_id, requestId, behavior);
        out(o.json ? JSON.stringify(r) : r.ok ? `${behavior} sent to ${s.name}` : `error: ${r.error}`);
        return r.ok ? 0 : 1;
      }
      case "watch":
        return await watch(client, o);
    }
    return 2;
  } finally {
    client.close();
  }
}

function watch(client: DeviceClient, o: Opts): Promise<number> {
  return new Promise((resolve) => {
    let alerts = 0;
    const done = (code: number) => {
      clearTimeout(timer);
      resolve(code);
    };
    const timer = o.timeout
      ? setTimeout(() => done(o.count !== undefined && alerts < o.count ? 1 : 0), o.timeout * 1000)
      : undefined;
    if (o.json && o.all) out(JSON.stringify({ type: "snapshot", sessions: client.sorted() }));
    // Signal readiness on stderr so scripts can wait for it without parsing stdout.
    process.stderr.write("watching\n");
    client.on("message", (m: RelayMessage) => {
      if (m.type === "result") return;
      if (m.type !== "alert" && !o.all) return;
      if (o.json) out(JSON.stringify(m));
      else if (m.type === "alert") out(allPages(alertLines(m.alert, o.cols), o.cols, m.alert.kind));
      else if (m.type === "session") out(`[session] ${m.session.name} ${m.session.state}`);
      else out(`[snapshot] ${m.sessions.length} sessions`);
      if (m.type === "alert" && o.count !== undefined && ++alerts >= o.count) done(0);
    });
    client.on("close", () => done(2));
  });
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`g1sim: ${msg}\n`);
    if (err instanceof UsageError) process.stderr.write("try g1sim --help\n");
    process.exit(2);
  },
);
