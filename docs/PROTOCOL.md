# Wire protocol

The contract between the relay, the Claude Code plugin, and the device (iPhone app or terminal simulator). Version `1`. All JSON, UTF-8.

## Auth

Two shared secrets, sent as `Authorization: Bearer <token>` on every HTTP request and WebSocket upgrade:

- `G1_COMPUTER_TOKEN` – hooks and the channel plugin.
- `G1_DEVICE_TOKEN` – the phone or simulator.

A token is only valid on its own endpoints. Missing or wrong token: `401`. Compare in constant time.

## Session model

```ts
type SessionState =
  | "idle"                // started, or waiting for a prompt
  | "working"             // a turn is running
  | "waiting_permission"  // a permission prompt is open
  | "waiting_input"       // Claude asked something / idle prompt
  | "done"                // last turn finished normally
  | "failed"              // last turn ended on an API error
  | "ended";              // session closed; dropped after 10 minutes

interface Session {
  session_id: string;
  name: string;            // basename of cwd
  cwd: string;
  state: SessionState;
  last_message?: string;   // Claude's last assistant message, truncated to 2000 chars
  updated_at: number;      // Unix ms
  controllable: boolean;   // a channel is attached, so instructions and verdicts work
  pending_permission?: PermissionRequest;
}

interface PermissionRequest {
  request_id: string;      // five letters, issued by Claude Code
  tool_name: string;
  description: string;
  input_preview: string;
}
```

## Hooks → relay

`POST /v1/hooks` (computer token). Body is the Claude Code hook payload unchanged. The relay reads `hook_event_name`, `session_id`, `cwd`, plus event-specific fields.

Always answer `200` with an **empty body** for an accepted event, so the relay never alters Claude's behaviour. Unknown events are accepted and ignored.

| Event | Effect on state |
|---|---|
| `SessionStart` | create, `idle` |
| `UserPromptSubmit` | `working` |
| `Notification` with `notification_type` `permission_prompt` | `waiting_permission` |
| `Notification` with `notification_type` `idle_prompt` (and other needs-input types) | `waiting_input` |
| `PostToolUse` | `working` (clears a resolved permission prompt) |
| `Stop` | `done`, store `last_assistant_message` |
| `StopFailure` | `failed` |
| `SessionEnd` | `ended` |

An event for an unknown `session_id` creates the session. The exact field carrying the notification type must be checked against the hooks documentation.

## Channel plugin ↔ relay

WebSocket `GET /v1/channel` (computer token). The plugin connects out and reconnects with backoff. JSON text frames, each with a `type`.

Plugin → relay:

```ts
{ type: "hello", protocol: 1, channel_id: string, cwd: string, session_id?: string }
{ type: "reply", text: string }                        // Claude's reply tool
{ type: "permission_request", request: PermissionRequest }
{ type: "ack", message_id: string }                    // instruction was written to the session
```

Relay → plugin:

```ts
{ type: "hello_ok", session_id?: string }
{ type: "instruction", message_id: string, text: string }
{ type: "permission_verdict", request_id: string, behavior: "allow" | "deny" }
{ type: "error", message: string }
```

Binding a channel to a session: use `session_id` from `hello` if present; otherwise the most recently updated non-ended session with the same `cwd` and no channel; otherwise hold the channel and bind when a hook for that `cwd` arrives. One channel per session.

## Device ↔ relay

WebSocket `GET /v1/device` (device token).

Relay → device:

```ts
{ type: "snapshot", sessions: Session[] }               // on connect
{ type: "session", session: Session }                   // any change
{ type: "alert", alert: Alert }
{ type: "result", ref: string, ok: boolean, error?: string }

interface Alert {
  id: string;
  kind: "finished" | "failed" | "needs_input" | "permission" | "reply";
  session_id: string;
  title: string;          // session name
  body: string;           // text to show
  request_id?: string;    // for kind "permission"
  created_at: number;
}
```

Device → relay:

```ts
{ type: "instruction", ref: string, session_id: string, text: string }
{ type: "verdict", ref: string, session_id: string, request_id: string, behavior: "allow" | "deny" }
```

`ref` is chosen by the device and echoed in `result`. Errors: `not_controllable`, `unknown_session`, `no_pending_request`, `stale_request`.

REST equivalents, for a device woken by a push (device token):

- `GET /v1/sessions` → `{ sessions: Session[] }`
- `GET /v1/alerts?since=<ms>` → `{ alerts: Alert[] }` (relay keeps the last 50)
- `POST /v1/device/instruction` `{ session_id, text }` → `{ ok, error? }`
- `POST /v1/device/verdict` `{ session_id, request_id, behavior }` → `{ ok, error? }`
- `POST /v1/device/push-token` `{ token, environment: "sandbox" | "production" }` → `204`

