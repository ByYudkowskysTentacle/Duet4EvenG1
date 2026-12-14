#!/usr/bin/env node
// Forwards one hook payload (JSON on stdin) to the relay: POST <url> with the
// computer token as a Bearer header. Used only for SessionStart, because Claude
// Code runs only `command` and `mcp_tool` hooks on that event, not `http` ones
// (hooks reference, "SessionStart"). The hook is declared with "async": true,
// so it never delays the session.
//
// Usage: node post-hook.mjs <relay-hooks-url>      (token from G1_COMPUTER_TOKEN)
//
// It always exits 0 and writes nothing to stdout, so a relay outage cannot block
// or alter the session. Failures go to stderr (seen in `claude --debug`), without the token.

const url = process.argv[2];
const token = process.env.G1_COMPUTER_TOKEN?.trim();
const TIMEOUT_MS = 2000;

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (!url || !token) {
    process.stderr.write("g1 post-hook: relay URL or G1_COMPUTER_TOKEN missing; not sent\n");
    return;
  }
  const body = await readStdin();
  try {
    JSON.parse(body);
  } catch {
    process.stderr.write("g1 post-hook: stdin is not JSON; not sent\n");
    return;
  }
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.arrayBuffer().catch(() => {});
    if (!res.ok) process.stderr.write(`g1 post-hook: relay answered HTTP ${res.status}\n`);
  } catch (e) {
    process.stderr.write(`g1 post-hook: relay unreachable (${e?.name ?? "error"})\n`);
  }
}

main().finally(() => process.exit(0));
