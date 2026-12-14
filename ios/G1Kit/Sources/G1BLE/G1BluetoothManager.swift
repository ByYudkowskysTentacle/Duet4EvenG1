// CoreBluetooth manager for the two arms of the Even G1.
//
// Structure derived from Even Realities' EvenDemoApp ios/Runner/BluetoothManager.swift
// (BSD-2-Clause, Copyright (c) 2024 even-realities); see ios/THIRD_PARTY_NOTICES.md.
// From the demo: scan with no service filter, pair arms by name (`_L_` / `_R_`,
// second `_` component = channel), connect both arms, discover the UART service,
// subscribe to the notify characteristic, write 0x4D 0x01 per arm, write with
// `.withoutResponse`, reconnect on disconnect. From the demo's Dart layer:
// request/response matching by (arm, first byte), send left first and right only
// after the left acknowledged, heartbeat every 8 s.
//
// Added here (not in the demo): "ready" only after both arms have notifications
// on (the iOS demo reported connected too early), state restoration, reconnecting
// to the last pair by identifier, an MTU check.
//
// Threading: the central uses the main queue, and every public method must be
// called on the main thread, so all state is main-thread confined.

import CoreBluetooth
import Foundation
import G1Kit

public struct GlassesPair: Identifiable, Equatable {
    public let channel: String
    public var leftName: String
    public var rightName: String
    public var id: String { channel }
}

public enum GlassesLinkState: Equatable {
    case bluetoothUnavailable(String)
    case disconnected
    case scanning
    case connecting
    case ready
}

public final class G1BluetoothManager: NSObject {
    // Callbacks, all on the main thread.
    public var onState: ((GlassesLinkState) -> Void)?
    public var onPairs: (([GlassesPair]) -> Void)?
    public var onTouch: ((TouchEvent, Side) -> Void)?
    /// (sequence number 0-255, LC3 payload)
    public var onMicAudio: ((UInt8, Data) -> Void)?
    public var onLog: ((String) -> Void)?

    public private(set) var state: GlassesLinkState = .disconnected {
        didSet { if state != oldValue { onState?(state) } }
    }

    public var isReady: Bool { state == .ready }

    private final class Arm {
        let peripheral: CBPeripheral
        let side: Side
        var write: CBCharacteristic?
        var notify: CBCharacteristic?
        var ready = false
        init(_ p: CBPeripheral, _ side: Side) {
            peripheral = p
            self.side = side
        }
    }

    private struct Pending {
        let token: UUID
        let continuation: CheckedContinuation<Data?, Never>
    }

    private var central: CBCentralManager!
    private var found: [String: (left: CBPeripheral?, right: CBPeripheral?)] = [:]
    private var left: Arm?
    private var right: Arm?
    private var pending: [String: Pending] = [:]
    private var heartbeatTimer: Timer?
    private var heartbeatSeq = 0
    private var userDisconnected = false

    private let serviceUUID = CBUUID(string: G1.uartServiceUUID)
    private let writeUUID = CBUUID(string: G1.uartWriteUUID)
    private let notifyUUID = CBUUID(string: G1.uartNotifyUUID)
    private static let leftIdKey = "g1.leftPeripheralId"
    private static let rightIdKey = "g1.rightPeripheralId"

    /// Create once, at app launch (see App/G1CompanionApp.swift), so iOS can hand
    /// restored peripherals to the same restore identifier after a background relaunch.
    public init(restoreIdentifier: String = "G1CompanionCentral") {
        super.init()
        central = CBCentralManager(delegate: self, queue: nil, options: [
            CBCentralManagerOptionRestoreIdentifierKey: restoreIdentifier,
        ])
    }

    // MARK: - Public API (main thread)

    public func startScan() {
        guard central.state == .poweredOn else { return }
        found.removeAll()
        // UNVERIFIED: glasses already connected at system level (e.g. by the Even app)
        // may not advertise; ask for connected peripherals with the UART service too.
        for p in central.retrieveConnectedPeripherals(withServices: [serviceUUID]) {
            consider(p, name: p.name)
        }
        central.scanForPeripherals(withServices: nil, options: nil)
        if left == nil { state = .scanning }
    }

