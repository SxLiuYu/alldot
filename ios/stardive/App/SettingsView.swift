import Foundation
import SwiftUI

struct SettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var session: SessionController
    @State private var showingCountdownWarning = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(KeyProvider.allCases, id: \.self) { provider in
                        ProviderRow(provider: provider)
                    }
                } header: {
                    Text("API Keys")
                } footer: {
                    Label("Keys are stored in this iPhone’s Keychain.", systemImage: "lock.fill")
                }

                Section("Models") {
                    ModelPickers()
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                }

                Section {
                    Toggle("Skip action countdowns", isOn: Binding(
                        get: { session.skipActionCountdowns },
                        set: { skip in
                            if skip { showingCountdownWarning = true }
                            else { session.skipActionCountdowns = false }
                        }
                    ))
                    .accessibilityIdentifier("skip-action-countdowns")
                    .alert("Skip action countdowns?", isPresented: $showingCountdownWarning) {
                        Button("Cancel", role: .cancel) {}
                        Button("Skip Countdowns", role: .destructive) {
                            session.skipActionCountdowns = true
                        }
                    } message: {
                        Text("Stardive can send messages, post, make payments, or delete items immediately, even if it misunderstands you. You won’t have time to cancel. This stays on until you turn it off.")
                    }
                } header: {
                    Text("Safety")
                } footer: {
                    Text(session.skipActionCountdowns
                         ? String(localized: "Actions run without a countdown. Turn this off to restore the time to cancel.")
                         : String(localized: "By default, Stardive gives you three seconds to cancel actions it identifies as risky."))
                }

                Section("Diagnostics") {
                    NavigationLink("Recent taps") { RecentTapsView() }
                        .accessibilityIdentifier("recent-taps")
                }
                CharlieSection()
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark") { dismiss() }
                        .accessibilityIdentifier("settings-done")
                }
            }
        }
    }
}

private struct CharlieSection: View {
    @EnvironmentObject private var session: SessionController
    @State private var baseURL = CharlieSettings.baseURL
    @State private var tokenDraft = ""
    @State private var configured = CharlieSettings.isConfigured
    @State private var testing = false
    @State private var testPassed = false
    @State private var testMessage: String?
    @State private var storageError: String?

    private var draftToken: String? {
        (try? CharlieSettings.parseTokenInput(tokenDraft))
    }

