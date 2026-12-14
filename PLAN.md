# Checking in on Claude Code sessions from Even G1 glasses: plan

Goal: glance at the state of running Claude Code work on Even Realities G1 glasses (paired to an iPhone), be told when a session finishes or needs me, and answer or redirect it without taking the phone out.

Researched 14 December 2026. Items marked **(verify)** are untested assumptions that Phase 0 checks. The earlier Duet-focused plan is summarised at the end.

## Where the work runs, and what each place exposes

| Where | Status out | Instructions in | Approvals |
|---|---|---|---|
| **Local Claude Code session** (terminal, desktop, IDE) | Hooks: `Stop`, `Notification`, `PermissionRequest` and others can POST JSON to a URL, including the session id, folder and Claude's last message | Channels: a local MCP server pushes a message into the running session, and Claude replies through a tool | Channels can relay permission prompts and return allow / deny |
| **Cloud session** (claude.ai/code) | The same hooks, if they are in the repo's project settings and the environment's network policy allows the relay host | No channels. A routine can be started over HTTP with free text, which creates a *new* session | None from outside. Approve in the Claude app |
| **Claude projects, Cowork, Duet** | No hooks or API. Push notifications from the Claude apps only | None | None |

Two limits follow from this table:

- **Local sessions are the only place with real two-way control.** Channels are a research preview, custom channels need the `--dangerously-load-development-channels` flag, and that flag works only in interactive sessions, not headless ones.
- **Claude projects outside Claude Code can only be mirrored**, by letting the official Even app forward the Claude app's notifications to the glasses.

## What it looks like on the glasses

1. **Alerts.** "api-server: finished – migrated 14 tests, 2 failing" or "api-server: wants to run `npm publish`". Arrive on their own.
2. **Status board.** A touchbar gesture shows one line per session: name, state (working / waiting on you / done / failed), time since last activity. Tap to page, select one to read Claude's last message.
3. **Approve or deny.** On a permission alert, right tap allows and left tap denies, after the command itself has been shown. Local sessions only.
4. **Speak to a session.** Long-press, speak, confirm the transcript, and it is delivered to the selected local session. Claude's reply comes back to the display.
5. **Ask across everything.** "What's still running?" is answered from the relay's own records, with no model call. Anything needing reasoning about cloud sessions starts the concierge routine below.

## Architecture

```
Local Claude Code sessions            Cloud sessions
  hooks ──HTTP──┐                       hooks ──HTTP──┐
  g1 channel ◄──WebSocket──┐                          │
                           ▼                          ▼
                        Relay (small hosted service) ◄── fires concierge routine
                           │  APNs push / WebSocket
                           ▼
                 iPhone companion app (Swift, CoreBluetooth)
                           │  BLE, left and right arm
                           ▼
                 Even G1: display, touchbar, microphone
```

### 1. Relay

A small TypeScript service (Cloudflare Workers proposed), single user, token-authenticated.

- Receives hook events and keeps a session table: id, folder or repo, state, last message, pending permission request.
- Holds an outbound WebSocket from each local channel plugin, so the computer never opens an inbound port.
- Pushes to the phone through APNs, and takes answers and transcripts back.
- Stores the last message per session and nothing older.

### 2. Claude Code plugin (`g1`)

One plugin, installed at user scope, with two parts:

- **Hooks** (`type: "http"`): `SessionStart`, `Stop`, `StopFailure`, `Notification` (`permission_prompt`, `idle_prompt`), `SessionEnd`. These are deterministic – they fire whether or not Claude decides to report.
- **Channel server** (Bun, stdio): connects out to the relay, delivers spoken instructions as channel events, exposes a `reply` tool, and declares the permission-relay capability.

Sessions I want to control are started with `claude --dangerously-load-development-channels plugin:g1@…`. Sessions started without the flag still report status through hooks.

### 3. Cloud sessions

- The same HTTP hooks, committed in each repo's `.claude/settings.json`, with the relay host added to the environment's allowed hosts and the token supplied as an environment variable.
- A **concierge routine** with an API trigger. The relay calls `POST /v1/claude_code/routines/{id}/fire` with the transcribed request. The routine's session inspects and messages my other cloud sessions **(verify that routine sessions have the session-management tools)** and posts its answer back to the relay.
- Costs to accept: each request starts a new session, takes tens of seconds at best, draws on subscription usage, and is capped at 30 fires an hour.

### 4. iPhone companion app

Native Swift, built on Even's `EvenDemoApp` protocol code (BSD-2-Clause).

