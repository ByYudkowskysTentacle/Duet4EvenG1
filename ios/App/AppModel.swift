// Wires the pieces together: relay (WebSocket + REST) → GlassesCore → glasses (BLE)
// and touchbar / speech → GlassesCore → relay. The interaction rules live in
// G1Kit's GlassesCore, which is unit-tested; this file only performs its effects.

import Foundation
import G1BLE
import G1Kit
import SwiftUI
import UIKit
import UserNotifications

@MainActor
final class AppModel: ObservableObject {
    /// Created at launch from AppDelegate so Bluetooth state restoration and push
    /// handling work even when iOS starts the app in the background.
    static let shared = AppModel()

    // MARK: Settings
    @Published var relayURL: String { didSet { defaults.set(relayURL, forKey: Keys.relayURL) } }
    @Published var pushEnabled: Bool { didSet { defaults.set(pushEnabled, forKey: Keys.push) } }
    @Published var screenStatus: ScreenStatus { didSet { defaults.set(Int(screenStatus.rawValue), forKey: Keys.screenStatus) } }
    @Published var neverAllowTools: String {
        didSet {
            defaults.set(neverAllowTools, forKey: Keys.neverAllow)
            core.config.neverAllowTools = Self.parseTools(neverAllowTools)
        }
    }
    @Published var speechLocale: String { didSet { defaults.set(speechLocale, forKey: Keys.locale) } }
    @Published private(set) var hasToken: Bool

    // MARK: Status
    @Published private(set) var relayStatus = "Not configured"
    @Published private(set) var glassesState: GlassesLinkState = .disconnected
    @Published private(set) var pairs: [GlassesPair] = []
    @Published private(set) var sessions: [Session] = []
    @Published private(set) var lastAlert: Alert?
    @Published private(set) var glassesPreview = ""
    @Published private(set) var modeLabel = "idle"
    @Published private(set) var selectedSessionId: String?
    @Published private(set) var pushStatus = "Off"
    @Published private(set) var log: [String] = []

    let ble = G1BluetoothManager()
    private var core: GlassesCore
    private var client: RelayClient?
    private var socket: RelayWebSocket?
    private let speech = SpeechTranscriber()
    /// STUB until a real LC3 decoder is added (see README "LC3 decoding").
    private let lc3: LC3Decoder = StubLC3Decoder()
    private var recordingFromGlasses = false
    private var recordingTimer: Timer?
    private var screenSeq: UInt8 = 0
    private var pendingDisplay: DisplayCommand?
    private var displayWorkerRunning = false
    private let defaults = UserDefaults.standard

    private enum DisplayCommand { case show(Screen), clear }

    private enum Keys {
        static let relayURL = "relayURL"
        static let push = "pushEnabled"
        static let screenStatus = "screenStatus"
        static let neverAllow = "neverAllowTools"
        static let locale = "speechLocale"
        static let alertCursor = "alertCursor"
        static let token = "deviceToken"
    }

    private init() {
        relayURL = defaults.string(forKey: Keys.relayURL) ?? ""
        pushEnabled = defaults.bool(forKey: Keys.push)
        screenStatus = ScreenStatus(rawValue: UInt8(clamping: defaults.integer(forKey: Keys.screenStatus))) ?? .textShow
        let tools = defaults.string(forKey: Keys.neverAllow) ?? ""
        neverAllowTools = tools
        speechLocale = defaults.string(forKey: Keys.locale) ?? "en-US"
        hasToken = KeychainStore.get(Keys.token) != nil

        // First run: start the alert cursor now, so old alerts are not replayed.
        var cursor = Int64(defaults.double(forKey: Keys.alertCursor))
        if cursor == 0 { cursor = Self.nowMs() }
        let font = UIFont.systemFont(ofSize: G1.measureFontSize)
        let layout = TextLayout(maxWidth: G1.displayWidth) { s in
            Double((s as NSString).size(withAttributes: [.font: font]).width)
        }
        core = GlassesCore(config: CoreConfig(neverAllowTools: Self.parseTools(tools)),
                           latestAlertAt: cursor, wrap: layout.wrap)

        ble.onState = { [weak self] in self?.glassesState = $0 }
        ble.onPairs = { [weak self] in self?.pairs = $0 }
        ble.onLog = { [weak self] in self?.addLog("BLE: \($0)") }
        ble.onTouch = { [weak self] event, side in self?.handleTouch(event, side: side) }
        ble.onMicAudio = { [weak self] _, lc3 in self?.handleMicAudio(lc3) }
    }

    // MARK: - Settings actions

    func saveToken(_ token: String) {
        KeychainStore.set(token.trimmingCharacters(in: .whitespacesAndNewlines), for: Keys.token)
        hasToken = KeychainStore.get(Keys.token) != nil
    }