    var body: some View {
        Section {
            TextField("Base URL", text: $baseURL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("charlie-base-url")
                .onChange(of: baseURL) { resetFeedback() }
            HStack {
                Image(systemName: "key.fill").foregroundStyle(.secondary)
                SecureField("Bridge token or invite link", text: $tokenDraft)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .privacySensitive()
                    .accessibilityIdentifier("charlie-token")
                    .onChange(of: tokenDraft) { resetFeedback() }
            }
            Button("Save", action: save)
                .accessibilityIdentifier("charlie-save")
            if configured {
                Label("Saved in Keychain", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                    .font(.subheadline)
            } else {
                Text("Not configured. Requests stay on the phone.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Button {
                resetFeedback()
                testing = true
            } label: {
                HStack {
                    Label("Test Connection", systemImage: "network")
                    Spacer()
                    if testing { ProgressView() }
                }
            }
            .disabled(testing)
            .accessibilityIdentifier("charlie-test")
            if let testMessage {
                Label(testMessage, systemImage: testPassed ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(testPassed ? Color.green : Color.orange)
                    .font(.subheadline)
            }
        } header: {
            Text("Charlie")
        } footer: {
            Text("Say “问言出 …”, “让言出 …”, “跟言出说 …”, “言出 …” or “Charlie …” to ask the Charlie brain; answers are read aloud. The token is kept in this iPhone’s Keychain. Once saved, it is also the default action brain (POST /bridge/v2/ios/action), so no OpenRouter key is needed. Without a token every request stays on the phone.")
        }
        .disabled(testing)
        .task(id: testing) {
            guard testing else { return }
            guard let base = CharlieSettings.normalizedBaseURL(baseURL) else {
                testPassed = false
                testMessage = String(localized: "Enter a valid http(s) base URL.")
                testing = false
                return
            }
            guard let token = draftToken ?? CharlieSettings.token else {
                testPassed = false
                testMessage = String(localized: "Add a bridge token first.")
                testing = false
                return
            }
            let client = CharlieClient(baseURL: base, token: token, endpointID: CharlieSettings.endpointID)
            let ok = await client.health()
            guard !Task.isCancelled else { return }
            testPassed = ok
            testMessage = ok ? String(localized: "Bridge is online") : String(localized: "Bridge did not answer /health")
            testing = false
        }
        .alert("Charlie", isPresented: Binding(get: { storageError != nil }, set: { if !$0 { storageError = nil } })) {
            Button("OK") {}
        } message: {
            Text(storageError ?? "")
        }
    }

    private func save() {
        guard session.canConfigure else { return }
        guard let base = CharlieSettings.normalizedBaseURL(baseURL) else {
            storageError = String(localized: "Enter a valid http(s) base URL.")
            return
        }
        if !tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, draftToken == nil {
            storageError = CharlieSettings.TokenInputError.linkMissingToken.description
            return
        }
        guard let token = draftToken ?? CharlieSettings.token else {
            storageError = CharlieSettings.TokenInputError.emptyInput.description
            return
        }
        guard SecretStore.set(token, for: .charlieToken) else {
            storageError = String(localized: "Couldn’t save the token. Try again.")
            return
        }
        CharlieSettings.baseURL = base
        baseURL = base
        tokenDraft = ""
        configured = true
        resetFeedback()
        session.settingsDidChange()
    }

    private func resetFeedback() {
        testMessage = nil
        storageError = nil
    }
}

private struct RecentTapsView: View {
    @EnvironmentObject private var session: SessionController
    @State private var taps: [String] = []

    var body: some View {
        List {
            if taps.isEmpty {
                Text("No recent taps").foregroundStyle(.secondary)
            } else {
                Section {
                    ForEach(taps.indices, id: \.self) { index in
                        Text(taps[index]).monospacedDigit()
                    }
                } footer: {
                    Text("Newest first. Each attempted tap shows the target, screen coordinates and age of the screen used to choose it. Up to 20 entries stay in memory until the app quits.")
                }
                Button("Clear tap history", role: .destructive) {
                    session.clearTaps()
                    taps = []
                }
            }
        }
        .navigationTitle("Recent taps")
        .onAppear { taps = session.recentTaps }
    }
}

private struct ProviderRow: View {
    let provider: KeyProvider
    @State private var saved = false

    var body: some View {
        NavigationLink {
            KeyEditor(provider: provider, saved: $saved)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: provider == .openRouter ? "arrow.triangle.branch" : "waveform")
                    .font(.body.weight(.medium))
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(provider == .openRouter ? Color.blue : Color.indigo, in: .rect(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 3) {
                    Text(provider.rawValue)
                    Text(provider == .openRouter ? String(localized: "Actions and voice input") : String(localized: "Optional live transcription"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if saved {
                    Label("Saved", systemImage: "checkmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.green)
                } else {
                    Text("Add").foregroundStyle(.tint)
                }
            }
            .padding(.vertical, 5)
        }
        .accessibilityIdentifier("provider-\(provider.account.rawValue)")
        .onAppear { saved = SecretStore.get(provider.account) != nil }
    }
}

private struct KeyEditor: View {
    let provider: KeyProvider
    @Binding var saved: Bool
    @EnvironmentObject private var session: SessionController
    @State private var draft = ""
    @State private var replacing = false
    @State private var confirmingRemoval = false
    @State private var testing = false
    @State private var result: KeyProvider.Check?
    @State private var storageError: String?

    private var editing: Bool { !saved || replacing }
    private var input: String? { KeyProvider.cleaned(draft) }

    var body: some View {
        Form {
            Section {
                if editing {
                    HStack {
                        Image(systemName: "key.fill").foregroundStyle(.secondary)
                        SecureField(replacing ? String(localized: "New API key") : String(localized: "Paste API key"), text: $draft)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .privacySensitive()
                            .accessibilityIdentifier("key-input")
                            .onChange(of: draft) { resetFeedback() }
                    }
                    if !draft.isEmpty && input == nil {
                        Text("Enter a single key without spaces.").foregroundStyle(.red)
                    }
                    Button(replacing ? String(localized: "Save Replacement") : String(localized: "Save Key"), action: save)
                        .disabled(input == nil || result == .rejected)
                        .accessibilityIdentifier("save-key")
                    if replacing {
                        Button("Cancel Replacement", role: .cancel) { finishEditing() }
                    }
                } else {
                    Label("Saved in Keychain", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                    Button("Replace Key") {
                        resetFeedback()
                        replacing = true
                    }
                }
            } header: {
                Text("API Key")
            } footer: {
                if replacing {
                    Text("The saved key stays in use until you save its replacement.")
                } else {
                    Text(provider == .openRouter
                         ? String(localized: "OpenRouter powers actions and can also transcribe your voice.")
                         : String(localized: "Soniox transcribes as you speak. Without a key, Automatic uses Apple Speech."))
                }
            }

            Section {
                Button {
                    resetFeedback()
                    testing = true
                } label: {
                    HStack {
                        Label("Test Connection", systemImage: "network")
                        Spacer()
                        if testing { ProgressView() }
                    }
                }
                .disabled(editing && input == nil)
                .accessibilityIdentifier("test-key")
                if let result {
                    Label(result.message, systemImage: result == .accepted ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundStyle(result == .accepted ? Color.green : Color.orange)
                        .font(.subheadline)
                }
            } footer: {
                Text("Checks the key with \(provider.rawValue) without sending audio or screenshots.")
            }

            Section {
                Link(destination: provider.dashboard) {
                    Label("Get API key from \(provider.rawValue)", systemImage: "arrow.up.right.square")
                }
                if !editing {
                    Button("Remove Key", role: .destructive) { confirmingRemoval = true }
                        .accessibilityIdentifier("remove-key")
                }
            }
        }
        .disabled(testing)
        .navigationTitle(provider.rawValue)
        .task(id: testing) {
            guard testing else { return }
            guard let key = editing ? input : SecretStore.get(provider.account) else {
                storageError = String(localized: "Couldn’t read the key. Reopen Settings and try again.")
                testing = false
                return
            }
            let check = await provider.check(key: key)
            guard !Task.isCancelled else { return }
            result = check
            testing = false
        }
        .alert("Remove \(provider.rawValue) key?", isPresented: $confirmingRemoval) {
            Button("Remove", role: .destructive) {
                guard session.canConfigure else { return }
                guard SecretStore.remove(provider.account) else {
                    storageError = String(localized: "Couldn’t remove the key. Try again.")
                    return
                }
                saved = false
                finishEditing()
                session.settingsDidChange()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This deletes the key from this iPhone. It won’t revoke it at \(provider.rawValue).")
        }
        .alert("Keychain", isPresented: Binding(get: { storageError != nil }, set: { if !$0 { storageError = nil } })) {
            Button("OK") {}
        } message: {
            Text(storageError ?? "")
        }
    }

    private func save() {
        guard session.canConfigure, let input else { return }
        guard SecretStore.set(input, for: provider.account) else {
            storageError = String(localized: "Couldn’t save the key. Try again.")
            return
        }
        saved = true
        finishEditing()
        session.settingsDidChange()
    }

    private func finishEditing() {
        draft = ""
        replacing = false
        resetFeedback()
    }

    private func resetFeedback() {
        result = nil
        storageError = nil
    }
}
