// Codable models for the device side of docs/PROTOCOL.md (protocol version 1).
// Keys are spelled out with CodingKeys so they match the wire format exactly.

import Foundation

public enum SessionState: String, Codable, Sendable, CaseIterable {
    case idle
    case working
    case waitingPermission = "waiting_permission"
    case waitingInput = "waiting_input"
    case done
    case failed
    case ended
    /// Not in the protocol: anything the relay adds later decodes to this instead of failing.
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = SessionState(rawValue: raw) ?? .unknown
    }
}

public struct PermissionRequest: Codable, Equatable, Sendable {
    public var requestId: String
    public var toolName: String
    public var description: String
    public var inputPreview: String

    public init(requestId: String, toolName: String, description: String, inputPreview: String) {
        self.requestId = requestId
        self.toolName = toolName
        self.description = description
        self.inputPreview = inputPreview
    }

    enum CodingKeys: String, CodingKey {
        case requestId = "request_id"
        case toolName = "tool_name"
        case description
        case inputPreview = "input_preview"
    }
}

public struct Session: Codable, Equatable, Identifiable, Sendable {
    public var sessionId: String
    public var name: String
    public var cwd: String
    public var state: SessionState
    public var lastMessage: String?
    /// Unix ms.
    public var updatedAt: Int64
    public var controllable: Bool
    public var pendingPermission: PermissionRequest?

    public var id: String { sessionId }

    public init(sessionId: String, name: String, cwd: String, state: SessionState,
                lastMessage: String? = nil, updatedAt: Int64, controllable: Bool,
                pendingPermission: PermissionRequest? = nil) {
        self.sessionId = sessionId
        self.name = name
        self.cwd = cwd
        self.state = state
        self.lastMessage = lastMessage
        self.updatedAt = updatedAt
        self.controllable = controllable
        self.pendingPermission = pendingPermission
    }

    enum CodingKeys: String, CodingKey {
        case sessionId = "session_id"
        case name, cwd, state
        case lastMessage = "last_message"
        case updatedAt = "updated_at"
        case controllable
        case pendingPermission = "pending_permission"
    }
}

public enum AlertKind: String, Codable, Sendable {
    case finished
    case failed
    case needsInput = "needs_input"
    case permission
    case reply
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = AlertKind(rawValue: raw) ?? .unknown
    }
}

public struct Alert: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var kind: AlertKind
    public var sessionId: String
    public var title: String
    public var body: String
    public var requestId: String?
    /// Unix ms.
    public var createdAt: Int64

    public init(id: String, kind: AlertKind, sessionId: String, title: String, body: String,
                requestId: String? = nil, createdAt: Int64) {
        self.id = id
        self.kind = kind
        self.sessionId = sessionId
        self.title = title
        self.body = body
        self.requestId = requestId
        self.createdAt = createdAt
    }

    enum CodingKeys: String, CodingKey {
        case id, kind
        case sessionId = "session_id"
        case title, body
        case requestId = "request_id"
        case createdAt = "created_at"
    }
}

public enum Behavior: String, Codable, Sendable {
    case allow
    case deny
}

// MARK: - WebSocket /v1/device

/// Relay → device frames.
public enum RelayToDevice: Decodable, Equatable, Sendable {
    case snapshot([Session])
    case session(Session)
    case alert(Alert)
    case result(ref: String, ok: Bool, error: String?)
    /// A `type` this client does not know. Ignored.
    case unknown(type: String)

    enum CodingKeys: String, CodingKey {
        case type, sessions, session, alert, ref, ok, error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "snapshot": self = .snapshot(try c.decode([Session].self, forKey: .sessions))
        case "session": self = .session(try c.decode(Session.self, forKey: .session))
        case "alert": self = .alert(try c.decode(Alert.self, forKey: .alert))
        case "result":
            self = .result(ref: try c.decode(String.self, forKey: .ref),
                           ok: try c.decode(Bool.self, forKey: .ok),
                           error: try c.decodeIfPresent(String.self, forKey: .error))
        default: self = .unknown(type: type)
        }
    }
}

/// Device → relay frames. The app sends actions over REST instead (simpler: the
/// answer comes back on the same request), but these are here for completeness.
public enum DeviceToRelay: Encodable, Equatable, Sendable {
    case instruction(ref: String, sessionId: String, text: String)
    case verdict(ref: String, sessionId: String, requestId: String, behavior: Behavior)

    enum CodingKeys: String, CodingKey {
        case type, ref, text, behavior
        case sessionId = "session_id"
        case requestId = "request_id"
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .instruction(ref, sessionId, text):
            try c.encode("instruction", forKey: .type)
            try c.encode(ref, forKey: .ref)
            try c.encode(sessionId, forKey: .sessionId)
            try c.encode(text, forKey: .text)
        case let .verdict(ref, sessionId, requestId, behavior):
            try c.encode("verdict", forKey: .type)
            try c.encode(ref, forKey: .ref)
            try c.encode(sessionId, forKey: .sessionId)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(behavior, forKey: .behavior)
        }
    }
}

// MARK: - REST bodies

public struct SessionsResponse: Decodable, Equatable {
    public var sessions: [Session]
}

public struct AlertsResponse: Decodable, Equatable {
    public var alerts: [Alert]
}

public struct InstructionBody: Encodable, Equatable {
    public var sessionId: String
    public var text: String
    enum CodingKeys: String, CodingKey { case sessionId = "session_id", text }
}

public struct VerdictBody: Encodable, Equatable {
    public var sessionId: String
    public var requestId: String
    public var behavior: Behavior
    enum CodingKeys: String, CodingKey {
        case sessionId = "session_id"
        case requestId = "request_id"
        case behavior
    }
}

/// `{ ok, error? }`. Error codes from the protocol: `not_controllable`,
/// `unknown_session`, `no_pending_request`, `stale_request`; the relay also sends
/// `bad_request` and `delivery_failed`. Kept as a plain string so unknown codes decode.
/// For an instruction, `ok` means "forwarded to the computer", not "Claude read it".
public struct ActionResponse: Decodable, Equatable, Sendable {
    public var ok: Bool
    public var error: String?
    public init(ok: Bool, error: String? = nil) {
        self.ok = ok
        self.error = error
    }
}

public enum PushEnvironment: String, Encodable, Sendable {
    case sandbox
    case production
}

public struct PushTokenBody: Encodable, Equatable {
    public var token: String
    public var environment: PushEnvironment
}

/// Instruction text cap (protocol "Rules").
public let maxInstructionLength = 4000
