import XCTest
@testable import G1Kit

final class RelayModelsTests: XCTestCase {
    private func decode(_ json: String) throws -> RelayToDevice {
        try JSONDecoder().decode(RelayToDevice.self, from: Data(json.utf8))
    }

    func testSnapshot() throws {
        let msg = try decode("""
        {"type":"snapshot","sessions":[{"session_id":"s1","name":"api","cwd":"/x/api","state":"waiting_permission",
        "last_message":"hi","updated_at":1734170000000,"controllable":true,
        "pending_permission":{"request_id":"abcde","tool_name":"Bash","description":"Run tests","input_preview":"npm test"}}]}
        """)
        guard case .snapshot(let sessions) = msg else { return XCTFail("not a snapshot") }
        XCTAssertEqual(sessions.first?.state, .waitingPermission)
        XCTAssertEqual(sessions.first?.updatedAt, 1_734_170_000_000)
        XCTAssertEqual(sessions.first?.pendingPermission?.inputPreview, "npm test")
    }

    func testOptionalFieldsMissingOrNull() throws {
        let msg = try decode("""
        {"type":"session","session":{"session_id":"s1","name":"api","cwd":"/x","state":"idle",
        "updated_at":1,"controllable":false,"last_message":null}}
        """)
        guard case .session(let s) = msg else { return XCTFail() }
        XCTAssertNil(s.lastMessage)
        XCTAssertNil(s.pendingPermission)
    }

    func testUnknownStateAndType() throws {
        let msg = try decode("""
        {"type":"session","session":{"session_id":"s1","name":"a","cwd":"/","state":"sleeping","updated_at":1,"controllable":false}}
        """)
        guard case .session(let s) = msg else { return XCTFail() }
        XCTAssertEqual(s.state, .unknown)
        XCTAssertEqual(try decode(#"{"type":"future_thing","x":1}"#), .unknown(type: "future_thing"))
    }

    func testAlertAndResult() throws {
        let alert = try decode("""
        {"type":"alert","alert":{"id":"a1","kind":"permission","session_id":"s1","title":"api",
        "body":"Bash: npm publish","request_id":"abcde","created_at":5}}
        """)
        guard case .alert(let a) = alert else { return XCTFail() }
        XCTAssertEqual(a.kind, .permission)
        XCTAssertEqual(a.requestId, "abcde")
        XCTAssertEqual(try decode(#"{"type":"result","ref":"r1","ok":false,"error":"stale_request"}"#),
                       .result(ref: "r1", ok: false, error: "stale_request"))
    }

    func testEncodeDeviceMessagesAndBodies() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        func json<T: Encodable>(_ v: T) throws -> String { String(decoding: try encoder.encode(v), as: UTF8.self) }

        XCTAssertEqual(try json(DeviceToRelay.verdict(ref: "r", sessionId: "s", requestId: "q", behavior: .deny)),
                       #"{"behavior":"deny","ref":"r","request_id":"q","session_id":"s","type":"verdict"}"#)
        XCTAssertEqual(try json(DeviceToRelay.instruction(ref: "r", sessionId: "s", text: "go")),
                       #"{"ref":"r","session_id":"s","text":"go","type":"instruction"}"#)
        XCTAssertEqual(try json(VerdictBody(sessionId: "s", requestId: "q", behavior: .allow)),
                       #"{"behavior":"allow","request_id":"q","session_id":"s"}"#)
        XCTAssertEqual(try json(PushTokenBody(token: "t", environment: .sandbox)),
                       #"{"environment":"sandbox","token":"t"}"#)
    }

    func testEndpointURLs() throws {
        let e = RelayEndpoint(baseURL: URL(string: "https://relay.example.com")!, token: "tok")
        XCTAssertEqual(e.webSocketURL()?.absoluteString, "wss://relay.example.com/v1/device")
        XCTAssertEqual(e.url("v1/alerts", query: [URLQueryItem(name: "since", value: "12")]).absoluteString,
                       "https://relay.example.com/v1/alerts?since=12")
        let local = RelayEndpoint(baseURL: URL(string: "http://192.168.1.5:8787")!, token: "tok")
        XCTAssertEqual(local.webSocketURL()?.absoluteString, "ws://192.168.1.5:8787/v1/device")
        XCTAssertEqual(e.request(e.url("v1/sessions")).value(forHTTPHeaderField: "Authorization"), "Bearer tok")
    }

    func testInstructionCap() {
        XCTAssertEqual(RelayClient.capInstruction(String(repeating: "a", count: 5000)).count, 4000)
        XCTAssertLessThanOrEqual(RelayClient.capInstruction(String(repeating: "\u{1F600}", count: 4000)).utf8.count, 12_000)
    }

    func testUnknownErrorCodeDecodes() throws {
        let r = try JSONDecoder().decode(ActionResponse.self, from: Data(#"{"ok":false,"error":"delivery_failed"}"#.utf8))
        XCTAssertEqual(r, ActionResponse(ok: false, error: "delivery_failed"))
    }
}
