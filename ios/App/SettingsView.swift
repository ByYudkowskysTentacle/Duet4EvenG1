import G1Kit
import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var token = ""
    @State private var speechAllowed: Bool?

    var body: some View {
        NavigationStack {
            Form {
                Section("Relay") {
                    TextField("https://relay.example.com", text: $model.relayURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField(model.hasToken ? "Device token (saved)" : "Device token", text: $token)
                    Button("Save and connect") {
                        if !token.isEmpty { model.saveToken(token) }
                        token = ""
                        model.connectRelay()
                    }
                }

                Section {
                    Toggle("Push notifications", isOn: $model.pushEnabled)
                        .onChange(of: model.pushEnabled) { _, _ in model.registerForPushIfEnabled() }
                } header: {
                    Text("Push")
                } footer: {
                    Text("Needs the paid Apple Developer Program and the Push Notifications capability. Leave off with a free Apple ID.")
                }

                Section {
                    Picker("Screen mode", selection: $model.screenStatus) {
                        Text("Text show (0x70)").tag(ScreenStatus.textShow)
                        Text("Even AI manual (0x50)").tag(ScreenStatus.evenAIManual)
                    }
                    TextField("Never allow (comma-separated tool names)", text: $model.neverAllowTools)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Glasses")
                } footer: {
                    Text("Which screen mode delivers touchbar taps to this app is unverified; try both.")
                }

                Section("Speech") {
                    TextField("Locale, e.g. en-US", text: $model.speechLocale)
                        .textInputAutocapitalization(.never)
                    Button("Request speech and microphone permission") {
                        Task { speechAllowed = await SpeechTranscriber.requestAuthorization() }
                    }
                    if let speechAllowed {
                        Text(speechAllowed ? "Granted" : "Not granted (check Settings)")
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar { Button("Done") { dismiss() } }
        }
    }
}
