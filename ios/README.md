# iPhone companion app (source only)

Swift sources for the phone side of the project: connect to the Even G1's two
arms over Bluetooth, hold a WebSocket to the relay (`docs/PROTOCOL.md`, device
side), show alerts and the status board on the glasses, take allow/deny verdicts
and spoken instructions from the touchbar.

**Status: none of this has been compiled or run.** It was written on Linux with
no Swift toolchain. Expect a round of small compile fixes in Xcode. The
unit tests have not been run either. Everything about the glasses that could not
be confirmed from Even's demo source is marked `// UNVERIFIED` in code and
listed below.

## Layout

```
ios/
  G1Kit/                      Swift package (iOS 17, macOS 14 for `swift test`)
    Sources/G1Kit/            pure logic, no CoreBluetooth
      G1Protocol.swift        UUIDs, opcodes, packet builders, notification parsing
      TextLayout.swift        word wrap to 488 px, pagination
      RelayModels.swift       Codable types for docs/PROTOCOL.md
      RelayClient.swift       REST client + URL building
      RelayWebSocket.swift    WS /v1/device with reconnect
      SessionStore.swift      session table, alert de-duplication
      GlassesCore.swift       interaction state machine (alerts, board, verdicts, voice)
      LC3Decoder.swift        decoder protocol + STUB
    Sources/G1BLE/
      G1BluetoothManager.swift  CoreBluetooth: scan, pair, connect, ack-ordered writes, restoration
    Tests/G1KitTests/         XCTest for packets, parsing, layout, models, state machine
  App/                        SwiftUI app target sources
    G1CompanionApp.swift      @main, AppDelegate (launch, push callbacks)
    AppModel.swift            wires relay ↔ core ↔ BLE ↔ speech
    ContentView.swift         status, sessions, last alert, glasses preview, test buttons
    SettingsView.swift        relay URL, token (Keychain), push toggle, options
    KeychainStore.swift
    SpeechTranscriber.swift   on-device SFSpeechRecognizer
  THIRD_PARTY_NOTICES.md
```

## Creating the Xcode project

Tested steps: none (no Mac was available). These are the standard steps for
Xcode 15/16.

1. **New project.** Xcode → File → New → Project → iOS → App. Product name
   `G1Companion`, interface SwiftUI, language Swift, no tests, no Core Data.
   Save it inside `ios/` (for example `ios/G1Companion/`).
2. **Use these sources.** Delete the generated `ContentView.swift` and
   `G1CompanionApp.swift` (Move to Trash). Drag the six files from `ios/App/`
   into the project navigator, choose "Reference files in place" (Xcode 16) or
   untick "Copy items if needed" (Xcode 15), and tick the `G1Companion` target.
3. **Add the package.** File → Add Package Dependencies… → Add Local… → choose
   `ios/G1Kit`. Add both library products, `G1Kit` and `G1BLE`, to the
   `G1Companion` target.
4. **Deployment target.** Target → General → Minimum Deployments: iOS 17.0.
5. **Swift language mode.** Target → Build Settings → Swift Language Version:
   **Swift 5**. The BLE and relay classes are main-thread confined by
   convention, not by actor annotations, and Swift 6 strict checking will reject
   them.
6. **Signing.** Target → Signing & Capabilities → Team: your Apple ID (Personal
   Team works) and a unique bundle identifier.
7. **Background modes.** Signing & Capabilities → + Capability → Background
   Modes. Tick **Uses Bluetooth LE accessories** (`bluetooth-central`). With the
   paid programme also tick **Remote notifications**.
8. **Push (paid programme only).** + Capability → Push Notifications. With a
   Personal Team this capability is not available; skip it and leave the push
   toggle off in the app.
