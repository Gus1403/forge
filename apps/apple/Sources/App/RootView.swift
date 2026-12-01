import SwiftUI
import ForgeCore

struct RootView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var web: WebModel

    init(model: AppModel) {
        self.model = model
        web = model.web
    }

    var body: some View {
        Group {
            switch model.phase {
            case .unpaired: PairingView(model: model)
            case .unavailable(let text): StatusView(symbol: "key.slash", title: "Forge is locked by the system", text: text, action: "Try again") { model.reload() }
            case .paired: board
            }
        }
        .tint(Color("AccentColor"))
        .alert("Forge", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button("OK") {}
        } message: { Text(model.notice ?? "") }
        // an alert: iOS shows a confirmation dialog without its Cancel
        .alert("Pair this device?", isPresented: Binding(get: { model.pendingLink != nil && !model.covered }, set: { if !$0 { model.pendingLink = nil } }), presenting: model.pendingLink) { link in
            Button("Pair with \(link.host.name)") { Task { await model.claim(link) } }
            Button("Cancel", role: .cancel) {}
        } message: { link in
            if model.device == nil { Text("Forge at \(link.host.name) will show your threads here. Continue only if you made this code.") }
            else { Text("This device is already paired. It will switch to \(link.host.name). Continue only if you made this code.") }
        }
    }

    private var board: some View {
        BoardWebView(view: web.view, locked: model.locked)
            .ignoresSafeArea()
            .overlay {
                if let failure = web.failure {
                    StatusView(symbol: "wifi.slash", title: "No connection", text: failure, action: "Try again") { web.reload() }
                }
            }
            .modifier(LockCover(model: model))
            .sheet(item: $model.page) { request in
                if let device = model.device {
                    NavigationStack {
                        PageWebView(url: request.url, host: device.host, locked: model.locked)
                            .ignoresSafeArea(edges: .bottom)
                            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { model.page = nil } } }
                    }
                    .modifier(LockCover(model: model))
                }
            }
            .sheet(isPresented: Binding(get: { model.sending != nil }, set: { if !$0 { model.sending = nil } })) {
                if let sending = model.sending {
                    SendView(model: sending) { model.sending = nil }
                        .modifier(SendFrame())
                        .modifier(LockCover(model: model))
                        .interactiveDismissDisabled()
                }
            }
    }
}

private struct SendFrame: ViewModifier {
    func body(content: Content) -> some View {
        #if os(macOS)
        content.frame(width: 440, height: 520)
        #else
        content
        #endif
    }
}

/// Over anything that shows the board while the app is locked or behind.
struct LockCover: ViewModifier {
    @ObservedObject var model: AppModel

    func body(content: Content) -> some View {
        content
            .accessibilityHidden(model.covered)
            .overlay { if model.covered { LockView(model: model) } }
    }
}

struct LockView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        VStack(spacing: 24) {
            AnvilTile(size: 88)
            if model.locked {
                Button { Task { await model.unlock() } } label: { Label("Unlock Forge", systemImage: Unlock.symbol).padding(.horizontal, 8) }
                    .buttonStyle(.borderedProminent).controlSize(.large)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlatformColor.background)
        .ignoresSafeArea()
        #if os(macOS)
        .dropDestination(for: URL.self) { urls, _ in
            let files = urls.filter(\.isFileURL)
            model.send(files: files)
            return !files.isEmpty
        }
        #endif
    }
}

struct StatusView: View {
    let symbol: String
    let title: LocalizedStringKey
    let text: String
    let action: LocalizedStringKey
    let run: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: symbol).font(.system(size: 36)).foregroundStyle(.secondary).accessibilityHidden(true)
            Text(title).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Text(text).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button(action, action: run).buttonStyle(.borderedProminent).padding(.top, 4)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PlatformColor.background)
    }
}

/// Forge's own tile: the white anvil on its violet.
struct AnvilTile: View {
    let size: CGFloat
    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.22, style: .continuous).fill(Color("BrandTile"))
            .frame(width: size, height: size)
            .overlay { Image("Anvil").resizable().scaledToFit().foregroundStyle(.white).frame(width: size * 0.62) }
            .accessibilityElement().accessibilityLabel(Text("Forge"))
    }
}
