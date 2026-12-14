# g1sim – terminal glasses simulator

A device client for the g1 relay (`WS /v1/device` plus the REST endpoints) that shows what the Even G1 would display. The G1 screen is 488 px wide with about five lines; the simulator approximates that as a fixed 5-line page, 40 characters wide by default (`--cols`). Text longer than a page is split into pages.

Requires Node 22.18+ (runs the TypeScript sources directly).

```sh
cd sim
npm install
export G1_DEVICE_TOKEN=...                 # same value as the relay's
export G1_RELAY_URL=http://127.0.0.1:8787  # default
node src/cli.ts --help
```

## Usage

### Interactive

```sh
node src/cli.ts            # or: node src/cli.ts ui
```

```
+----------------------------------------+
|>* api-server              approve?   0s|
|   web                     done       3m|
|                                        |
|                                        |
|                                        |
+----------------------------------------+
 board 1/1  j/k move  enter open  i say  q quit
```

- Board: one line per session – name, state, time since last activity. `*` marks a session with a channel attached (instructions and verdicts work).
- `j`/`k` or arrows move, `enter` opens a session's last message, `n`/`p` or space pages, `b`/`esc` goes back, `q` quits.
- Alerts interrupt the board (with a terminal bell) and queue if one is already shown.
- On a permission alert or a session with a pending request: `d` denies at any time; `a` allows only once you have paged to the end of the request, as the glasses will.
- `i` composes an instruction for the selected or open session, shows it back, and sends it after you confirm with `y` (the stand-in for the voice transcript confirmation).

### Scriptable (non-interactive)

| Command | Output |
|---|---|
| `g1sim sessions [--json]` | Status board pages, or a JSON array of sessions |
| `g1sim show <session> [--json]` | A session's last message (and pending request), paged |
| `g1sim alerts [--since <ms>] [--json]` | Recent alerts via `GET /v1/alerts` |
| `g1sim watch [--json] [--all] [--count N] [--timeout S]` | Streams alerts; `--json` prints one relay message per line; `--all` also prints `snapshot` and `session` messages |
| `g1sim instruct <session> <text...>` | Sends an instruction; `-` as the text reads it from stdin |
| `g1sim verdict <session> <request_id> allow\|deny` | Sends a verdict for that exact request id |

`<session>` may be a session id, a unique id prefix, or a unique session name. Exit codes: `0` success, `1` the relay refused the action (the error code is printed, e.g. `stale_request`) or `watch` timed out before `--count` alerts, `2` usage, auth or connection error. `watch` writes `watching` to stderr once it is subscribed, so scripts can wait for it.

Examples:

```sh
node src/cli.ts sessions --json | jq '.[] | {name, state}'
node src/cli.ts watch --json --count 1 --timeout 600     # block until the next alert
node src/cli.ts instruct api-server "run the failing tests again"
node src/cli.ts verdict api-server qwert deny --json      # {"ok":true}
```

The token is read from `G1_DEVICE_TOKEN` or `--token-file <path>`, never from the command line, and is never printed.

## Tests

```sh
npm test            # model/render unit tests + CLI runs against a real relay from ../relay
npm run typecheck
```

The CLI tests import the relay from `../relay/src`, so run `npm install` in `relay/` first.
