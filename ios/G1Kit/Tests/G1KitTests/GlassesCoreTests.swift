import XCTest
@testable import G1Kit

final class GlassesCoreTests: XCTestCase {
    let now: Int64 = 1_000_000_000

    private func makeCore(neverAllow: Set<String> = []) -> GlassesCore {
        // 10 px per character: 48 characters per line.
        GlassesCore(config: CoreConfig(neverAllowTools: neverAllow), wrap: TextLayout.fixed(charWidth: 10).wrap)
    }

    private func session(_ id: String, controllable: Bool = true, pending: PermissionRequest? = nil,
                         updatedAt: Int64? = nil) -> Session {
        Session(sessionId: id, name: "name-\(id)", cwd: "/\(id)", state: pending == nil ? .working : .waitingPermission,
                lastMessage: "last from \(id)", updatedAt: updatedAt ?? now, controllable: controllable,
                pendingPermission: pending)
    }

    private func alert(_ id: String, kind: AlertKind = .finished, session: String = "s1",
                       body: String = "done", requestId: String? = nil) -> Alert {
        Alert(id: id, kind: kind, sessionId: session, title: "name-\(session)", body: body,
              requestId: requestId, createdAt: now)
    }

    private func shownText(_ effects: [CoreEffect]) -> String? {
        for case .show(let s) in effects { return s.text }
        return nil
    }

    private let longCommand = String(repeating: "rm -rf build && ", count: 30) // many lines

    // MARK: Alerts