9. **Info.plist keys.** Target → Info → Custom iOS Target Properties, add:

   | Key | Example value |
   |---|---|
   | `NSBluetoothAlwaysUsageDescription` | Connects to your Even G1 glasses. |
   | `NSMicrophoneUsageDescription` | Records a spoken instruction when the glasses' microphone is not used. |
   | `NSSpeechRecognitionUsageDescription` | Turns your spoken instruction into text on this iPhone. |

   Step 7 adds `UIBackgroundModes` (`bluetooth-central`, and
   `remote-notification` if ticked). Do not add the `audio` mode unless you
   decide to test phone-mic recording in the background; it is not needed for
   anything else and App Review would question it.
10. **Local relay over plain HTTP.** If the relay runs on your LAN as `http://`,
    add `NSAppTransportSecurity` → `NSAllowsLocalNetworking` = YES, and
    `NSLocalNetworkUsageDescription`. An `https://` relay needs neither.
11. **Run** on a real iPhone (Bluetooth does not work in the simulator). On
    first launch open Settings in the app, enter the relay URL and device token
    (`G1_DEVICE_TOKEN`), tap "Request speech and microphone permission".

Run the unit tests on a Mac with `cd ios/G1Kit && swift test`, or in Xcode by
opening `ios/G1Kit/Package.swift` and pressing ⌘U. They test only `G1Kit`, not
`G1BLE` or the app.

## Free Apple ID vs paid programme

| | Free (Personal Team) | Paid ($99/yr) |
|---|---|---|
| Build and install from Xcode | Yes, expires after 7 days | Yes, 1 year |
| Bluetooth to the glasses, incl. background `bluetooth-central` | Yes | Yes |
| Relay WebSocket while the app is open | Yes | Yes |
| On-device speech recognition | Yes | Yes |
| Push Notifications capability / APNs token | **No** (registration fails; the app shows "Unavailable" and carries on) | Yes |
| Alerts reaching the glasses while the phone is locked and the app suspended | Only when something else wakes the app (see below) | Yes, via push |

How the code degrades without push: `registerForPushIfEnabled` does nothing
unless the toggle is on; if it is on without the entitlement, iOS calls
`didFailToRegisterForRemoteNotificationsWithError` and the app just reports it.
The WebSocket works while the app is in the foreground. When iOS suspends the
app the socket dies; on return to the foreground the app reconnects and fetches
`/v1/sessions` and `/v1/alerts?since=` to catch up. As a free-tier extra, a
touchbar event that wakes the app in the background (thanks to
`bluetooth-central`) also triggers that catch-up, so tapping the glasses can
pull in missed alerts. Whether iOS leaves enough time for the HTTP request in
that case is UNVERIFIED.

With push, the relay's APNs payload carries `content-available: 1` (checked in
`relay/src/apns.ts`), so `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`
runs, fetches new alerts and draws them on the glasses. Push environment is
`sandbox` for Debug builds and `production` for Release; a Release build signed
with a development profile still needs `sandbox`, so change the `#if DEBUG` in
`AppModel.didRegisterPush` if pushes do not arrive.

## Using it on the glasses

| Showing | Right tap | Left tap | Long press (left) | Double tap |
|---|---|---|---|---|
| nothing | status board (or next queued alert) | same | speak to selected session | – |
| status board | move cursor down (wraps) | open selected session | speak to it | close |
| alert / session details | next page; close (or back to board) on last page | previous page; details: back to board | speak to that session | close |
| permission prompt | next page; **allow** on the last page only | **deny**, on any page | ignored | close without answering |
| transcript to confirm | next page; **send** on the last page only | cancel | ignored | close |

The fifth line of every screen is a hint such as `2/3 R: next  L: deny`.
Allow is never offered when the full request (tool and input) has not arrived
from the session, when the tool is in the "Never allow" list in Settings, or
when the session has no channel. If the prompt is answered at the computer while
it is on the glasses, it is replaced by "Prompt answered elsewhere." Alerts
that arrive while a prompt, transcript or recording is active are queued.
Alerts older than 10 minutes (e.g. after a long time offline) are listed in the
app but not drawn on the glasses.

The phone app mirrors the glasses screen ("On the glasses") and has buttons
that feed the same inputs, so all of this can be exercised without glasses.

## LC3 decoding

