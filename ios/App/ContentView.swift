import G1BLE
import G1Kit
import SwiftUI

struct ContentView: View {
    @EnvironmentObject private var model: AppModel
    @State private var showSettings = false

    var body: some View {
        NavigationStack {
            List {
                glassesSection
                relaySection
                previewSection
                testSection
                sessionsSection
                alertSection
                logSection
            }
            .navigationTitle("G1 Companion")
            .toolbar {
                Button("Settings") { showSettings = true }
            }
            .sheet(isPresented: $showSettings) {
                SettingsView().environmentObject(model)
            }
        }
    }

    private var glassesSection: some View {
        Section("Glasses") {
            LabeledContent("Bluetooth", value: describe(model.glassesState))
            switch model.glassesState {
            case .disconnected, .scanning:
                Button("Scan for glasses") { model.ble.startScan() }
                ForEach(model.pairs) { pair in
                    Button("Connect \(pair.leftName) + \(pair.rightName)") { model.ble.connect(pair) }
                }
            case .connecting, .ready:
                Button("Disconnect and forget", role: .destructive) { model.ble.disconnect() }
            case .bluetoothUnavailable:
                EmptyView()
            }
        }
    }

    private var relaySection: some View {
        Section("Relay") {
            LabeledContent("Status", value: model.relayStatus)
            LabeledContent("Push", value: model.pushStatus)
            Button("Reconnect") { model.connectRelay() }
        }
    }

    private var previewSection: some View {
        Section("On the glasses (\(model.modeLabel))") {
            Text(model.glassesPreview.isEmpty ? "(blank)" : model.glassesPreview)
                .font(.system(.footnote, design: .monospaced))
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var testSection: some View {
        Section("Touchbar (test without glasses)") {
            HStack {
                Button("L tap") { model.simulateTap(.left) }
                Spacer()
                Button("R tap") { model.simulateTap(.right) }
                Spacer()
                Button("Double") { model.simulateDoubleTap() }
            }
            .buttonStyle(.bordered)
            HStack {
                Button("Long press") { model.simulateLongPress() }
                Spacer()
                Button("End recording") { model.simulateRecordingEnded() }
                Spacer()
                Button("Board") { model.showBoard() }
            }
            .buttonStyle(.bordered)
        }
    }

    private var sessionsSection: some View {
        Section("Sessions") {
            if model.sessions.isEmpty {
                Text("None").foregroundStyle(.secondary)
            }
            ForEach(model.sessions) { s in
                Button { model.select(s.sessionId) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text(s.name).bold()
                            if s.sessionId == model.selectedSessionId { Image(systemName: "checkmark") }
                            Spacer()
                            Text(s.state.rawValue).font(.caption)
                        }
                        Text(s.lastMessage ?? "").font(.caption).lineLimit(2).foregroundStyle(.secondary)
                        if !s.controllable {
                            Text("No channel: status only").font(.caption2).foregroundStyle(.orange)
                        }
                    }
                }
                .foregroundStyle(.primary)
            }
        }
    }

    private var alertSection: some View {
        Section("Last alert") {
            if let a = model.lastAlert {
                Text("\(a.title) (\(a.kind.rawValue))").bold()
                Text(a.body).font(.callout)
            } else {
                Text("None yet").foregroundStyle(.secondary)
            }
        }
    }

    private var logSection: some View {
        Section("Log") {
            ForEach(Array(model.log.prefix(30).enumerated()), id: \.offset) { _, line in
                Text(line).font(.caption2.monospaced())
            }
        }
    }

    private func describe(_ state: GlassesLinkState) -> String {
        switch state {
        case .bluetoothUnavailable(let why): return why
        case .disconnected: return "Not connected"
        case .scanning: return "Scanning..."
        case .connecting: return "Connecting..."
        case .ready: return "Ready (both arms)"
        }
    }
}
