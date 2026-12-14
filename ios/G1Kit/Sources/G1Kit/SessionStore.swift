import Foundation

/// The device's copy of the relay's session table, plus alert de-duplication.
public struct SessionStore: Equatable {
    public private(set) var sessions: [String: Session] = [:]
    /// Highest `created_at` seen, for `GET /v1/alerts?since=`.
    public private(set) var latestAlertAt: Int64
    private var seenAlertIds: [String] = []

    public init(latestAlertAt: Int64 = 0) {
        self.latestAlertAt = latestAlertAt
    }

    public mutating func replaceAll(_ list: [Session]) {
        sessions = Dictionary(list.map { ($0.sessionId, $0) }, uniquingKeysWith: { _, new in new })
    }

    public mutating func upsert(_ session: Session) {
        sessions[session.sessionId] = session
    }

    /// Returns false if this alert id was already seen (WebSocket and REST catch-up overlap).
    public mutating func recordAlert(_ alert: Alert) -> Bool {
        guard !seenAlertIds.contains(alert.id) else { return false }
        seenAlertIds.append(alert.id)
        if seenAlertIds.count > 200 { seenAlertIds.removeFirst(seenAlertIds.count - 200) }
        latestAlertAt = max(latestAlertAt, alert.createdAt)
        return true
    }

    /// Ended sessions last, otherwise most recently updated first.
    public var ordered: [Session] {
        sessions.values.sorted { a, b in
            if (a.state == .ended) != (b.state == .ended) { return b.state == .ended }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            return a.sessionId < b.sessionId
        }
    }
}