The glasses stream microphone audio as LC3 (0xF1 packets: `[0xF1, seq, 200 bytes]`
= 10 frames of 20 bytes, 10 ms frames, 16 kHz mono, per the demo's
`PcmConverter.m`). iOS has no LC3 decoder that I could confirm, and none is
vendored here. `LC3Decoder` is a protocol; `StubLC3Decoder` returns nil and
reports `isAvailable == false`, and `AppModel` then records from the
**iPhone's own microphone** instead. That fallback works for testing but needs
the phone within earshot, and may not start while the app is in the background.

Options for real glasses audio:

1. **Google liblc3** (Apache-2.0), the library the demo vendors in
   `ios/Runner/lc3/`. Add its `.c`/`.h` files to the app target (or a small C
   target in the package), `#include "lc3.h"` in a bridging header, and write a
   class like this sketch (unverified, not compiled):

   ```swift
   final class LibLC3Decoder: LC3Decoder {
       private let dtUs: Int32 = 10_000, srHz: Int32 = 16_000
       private let mem: UnsafeMutableRawPointer
       private let decoder: lc3_decoder_t
       private let samples: Int
       init() {
           mem = .allocate(byteCount: Int(lc3_decoder_size(dtUs, srHz)), alignment: 16)
           decoder = lc3_setup_decoder(dtUs, srHz, 0, mem)
           samples = Int(lc3_frame_samples(dtUs, srHz))   // 160
       }
       var isAvailable: Bool { true }
       func decode(_ lc3: Data) -> Data? {
           let frames = lc3.count / 20
           var pcm = Data(count: frames * samples * 2)
           lc3.withUnsafeBytes { src in
               pcm.withUnsafeMutableBytes { dst in
                   for f in 0..<frames {
                       _ = lc3_decode(decoder, src.baseAddress! + f * 20, 20, LC3_PCM_FORMAT_S16,
                                      dst.baseAddress! + f * samples * 2, 1)
                   }
               }
           }
           return pcm
       }
   }
   ```

   The demo sets up a fresh decoder for every 100 ms packet; keeping one decoder
   for a whole recording (as above) should sound better, but that is untested.
   Create a new instance per recording. Then replace `StubLC3Decoder()` in
   `AppModel`.
2. **A Swift package that wraps liblc3.** Same code, less project setup. I did
   not pick one because I could not check any.
3. **Stay on the phone microphone.** No native code. Fine at a desk.

## Derived from the demo vs assumed

Confirmed from EvenDemoApp source (commit `3899aac`):

- Service `6E400001-…`, write characteristic `6E400002-…`, notify `6E400003-…`.
- Arm names contain `_L_` / `_R_`; second `_` component is the pair's channel.
- Scan with no service filter; connect both arms; discover service and
  characteristics; enable notifications; write `0x4D 0x01` per arm; writes use
  `.withoutResponse`; reconnect on disconnect.
- Responses: first byte echoes the command, second byte `0xC9` success, `0xCA`
  failure; the demo also accepts `0xCB` in multi-packet sends.
- Send left first, right only after the left acknowledged (README "Instructions",
  `sendEvenAIData`, `sendHeartBeat`, `exit`).
- `0x4E` header `[0x4E, seq, total, index, status|0x01, pos_hi, pos_lo, page, maxPage]`,
  191 payload bytes per packet, status `0x70` text show, `0x30/0x40/0x50/0x60`
  Even AI states, pages 1-based, 488 px width, font size 21 for measuring,
  5 lines per screen.
- `0xF5` sub-commands: `0x00` double tap, `0x01` single tap (left arm = up, right
  = down), `0x04/0x05` triple tap, `0x17` long press start, `0x18` recording end.
- `0x0E 0x01` mic on, right arm only, answer `0x0E 0xC9`; `0x0E 0x00` off is in
  the README but never sent by the demo.
- `0xF1 seq data` audio; LC3 10 ms / 16 kHz / 20 bytes per frame; 202-byte packets
  (Android).