    public func stopScan() {
        central.stopScan()
        if state == .scanning { state = .disconnected }
    }

    public func connect(_ pair: GlassesPair) {
        guard let entry = found[pair.channel], let l = entry.left, let r = entry.right else {
            log("Pair \(pair.channel) not found; scan again")
            return
        }
        central.stopScan()
        attach(left: l, right: r)
    }

    /// Disconnects and forgets the pair, so it is not reconnected automatically.
    public func disconnect() {
        userDisconnected = true
        stopHeartbeat()
        for arm in [left, right].compactMap({ $0 }) {
            central.cancelPeripheralConnection(arm.peripheral)
        }
        left = nil
        right = nil
        UserDefaults.standard.removeObject(forKey: Self.leftIdKey)
        UserDefaults.standard.removeObject(forKey: Self.rightIdKey)
        failAllPending()
        state = central.state == .poweredOn ? .disconnected : state
    }

    /// Largest packet a `.withoutResponse` write can carry on both arms.
    public var maxWriteLength: Int {
        let lengths = [left, right].compactMap { $0?.peripheral.maximumWriteValueLength(for: .withoutResponse) }
        return lengths.min() ?? 20
    }

    /// Writes `data` to one arm and waits for the first notification from that arm
    /// whose first byte equals `data[0]` (the demo's request/response rule).
    /// Returns nil on timeout or if the arm is not connected.
    @MainActor
    public func request(_ data: Data, side: Side, timeout: TimeInterval = 1.0) async -> Data? {
        guard let cmd = data.first else { return nil }
        let key = Self.key(side, cmd)
        return await withCheckedContinuation { continuation in
            // Like the demo: a newer request for the same key cancels the older one.
            pending.removeValue(forKey: key)?.continuation.resume(returning: nil)
            let token = UUID()
            pending[key] = Pending(token: token, continuation: continuation)
            guard write(data, side: side) else {
                pending.removeValue(forKey: key)
                continuation.resume(returning: nil)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { [weak self] in
                guard let self, let p = self.pending[key], p.token == token else { return }
                self.pending.removeValue(forKey: key)
                p.continuation.resume(returning: nil)
            }
        }
    }

    /// Sends packets to the left arm, each waiting for an 0xC9/0xCB ack, then the
    /// same to the right arm (dart proto.dart sendEvenAIData). False on any failure.
    @MainActor
    public func sendToBoth(_ packets: [Data], timeout: TimeInterval = 2.0) async -> Bool {
        for side in [Side.left, .right] {
            for packet in packets {
                let response = await request(packet, side: side, timeout: timeout)
                guard G1Event.isSuccessAck(response) else {
                    log("No ack from \(side.rawValue) for 0x\(String(format: "%02X", packet.first ?? 0))")
                    return false
                }
            }
        }
        return true
    }

    /// Mic on the right arm only (README, dart evenai.dart).
    @MainActor
    public func setMic(enabled: Bool) async -> Bool {
        let response = await request(G1Packets.mic(enabled: enabled), side: .right)
        return G1Event.isSuccessAck(response)
    }

    // MARK: - Internals

    private func attach(left l: CBPeripheral, right r: CBPeripheral) {
        userDisconnected = false
        left = Arm(l, .left)
        right = Arm(r, .right)
        l.delegate = self
        r.delegate = self
        UserDefaults.standard.set(l.identifier.uuidString, forKey: Self.leftIdKey)
        UserDefaults.standard.set(r.identifier.uuidString, forKey: Self.rightIdKey)
        state = .connecting
        connectArms()
    }

    private func connectArms() {
        guard central.state == .poweredOn else { return }
        for arm in [left, right].compactMap({ $0 }) {
            switch arm.peripheral.state {
            case .connected:
                arm.peripheral.discoverServices([serviceUUID])
            case .disconnected:
                // A pending connect never times out on iOS, so this also covers
                // "connect when the glasses come back in range".
                central.connect(arm.peripheral, options: [CBConnectPeripheralOptionNotifyOnDisconnectionKey: true])
            default:
                break
            }
        }
    }

    private func reconnectSaved() {
        let ids = [Self.leftIdKey, Self.rightIdKey].compactMap {
            UserDefaults.standard.string(forKey: $0).flatMap(UUID.init(uuidString:))
        }
        guard ids.count == 2 else { return }
        let peripherals = central.retrievePeripherals(withIdentifiers: ids)
        guard let l = peripherals.first(where: { $0.identifier == ids[0] }),
              let r = peripherals.first(where: { $0.identifier == ids[1] }) else { return }
        log("Reconnecting to saved glasses")
        attach(left: l, right: r)
    }

    private func consider(_ peripheral: CBPeripheral, name: String?) {
        guard let name, let arm = ArmName.parse(name) else { return }
        var entry = found[arm.channel] ?? (left: nil, right: nil)
        if arm.side == .left { entry.left = peripheral } else { entry.right = peripheral }
        found[arm.channel] = entry
        let pairs = found.compactMap { channel, e -> GlassesPair? in
            guard let l = e.left, let r = e.right else { return nil }
            return GlassesPair(channel: channel, leftName: l.name ?? "", rightName: r.name ?? "")
        }.sorted { $0.channel < $1.channel }
        onPairs?(pairs)
    }

    private func findArm(_ peripheral: CBPeripheral) -> Arm? {
        if let l = left, l.peripheral === peripheral { return l }
        if let r = right, r.peripheral === peripheral { return r }
        return nil
    }

    private func armOn(_ side: Side) -> Arm? { side == .left ? left : right }

    @discardableResult
    private func write(_ data: Data, side: Side) -> Bool {
        guard let arm = armOn(side), let characteristic = arm.write, arm.peripheral.state == .connected else { return false }
        let max = arm.peripheral.maximumWriteValueLength(for: .withoutResponse)
        if data.count > max {
            log("Packet of \(data.count) bytes exceeds the \(max)-byte limit on \(side.rawValue); it may be dropped")
        }
        arm.peripheral.writeValue(data, for: characteristic, type: .withoutResponse)
        return true
    }

    private func updateReadiness() {
        if left?.ready == true && right?.ready == true {
            state = .ready
            startHeartbeat()
        } else if left != nil {
            state = .connecting
            stopHeartbeat()
        }
    }

    private func startHeartbeat() {
        guard heartbeatTimer == nil else { return }
        // Timers do not fire while the app is suspended; this only runs while iOS
        // gives the app time (foreground, or briefly after a BLE event).
        heartbeatTimer = Timer.scheduledTimer(withTimeInterval: G1.heartbeatInterval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.heartbeat() }
        }
    }

