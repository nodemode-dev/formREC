// Pairing in two steps, so the code is never sent to a computer the person has not recognised: first connect and show the
// certificate's fingerprint (compare it with FormRec's Settings, Phone, on the computer), then send the code.

import SwiftUI

struct PairingView: View {
    @EnvironmentObject private var model: AppModel
    @State private var link = ""
    @State private var code = ""
    @State private var deviceName = UIDevice.current.name
    @State private var scanning = false
    @State private var step: Step = .enter
    @State private var message = ""
    @State private var busy = false

    private enum Step: Equatable { case enter, confirm(PairingLink, String) }

    var body: some View {
        Form {
            switch step {
            case .enter: enter
            case .confirm(let target, let fingerprint): confirm(target, fingerprint)
            }
            if !message.isEmpty { Section { Text(message).foregroundStyle(.orange) } }
        }
        .navigationTitle("Pair with FormRec")
        .sheet(isPresented: $scanning) {
            QRScannerView { value in
                link = value
                scanning = false
            }
        }
    }

    @ViewBuilder private var enter: some View {
        Section {
            Text("On your computer open FormRec, Home, Record from your phone, and turn it on. Scan the QR code, or paste the link.")
        }
        Section("Link and code") {
            TextField("https://192.168.1.20:8771/phone/#pair=123456", text: $link)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
            TextField("Six-digit code (if the link has none)", text: $code).keyboardType(.numberPad)
            TextField("Name for this phone", text: $deviceName)
            Button { scanning = true } label: { Label("Scan the QR code", systemImage: "qrcode.viewfinder") }
        }
        Section {
            Button {
                Task { await observe() }
            } label: {
                if busy { ProgressView() } else { Text("Continue").frame(maxWidth: .infinity) }
            }
            .disabled(busy || PairingLink.parse(link, code: code) == nil)
        }
    }

    @ViewBuilder private func confirm(_ target: PairingLink, _ fingerprint: String) -> some View {
        Section("Is this your computer?") {
            Text("\(target.host):\(target.port)").font(.headline)
            Text("Its certificate's fingerprint is below. It must match the one FormRec shows on your computer (Settings, Phone, or the Studio's guest panel, which shows the start of it).")
                .font(.footnote)
            Text(fingerprint).font(.caption.monospaced()).textSelection(.enabled)
        }
        Section {
            Button {
                Task { await pair(target, fingerprint) }
            } label: {
                if busy { ProgressView() } else { Text("They match: pair").frame(maxWidth: .infinity) }
            }
            .disabled(busy)
            Button("Cancel", role: .cancel) { step = .enter; message = "" }
        }
    }

    private func observe() async {
        guard let target = PairingLink.parse(link, code: code) else { return }
        busy = true
        defer { busy = false }
        message = ""
        var parts = URLComponents()
        parts.scheme = "https"; parts.host = target.host; parts.port = target.port
        do {
            let fingerprint = try await FormRecClient(base: parts.url!, pinned: nil).observeFingerprint()
            step = .confirm(target, fingerprint)
        } catch {
            message = error.localizedDescription
        }
    }

    private func pair(_ target: PairingLink, _ fingerprint: String) async {
        busy = true
        defer { busy = false }
        var parts = URLComponents()
        parts.scheme = "https"; parts.host = target.host; parts.port = target.port
        // From here on only the confirmed certificate is trusted.
        let client = FormRecClient(base: parts.url!, pinned: fingerprint)
        do {
            let name = deviceName.trimmingCharacters(in: .whitespaces).isEmpty ? "iPhone" : deviceName
            let result = try await client.pair(code: target.code, name: name)
            model.pairingChanged(Pairing(host: target.host, port: target.port, fingerprint: fingerprint, cookie: result.cookie, deviceName: result.deviceName))
        } catch {
            message = error.localizedDescription
            step = .enter
        }
    }
}