    func connectRelay() {
        socket?.invalidate()
        socket = nil
        client = nil
        guard let url = URL(string: relayURL.trimmingCharacters(in: .whitespaces)), url.scheme != nil,
              let token = KeychainStore.get(Keys.token) else {
            relayStatus = "Set the relay URL and device token"
            return
        }
        let endpoint = RelayEndpoint(baseURL: url, token: token)
        client = RelayClient(endpoint: endpoint)
        let ws = RelayWebSocket(endpoint: endpoint)
        ws.onMessage = { [weak self] in self?.feed(.relay($0)) }
        ws.onStatus = { [weak self] status in
            guard let self else { return }
            self.relayStatus = Self.describe(status)
            if status == .connected { Task { await self.catchUp() } }
        }
        socket = ws
        ws.start()
    }

    /// Called when the app becomes active, and when woken by a push or a touchbar
    /// event while the WebSocket is down.
    func catchUp() async {
        guard let client else { return }
        do {
            feed(.sessionsFetched(try await client.sessions()))
            let cursor = core.store.latestAlertAt
            let alerts = try await client.alerts(since: cursor)
            feed(.alertsFetched(alerts))
        } catch {
            addLog("Catch-up failed: \(error.localizedDescription)")
        }
    }

    func appBecameActive() {
        if socket == nil, hasToken, !relayURL.isEmpty { connectRelay() }
        socket?.reconnectIfNeeded()
        Task { await catchUp() }
    }

    // MARK: - Test buttons (same inputs the glasses produce)

    func simulateTap(_ side: Side) { feed(.tap(side)) }
    func simulateDoubleTap() { feed(.doubleTap) }
    func simulateLongPress() { feed(.longPress) }
    func simulateRecordingEnded() { feed(.recordingEnded) }
    func showBoard() { feed(.showBoard) }

    /// Selecting in the phone UI selects on the glasses too and opens the board there.
    func select(_ sessionId: String) { feed(.select(sessionId)) }

    // MARK: - Push (paid Apple Developer Program only)

    func registerForPushIfEnabled() {
        guard pushEnabled else { pushStatus = "Off"; return }
        pushStatus = "Registering..."
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func didRegisterPush(token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        // Debug builds signed for development talk to the APNs sandbox. A release
        // build installed from Xcode with a development profile still uses the
        // sandbox; switch this if pushes do not arrive.
        #if DEBUG
        let environment = PushEnvironment.sandbox
        #else
        let environment = PushEnvironment.production
        #endif
        Task {
            guard let client else { pushStatus = "Got token; relay not configured"; return }
            do {
                try await client.registerPushToken(hex, environment: environment)
                pushStatus = "Registered (\(environment.rawValue))"
            } catch {
                pushStatus = "Token upload failed: \(error.localizedDescription)"
            }
        }
    }

    func didFailPush(_ error: Error) {
        // Expected on a free Apple ID: no aps-environment entitlement.
        pushStatus = "Unavailable: \(error.localizedDescription)"
    }

    // MARK: - Core plumbing

    private func feed(_ input: CoreInput) {
        let effects = core.handle(input, now: Self.nowMs())
        sessions = core.store.ordered
        selectedSessionId = core.selectedSessionId ?? selectedSessionId
        modeLabel = Self.describe(core.mode)
        if case .relay(.alert(let a)) = input { lastAlert = a }
        if case .alertsFetched(let list) = input, let newest = list.max(by: { $0.createdAt < $1.createdAt }) {
            lastAlert = newest
        }
        defaults.set(Double(core.store.latestAlertAt), forKey: Keys.alertCursor)
        effects.forEach(perform)
    }

    private func perform(_ effect: CoreEffect) {
        switch effect {
        case .show(let screen):
            glassesPreview = screen.text
            enqueueDisplay(.show(screen))
        case .clear:
            glassesPreview = ""
            enqueueDisplay(.clear)
        case .startRecording:
            startRecording()
        case .stopRecording:
            Task { await stopRecording() }
        case let .sendVerdict(sessionId, requestId, behavior):
            Task {
                await runAction(behavior == .allow ? "Allowed." : "Denied.") { client in
                    try await client.sendVerdict(sessionId: sessionId, requestId: requestId, behavior: behavior)
                }
            }
        case let .sendInstruction(sessionId, text):
            Task {
                await runAction("Forwarded.") { client in
                    try await client.sendInstruction(sessionId: sessionId, text: text)
                }
            }
        }
    }

    private func runAction(_ success: String, _ call: (RelayClient) async throws -> ActionResponse) async {
        guard let client else { return feed(.actionResult("Relay not configured.")) }
        do {
            let r = try await call(client)
            feed(.actionResult(r.ok ? success : "Failed: \(Self.explain(r.error))"))
        } catch {
            feed(.actionResult("Failed: \(error.localizedDescription)"))
        }
    }

    // MARK: - Glasses display (one send at a time; only the latest pending screen is kept)

    private func enqueueDisplay(_ command: DisplayCommand) {
        pendingDisplay = command
        guard !displayWorkerRunning else { return }
        displayWorkerRunning = true
        Task {
            while let next = pendingDisplay {
                pendingDisplay = nil
                await send(next)
            }
            displayWorkerRunning = false
        }
    }

    private func send(_ command: DisplayCommand) async {
        guard ble.isReady else { return }
        switch command {
        case .show(let screen):
            screenSeq &+= 1
            let chunk = max(20, min(G1.textChunkSize, ble.maxWriteLength - G1.textHeaderSize))
            let packets = G1Packets.text(screen.text, seq: screenSeq, page: screen.page,
                                         pageCount: screen.pageCount, status: screenStatus, chunkSize: chunk)
            if await ble.sendToBoth(packets) { return }
            if !(await ble.sendToBoth(packets)) { addLog("Glasses did not acknowledge the screen") }
        case .clear:
            _ = await ble.sendToBoth([G1Packets.exit], timeout: 1.5)
        }
    }

    // MARK: - Touchbar and voice

    private func handleTouch(_ event: TouchEvent, side: Side) {
        // Woken in the background by a tap with the socket down: refresh first (UNVERIFIED
        // that iOS leaves enough time for the request).
        if socket?.status != .connected { Task { await catchUp() } }
        switch event {
        case .singleTap: feed(.tap(side))
        case .doubleTap: feed(.doubleTap)
        case .evenAIStart: feed(.longPress)
        case .evenAIRecordingEnded: feed(.recordingEnded)
        case .tripleTap, .other: break
        }
    }

    private func startRecording() {
        do {
            try speech.start(localeIdentifier: speechLocale)
            if ble.isReady && lc3.isAvailable {
                recordingFromGlasses = true
                Task {
                    if !(await ble.setMic(enabled: true)) { addLog("Glasses mic did not turn on") }
                }
            } else {
                recordingFromGlasses = false
                try speech.startPhoneMic()
                if ble.isReady { addLog("Using the phone mic: no LC3 decoder") }
            }
        } catch {
            addLog("Recording failed: \(error.localizedDescription)")
            feed(.recordingEnded)
            return
        }
        recordingTimer?.invalidate()
        recordingTimer = Timer.scheduledTimer(withTimeInterval: G1.maxRecordingSeconds, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.feed(.recordingEnded) }
        }
    }

