// FormRec for iPhone and iPad: pair with the FormRec on your computer, then record the screen with the system
// broadcast picker. The recording is made by FormRecBroadcast (the Broadcast Upload Extension) and goes straight to the
// computer over the local network. Nothing goes to a cloud.

import SwiftUI

@main
struct FormRecApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(model)
                .task { await model.resumeUploads() }
                .onChange(of: scenePhase) { phase in
                    if phase == .active { Task { await model.resumeUploads() } }
                }
        }
    }
}

/// What the screens show: the pairing, and how the last upload ended.
@MainActor
final class AppModel: ObservableObject {
    @Published var pairing: Pairing? = SharedSettings.loadPairing()
    @Published var last: UploadResult? = SharedSettings.lastResult()
    @Published var pendingCount = 0

    func pairingChanged(_ pairing: Pairing?) {
        SharedSettings.save(pairing)
        self.pairing = pairing
    }

    func resumeUploads() async {
        pendingCount = await PendingUploads.resume()
        last = SharedSettings.lastResult()
    }
}