- Both arms connected, kept alive with the `bluetooth-central` background mode; relay messages arrive by APNs.
- Text layout for the G1: 488 px wide, five lines per screen, paged by tap.
- Touchbar for navigation and verdicts; long-press records up to 30 seconds, decoded from LC3 and transcribed on-device.
- Personal build from Xcode. See "Open: Apple Developer account" for what the free tier does and does not allow.

## Phases

| Phase | Work | Exit test |
|---|---|---|
| **0. No-code baseline and checks** (about a day) | Turn on Remote Control push ("Push when actions required", "Push when Claude decides") and enable the Claude app in the Even app's notification list. Try the official Telegram or iMessage channel with notification forwarding as a second route. Confirm a custom channel loads with the development flag on my plan, and that an HTTP hook fires from a cloud session. Check whether the Even app and a second app can share the glasses' BLE connection. | Claude's own notifications show on the G1, and the assumptions above are settled. |
| **1. Relay and hooks** | Relay service, session table, hook configuration, tests. | `curl` to the relay lists my live sessions with correct states. |
| **2. Display** | Swift BLE layer, alerts, status board. | Finishing a session at my desk produces an alert on the glasses with the phone locked. |
| **3. Approvals** | Channel plugin with permission relay, touchbar verdicts. | A permission prompt is allowed and another denied from the glasses. |
| **4. Voice** | Mic capture, transcription, channel delivery, `reply` tool. | A spoken instruction changes what a local session is doing, and its reply appears on the display. |
| **5. Cloud (optional)** | Repo hooks, concierge routine. | A cloud session appears on the status board, and a spoken question about it is answered. |
| **6. Hardening** | Reconnection, battery, quiet hours, security review. | A week of daily use. |

Phases 1 and the plugin half of 3 and 4 can be built and tested in this repository without a Mac. Everything touching the glasses needs one.

## Risks

- **Approving commands on a five-line display.** A long command cannot be read in full at a glance, and an approval is real authority over my machine. Default: deny is always available; allow is offered only after the whole command has been paged through, and never for a configurable list of tools.
- **Voice transcription errors become instructions.** Every transcript is shown and confirmed before it is sent.
- **Channels are a research preview.** The flag, protocol and allowlist may change, and the development flag exists for testing, not as a supported way to run a personal channel long term.
- **The relay sees commands, file paths and Claude's messages.** It is self-hosted, authenticated, keeps only the latest message per session, and has a single user.
- **BLE coexistence** with the official Even app, and iOS suspending the companion app in the background.
- **Cloud control is indirect.** It works through a second session, so it is slow and uses quota.

## Decisions made (14 December 2026)

- **Local sessions first.** Phases 1 to 4 cover them completely. Phase 5 (cloud) is optional and comes last.
- **Approvals from the glasses are in scope**, with voice replies as the fallback if permission relay proves unreliable. Both run through the same channel plugin, so the fallback costs nothing extra.
- **A Mac with Xcode is available.**

## Open: Apple Developer account

| | Free Apple ID | Paid programme (US$99 a year) |
|---|---|---|
| Install on my own iPhone | Yes, but the build expires after 7 days and must be reinstalled from Xcode | Yes, builds last a year |
| Bluetooth to the glasses, including in the background | Yes | Yes |
| Push notifications (APNs) | **No** | Yes |
| TestFlight | No | Yes |

Push is what lets the relay wake the app when a session needs attention while the phone is locked. Without it, alerts arrive reliably only while the app is open, and the fallback is the Even app forwarding the Claude app's own notifications (read-only).

Recommendation: start on the free tier for Phases 0 to 2 to prove the Bluetooth side, and buy the paid account before Phase 3, since approvals are only useful if the prompt reaches the glasses unprompted.

## Earlier plan: Duet

The first version of this plan targeted Claude Duet. Findings that still stand: Duet has no API, Shortcuts or Siri support; its notifications can be mirrored by the Even app; a custom MCP connector could let Duet push text to the glasses and collect answers, but nothing can push a message into Duet in real time. The relay and companion app here would serve that connector unchanged, so Duet can be added later as another source.

Stores: Mentra has ended G1 support and Even Hub is G2 only, so the companion app is a normal iOS app.

## Sources

- https://code.claude.com/docs/en/hooks
- https://code.claude.com/docs/en/channels
- https://code.claude.com/docs/en/channels-reference
- https://code.claude.com/docs/en/remote-control
- https://code.claude.com/docs/en/routines
- https://platform.claude.com/docs/en/api/claude-code/routines-fire
- https://github.com/even-realities/EvenDemoApp
- https://support.evenrealities.com/hc/en-us/articles/17123717544847-Only-Some-App-Notifications-Are-Received
- https://mentraglass.com/os
- https://support.claude.com/en/articles/17631495-get-started-with-claude-duet