    private func stopRecording() async {
        recordingTimer?.invalidate()
        recordingTimer = nil
        if recordingFromGlasses {
            recordingFromGlasses = false
            _ = await ble.setMic(enabled: false)
        }
        let text = await speech.stop()
        feed(.transcript(text))
    }

    private func handleMicAudio(_ lc3Data: Data) {
        guard recordingFromGlasses, let pcm = lc3.decode(lc3Data) else { return }
        speech.appendPCM16(pcm)
    }

    // MARK: - Helpers

    private func addLog(_ line: String) {
        let stamp = Date().formatted(date: .omitted, time: .standard)
        log.insert("\(stamp) \(line)", at: 0)
        if log.count > 100 { log.removeLast(log.count - 100) }
    }

    static func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    /// Relay error codes (docs/PROTOCOL.md plus `bad_request`, `delivery_failed`);
    /// unknown codes are shown as they are.
    private static func explain(_ code: String?) -> String {
        switch code {
        case "not_controllable": return "no channel on that session"
        case "unknown_session": return "session gone"
        case "no_pending_request", "stale_request": return "prompt already answered"
        case "delivery_failed": return "computer did not receive it"
        case "bad_request": return "relay rejected the request"
        default: return code ?? "unknown"
        }
    }

    private static func parseTools(_ s: String) -> Set<String> {
        Set(s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
    }

    private static func describe(_ status: RelayWebSocket.Status) -> String {
        switch status {
        case .stopped: return "Stopped"
        case .connecting: return "Connecting..."
        case .connected: return "Connected"
        case .retrying(let s): return "Retrying in \(s)s"
        case .unauthorized: return "Token rejected (401)"
        }
    }

    private static func describe(_ mode: Mode) -> String {
        switch mode {
        case .idle: return "idle"
        case .board: return "status board"
        case .reading(_, .alert): return "alert"
        case .reading(_, .details): return "session details"
        case .reading(_, .notice): return "notice"
        case .permission(let p, _): return p.allowOffered ? "permission prompt" : "permission prompt (deny only)"
        case .recording: return "recording"
        case .transcribing: return "transcribing"
        case .confirm: return "confirm transcript"
        }
    }
}
