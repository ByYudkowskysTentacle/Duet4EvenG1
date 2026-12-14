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
