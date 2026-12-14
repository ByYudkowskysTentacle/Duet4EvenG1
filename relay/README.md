# g1 relay

Small single-user service between local Claude Code sessions and the Even G1 companion device. Implements [docs/PROTOCOL.md](../docs/PROTOCOL.md) version 1. Node 22.18+ runs the TypeScript sources directly (type stripping); there is no build step. The only runtime dependency is `ws`.

## Run

```sh
cd relay
npm install
export G1_COMPUTER_TOKEN="$(openssl rand -hex 24)"   # hooks + channel plugin
export G1_DEVICE_TOKEN="$(openssl rand -hex 24)"     # phone / simulator
npm start                                            # listens on 127.0.0.1:8787
```

Tests and type-check:

```sh
npm test
npm run typecheck
```

## Configure

| Variable | Default | Notes |
|---|---|---|
| `G1_COMPUTER_TOKEN` | required | At least 16 characters, no whitespace. Valid only on `/v1/hooks` and `/v1/channel`. |
| `G1_DEVICE_TOKEN` | required | At least 16 characters, must differ from the computer token. Valid only on the device endpoints. |
| `PORT` | `8787` | |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` only behind TLS (see below). |
| `G1_LOG` | | `quiet` disables logging. Logs never contain tokens, message text, commands or full session ids. |
| `APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC` | unset | Set all four to enable APNs push (token-based `.p8` auth, HTTP/2). Set none for the no-op sender. A partial set refuses to start. |
| `APNS_INCLUDE_BODY` | unset | `1` puts the first 200 characters of the alert text in the push. By default a push carries only the session name and the alert kind, so message text does not pass through Apple; the app fetches details with `GET /v1/alerts`. |

The relay refuses to start if either token is missing, shorter than 16 characters, or both are the same.

## Endpoints at a glance

| Endpoint | Token | Purpose |
|---|---|---|
| `GET /healthz` | none | `{ ok: true }` |
| `POST /v1/hooks` | computer | Claude Code hook payload, unchanged. Always `200` with an empty body when accepted. Max 2 MiB. |
| `WS /v1/channel` | computer | Channel plugin: `hello`, `reply`, `permission_request`, `ack` in; `hello_ok`, `instruction`, `permission_verdict`, `error` out. |
| `WS /v1/device` | device | `snapshot` on connect, then `session`, `alert`, `result`; accepts `instruction` and `verdict`. |
| `GET /v1/sessions` | device | `{ sessions }` |
| `GET /v1/alerts?since=<ms>` | device | `{ alerts }`, last 50 kept |
| `POST /v1/device/instruction` | device | `{ session_id, text }` → `{ ok, error? }` |
| `POST /v1/device/verdict` | device | `{ session_id, request_id, behavior }` → `{ ok, error? }` |
| `POST /v1/device/push-token` | device | `{ token, environment }` → `204` |

Hook configuration for Claude Code (user `settings.json` or the plugin's hooks), one entry per event – `SessionStart`, `UserPromptSubmit`, `Notification`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`, `Interrupt`, `Stop`, `StopFailure`, `SessionEnd`:

```json
{
  "type": "http",
  "url": "http://127.0.0.1:8787/v1/hooks",
  "timeout": 5,
  "headers": { "Authorization": "Bearer $G1_COMPUTER_TOKEN" },
  "allowedEnvVars": ["G1_COMPUTER_TOKEN"]
}
```

Quick check with curl:

```sh
curl -s -X POST localhost:8787/v1/hooks -H "authorization: Bearer $G1_COMPUTER_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"hook_event_name":"Stop","session_id":"demo","cwd":"/tmp/demo","last_assistant_message":"hi"}'
curl -s localhost:8787/v1/sessions -H "authorization: Bearer $G1_DEVICE_TOKEN"
```

## Behaviour notes (beyond PROTOCOL.md)

- **Binding.** A channel that reconnects with the same `channel_id` replaces the old connection and keeps its session. A `session_id` in `hello` naming a live session binds to it exactly; if that session already has a channel, the new one is closed with code `4009`. A `session_id` naming an ended or unknown session (the plugin keeps its spawn-time id after `/clear`) falls back to the replaced connection's session, then to the cwd rule; if nothing qualifies the channel is held and binds to the next session in that cwd that gets a hook. An unknown id is remembered: when that session's first hook arrives, the channel moves to it from a fallback binding. Fallback never takes a session that has a channel. On `SessionEnd` the channel is released and held again. The plugin gets `{type:"hello_ok"}` without `session_id` when it is released, and `{type:"hello_ok", session_id}` whenever it is (re)bound or moved.
- **Interrupt** (Esc, a denial, a rewind; `Stop` does not fire) sets the session to `idle` and clears the pending request, with no alert. **PermissionDenied** (auto-mode classifier denial) behaves like `PostToolUse`: back to `working`, clearing a pending request for the same tool.
- **Close codes:** `4000` bad or missing hello (10 s timeout), `4001` replaced by a newer connection, `4002` duplicate hello, `4003` binary frame, `4008` too many unbound channels, `4009` session already has a channel, `1009` frame too large (256 KiB channel, 16 KiB device).
- **Verdicts** are forwarded only when `request_id` equals the session's current pending request. A mismatched id, or one already resolved, gets `stale_request`; no pending request gets `no_pending_request`.
- **Pending requests are cleared** by a forwarded verdict, a newer request, or the hooks `UserPromptSubmit`, `PostToolUse`/`PostToolUseFailure`/`PermissionDenied` for the same tool, `Interrupt`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd`.
- **Extra error codes** in `result` / REST: `bad_request` (malformed input) and `delivery_failed` (the channel socket closed while sending).
- Ended sessions are dropped 10 minutes after they end; a fresh `snapshot` is sent to devices when that happens. At most 200 sessions are kept.
- Alert `created_at` values are strictly increasing, so `?since=<last created_at>` never skips an alert.

## Exposing it to a phone

The relay speaks plain HTTP and keeps state in memory; put TLS in front of it and keep the tokens secret:

- **Tailscale** (simplest for one user): run the relay on your computer, then `tailscale serve --bg 8787` gives an HTTPS URL reachable only from your tailnet, including the phone.
- **Cloudflare Tunnel**: `cloudflared tunnel --url http://127.0.0.1:8787` for a quick public HTTPS URL; add Cloudflare Access if you can.
- **A small VPS**: run with `HOST=127.0.0.1` behind Caddy or nginx terminating TLS. Hooks then point at the public URL; make sure Claude Code's sandbox and any cloud environment allow that host.

Never expose the plain-HTTP port directly to the internet: the bearer tokens would travel in clear text.