    private func stopHeartbeat() {
        heartbeatTimer?.invalidate()
        heartbeatTimer = nil
    }

    @MainActor
    private func heartbeat() async {
        let packet = G1Packets.heartbeat(seq: heartbeatSeq)
        heartbeatSeq += 1
        // Left first, right only after the left answered (dart proto.dart sendHeartBeat).
        guard G1Event.isHeartbeatAck(await request(packet, side: .left, timeout: 1.5)) else {
            log("Heartbeat: no answer from L")
            return
        }
        if !G1Event.isHeartbeatAck(await request(packet, side: .right, timeout: 1.5)) {
            log("Heartbeat: no answer from R")
        }
    }

    private func handle(_ data: Data, from side: Side) {
        guard let event = G1Event.parse(data) else { return }
        switch event {
        case .touch(let t):
            onTouch?(t, side)
        case .micAudio(let seq, let lc3):
            onMicAudio?(seq, lc3)
        case .response(let cmd, _):
            if let p = pending.removeValue(forKey: Self.key(side, cmd)) {
                p.continuation.resume(returning: data)
            }
        }
    }

    private func failPending(side: Side) {
        for key in pending.keys where key.hasPrefix(side.rawValue) {
            pending.removeValue(forKey: key)?.continuation.resume(returning: nil)
        }
    }