- Heartbeat `[0x25, 0x06, 0x00, seq%255, 0x04, seq%255]` every 8 s, left then
  right, answer has `0x25` at [0] and `0x04` at [4].
- `0x18` exit to dashboard, left then right.
- On-device `SFSpeechAudioBufferRecognitionRequest` fed 16 kHz Int16 mono PCM.

Assumed or designed here (not in the demo):

- The gesture scheme above, the hint line, deny-on-left, allow-only-on-last-page.
- Using `0x18` to clear the display after an alert is dismissed.
- "Ready" only after both arms have notifications enabled.
- State restoration and reconnecting to the saved pair by identifier.
- Shrinking the 0x4E chunk if `maximumWriteValueLength` is below 200.
- Glasses text restricted to ASCII.

## UNVERIFIED

Each item is a guess until tried on hardware.

1. Meaning of the post-connect write `0x4D 0x01` (iOS demo); Android sends
   `0xF4 0x01`. Either may be required, or neither.
2. Meaning of ack byte `0xCB`.
3. Whether single taps (`0xF5 0x01`) reach the app while the glasses are on the
   dashboard (nothing of ours shown). If not, the board can only be opened from
   the phone or after an alert.
4. Whether taps reach the app while a `0x70` (text show) screen is displayed, or
   only in Even AI mode (`0x50`). Settings has a picker to try both.
5. Whether a long press (`0xF5 0x17`) puts the glasses into their own Even AI
   screen that our `0x4E` screens do not replace, and whether `0x18` exits it.
6. Whether `0xF5 0x00` (double tap) is sent once or per arm, and whether the
   glasses already close our text themselves.
7. Whether the official Even app, if also connected, reacts to the same
   touchbar events (two apps handling one long press), and whether two apps can
   be connected at once at all (PLAN Phase 0).
8. `retrieveConnectedPeripherals` finding glasses already connected by the Even
   app.
9. That `maximumWriteValueLength(for: .withoutResponse)` is at least 200 on
   iOS (Android requests MTU 251). The code logs and shrinks the chunk if not.
10. The glasses' font: line width and which characters render (en dash,
    ellipsis, non-Latin text). Wrapping uses the iPhone system font at 21 pt,
    as the demo used Flutter's default font at 21.
11. Whether an empty `0x4E` payload is accepted (the code always sends at least
    a newline).
12. Whether `0x0E 0x00` (mic off) is needed or harmful.
13. Meaning of `0xF5 0x11` (Dart enum comment: "Bluetooth binding successful").
14. State restoration actually relaunching the app for touchbar events after
    iOS has terminated it.
15. The background catch-up after a touchbar wake finishing in time.
16. Phone-mic recording starting while the app is in the background.
17. The `sandbox`/`production` choice for the push token.
18. The liblc3 sketch above.

## Hardware test checklist (safest first)

Do these in order; each step only adds risk once the one before it works.
Keep a terminal session handy to answer any permission prompt at the computer.

1. **No glasses, no relay.** App launches; Settings saves URL and token (relaunch
   and check "Device token (saved)"); test buttons drive the preview (tap, board,
   long press with no sessions shows "Pick a session first").
2. **Relay, no glasses.** Point at the relay (local or deployed). Status reaches
   "Connected"; sessions list matches `curl /v1/sessions`; finishing a turn
   produces "Last alert" and a preview screen. Wrong token shows "Token
   rejected (401)".
3. **Phone mic and speech, no glasses.** Grant permissions; long press (button)
   on a controllable session, speak, End recording; transcript appears for
   confirmation; Cancel (L tap) sends nothing. Then send one harmless
   instruction ("say hello") and check it arrives in the session.
4. **Scan and connect.** With the Even app closed (force-quit), scan; one pair
   appears; connect; log shows "L ready" and "R ready" and state "Ready (both
   arms)". Watch for heartbeat failures in the log over a minute.
5. **Display a screen.** Trigger an alert (finish a turn). Text appears on the
   glasses. Check line breaks against the 488 px width and the page indicator.
   If nothing shows, try Settings → Screen mode "Even AI manual".
