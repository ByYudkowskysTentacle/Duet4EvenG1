// Even G1 BLE protocol: constants, outgoing packet builders, incoming packet parsing.
//
// Derived from Even Realities' EvenDemoApp (BSD-2-Clause, Copyright (c) 2024
// even-realities), commit 3899aac2b39ce969582cf6eb96ecb36be3e0e9e6. See
// ios/THIRD_PARTY_NOTICES.md. Source of each value is noted inline:
//   README    = EvenDemoApp README.md "Protocol" section
//   swift     = ios/Runner/*.swift
//   dart      = lib/**/*.dart
// Anything not confirmed from those files is marked UNVERIFIED.

import Foundation

public enum Side: String, Sendable, CaseIterable {
    case left = "L"
    case right = "R"
}

public enum G1 {
    // Nordic-UART-style service (swift: ServiceIdentifiers.swift).
    public static let uartServiceUUID = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
    /// Phone writes here ("TX" in the demo's naming).
    public static let uartWriteUUID = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"
    /// Phone subscribes to notifications here ("RX").
    public static let uartNotifyUUID = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"

    public enum Command {
        /// Text / Even AI result screen (README "Text Sending", dart proto.dart).
        public static let text: UInt8 = 0x4E
        /// Microphone enable/disable, right arm only (README "Open Glasses Mic").
        public static let mic: UInt8 = 0x0E
        /// Microphone LC3 audio from the glasses (README, swift GattProtocal.swift).
        public static let micData: UInt8 = 0xF1
        /// Touchbar / device events from the glasses (README, swift GattProtocal.swift).
        public static let deviceEvent: UInt8 = 0xF5
        /// Heartbeat (dart proto.dart sendHeartBeat).
        public static let heartbeat: UInt8 = 0x25
        /// Exit all features, back to dashboard (dart proto.dart exit).
        public static let exit: UInt8 = 0x18
        /// Written once per arm after notifications are enabled (swift BluetoothManager.swift).
        /// UNVERIFIED: meaning undocumented; the Android demo sends 0xF4 0x01 instead.
        public static let postConnect: UInt8 = 0x4D
    }

    /// Second byte of a response: success (README "Open Glasses Mic").
    public static let ackSuccess: UInt8 = 0xC9
    /// Second byte of a response: failure (README).
    public static let ackFailure: UInt8 = 0xCA
    /// UNVERIFIED meaning: dart ble_manager.dart `_requestList` accepts 0xCB as
    /// well as 0xC9 for intermediate packets of a multi-packet send.
    public static let ackContinue: UInt8 = 0xCB

    /// Display width used for line wrapping (README: 488 px, "can be fine-tuned").
    public static let displayWidth: Double = 488
    /// Font size the demo measures with (dart evenai.dart measureStringList).
    /// It is a Flutter font size, not the glasses' own font, so wrapping is approximate.
    public static let measureFontSize: Double = 21
    /// Lines per screen (README).
    public static let linesPerScreen = 5
    /// Payload bytes per 0x4E packet (dart evenai_proto.dart len = 191).
    public static let textChunkSize = 191
    /// 0x4E header length: cmd, seq, total, index, status, pos(2), page, maxPage.
    public static let textHeaderSize = 9
    /// Heartbeat period (dart ble_manager.dart startSendBeatHeart: 8 s).
    public static let heartbeatInterval: TimeInterval = 8
    /// Maximum recording length (README: 30 seconds).
    public static let maxRecordingSeconds: TimeInterval = 30
}

/// Upper nibble of the 0x4E "newscreen" byte (README).
public enum ScreenStatus: UInt8, Sendable, CaseIterable {
    case evenAIDisplaying = 0x30
    case evenAIComplete = 0x40
    case evenAIManual = 0x50
    case evenAINetworkError = 0x60
    case textShow = 0x70
}

public enum G1Packets {
    /// Lower nibble of "newscreen": display new content (README).
    public static let newContent: UInt8 = 0x01

    /// Builds the 0x4E packets for one screen of text.
    ///
    /// Layout (dart evenai_proto.dart evenaiMultiPackListV2):
    /// `[0x4E, seq, total, index, status|0x01, pos_hi, pos_lo, page, maxPage] + utf8 chunk`
    /// `page` is 1-based in the demo (evenai.dart getCurrentPage). `pos` is always 0 in the demo.
    /// Like the demo, a multi-byte UTF-8 character may be split across packets.
    public static func text(
        _ text: String,
        seq: UInt8,
        page: Int,
        pageCount: Int,
        status: ScreenStatus = .textShow,
        chunkSize: Int = G1.textChunkSize
    ) -> [Data] {
        var bytes = Array(text.utf8)
        // The demo sends no packet at all for empty text; send a newline instead.
        if bytes.isEmpty { bytes = [0x0A] }
        let chunk = max(1, chunkSize)
        let total = min(255, (bytes.count + chunk - 1) / chunk)
        let newscreen = status.rawValue | newContent
        return (0..<total).map { index in
            let start = index * chunk
            let end = min(start + chunk, bytes.count)
            var packet: [UInt8] = [
                G1.Command.text,
                seq,
                UInt8(total),
                UInt8(index),
                newscreen,
                0x00, 0x00, // pos, big endian; always 0 in the demo
                UInt8(clamping: page),
                UInt8(clamping: pageCount),
            ]
            packet.append(contentsOf: bytes[start..<end])
            return Data(packet)
        }
    }

