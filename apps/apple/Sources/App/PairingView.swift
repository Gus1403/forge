import SwiftUI
import ForgeCore

struct PairingView: View {
    @ObservedObject var model: AppModel
    @State private var link = ""
    @State private var scanning: Bool

    init(model: AppModel, scanning: Bool = false) {
        self.model = model
        _scanning = State(initialValue: scanning)
    }

    var body: some View {
        GeometryReader { space in
            ScrollView {
                VStack(spacing: 22) {
                    AnvilTile(size: 84)
                    VStack(spacing: 8) {
                        Text("Pair this device").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                        Text("In Forge on your computer, open Settings, then Devices, and make a pairing code.")
                            .foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    if scanning {
                        QRScanner { text in
                            scanning = false
                            model.propose(text)
                        }
                        .frame(maxWidth: 320).frame(height: 280)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .accessibilityLabel(Text("Camera, looking for the pairing code"))
                        Button("Stop scanning") { scanning = false }
                    } else {
                        Button { scanning = true } label: { Label("Scan the QR code", systemImage: "qrcode.viewfinder").frame(maxWidth: 260) }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Paste link").font(.callout).foregroundStyle(.secondary)
                        HStack {
                            TextField("forge://pair?…", text: $link)
                                .textFieldStyle(.roundedBorder).autocorrectionDisabled()
                                .modifier(LinkKeyboard())
                                .onSubmit(pair)
                                .accessibilityLabel(Text("Paste link"))
                            Button("Pair", action: pair).disabled(link.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }
                    .frame(maxWidth: 360)
                }
                .padding(32)
                .frame(maxWidth: .infinity, minHeight: space.size.height)
            }
        }
        .background(PlatformColor.background)
    }

    private func pair() { model.propose(link) }
}

private struct LinkKeyboard: ViewModifier {
    func body(content: Content) -> some View {
        #if os(iOS)
        content.keyboardType(.URL).textInputAutocapitalization(.never).submitLabel(.go)
        #else
        content
        #endif
    }
}
