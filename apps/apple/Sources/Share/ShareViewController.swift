import SwiftUI
import UIKit
import UniformTypeIdentifiers
import ForgeCore

/// The Share sheet's entry: files, images, links and text from any app, to a thread of the board.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("share-\(UUID().uuidString)")

    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
    }

    /// Not before it is on screen: Face ID refuses at once, and the share sheet just stayed there.
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { await start() }
    }

    private func start() async {
        do {
            guard let device = try ForgeEnvironment.store.load() else {
                return show(ShareNotice(text: String(localized: "Pair this iPhone in the Forge app first."), close: cancel))
            }
            if Preferences.lockEnabled, await Unlock.ask(String(localized: "Open Forge")) == .refused { return cancel() }
            let model = SendModel(device: device)
            show(SendView(model: model) { [weak self] in
                if model.phase == .sent { self?.finish() } else { self?.cancel() }
            })
            let taken = await collect()
            model.add(files: taken.files, text: taken.text.joined(separator: "\n"))
        } catch {
            show(ShareNotice(text: error.forgeMessage, close: cancel))
        }
    }

    private func show(_ content: some View) {
        children.forEach { $0.view.removeFromSuperview(); $0.removeFromParent() }
        let host = UIHostingController(rootView: content.tint(Color("AccentColor")))
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }

    private func finish() {
        try? FileManager.default.removeItem(at: folder)
        extensionContext?.completeRequest(returningItems: nil)
    }

    private func cancel() {
        try? FileManager.default.removeItem(at: folder)
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }

    private func collect() async -> (files: [URL], text: [String]) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        var files: [URL] = []
        var text: [String] = []
        for provider in items.flatMap({ $0.attachments ?? [] }) {
            let isFile = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
            if !isFile, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                if let url = await load(provider, .url) as? URL { text.append(url.absoluteString) }
            } else if !isFile, provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                if let value = await load(provider, .plainText) as? String { text.append(value) }
            } else if let file = await copy(provider) { files.append(file) }
        }
        return (files, text)
    }

    private func load(_ provider: NSItemProvider, _ type: UTType) async -> NSSecureCoding? {
        await withCheckedContinuation { done in
            provider.loadItem(forTypeIdentifier: type.identifier) { value, _ in done.resume(returning: value) }
        }
    }

    /// The provider's file only lives during its callback, so it is copied there.
    private func copy(_ provider: NSItemProvider) async -> URL? {
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        guard let type = types.first(where: { $0.conforms(to: .data) && !$0.conforms(to: .url) }) else { return nil }
        // each in its own folder: two photos may share a name
        let into = folder.appendingPathComponent(UUID().uuidString)
        return await withCheckedContinuation { done in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { source, _ in
                guard let source else { return done.resume(returning: nil) }
                let target = into.appendingPathComponent(source.lastPathComponent)
                do {
                    try FileManager.default.createDirectory(at: into, withIntermediateDirectories: true)
                    try FileManager.default.copyItem(at: source, to: target)
                    done.resume(returning: target)
                } catch { done.resume(returning: nil) }
            }
        }
    }
}

private struct ShareNotice: View {
    let text: String
    let close: () -> Void
    var body: some View {
        VStack(spacing: 16) {
            Image("Anvil").resizable().scaledToFit().frame(width: 64).foregroundStyle(.tint).accessibilityHidden(true)
            Text(text).multilineTextAlignment(.center)
            Button("Close", action: close).buttonStyle(.borderedProminent)
        }
        .padding(32)
    }
}
