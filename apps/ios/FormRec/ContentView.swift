// The one screen after pairing: Record (the system broadcast picker, with FormRec's extension preselected), how the last
// recording went, and which computer this phone is paired with.

import ReplayKit
import SwiftUI

struct ContentView: View {
    @EnvironmentObject private var model: AppModel
    @StateObject private var picker = BroadcastPicker()

    var body: some View {
        NavigationStack {
            if let pairing = model.pairing {
                recorder(pairing)
            } else {
                PairingView()
            }
        }
    }

    private func recorder(_ pairing: Pairing) -> some View {
        List {
            Section {
                Button {
                    picker.present()
                } label: {
                    Label("Record screen", systemImage: "record.circle")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(.red)
                .overlay { picker.hostView.frame(width: 0, height: 0) }
            } footer: {
                Text("Choose FormREC in the list that opens, turn the microphone on if you want your voice, and tap Start Broadcast. Stop from the red bar or Control Centre. The recording goes straight to your computer.")
            }

            if let last = model.last {
                Section("Last recording") {
                    if let error = last.error {
                        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    } else {
                        Label(last.title, systemImage: "checkmark.circle").foregroundStyle(.green)
                    }
                    Text(last.at.formatted(date: .abbreviated, time: .shortened)).font(.footnote).foregroundStyle(.secondary)
                }
            }
            if model.pendingCount > 0 {
                Section { Label("Sending \(model.pendingCount) recording\(model.pendingCount == 1 ? "" : "s") that were waiting on this phone", systemImage: "arrow.up.circle") }
            }

            Section("Paired computer") {
                LabeledContent("Address", value: "\(pairing.host):\(pairing.port)")
                LabeledContent("Certificate") { Text(pairing.fingerprint.prefix(23) + "...").font(.caption.monospaced()) }
                Button("Pair with another computer", role: .destructive) { model.pairingChanged(nil) }
            }
        }
        .navigationTitle("FormREC")
    }
}

/// Wraps RPSystemBroadcastPickerView. The picker is a UIView whose own button opens the system sheet, so a SwiftUI
/// button finds that button and taps it. https://developer.apple.com/documentation/replaykit/rpsystembroadcastpickerview
@MainActor
final class BroadcastPicker: ObservableObject {
    private let view: RPSystemBroadcastPickerView = {
        let view = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        view.preferredExtension = Bundle.main.object(forInfoDictionaryKey: "FormRecBroadcastBundleID") as? String
        view.showsMicrophoneButton = true
        return view
    }()

    var hostView: some View { PickerHost(view: view) }

    func present() {
        (view.subviews.first { $0 is UIButton } as? UIButton)?.sendActions(for: .touchUpInside)
    }
}

private struct PickerHost: UIViewRepresentable {
    let view: RPSystemBroadcastPickerView
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView { view }
    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}
}
