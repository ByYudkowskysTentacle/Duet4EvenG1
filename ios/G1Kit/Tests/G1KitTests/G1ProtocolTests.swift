import XCTest
@testable import G1Kit

final class G1ProtocolTests: XCTestCase {
    func testSingleTextPacketHeader() {
        let packets = G1Packets.text("Hi\n", seq: 7, page: 2, pageCount: 3)
        XCTAssertEqual(packets.count, 1)
        XCTAssertEqual([UInt8](packets[0]), [0x4E, 7, 1, 0, 0x71, 0x00, 0x00, 2, 3, 0x48, 0x69, 0x0A])
    }

    func testTextIsSplitIntoChunksOf191() {
        let text = String(repeating: "a", count: 191 + 10)
        let packets = G1Packets.text(text, seq: 1, page: 1, pageCount: 1)
        XCTAssertEqual(packets.count, 2)
        XCTAssertEqual(packets[0].count, 9 + 191)
        XCTAssertEqual(packets[1].count, 9 + 10)
        XCTAssertEqual([UInt8](packets[0])[2], 2) // total
        XCTAssertEqual([UInt8](packets[1])[3], 1) // index
        XCTAssertEqual([UInt8](packets[1])[1], 1) // same seq on every packet of a screen
    }

    func testEvenAIManualStatus() {
        let p = G1Packets.text("x", seq: 0, page: 1, pageCount: 1, status: .evenAIManual)
        XCTAssertEqual([UInt8](p[0])[4], 0x51)
    }

    func testEmptyTextStillSendsOnePacket() {
        XCTAssertEqual(G1Packets.text("", seq: 0, page: 1, pageCount: 1).count, 1)
    }

    func testHeartbeatMatchesDemo() {
        XCTAssertEqual([UInt8](G1Packets.heartbeat(seq: 3)), [0x25, 0x06, 0x00, 3, 0x04, 3])
        XCTAssertEqual([UInt8](G1Packets.heartbeat(seq: 255)), [0x25, 0x06, 0x00, 0, 0x04, 0])
    }

    func testMicAndExit() {
        XCTAssertEqual([UInt8](G1Packets.mic(enabled: true)), [0x0E, 0x01])
        XCTAssertEqual([UInt8](G1Packets.mic(enabled: false)), [0x0E, 0x00])
        XCTAssertEqual([UInt8](G1Packets.exit), [0x18])
    }

    func testParseTouchEvents() {
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x01])), .touch(.singleTap))
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x00])), .touch(.doubleTap))
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x04])), .touch(.tripleTap(0x04)))
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x17])), .touch(.evenAIStart))
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x18])), .touch(.evenAIRecordingEnded))
        XCTAssertEqual(G1Event.parse(Data([0xF5, 0x11])), .touch(.other(0x11)))
    }

    func testParseMicAudio() {
        let payload = [UInt8](repeating: 0xAB, count: 200)
        let event = G1Event.parse(Data([0xF1, 9] + payload))
        XCTAssertEqual(event, .micAudio(seq: 9, lc3: Data(payload)))
    }

    func testAcks() {
        XCTAssertTrue(G1Event.isSuccessAck(Data([0x4E, 0xC9])))
        XCTAssertTrue(G1Event.isSuccessAck(Data([0x4E, 0xCB])))
        XCTAssertFalse(G1Event.isSuccessAck(Data([0x4E, 0xCA])))
        XCTAssertFalse(G1Event.isSuccessAck(nil))
        XCTAssertTrue(G1Event.isHeartbeatAck(Data([0x25, 0x06, 0x00, 1, 0x04, 1])))
        XCTAssertFalse(G1Event.isHeartbeatAck(Data([0x25, 0x06])))
    }

    func testArmNames() {
        XCTAssertEqual(ArmName.parse("G1_45_L_92333"), ArmName(channel: "45", side: .left))
        XCTAssertEqual(ArmName.parse("G1_45_R_1234"), ArmName(channel: "45", side: .right))
        XCTAssertNil(ArmName.parse("AirPods"))
        XCTAssertNil(ArmName.parse("G1_45_X_1"))
    }
}

final class TextLayoutTests: XCTestCase {
    // 10 px per character → 48 characters per 488 px line.
    let layout = TextLayout.fixed(charWidth: 10)

    func testWrapsOnWords() {
        let words = Array(repeating: "abcd", count: 20).joined(separator: " ") // 99 chars
        let lines = layout.wrap(words)
        XCTAssertEqual(lines.count, 3)
        XCTAssertTrue(lines.allSatisfy { $0.count <= 48 })
        XCTAssertEqual(lines.joined(separator: " "), words)
    }

    func testDropsEmptyParagraphsAndTrims() {
        XCTAssertEqual(layout.wrap("  one \n\n\n two  "), ["one", "two"])
    }

    func testBreaksOverlongWord() {
        let lines = layout.wrap(String(repeating: "x", count: 100))
        XCTAssertEqual(lines.map(\.count), [48, 48, 4])
    }

    func testPaginate() {
        XCTAssertEqual(paginate([1, 2, 3, 4, 5, 6, 7, 8, 9], perPage: 4), [[1, 2, 3, 4], [5, 6, 7, 8], [9]])
        XCTAssertEqual(paginate([Int](), perPage: 4), [[]])
    }
}
