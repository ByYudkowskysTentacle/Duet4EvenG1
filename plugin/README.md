# g1: Claude Code plugin for Even G1 glasses

This plugin connects your local Claude Code sessions to the G1 relay (`../relay`), so you can check on them from Even G1 glasses through the iPhone companion app. It has two parts:

- **Hooks** report each session's state to the relay: started, working, waiting for permission or input, finished, failed, ended. They run in every session where the plugin is enabled, with or without the channel.
- **Channel server** (`g1`) lets the glasses talk back: spoken instructions arrive in the session, Claude answers with a `reply` tool, and permission prompts can be allowed or denied from the glasses. It works only in interactive sessions you start with the development-channels flag (see below).

The wire protocol is in `../docs/PROTOCOL.md`.

## Requirements

- macOS with Claude Code 2.1.346 or later, signed in with a claude.ai account or a Console API key. Channels are a research preview and are not available on Bedrock, Vertex or Foundry; Team and Enterprise organisations must enable them (`channelsEnabled`).
- Node.js 22.18 or later on the `PATH` that Claude Code sees (`node --version`). Hooks and the channel server both start `node`.
- A running relay reachable over HTTPS (see `../relay/README.md`).

## Install

```bash
cd /path/to/Duet4EvenG1/plugin

# 1. Settings: put these in ~/.zshrc (or wherever your shell exports variables),
#    so every terminal that starts `claude` has them.
export G1_RELAY_URL="https://your-relay.example.ts.net"   # relay base URL, no trailing /v1/...
export G1_COMPUTER_TOKEN="…"                             # the relay's computer token

# 2. Write hooks/hooks.json with your relay URL (see "Why a configure step" below).
#    Run it again whenever G1_RELAY_URL changes.
node scripts/configure-hooks.mjs

# 3. Add this folder as a local marketplace and install the plugin from it, at user scope.
claude plugin marketplace add "$PWD"
claude plugin install g1@g1-local
```

Because the marketplace is a local folder, Claude Code loads the plugin in place from this directory, so `hooks/hooks.json` and `dist/channel.cjs` are read from here at every session start. No `npm install` is needed to run it: `dist/channel.cjs` is a self-contained bundle. You need `npm ci` only to rebuild or run the tests.

Check the result with `claude plugin validate .claude-plugin/plugin.json`: it should list nine `http` hooks and one `SessionStart command` hook pointing at your relay, and the `g1` MCP server.

### Environment variables

| Variable | Used by | Purpose |
| :- | :- | :- |
| `G1_RELAY_URL` | `configure-hooks.mjs`, channel server | Relay base URL, such as `https://relay.example.com`. The channel connects to `wss://…/v1/channel`; hooks POST to `https://…/v1/hooks`. |
| `G1_COMPUTER_TOKEN` | hooks, channel server | Sent as `Authorization: Bearer …`. Hooks read it through `allowedEnvVars`; it is never written to a file by this plugin. |

Optional: `G1_CHANNEL=1`/`0` (override the channel opt-in detection described below), `G1_DEBUG=1` (more stderr logging), `G1_RECONNECT_MIN_MS` / `G1_RECONNECT_MAX_MS` (backoff, default 500 ms to 30 s), `G1_HEARTBEAT_MS` (ping interval, default 30 s, `0` turns it off).

Claude Code must be started from a shell that has both variables. Apps launched from the Dock do not read `~/.zshrc`.

### Why a configure step

Claude Code interpolates environment variables into an HTTP hook's **headers** only (through `allowedEnvVars`), not into its `url`. A url like `${G1_RELAY_URL}/v1/hooks` is reported as `Invalid http hook (url: Invalid URL); entry ignored at runtime`. So `configure-hooks.mjs` copies `hooks/hooks.template.json` to `hooks/hooks.json` with the URL written in. The token stays in your environment. `hooks/hooks.json` is git-ignored; edit the template, not the generated file.

## Start a session you can control from the glasses

```bash
claude --dangerously-load-development-channels plugin:g1@g1-local
```

- Choose **I am using this for local development** at the warning. The startup notice then says messages from `plugin:g1@g1-local` inject directly into the session.
- This works only in an **interactive** session. With `-p` or the Agent SDK the flag is ignored and the channel does not register (hooks still report status).
- During the research preview a custom channel is not on the approved allowlist, so `--channels plugin:g1@g1-local` alone will not register it.
- Sessions started with plain `claude` still report their state through the hooks; they just can't receive instructions or verdicts. Claude Code starts the `g1` MCP server in those sessions too, but would silently drop its channel events, so the server reads its parent's command line (`/proc` on Linux, `ps` on macOS) and connects to the relay only when it finds `--dangerously-load-development-channels` (or `--channels`) naming `plugin:g1@…`. Set `G1_CHANNEL=1` to force it on or `G1_CHANNEL=0` to force it off; if the command line can't be read, it connects.
- Permission prompts are relayed only in sessions where a dialog actually opens. In auto mode, the classifier decides most calls instead.

