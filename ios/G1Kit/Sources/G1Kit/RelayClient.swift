import Foundation

/// Where the relay is and how to authenticate. Builds URLs and requests; pure, testable.
public struct RelayEndpoint: Equatable, Sendable {
    public var baseURL: URL
    public var token: String

    public init(baseURL: URL, token: String) {
        self.baseURL = baseURL
        self.token = token
    }

    public func url(_ path: String, query: [URLQueryItem] = []) -> URL {
        let url = baseURL.appendingPathComponent(path)
        guard !query.isEmpty, var c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        c.queryItems = query
        return c.url ?? url
    }

    /// `ws(s)://…/v1/device`, from an http(s) or ws(s) base URL.
    public func webSocketURL() -> URL? {
        guard var c = URLComponents(url: baseURL.appendingPathComponent("v1/device"), resolvingAgainstBaseURL: false) else { return nil }
        switch c.scheme?.lowercased() {
        case "https", "wss": c.scheme = "wss"
        case "http", "ws": c.scheme = "ws"
        default: return nil
        }
        return c.url
    }

    public func request(_ url: URL, method: String = "GET", body: Data? = nil) -> URLRequest {
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        r.timeoutInterval = 15
        return r
    }
}

public enum RelayError: Error, Equatable, LocalizedError {
    case unauthorized
    case http(Int)
    case badResponse

    public var errorDescription: String? {
        switch self {
        case .unauthorized: return "Relay rejected the device token (401)"
        case .http(let code): return "Relay returned HTTP \(code)"
        case .badResponse: return "Relay sent a response this app could not read"
        }
    }
}

/// REST side of the device API (docs/PROTOCOL.md "Device ↔ relay", REST equivalents).
public final class RelayClient {
    public let endpoint: RelayEndpoint
    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    public init(endpoint: RelayEndpoint, session: URLSession = .shared) {
        self.endpoint = endpoint
        self.session = session
    }

    /// `GET /healthz` (no token needed, sent anyway).
    public func health() async throws -> Bool {
        struct Health: Decodable { var ok: Bool }
        let (data, _) = try await send(endpoint.request(endpoint.url("healthz")))
        return (try? decoder.decode(Health.self, from: data))?.ok ?? false
    }

    /// `GET /v1/sessions`
    public func sessions() async throws -> [Session] {
        let (data, _) = try await send(endpoint.request(endpoint.url("v1/sessions")))
        return try decode(SessionsResponse.self, data).sessions
    }

    /// `GET /v1/alerts?since=<ms>` (the relay keeps the last 50).
    public func alerts(since: Int64) async throws -> [Alert] {
        let url = endpoint.url("v1/alerts", query: [URLQueryItem(name: "since", value: String(since))])
        let (data, _) = try await send(endpoint.request(url))
        return try decode(AlertsResponse.self, data).alerts
    }

    /// `POST /v1/device/instruction`. Text is capped at 4000 characters client-side too.
    public func sendInstruction(sessionId: String, text: String) async throws -> ActionResponse {
        let body = InstructionBody(sessionId: sessionId, text: Self.capInstruction(text))
        return try await action("v1/device/instruction", body)
    }

    /// `POST /v1/device/verdict`
    public func sendVerdict(sessionId: String, requestId: String, behavior: Behavior) async throws -> ActionResponse {
        try await action("v1/device/verdict", VerdictBody(sessionId: sessionId, requestId: requestId, behavior: behavior))
    }

    /// `POST /v1/device/push-token` → 204
    public func registerPushToken(_ token: String, environment: PushEnvironment) async throws {
        let body = try encoder.encode(PushTokenBody(token: token, environment: environment))
        _ = try await send(endpoint.request(endpoint.url("v1/device/push-token"), method: "POST", body: body))
    }

    /// 4000 characters (protocol rule), and at most 12 000 UTF-8 bytes so the JSON
    /// body stays under the relay's 16 KiB request limit even with escaping.
    public static func capInstruction(_ text: String) -> String {
        var t = String(text.prefix(maxInstructionLength))
        while t.utf8.count > 12_000 { t.removeLast() }
        return t
    }

    // MARK: - Helpers

    private func action<B: Encodable>(_ path: String, _ body: B) async throws -> ActionResponse {
        let data = try encoder.encode(body)
        let request = endpoint.request(endpoint.url(path), method: "POST", body: data)
        let (responseData, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 { throw RelayError.unauthorized }
        // The protocol does not say which HTTP status accompanies `ok: false`,
        // so read the body whatever the status is.
        if let decoded = try? decoder.decode(ActionResponse.self, from: responseData) { return decoded }
        throw (200..<300).contains(status) ? RelayError.badResponse : RelayError.http(status)
    }

    private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw RelayError.badResponse }
        if http.statusCode == 401 { throw RelayError.unauthorized }
        guard (200..<300).contains(http.statusCode) else { throw RelayError.http(http.statusCode) }
        return (data, http)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        do { return try decoder.decode(type, from: data) } catch { throw RelayError.badResponse }
    }
}
