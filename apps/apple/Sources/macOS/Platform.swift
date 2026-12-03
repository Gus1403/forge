import AVFoundation
import SwiftUI
import UniformTypeIdentifiers
import WebKit
import ForgeCore

typealias PlatformViewRepresentable = NSViewRepresentable
typealias PlatformView = NSView

enum PlatformColor { static let background = Color(nsColor: .windowBackgroundColor) }

@MainActor var deviceName: String { Host.current().localizedName ?? "Mac" }
let devicePlatform = DevicePlatform.macos
@MainActor var isFrontmost: Bool { NSApp.isActive }
@MainActor func endEditing() { NSApp.windows.forEach { $0.makeFirstResponder(nil) } }
@MainActor func registerForRemoteNotifications() { NSApp.registerForRemoteNotifications() }
@MainActor func setBadge(_ count: Int) { NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil }

@MainActor func openOutside(_ url: URL) {
    guard ["http", "https", "mailto", "tel", "sms"].contains(url.scheme?.lowercased() ?? "") else { return }
    NSWorkspace.shared.open(url)
}

/// The board's own page. Files dropped or pasted on it are the page's: its composer attaches them to the open thread with
/// their thumbnails, as in the browser. Only the Dock icon opens the native send sheet.
final class ForgeWebView: WKWebView {
    func prepare() {
        allowsBackForwardNavigationGestures = true
    }
}

final class CameraLayerView: NSView {
    let preview = AVCaptureVideoPreviewLayer()
    override init(frame: NSRect) {
        super.init(frame: frame)
        layer = preview
        wantsLayer = true
    }
    required init?(coder: NSCoder) { nil }
}

@MainActor func dialog(_ message: String, cancel: Bool, over view: WKWebView) async -> Bool {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: String(localized: "OK"))
    if cancel { alert.addButton(withTitle: String(localized: "Cancel")) }
    guard let window = view.window else { return alert.runModal() == .alertFirstButtonReturn }
    return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
}

@MainActor func pickFiles(_ parameters: WKOpenPanelParameters) async -> [URL]? {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.canChooseFiles = true
    return await panel.begin() == .OK ? panel.urls : nil
}

/// A free name in Downloads: never over a file that is there.
func downloadTarget(_ name: String) -> URL? {
    guard let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first else { return nil }
    let first = folder.appendingPathComponent(name)
    let stem = first.deletingPathExtension().lastPathComponent, kind = first.pathExtension
    var target = first
    var n = 2
    while FileManager.default.fileExists(atPath: target.path) {
        target = folder.appendingPathComponent("\(stem) \(n)" + (kind.isEmpty ? "" : ".\(kind)"))
        n += 1
    }
    return target
}

@MainActor func downloaded(_ file: URL) { NSWorkspace.shared.activateFileViewerSelecting([file]) }