## How it behaves

**Hooks** (`hooks/hooks.template.json`): `UserPromptSubmit`, `Notification`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`, `Stop`, `StopFailure`, `Interrupt` (needs Claude Code 2.1.335 or later; fires when you press `Esc`, since `Stop` does not) and `SessionEnd` are `type: "http"` hooks that POST the unchanged hook payload to `<relay>/v1/hooks`. `SessionStart` is an `async` command hook running `scripts/post-hook.mjs`, because Claude Code runs only command and MCP-tool hooks on that event. All are observers: no `onFailure`, timeouts of 3 s (1 s for `SessionEnd`, which shares a 1.5 s budget), and a failed or unreachable relay is a non-blocking error that Claude Code ignores. If the relay host accepts connections but never answers, each hook can delay the session by up to its timeout; a refused connection costs nothing noticeable.

**Channel server** (`src/`, bundled to `dist/channel.cjs`):

- Opens one outbound WebSocket to `<relay>/v1/channel` with the computer token and sends `hello` with a `channel_id` (stable for the process), the project folder, and the `CLAUDE_CODE_SESSION_ID` Claude Code gives stdio MCP servers. It never listens on a port.
- Reconnects forever with jittered exponential backoff (500 ms doubling up to 30 s), keeping the same `channel_id`. Frames written while offline (replies, permission requests, acks) are queued (up to 50) and sent after the next `hello`.
- Relay `instruction` → `notifications/claude/channel` event, then `ack`. A repeated `message_id` is acked again but not delivered twice.
- `reply` tool → `reply` frame (cut at 4000 characters). `notifications/claude/channel/permission_request` → `permission_request` frame. Relay `permission_verdict` → `notifications/claude/channel/permission`.
- `hello_ok` may arrive many times (bound, released after `/clear` or `SessionEnd`, rebound); each one is only logged. Deliberate relay close codes (4000–4009, 1009) are logged once and retried with backoff.
- Writes only MCP frames to stdout; logs go to stderr (visible with `claude --debug`), and the token is redacted from every log line.
- Exits when Claude Code closes its stdin.

**Trust boundary.** The relay is the sender gate. It authenticates the phone with `G1_DEVICE_TOKEN`, and the plugin's socket is itself authenticated with `G1_COMPUTER_TOKEN` over a connection the plugin opened. So the channel server treats every frame on that socket as coming from you, without a second sender allowlist, and declares the permission-relay capability. Anyone holding the device token can instruct your sessions and approve tool calls: keep both tokens secret and the relay behind TLS.

## Development

```bash
npm ci
npm run typecheck
npm run build          # rebuild dist/channel.cjs after changing src/ (a test fails if it is stale)
npm test               # channel server vs a mock relay, plugin files, claude plugin validate, real relay in ../relay
npm run test:bun       # the channel tests again, running src/channel.ts under Bun
npm run test:cli       # also runs `claude -p` against a mock model API to check the hooks fire (no real model call)
npm run test:interactive  # real interactive Claude Code in a pty with a mock model API: channel, permission relay, reply
```

`test:interactive` needs python3 and network access for Claude Code's feature flags; without them Claude Code reports that channels are unavailable.

## Manual checklist on your Mac

These need your real account and session; they cannot be checked in CI.

1. `claude plugin list` shows `g1@g1-local` enabled, and `claude plugin validate .claude-plugin/plugin.json` passes with your relay URL in every hook.
2. Start `claude --dangerously-load-development-channels plugin:g1@g1-local` in a project. The development-channel warning appears; after accepting, the startup notice names `plugin:g1@g1-local` and does not say channels are unavailable or blocked.
3. `/mcp` shows `plugin:g1:g1` connected, and `claude --debug` logs `starting (session started with the g1 channel enabled)` from the server (this checks the macOS `ps` detection). In a session started without the flag, the session must not be `controllable`. `curl -H "Authorization: Bearer $G1_DEVICE_TOKEN" $G1_RELAY_URL/v1/sessions` lists the session with `"controllable": true`.
4. Type a prompt: the session goes to `working`, and to `done` with Claude's last message when it finishes.
5. From the phone or simulator, send an instruction. It appears in the terminal as `← g1: …`, Claude acts on it, and its `reply` shows on the glasses as one or two short plain sentences.
6. Switch to manual permissions (`Shift+Tab` until it shows manual mode) and ask for something that needs approval, such as a Bash command. The prompt reaches the glasses with the command; deny it there and the terminal dialog closes with the call refused. Repeat and allow it.
7. Answer a relayed prompt at the terminal first: the glasses' later verdict must have no effect.
8. Stop the relay mid-session: the session keeps working with no errors in its transcript (`claude --debug` logs the failed hooks). Start the relay again: the channel reconnects within 30 s and `controllable` is true again.
9. `/clear`, then send an instruction: it still reaches the session (the relay rebinds the channel to the new session id).
10. Quit Claude Code: no `node …/dist/channel.cjs` process is left (`pgrep -fl channel.cjs`).