    /// Heartbeat (dart proto.dart sendHeartBeat). The demo uses `seq % 0xff`, kept as is.
    public static func heartbeat(seq: Int) -> Data {
        let s = UInt8(seq % 0xFF)
        let length = 6
        return Data([G1.Command.heartbeat, UInt8(length & 0xFF), UInt8((length >> 8) & 0xFF), s, 0x04, s])
    }

    /// Mic on/off. Send to the right arm only (README, dart evenai.dart openEvenAIMic).
    /// The demo never sends "off"; the README documents enable = 0 as disable.
    public static func mic(enabled: Bool) -> Data {
        Data([G1.Command.mic, enabled ? 0x01 : 0x00])
    }

    /// Exit to dashboard (dart proto.dart exit). Sent left then right.
    public static let exit = Data([G1.Command.exit])

    /// Post-connect write (swift BluetoothManager.swift). UNVERIFIED meaning.
    public static let postConnect = Data([G1.Command.postConnect, 0x01])
}

/// Events in the 0xF5 family (README "TouchBar Events" / "Start Even AI",
/// dart ble_manager.dart _handleReceivedData).
public enum TouchEvent: Equatable, Sendable {
    /// 0xF5 0x01. Left arm = page up, right arm = page down.
    case singleTap
    /// 0xF5 0x00. "Close the features or turn off display details."
    case doubleTap
    /// 0xF5 0x04 / 0x05. Toggles silent mode on the glasses.
    case tripleTap(UInt8)
    /// 0xF5 0x17 (23). Long press on the left touchbar: "start Even AI".
    case evenAIStart
    /// 0xF5 0x18 (24). "Even AI recording ended."
    case evenAIRecordingEnded
    /// Any other sub-command (e.g. 0x11, which the dart BleEvent enum comments as
    /// "Bluetooth binding successful"; UNVERIFIED).
    case other(UInt8)
}

public enum G1Event: Equatable, Sendable {
    case touch(TouchEvent)
    /// `lc3` is the 200-byte LC3 payload after `[0xF1, seq]`.
    case micAudio(seq: UInt8, lc3: Data)
    /// Anything else: normally the response to a command, first byte = that command.
    case response(command: UInt8, bytes: Data)

    public static func parse(_ data: Data) -> G1Event? {
        let b = [UInt8](data)
        guard let cmd = b.first else { return nil }
        switch cmd {
        case G1.Command.deviceEvent:
            guard b.count >= 2 else { return .touch(.other(0xFF)) }
            switch b[1] {
            case 0x00: return .touch(.doubleTap)
            case 0x01: return .touch(.singleTap)
            case 0x04, 0x05: return .touch(.tripleTap(b[1]))
            case 0x17: return .touch(.evenAIStart)
            case 0x18: return .touch(.evenAIRecordingEnded)
            default: return .touch(.other(b[1]))
            }
        case G1.Command.micData:
            // Android demo: packets are exactly 202 bytes (cmd, seq, 200 bytes LC3)
            // and drops others. iOS demo decodes whatever follows byte 2. We follow iOS.
            guard b.count > 2 else { return nil }
            return .micAudio(seq: b[1], lc3: Data(b[2...]))
        default:
            return .response(command: cmd, bytes: Data(b))
        }
    }

    /// True if a response's second byte reports success (0xC9, or 0xCB as the demo
    /// also accepts for multi-packet sends).
    public static func isSuccessAck(_ response: Data?) -> Bool {
        guard let response, response.count >= 2 else { return false }
        let status = [UInt8](response)[1]
        return status == G1.ackSuccess || status == G1.ackContinue
    }

    /// Heartbeat response check (dart proto.dart sendHeartBeat).
    public static func isHeartbeatAck(_ response: Data?) -> Bool {
        guard let response else { return false }
        let b = [UInt8](response)
        return b.count > 5 && b[0] == G1.Command.heartbeat && b[4] == 0x04
    }
}

/// Advertised names look like `G1_45_L_92333` / `G1_45_R_xxxx`. Pairing rule from
/// swift BluetoothManager.swift didDiscover: the second `_` component is the
/// channel, `_L_` / `_R_` gives the side.
public struct ArmName: Equatable, Sendable {
    public let channel: String
    public let side: Side

    public static func parse(_ name: String) -> ArmName? {
        let parts = name.components(separatedBy: "_")
        guard parts.count > 1, !parts[1].isEmpty else { return nil }
        if name.contains("_L_") { return ArmName(channel: parts[1], side: .left) }
        if name.contains("_R_") { return ArmName(channel: parts[1], side: .right) }
        return nil
    }
}

/// LC3 audio format used by the demo's decoder (swift PcmConverter.m):
/// 10 ms frames, 16 kHz, 20 bytes per encoded frame, mono, 16-bit PCM output.
/// One 0xF1 packet carries 200 bytes = 10 frames = 100 ms.
public enum G1Audio {
    public static let sampleRate: Double = 16_000
    public static let frameDurationMicroseconds = 10_000
    public static let encodedBytesPerFrame = 20
}