    private func failAllPending() {
        let all = pending
        pending.removeAll()
        all.values.forEach { $0.continuation.resume(returning: nil) }
    }

    private static func key(_ side: Side, _ cmd: UInt8) -> String {
        side.rawValue + String(format: "%02X", cmd)
    }

    private func log(_ message: String) {
        onLog?(message)
    }
}

// MARK: - CBCentralManagerDelegate

extension G1BluetoothManager: CBCentralManagerDelegate {
    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            if left == nil && right == nil {
                state = .disconnected
                if !userDisconnected { reconnectSaved() }
            } else {
                state = .connecting
                connectArms()
            }
        case .poweredOff:
            state = .bluetoothUnavailable("Bluetooth is off")
        case .unauthorized:
            state = .bluetoothUnavailable("Bluetooth permission denied")
        case .unsupported:
            state = .bluetoothUnavailable("Bluetooth LE unsupported")
        default:
            state = .bluetoothUnavailable("Bluetooth not ready")
        }
        if central.state != .poweredOn {
            left?.ready = false
            right?.ready = false
            stopHeartbeat()
            failAllPending()
        }
    }

    /// Background relaunch: iOS hands back the peripherals we were connected or
    /// connecting to. Reconnection happens in `centralManagerDidUpdateState`.
    public func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        let restored = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral] ?? []
        let leftId = UserDefaults.standard.string(forKey: Self.leftIdKey)
        let rightId = UserDefaults.standard.string(forKey: Self.rightIdKey)
        for p in restored {
            p.delegate = self
            if p.identifier.uuidString == leftId { left = Arm(p, .left) }
            if p.identifier.uuidString == rightId { right = Arm(p, .right) }
        }
        log("Restored \(restored.count) peripheral(s)")
    }

    public func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                               advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = peripheral.name ?? advertisementData[CBAdvertisementDataLocalNameKey] as? String
        consider(peripheral, name: name)
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard let arm = findArm(peripheral) else { return }
        log("Connected \(arm.side.rawValue); discovering services")
        peripheral.discoverServices([serviceUUID])
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        log("Failed to connect: \(error?.localizedDescription ?? "unknown")")
        if !userDisconnected, findArm(peripheral) != nil {
            central.connect(peripheral, options: [CBConnectPeripheralOptionNotifyOnDisconnectionKey: true])
        }
    }

    public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        guard let arm = findArm(peripheral) else { return }
        let side = arm.side
        log("Disconnected \(side.rawValue): \(error?.localizedDescription ?? "no error")")
        arm.ready = false
        arm.write = nil
        arm.notify = nil
        failPending(side: side)
        updateReadiness()
        // The demo reconnects straight away; so do we, unless the user disconnected.
        if !userDisconnected {
            central.connect(peripheral, options: [CBConnectPeripheralOptionNotifyOnDisconnectionKey: true])
        }
    }
}

// MARK: - CBPeripheralDelegate

extension G1BluetoothManager: CBPeripheralDelegate {
    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        for service in peripheral.services ?? [] where service.uuid == serviceUUID {
            peripheral.discoverCharacteristics([writeUUID, notifyUUID], for: service)
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard let arm = findArm(peripheral) else { return }
        for c in service.characteristics ?? [] {
            if c.uuid == writeUUID { arm.write = c }
            if c.uuid == notifyUUID { arm.notify = c }
        }
        if let notify = arm.notify, arm.write != nil {
            peripheral.setNotifyValue(true, for: notify)
        }
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard let arm = findArm(peripheral), characteristic.uuid == notifyUUID else { return }
        let side = arm.side
        if let error {
            log("Subscribe failed on \(side.rawValue): \(error.localizedDescription)")
            return
        }
        guard characteristic.isNotifying else { return }
        // Demo writes 0x4D 0x01 right after subscribing. UNVERIFIED meaning.
        write(G1Packets.postConnect, side: side)
        arm.ready = true
        log("\(side.rawValue) ready")
        updateReadiness()
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let data = characteristic.value, let arm = findArm(peripheral) else { return }
        handle(data, from: arm.side)
    }
}