    func testAlertIsShownAndClosedWithRightTap() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1")])), now: now)
        let effects = core.handle(.relay(.alert(alert("a1"))), now: now)
        XCTAssertTrue(shownText(effects)?.contains("name-s1: done") == true)
        XCTAssertEqual(core.handle(.tap(.right), now: now), [.clear])
        XCTAssertEqual(core.mode, .idle)
    }

    func testDuplicateAndStaleAlertsAreNotShown() {
        var core = makeCore()
        XCTAssertFalse(core.handle(.relay(.alert(alert("a1"))), now: now).isEmpty)
        _ = core.handle(.doubleTap, now: now)
        XCTAssertTrue(core.handle(.alertsFetched([alert("a1")]), now: now).isEmpty)
        var old = alert("a2")
        old.createdAt = now - 11 * 60 * 1000
        XCTAssertTrue(core.handle(.relay(.alert(old)), now: now).isEmpty)
        XCTAssertEqual(core.store.latestAlertAt, now)
    }

    func testSecondAlertIsQueuedBehindFirst() {
        var core = makeCore()
        _ = core.handle(.relay(.alert(alert("a1", body: "first"))), now: now)
        XCTAssertTrue(core.handle(.relay(.alert(alert("a2", body: "second"))), now: now).isEmpty)
        let next = core.handle(.tap(.right), now: now)
        XCTAssertTrue(shownText(next)?.contains("second") == true)
    }

    // MARK: Permission

    private func permissionCore(command: String, tool: String = "Bash", neverAllow: Set<String> = []) -> GlassesCore {
        var core = makeCore(neverAllow: neverAllow)
        let req = PermissionRequest(requestId: "abcde", toolName: tool, description: "", inputPreview: command)
        _ = core.handle(.relay(.session(session("s1", pending: req))), now: now)
        _ = core.handle(.relay(.alert(alert("p1", kind: .permission, requestId: "abcde"))), now: now)
        return core
    }

    func testAllowOnlyAfterLastPage() {
        var core = permissionCore(command: longCommand)
        guard case .permission(_, let pager) = core.mode else { return XCTFail("not a prompt") }
        XCTAssertGreaterThan(pager.pages.count, 1)
        XCTAssertTrue(core.render(now: now).lines.last!.contains("L: deny"))
        XCTAssertFalse(core.render(now: now).lines.last!.contains("ALLOW"))

        var verdicts: [CoreEffect] = []
        for _ in 0..<(pager.pages.count - 1) {
            let effects = core.handle(.tap(.right), now: now)
            verdicts += effects.filter { if case .sendVerdict = $0 { return true } else { return false } }
        }
        XCTAssertTrue(verdicts.isEmpty, "paging must never allow")
        XCTAssertTrue(core.render(now: now).lines.last!.contains("ALLOW"))
        let effects = core.handle(.tap(.right), now: now)
        XCTAssertEqual(effects.first, .sendVerdict(sessionId: "s1", requestId: "abcde", behavior: .allow))
    }

    func testDenyOnFirstPage() {
        var core = permissionCore(command: longCommand)
        let effects = core.handle(.tap(.left), now: now)
        XCTAssertEqual(effects.first, .sendVerdict(sessionId: "s1", requestId: "abcde", behavior: .deny))
        XCTAssertEqual(core.mode, .idle)
    }

    func testNeverAllowTool() {
        var core = permissionCore(command: "ls", tool: "Bash", neverAllow: ["Bash"])
        XCTAssertTrue(core.render(now: now).lines.last!.contains("allow off"))
        XCTAssertTrue(core.handle(.tap(.right), now: now).isEmpty)
    }

    func testAlertBeforeSessionDetailsThenDetailsArrive() {
        var core = makeCore()
        _ = core.handle(.relay(.session(session("s1"))), now: now)
        _ = core.handle(.relay(.alert(alert("p1", kind: .permission, body: "Bash", requestId: "abcde"))), now: now)
        guard case .permission(let prompt, _) = core.mode else { return XCTFail() }
        XCTAssertFalse(prompt.allowOffered, "no allow without the full request")

        let req = PermissionRequest(requestId: "abcde", toolName: "Bash", description: "", inputPreview: "ls")
        let effects = core.handle(.relay(.session(session("s1", pending: req))), now: now)
        XCTAssertTrue(shownText(effects)?.contains("ls") == true)
        guard case .permission(let updated, _) = core.mode else { return XCTFail() }
        XCTAssertTrue(updated.allowOffered)
    }

    func testPromptAnsweredElsewhere() {
        var core = permissionCore(command: "ls")
        let effects = core.handle(.relay(.session(session("s1"))), now: now) // pending cleared
        XCTAssertTrue(shownText(effects)?.contains("answered elsewhere") == true)
        XCTAssertTrue(core.handle(.tap(.right), now: now).allSatisfy {
            if case .sendVerdict = $0 { return false } else { return true }
        })
    }

    func testPermissionForUncontrollableSessionIsReadOnly() {
        var core = makeCore()
        _ = core.handle(.relay(.session(session("s1", controllable: false))), now: now)
        _ = core.handle(.relay(.alert(alert("p1", kind: .permission, requestId: "abcde"))), now: now)
        guard case .reading(_, .alert) = core.mode else { return XCTFail() }
    }

    func testPermissionAlertWithoutRequestIdIsReadOnlyAndReplaced() {
        var core = makeCore()
        _ = core.handle(.relay(.session(session("s1"))), now: now)
        let hook = core.handle(.relay(.alert(alert("h1", kind: .permission, body: "Needs permission"))), now: now)
        XCTAssertTrue(shownText(hook)?.contains("Answer at the terminal") == true)
        XCTAssertTrue(core.handle(.tap(.left), now: now).allSatisfy {
            if case .sendVerdict = $0 { return false } else { return true }
        }, "no verdict without a request_id")

        // Show it again, then the channel's alert with a request_id replaces it.
        var core2 = makeCore()
        _ = core2.handle(.relay(.session(session("s1"))), now: now)
        _ = core2.handle(.relay(.alert(alert("h1", kind: .permission, body: "Needs permission"))), now: now)
        let req = PermissionRequest(requestId: "abcde", toolName: "Bash", description: "", inputPreview: "ls")
        _ = core2.handle(.relay(.session(session("s1", pending: req))), now: now)
        let channel = core2.handle(.relay(.alert(alert("p1", kind: .permission, requestId: "abcde"))), now: now)
        XCTAssertTrue(shownText(channel)?.contains("wants Bash") == true)
        guard case .permission = core2.mode else { return XCTFail("channel alert should replace the hook alert") }

        // A late hook alert for a session that already has a pending request is ignored.
        XCTAssertTrue(core2.handle(.relay(.alert(alert("h2", kind: .permission, body: "x"))), now: now).isEmpty)
        XCTAssertTrue(core2.queue.isEmpty)
    }

    func testSnapshotRemovesEndedSessions() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1"), session("s2")])), now: now)
        _ = core.handle(.relay(.snapshot([session("s2")])), now: now)
        XCTAssertEqual(core.store.ordered.map(\.sessionId), ["s2"])
    }

    // MARK: Board

    func testBoardCursorAndDetails() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1", updatedAt: now), session("s2", updatedAt: now - 5000)])), now: now)
        let board = core.handle(.tap(.right), now: now)
        XCTAssertTrue(shownText(board)?.hasPrefix(">name-s1") == true)
        _ = core.handle(.tap(.right), now: now)
        XCTAssertEqual(core.selectedSessionId, "s2")
        let details = core.handle(.tap(.left), now: now)
        XCTAssertTrue(shownText(details)?.contains("last from s2") == true)
        _ = core.handle(.tap(.left), now: now) // back to board
        guard case .board(let cursor) = core.mode else { return XCTFail() }
        XCTAssertEqual(cursor, 1)
    }

    // MARK: Voice

    func testLongPressRecordConfirmSend() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1")])), now: now)
        XCTAssertEqual(core.handle(.longPress, now: now), [.startRecording(sessionId: "s1")])
        let ended = core.handle(.recordingEnded, now: now)
        XCTAssertEqual(ended.first, .stopRecording)
        let confirm = core.handle(.transcript("run the tests"), now: now)
        XCTAssertTrue(shownText(confirm)?.contains("To name-s1: run the tests") == true)
        let sent = core.handle(.tap(.right), now: now)
        XCTAssertEqual(sent.first, .sendInstruction(sessionId: "s1", text: "run the tests"))
    }

    func testTranscriptCancelAndEmpty() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1")])), now: now)
        _ = core.handle(.longPress, now: now)
        _ = core.handle(.recordingEnded, now: now)
        _ = core.handle(.transcript("hello"), now: now)
        XCTAssertEqual(core.handle(.tap(.left), now: now), [.clear])

        _ = core.handle(.longPress, now: now)
        _ = core.handle(.recordingEnded, now: now)
        let empty = core.handle(.transcript("   "), now: now)
        XCTAssertTrue(shownText(empty)?.contains("Nothing heard") == true)
    }

    func testLongPressNeedsAControllableTarget() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1", controllable: false), session("s2", controllable: false)])), now: now)
        let effects = core.handle(.longPress, now: now)
        XCTAssertTrue(shownText(effects)?.contains("Pick a session") == true)
    }

    func testDoubleTapStopsRecordingAndClearsQueue() {
        var core = makeCore()
        _ = core.handle(.relay(.snapshot([session("s1")])), now: now)
        _ = core.handle(.longPress, now: now)
        _ = core.handle(.relay(.alert(alert("a1"))), now: now) // queued while recording
        XCTAssertEqual(core.queue.count, 1)
        XCTAssertEqual(core.handle(.doubleTap, now: now), [.stopRecording, .clear])
        XCTAssertTrue(core.queue.isEmpty)
        XCTAssertTrue(core.handle(.transcript("late"), now: now).isEmpty)
    }

    func testScreensNeverExceedFiveLines() {
        var core = permissionCore(command: longCommand)
        for _ in 0..<20 {
            XCTAssertLessThanOrEqual(core.render(now: now).lines.count, 5)
            _ = core.handle(.tap(.right), now: now)
        }
    }
}
