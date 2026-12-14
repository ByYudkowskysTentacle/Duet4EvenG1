import Foundation

// The glasses interaction logic as a pure state machine: inputs (relay messages,
// touchbar gestures, transcripts) go in, effects (screens to show, verdicts and
// instructions to send, mic on/off) come out. No I/O, so it is unit-testable.
//
// Gestures (the G1 reports single tap per arm, double tap, long press on the left
// arm, and end of recording; see G1Protocol.swift):
//
//   nothing shown   tap: status board            long press: speak to selected session
//   status board    R: move cursor (wraps)       L: open selected session
//   alert/details   R: next page / close at end  L: previous page (details: back to board)
//   permission      R: next page; on the last page R allows (if offered)
//                   L: deny, on any page
//   transcript      R: next page; on the last page R sends   L: cancel, on any page
//   anywhere        double tap: close everything, drop queued alerts
//
// Glasses text is ASCII only: the G1 font's character coverage is UNVERIFIED.

/// One screen for the glasses: up to 5 lines (4 content lines plus a hint line).
public struct Screen: Equatable, Sendable {
    public var lines: [String]
    /// 1-based, as the demo sends it in the 0x4E header.
    public var page: Int
    public var pageCount: Int

    /// Each line followed by "\n", as in the demo (dart text_service.dart).
    public var text: String {
        lines.map { $0 + "\n" }.joined()
    }
}

public enum CoreEffect: Equatable, Sendable {
    case show(Screen)
    /// Clear the display (0x18 exit to dashboard).
    case clear
    case startRecording(sessionId: String)
    case stopRecording
    case sendVerdict(sessionId: String, requestId: String, behavior: Behavior)
    case sendInstruction(sessionId: String, text: String)
}

public enum CoreInput: Equatable, Sendable {
    case relay(RelayToDevice)
    case sessionsFetched([Session])
    case alertsFetched([Alert])
    case tap(Side)
    case doubleTap
    case longPress
    case recordingEnded
    /// nil or empty: nothing recognised.
    case transcript(String?)
    case showBoard
    /// Select a session from the phone UI, then show the board.
    case select(String)
    /// Outcome of a verdict or instruction, shown only if nothing else is on screen.
    case actionResult(String)
}

public struct Pager: Equatable, Sendable {
    public var pages: [[String]]
    public var index: Int = 0

    public init(lines: [String], perPage: Int) {
        pages = paginate(lines, perPage: perPage)
    }

    public var isLast: Bool { index >= pages.count - 1 }
    public var current: [String] { pages[min(index, pages.count - 1)] }
}

public struct PermissionPrompt: Equatable, Sendable {
    public var sessionId: String
    public var requestId: String
    public var toolName: String?
    /// True once the full request (tool name and input) is known from the session.
    public var hasDetails: Bool
    /// Allow is offered only with details and when the tool is not on the never-allow list.
    public var allowOffered: Bool
}

public enum ReadingKind: Equatable, Sendable {
    case alert
    case details
    case notice
}

public enum Mode: Equatable, Sendable {
    case idle
    case board(cursor: Int)
    case reading(Pager, ReadingKind)
    case permission(PermissionPrompt, Pager)
    case recording(sessionId: String)
    case transcribing(sessionId: String)
    case confirm(sessionId: String, text: String, Pager)
}

public struct CoreConfig: Equatable, Sendable {
    /// Content lines per screen; the fifth line is the hint.
    public var contentLines = G1.linesPerScreen - 1
    /// Tool names for which allow is never offered from the glasses.
    public var neverAllowTools: Set<String> = []
    /// Alerts older than this are recorded but not shown (e.g. after a long time offline).
    public var staleAlertAgeMs: Int64 = 10 * 60 * 1000

    public init(contentLines: Int = G1.linesPerScreen - 1, neverAllowTools: Set<String> = [], staleAlertAgeMs: Int64 = 10 * 60 * 1000) {
        self.contentLines = contentLines
        self.neverAllowTools = neverAllowTools
        self.staleAlertAgeMs = staleAlertAgeMs
    }
}

public struct GlassesCore {
    public private(set) var store: SessionStore
    public private(set) var mode: Mode = .idle
    public private(set) var queue: [Alert] = []
    public private(set) var selectedSessionId: String?
    public var config: CoreConfig
    private let wrap: (String) -> [String]
    /// The alert most recently presented; meaningful while mode is `.reading(_, .alert)`.
    private var shownAlert: Alert?

