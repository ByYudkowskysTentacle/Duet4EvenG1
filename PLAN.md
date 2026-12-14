# Duet4EvenG1: plan

Goal: show Claude Duet activity on Even Realities G1 glasses paired to an iPhone, and send instructions back to Duet from the glasses.

Researched 14 December 2026. Items marked **(verify)** come from third-party sources or are untested and are checked in Phase 0.

## What the research found

| Question | Finding |
|---|---|
| Does Duet have an API, Shortcuts, Siri or App Intents? | No. Documented inputs are the Duet app (typing, voice, share sheet), claude.ai/duet, the Mac app, the Tasks tab and routines. |
| Can Duet call our own tools? | Yes, probably. Duet uses the connectors on the Claude account, and third-party guides and projects (for example `claude-duet-bridge`) report that custom remote MCP connectors work **(verify)**. |
| How does Duet reach the user? | iOS push notifications: morning brief, task done, decision needed. It also checks connected apps "every few hours". |
| Mentra Store? | Poor fit. Mentra ended official G1 support (now Mentra Live and G2 only), its new miniapp SDK is beta, and a pending change hides phone notifications on iOS. |
| Even Hub? | G2 only. No first-party SDK or store for the G1. |
| Can we talk to the G1 directly? | Yes. Even's `EvenDemoApp` (BSD-2-Clause) documents the BLE protocol and includes a Swift `BluetoothManager`: text display, touchbar events, and microphone audio (LC3). |
| Can an iOS app read Duet's notifications? | No. iOS does not let one app read another's notifications. Only the glasses themselves can receive them, through the Even app's notification forwarding. |

## Consequences for the design

1. **Notifications need no code at all as a baseline.** The official Even app can forward Duet's iOS notifications to the G1. That gives short, truncated text with no way to respond.
2. **Anything richer has to be initiated by Duet**, through a custom MCP connector that we host. Duet calls a tool such as `show_on_glasses`, and our relay delivers the text to the glasses.
3. **There is no supported way to push a message into Duet.** MCP is one-directional: Duet calls us, never the reverse. So instructions from the glasses work in two modes:
   - **Answering:** Duet asks a question through the connector and waits for the result. Fast, because Duet is already in the tool call.
   - **Initiating:** a spoken instruction is queued in an inbox that Duet reads the next time it calls the connector – at a check-in, or on a routine we ask it to run. Latency is minutes to hours, not seconds.

   Driving claude.ai/duet with browser automation would give real-time input, but it is fragile and may breach Anthropic's terms, so it is out of scope.

## Architecture

```
Claude Duet (Anthropic cloud)
      │  MCP over HTTPS (OAuth)
      ▼
Relay server ── remote MCP connector + message queue
      │  APNs push / WebSocket
      ▼
iPhone companion app (Swift, CoreBluetooth, background BLE)
      │  BLE, left and right arm
      ▼
Even G1: display, touchbar, microphone
```

### 1. Relay server (remote MCP connector)

Small TypeScript service on Cloudflare Workers (or similar), public HTTPS on port 443, OAuth for the Claude connector, single-user.

| Tool | Purpose |
|---|---|
| `show_on_glasses(text, priority)` | Display a message. Returns delivered / glasses offline. |
| `ask_on_glasses(question, options)` | Show a question, return a ticket id. |
| `get_answer(ticket)` | Return the user's answer, or "pending". Two-step so that no tool call has to block for long. |
| `get_glasses_inbox()` | Return and clear queued voice instructions. |

The relay holds messages only until delivery and keeps no history beyond a short retry window.

### 2. iPhone companion app

Native Swift, built on the `EvenDemoApp` protocol code.

- Connects to both arms and stays alive with the `bluetooth-central` background mode.
- Receives relay messages by APNs push (WebSocket while in the foreground).
- Renders text with the G1's limits: 488 px width, five lines per screen, paged by touchbar tap.
- Input: tap to answer option questions; long-press the left touchbar to record up to 30 seconds, decode LC3, transcribe on-device with Apple's speech framework, show the transcript for confirmation, then send it to the relay.
- Distribution: personal build through TestFlight. No store is involved.

### 3. Duet configuration

- Add the relay as a custom connector on the Claude account.
- Standing instruction to Duet: mirror anything that needs attention to `show_on_glasses`, put quick decisions through `ask_on_glasses`, and read `get_glasses_inbox` at every check-in.
- A routine that reads the inbox on the shortest schedule Duet allows.

Duet's own approval cards for sensitive actions (sending email, payments) stay in the Duet app. The glasses path is for information and low-risk decisions only, and should not become a way around those checks.

## Phases

| Phase | Work | Exit test |
|---|---|---|
| 0. Validate (about a day, no code beyond a stub) | Turn on Duet in the Even app's notification list. Deploy a stub MCP server and confirm Duet lists and calls it. Measure how often Duet reads an inbox tool. Check whether the Even app and a second app can share the BLE connection. | We know which of the assumptions above hold. |
| 1. Relay | MCP server, OAuth, queue, APNs sender, tests. | Duet's `show_on_glasses` call arrives as a push on the phone. |
| 2. Display | Swift BLE layer, pairing, text paging, background delivery. | Duet message appears on the G1 with the phone locked. |
| 3. Answers | `ask_on_glasses` / `get_answer`, touchbar selection. | A Duet question is answered from the glasses without touching the phone. |
| 4. Voice | Mic capture, LC3 decode, transcription, confirm, inbox. | A spoken instruction reaches Duet at its next inbox read. |
| 5. Polish | Quiet hours, reconnection, battery, privacy review. | A week of daily use. |

Phase 0 decides scope. If custom connectors do not work in Duet, the project shrinks to the zero-code notification baseline until Anthropic ships an integration surface.

## Risks

- **Custom connector support in Duet is unconfirmed by Anthropic.** Everything beyond the baseline depends on it.
- **Duet decides when to call tools.** Mirroring relies on it following a standing instruction, so some messages will be missed. The Even app's notification forwarding stays on as a backstop.
- **Inbox latency.** Initiated instructions are slow by design. Worth asking Anthropic for a supported inbound channel.
- **BLE coexistence** with the official Even app, and iOS suspending the companion app in the background.
- **G1 firmware is no longer a moving target for developers**, which helps stability, but protocol gaps have to be filled from community code (MentraOS's archived G1 driver, `even_glasses`).
- **A relay that can put words in front of you and queue instructions for an agent is a sensitive service.** It needs real authentication and should carry as little content as possible.

## Decisions needed

1. **Mac with Xcode and an Apple Developer account** – required for the iOS app. The relay and protocol logic can be built and tested without one.
2. **Relay hosting** – Cloudflare Workers is the proposed default.
3. **Is hours-level latency for initiated voice instructions acceptable**, or is the "answering" mode enough for a first version?

## Sources

- https://apps.apple.com/us/app/claude-duet-by-anthropic/id6803276000
- https://claude.com/resources/articles/claude-duet
- https://claude.com/changelog/claude-duet-out-of-research-preview
- https://support.claude.com/en/articles/17631495-get-started-with-claude-duet
- https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
- https://github.com/calebgrimes/claude-duet-bridge
- https://github.com/even-realities/EvenDemoApp
- https://support.evenrealities.com/hc/en-us/articles/17123717544847-Only-Some-App-Notifications-Are-Received
- https://mentraglass.com/os
- https://docs.mentraglass.com/app-devs/core-concepts/phone
- https://github.com/Mentra-Community/MentraOS/pull/4110
- https://hub.evenrealities.com/
