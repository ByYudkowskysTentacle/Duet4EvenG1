#!/usr/bin/env node
// Writes hooks/hooks.json from hooks/hooks.template.json with the relay URL filled in.
//
// Why this exists: Claude Code interpolates environment variables only into an
// HTTP hook's *headers* (through allowedEnvVars), not into its `url`. A url such
// as "${G1_RELAY_URL}/v1/hooks" is rejected as "Invalid URL" and the hook is
// dropped at load time (checked with `claude plugin validate` and a debug log on
// Claude Code 2.1.346). So the URL is written in literally here, while the token
// stays an environment variable that Claude Code puts into the Authorization header.
// The same URL is passed to the SessionStart command hook (scripts/post-hook.mjs),
// since Claude Code does not run http hooks on SessionStart.
//
// Usage:
//   G1_RELAY_URL=https://relay.example.com node scripts/configure-hooks.mjs
//   node scripts/configure-hooks.mjs --url https://relay.example.com
//   node scripts/configure-hooks.mjs --check      # verify hooks/hooks.json exists and is current
//   node scripts/configure-hooks.mjs --url ... --out /some/dir/hooks.json
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const templatePath = join(root, "hooks", "hooks.template.json");
const PLACEHOLDER = "__G1_RELAY_URL__";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Normalise and check the relay base URL. Returns the URL without a trailing slash. */
export function normaliseRelayUrl(raw) {
  if (!raw || !raw.trim()) throw new Error("no relay URL: set G1_RELAY_URL or pass --url");
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`not a valid URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`relay URL must be http:// or https://, got ${u.protocol}`);
  }
  if (u.username || u.password) throw new Error("relay URL must not contain credentials");
  if (u.search || u.hash) throw new Error("relay URL must not contain a query or fragment");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol === "http:" && !loopback) {
    process.stderr.write(
      `warning: ${u.origin} is plain http; the computer token would cross the network unencrypted. Use https.\n`,
    );
  }
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

export function render(relayUrl) {
  const template = readFileSync(templatePath, "utf8");
  return template.split(PLACEHOLDER).join(relayUrl);
}

function main() {
  const out = arg("--out") ?? join(root, "hooks", "hooks.json");
  if (process.argv.includes("--check")) {
    if (!existsSync(out)) {
      console.error(`${out} is missing: run "npm run configure" with G1_RELAY_URL set`);
      process.exit(1);
    }
    const current = readFileSync(out, "utf8");
    const m = /"url":\s*"([^"]+)\/v1\/hooks"/.exec(current);
    if (!m || current !== render(m[1])) {
      console.error(`${out} does not match hooks/hooks.template.json: run "npm run configure" again`);
      process.exit(1);
    }
    console.log(`${out} is current (relay ${m[1]})`);
    return;
  }
  let url;
  try {
    url = normaliseRelayUrl(arg("--url") ?? process.env.G1_RELAY_URL);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, render(url));
  console.log(`wrote ${out} with relay ${url}/v1/hooks`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