6. **Read-only taps.** Right/left taps page an alert; right on the last page
   clears the display; double tap clears. Check which arm reports which tap.
   Test whether a tap with nothing shown opens the board (UNVERIFIED 3).
7. **Status board.** Open from a tap or the phone button; move the cursor; open
   details; page back.
8. **Disconnect/reconnect.** Fold the glasses or walk away; come back; the app
   reconnects without a new scan. Lock the phone for 10 minutes, unlock, check.
9. **Deny from the glasses.** Start a channel-enabled session, trigger a
   permission prompt for a harmless command (`ls`). Page through; deny with a
   left tap; check the session reports a denial. Check "Never allow" by adding
   the tool and confirming allow is not offered.
10. **Allow from the glasses.** Same with a harmless command; allow on the last
    page only. Answer a prompt at the computer while it is on the glasses and
    check "Prompt answered elsewhere".
11. **Long press with the glasses.** Long press: check the glasses' own UI,
    that `0xF5 0x17` and `0xF5 0x18` arrive (log), and that the phone-mic
    fallback records. With a real LC3 decoder, check mic on/off acks and that
    audio decodes to intelligible speech.
12. **Spoken instruction end to end.** Send a harmless instruction from the
    glasses, confirm on the glasses, check the reply alert arrives.
13. **Background and locked.** Phone locked, app in background: free tier, tap
    the glasses and see whether a missed alert appears; paid tier, check push
    wakes the app and the alert reaches the glasses unprompted.
14. **Coexistence.** Repeat 4–6 with the Even app running.

## Notes on docs/PROTOCOL.md

Points the device side had to interpret (no changes made to the document):

- **Order of `session` and `alert` for a permission prompt** is not specified.
  The app handles either: an alert with no matching `pending_permission` shows
  the alert body with deny only, and upgrades to the full request (with allow)
  when the session update arrives. The current relay sends the session first.
- **Permission alerts without `request_id`** (from the `Notification` hook when
  no channel is attached) are possible; the app shows them as "Answer at the
  terminal" with neither allow nor deny. The same prompt can produce one alert
  without and one with a `request_id`: the second replaces the first on screen
  and in the queue, and a request-less alert is ignored while the session
  already has a `pending_permission`.
- **`snapshot` at any time.** The relay sends a full snapshot whenever it drops
  ended sessions, not only on connect; the app always treats it as a full
  replacement.
- **Extra error codes** `bad_request` and `delivery_failed` exist beyond the
  four in the protocol; `error` is decoded as a free string, so any code works.
- **`ok` for an instruction** means "forwarded to the computer", not "Claude read
  it"; the glasses say "Forwarded."
- **16 KiB request limit.** Instructions are capped at 4000 characters and
  12 000 UTF-8 bytes before sending (`RelayClient.capInstruction`); POST bodies
  are sent as `application/json`.
- **`input_preview` completeness.** The protocol does not say whether it is the
  full command or truncated. "Allow after the last page" only covers what the
  relay sends.
- **`since` semantics** (`>` or `>=`) were not specified in PROTOCOL.md; the
  relay uses `>` with strictly increasing `created_at`, so the last seen
  `created_at` is the cursor (persisted across launches). The app also
  de-duplicates by alert id.
- **HTTP status with `{ ok: false }`** is not specified; the client reads the
  body whatever the status, and treats 401 separately.
- **No application keepalive** is defined on `/v1/device`; the client sends
  WebSocket pings every 25 s.
- **Push payload** is not part of the protocol. The relay's pushes carry only the
  session name and alert kind by default, plus `content-available: 1`; the app
  never reads the payload and always fetches `/v1/alerts?since=` instead.
- **Clock skew.** The 10-minute stale-alert rule compares the relay's
  `created_at` with the phone's clock.
- The app sends verdicts and instructions over REST, not the WebSocket
  messages, because REST returns the result on the same request. The WebSocket
  message types are implemented and tested for encoding but unused.