`GET /healthz` needs no token and returns `{ ok: true }`.

## Rules

- A verdict is forwarded only if `request_id` matches the session's current `pending_permission`. After forwarding, or when a hook shows the prompt was resolved elsewhere, the pending request is cleared.
- Every alert is also sent to the push sender (an interface; a no-op unless APNs is configured).
- Instruction text is capped at 4000 characters. Alert `body` is capped at 2000.
- State is in memory. A relay restart loses it and rebuilds from later hooks.

## Behaviour settled during implementation

These refine the sections above and are what the relay, plugin, simulator and iOS client implement.

Hooks

- The hook URL is written into the plugin's hook file by `npm run configure`, because Claude Code interpolates environment variables into hook headers but not URLs. `SessionStart` is sent by a small command forwarder, because that event does not run HTTP hooks.
- Only events in the table create sessions; unknown events are accepted and ignored.
- Needs-input notification types are `idle_prompt`, `elicitation_dialog`, `elicitation_url_dialog` and `agent_needs_input`. `idle_prompt` raises no new alert if the session is already done, failed or waiting.
- `StopFailure` does not overwrite `last_message`.
- A `permission_prompt` notification for a session with no pending channel request raises a `permission` alert **without** `request_id`. Devices show it as "answer at the terminal" and offer neither allow nor deny. If an alert with a `request_id` follows, it replaces the first.

Channel

- `hello_ok` may be sent more than once: without `session_id` while the channel is held or freed, and again with `session_id` each time it is bound (for example after `/clear`).
- Reconnecting with the same `channel_id` replaces the old connection and keeps its session. A different channel claiming a bound session is closed with code `4009`. Other close codes are listed in `relay/README.md`.
- The plugin connects only in sessions started with the channel flag (it checks its parent's command line; `G1_CHANNEL=1|0` overrides), so plain sessions are never shown as controllable.
- `ack` means the instruction was written to the session, and marks it `working`. Claude Code gives no confirmation that the model read it.
- Channel events carry `meta { message_id, via: "g1_glasses" }`. The `reply` tool takes only `text`.
- Limits: plugin frames 256 KiB, `input_preview` 8000 characters, `hello` within 10 seconds.

Device

- Any `snapshot` is a full replacement of the session list and can arrive at any time; it is how ended sessions are removed.
- Extra error codes: `bad_request` and `delivery_failed`. Clients must tolerate unknown codes.
- `result ok` for an instruction means it was forwarded to the computer.
- A verdict whose `request_id` is not the current pending request gets `stale_request`.
- Alert `created_at` values are strictly increasing, and `GET /v1/alerts?since=` returns alerts with `created_at` greater than `since`.
- Limits: device frames and REST bodies 16 KiB; POST bodies must be `application/json`.
- A push carries only the session name and alert kind unless `APNS_INCLUDE_BODY=1`; the device fetches alerts after a push.

## Interrupts, denials and re-binding

Additional hook events:

| Event | Effect |
|---|---|
| `Interrupt` | `idle`, clears any pending permission, no alert. Does not change an `ended` session. Needs Claude Code 2.1.335 or later. |
| `PermissionDenied` | Same as `PostToolUse` and `PostToolUseFailure`: `working`, and clears the pending permission if it is for the same `tool_name`. Fires only for auto-mode denials. |

A pending permission is cleared by `UserPromptSubmit`, `Interrupt`, `Stop`, `StopFailure`, `SessionStart` and `SessionEnd`; by `PostToolUse`, `PostToolUseFailure` and `PermissionDenied` for the same tool; by a newer request; and by a forwarded verdict.

Binding a channel on `hello`, in order:

1. `session_id` names a live session: bind to it. If it already has a channel, close the new one with `4009`. A live channel is never taken.
2. `session_id` is missing, ended or unknown: take the session of a replaced connection with the same `channel_id` if it is live and unbound; otherwise the most recently updated live session with the same `cwd` and no channel.
3. Nothing qualifies: send `hello_ok` without `session_id` and hold the channel.
4. When a live session without a channel receives a hook: a channel whose `hello` named this exact session moves here if it is held or was bound by fallback; otherwise the oldest held channel with a matching `cwd` binds.
5. `SessionEnd` frees the session's channel, which is then held for rule 4.

This exists because the channel process keeps the session id it was started with, so after `/clear` a reconnect names a dead session.

Known limitation: with two sessions in the same folder, a channel that connects before its own session's first hook can be bound by fallback to the other session until that hook arrives. An instruction sent in that window would reach the wrong session.