    public init(config: CoreConfig = CoreConfig(), latestAlertAt: Int64 = 0, wrap: @escaping (String) -> [String]) {
        self.config = config
        self.store = SessionStore(latestAlertAt: latestAlertAt)
        self.wrap = wrap
    }

    public mutating func handle(_ input: CoreInput, now: Int64) -> [CoreEffect] {
        switch input {
        case .relay(.snapshot(let list)), .sessionsFetched(let list):
            store.replaceAll(list)
            return sessionsChanged(now: now)
        case .relay(.session(let s)):
            store.upsert(s)
            return sessionsChanged(now: now)
        case .relay(.alert(let a)):
            return receive(a, now: now)
        case .alertsFetched(let alerts):
            var effects: [CoreEffect] = []
            for a in alerts.sorted(by: { $0.createdAt < $1.createdAt }) {
                effects += receive(a, now: now)
            }
            return effects
        case .relay(.result), .relay(.unknown):
            return []
        case .tap(let side):
            return tap(side, now: now)
        case .doubleTap:
            var effects: [CoreEffect] = []
            if case .recording = mode { effects.append(.stopRecording) }
            queue.removeAll()
            mode = .idle
            effects.append(.clear)
            return effects
        case .longPress:
            return longPress(now: now)
        case .recordingEnded:
            guard case .recording(let sid) = mode else { return [] }
            mode = .transcribing(sessionId: sid)
            return [.stopRecording, show(now)]
        case .transcript(let text):
            guard case .transcribing(let sid) = mode else { return [] }
            let trimmed = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return notice("Nothing heard.", now: now) }
            let capped = String(trimmed.prefix(maxInstructionLength))
            let name = store.sessions[sid]?.name ?? "session"
            mode = .confirm(sessionId: sid, text: capped, Pager(lines: wrap("To \(name): \(capped)"), perPage: config.contentLines))
            return [show(now)]
        case .select(let id):
            if store.sessions[id] != nil { selectedSessionId = id }
            return handle(.showBoard, now: now)
        case .showBoard:
            switch mode {
            case .idle, .board, .reading: return openBoard(now: now)
            default: return [] // never drop a prompt, transcript or recording for the board
            }
        case .actionResult(let message):
            guard mode == .idle else { return [] }
            return notice(message, now: now)
        }
    }

    // MARK: - Alerts

    private mutating func receive(_ alert: Alert, now: Int64) -> [CoreEffect] {
        guard store.recordAlert(alert) else { return [] }
        guard now - alert.createdAt <= config.staleAlertAgeMs else { return [] }
        if alert.kind == .permission {
            // One prompt can produce two alerts: a hook alert without request_id and a
            // channel alert with one. Prefer the one with a request_id.
            if alert.requestId == nil {
                if store.sessions[alert.sessionId]?.pendingPermission != nil { return [] }
            } else {
                queue.removeAll { Self.isReadOnlyPermission($0, for: alert.sessionId) }
                if case .reading(_, .alert) = mode, let shown = shownAlert,
                   Self.isReadOnlyPermission(shown, for: alert.sessionId) {
                    return present(alert, now: now)
                }
            }
        }
        switch mode {
        case .idle, .board, .reading(_, .details), .reading(_, .notice):
            return present(alert, now: now)
        default:
            queue.append(alert)
            return []
        }
    }

    private static func isReadOnlyPermission(_ a: Alert, for sessionId: String) -> Bool {
        a.kind == .permission && a.requestId == nil && a.sessionId == sessionId
    }

    private mutating func present(_ alert: Alert, now: Int64) -> [CoreEffect] {
        selectedSessionId = alert.sessionId
        shownAlert = alert
        let session = store.sessions[alert.sessionId]
        if alert.kind == .permission, let rid = alert.requestId, session?.controllable == true {
            let pending = session?.pendingPermission?.requestId == rid ? session?.pendingPermission : nil
            setPermission(sessionId: alert.sessionId, requestId: rid, title: alert.title, pending: pending, fallbackBody: alert.body)
        } else {
            var text = "\(alert.title): \(alert.body)"
            if alert.kind == .permission {
                // No request_id (no channel) or not controllable: neither allow nor deny.
                text += "\n(Answer at the terminal.)"
            }
            mode = .reading(Pager(lines: wrap(text), perPage: config.contentLines), .alert)
        }
        return [show(now)]
    }

    private mutating func setPermission(sessionId: String, requestId: String, title: String,
                                        pending: PermissionRequest?, fallbackBody: String) {
        let text: String
        if let p = pending {
            var t = "\(title) wants \(p.toolName):\n\(p.inputPreview)"
            if !p.description.isEmpty { t += "\n\(p.description)" }
            text = t
        } else {
            text = "\(title): \(fallbackBody)"
        }
        let tool = pending?.toolName
        let allow = pending != nil && !(tool.map { config.neverAllowTools.contains($0) } ?? true)
        let prompt = PermissionPrompt(sessionId: sessionId, requestId: requestId, toolName: tool,
                                      hasDetails: pending != nil, allowOffered: allow)
        mode = .permission(prompt, Pager(lines: wrap(text), perPage: config.contentLines))
    }

    private mutating func dismiss(now: Int64) -> [CoreEffect] {
        if !queue.isEmpty {
            return present(queue.removeFirst(), now: now)
        }
        mode = .idle
        return [.clear]
    }

    // MARK: - Sessions

    private mutating func sessionsChanged(now: Int64) -> [CoreEffect] {
        switch mode {
        case .board:
            return openBoard(now: now)
        case .permission(let prompt, _):
            let session = store.sessions[prompt.sessionId]
            let current = session?.pendingPermission
            if current?.requestId == prompt.requestId {
                // The session update can arrive after the alert: fill in the details then.
                guard !prompt.hasDetails, let current else { return [] }
                setPermission(sessionId: prompt.sessionId, requestId: prompt.requestId,
                              title: session?.name ?? "", pending: current, fallbackBody: "")
                return [show(now)]
            }
            if prompt.hasDetails || current != nil || session == nil {
                // Answered at the computer, superseded, or the session went away.
                return notice("Prompt answered elsewhere.", now: now)
            }
            return []
        default:
            return []
        }
    }

    private mutating func openBoard(now: Int64) -> [CoreEffect] {
        let list = store.ordered
        var cursor = 0
        if let sel = selectedSessionId, let i = list.firstIndex(where: { $0.sessionId == sel }) {
            cursor = i
        }
        if !list.isEmpty { selectedSessionId = list[cursor].sessionId }
        mode = .board(cursor: cursor)
        return [show(now)]
    }

    // MARK: - Gestures

    private mutating func tap(_ side: Side, now: Int64) -> [CoreEffect] {
        switch mode {
        case .idle:
            if !queue.isEmpty { return present(queue.removeFirst(), now: now) }
            return openBoard(now: now)

        case .board(let cursor):
            let list = store.ordered
            guard !list.isEmpty else { return dismiss(now: now) }
            if side == .right {
                let next = (cursor + 1) % list.count
                selectedSessionId = list[next].sessionId
                mode = .board(cursor: next)
                return [show(now)]
            }
            let s = list[min(cursor, list.count - 1)]
            selectedSessionId = s.sessionId
            mode = .reading(Pager(lines: wrap(detailsText(s, now: now)), perPage: config.contentLines), .details)
            return [show(now)]

        case .reading(var pager, let kind):
            if side == .right {
                if pager.isLast {
                    return kind == .details ? openBoard(now: now) : dismiss(now: now)
                }
                pager.index += 1
            } else {
                if pager.index == 0 {
                    if kind == .details { return openBoard(now: now) }
                    if kind == .notice { return dismiss(now: now) }
                    return []
                }
                pager.index -= 1
            }
            mode = .reading(pager, kind)
            return [show(now)]

        case .permission(let prompt, var pager):
            if side == .left {
                let verdict = CoreEffect.sendVerdict(sessionId: prompt.sessionId, requestId: prompt.requestId, behavior: .deny)
                return [verdict] + dismiss(now: now)
            }
            if !pager.isLast {
                pager.index += 1
                mode = .permission(prompt, pager)
                return [show(now)]
            }
            guard prompt.allowOffered else { return [] }
            let verdict = CoreEffect.sendVerdict(sessionId: prompt.sessionId, requestId: prompt.requestId, behavior: .allow)
            return [verdict] + dismiss(now: now)

        case .confirm(let sid, let text, var pager):
            if side == .left { return dismiss(now: now) }
            if !pager.isLast {
                pager.index += 1
                mode = .confirm(sessionId: sid, text: text, pager)
                return [show(now)]
            }
            return [.sendInstruction(sessionId: sid, text: text)] + dismiss(now: now)

        case .recording, .transcribing:
            return []
        }
    }

    private mutating func longPress(now: Int64) -> [CoreEffect] {
        switch mode {
        case .permission, .confirm, .recording, .transcribing:
            return []
        default:
            break
        }
        guard let target = voiceTarget() else {
            return notice("Pick a session first: tap for the board.", now: now)
        }
        guard let session = store.sessions[target], session.controllable else {
            let name = store.sessions[target]?.name ?? "This session"
            return notice("\(name) has no channel, so it cannot take instructions.", now: now)
        }
        mode = .recording(sessionId: session.sessionId)
        // Nothing is drawn while recording: the glasses show their own Even AI UI.
        return [.startRecording(sessionId: session.sessionId)]
    }

    /// The selected session if it still exists, else the only controllable one.
    private func voiceTarget() -> String? {
        if let sel = selectedSessionId, store.sessions[sel] != nil { return sel }
        let controllable = store.ordered.filter { $0.controllable && $0.state != .ended }
        return controllable.count == 1 ? controllable[0].sessionId : nil
    }

    private mutating func notice(_ message: String, now: Int64) -> [CoreEffect] {
        mode = .reading(Pager(lines: wrap(message), perPage: config.contentLines), .notice)
        return [show(now)]
    }

    // MARK: - Rendering

    private func show(_ now: Int64) -> CoreEffect {
        .show(render(now: now))
    }

    public func render(now: Int64) -> Screen {
        switch mode {
        case .idle:
            return Screen(lines: [], page: 1, pageCount: 1)

        case .board(let cursor):
            let list = store.ordered
            guard !list.isEmpty else {
                return Screen(lines: ["No sessions.", "", "", "", "R: close"], page: 1, pageCount: 1)
            }
            let per = config.contentLines
            let page = cursor / per
            let pageCount = (list.count + per - 1) / per
            let slice = list[(page * per)..<min(page * per + per, list.count)]
            var lines = slice.enumerated().map { offset, s in
                let marker = page * per + offset == cursor ? ">" : " "
                return "\(marker)\(Self.clip(s.name, 14)) \(Self.label(s.state)) \(Self.age(now - s.updatedAt))"
            }
            lines += Array(repeating: "", count: per - lines.count)
            lines.append("\(page + 1)/\(pageCount) R:down L:open")
            return Screen(lines: lines, page: page + 1, pageCount: pageCount)

        case .reading(let pager, _):
            let hint = pager.isLast ? "R: close" : "R: next  L: back"
            return paged(pager, hint: hint)

        case .permission(let prompt, let pager):
            let hint: String
            if !pager.isLast {
                hint = "R: next  L: deny"
            } else {
                hint = prompt.allowOffered ? "R: ALLOW  L: deny" : "L: deny (allow off)"
            }
            return paged(pager, hint: hint)

        case .recording:
            return Screen(lines: ["Listening..."], page: 1, pageCount: 1)

        case .transcribing:
            return Screen(lines: ["Transcribing..."], page: 1, pageCount: 1)

        case .confirm(_, _, let pager):
            return paged(pager, hint: pager.isLast ? "R: SEND  L: cancel" : "R: next  L: cancel")
        }
    }

    private func paged(_ pager: Pager, hint: String) -> Screen {
        var lines = pager.current
        lines += Array(repeating: "", count: max(0, config.contentLines - lines.count))
        let count = pager.pages.count
        lines.append(count > 1 ? "\(pager.index + 1)/\(count) \(hint)" : hint)
        return Screen(lines: lines, page: pager.index + 1, pageCount: count)
    }

    private func detailsText(_ s: Session, now: Int64) -> String {
        var t = "\(s.name) - \(Self.label(s.state)) \(Self.age(now - s.updatedAt)) ago"
        t += "\n" + (s.lastMessage?.isEmpty == false ? s.lastMessage! : "(no message yet)")
        if let p = s.pendingPermission {
            t += "\nPending: \(p.toolName): \(p.inputPreview)"
        }
        return t
    }

    static func label(_ state: SessionState) -> String {
        switch state {
        case .idle: return "idle"
        case .working: return "working"
        case .waitingPermission: return "NEEDS OK"
        case .waitingInput: return "waiting"
        case .done: return "done"
        case .failed: return "FAILED"
        case .ended: return "ended"
        case .unknown: return "?"
        }
    }

    static func age(_ ms: Int64) -> String {
        let s = max(0, ms / 1000)
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m" }
        if s < 86_400 { return "\(s / 3600)h" }
        return "\(s / 86_400)d"
    }

    static func clip(_ s: String, _ n: Int) -> String {
        s.count <= n ? s : String(s.prefix(n - 1)) + "~"
    }
}
