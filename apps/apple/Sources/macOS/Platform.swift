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

/// Files dropped on the page go to the thread on screen; anything else (text, a promised file) is the page's own.
final class ForgeWebView: WKWebView {
    var onFiles: (([URL]) -> Void)?
    private let outline = NSView()

    func prepare() {
        allowsBackForwardNavigationGestures = true
        registerForDraggedTypes([.fileURL])
    }

    private func files(_ drag: NSDraggingInfo) -> [URL] {
        guard onFiles != nil else { return [] }
        return drag.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    }

    override func draggingEntered(_ drag: NSDraggingInfo) -> NSDragOperation {
        guard !files(drag).isEmpty else { return super.draggingEntered(drag) }
        highlight(true)
        return .copy
    }

    override func draggingUpdated(_ drag: NSDraggingInfo) -> NSDragOperation {
        files(drag).isEmpty ? super.draggingUpdated(drag) : .copy
    }

    override func draggingExited(_ drag: NSDraggingInfo?) {
        highlight(false)
        super.draggingExited(drag)
    }

    override func prepareForDragOperation(_ drag: NSDraggingInfo) -> Bool {
        files(drag).isEmpty ? super.prepareForDragOperation(drag) : true
    }

    override func performDragOperation(_ drag: NSDraggingInfo) -> Bool {
        highlight(false)
        let dropped = files(drag)
        guard !dropped.isEmpty else { return super.performDragOperation(drag) }
        onFiles?(dropped)
        return true
    }

    override func concludeDragOperation(_ drag: NSDraggingInfo?) {
        highlight(false)
        if let drag, !files(drag).isEmpty { return }
        super.concludeDragOperation(drag)
    }

    private func highlight(_ on: Bool) {
        guard on else { return outline.removeFromSuperview() }
        outline.frame = bounds.insetBy(dx: 4, dy: 4)
        outline.autoresizingMask = [.width, .height]
        outline.wantsLayer = true
        outline.layer?.borderWidth = 3
        outline.layer?.cornerRadius = 10
        outline.layer?.borderColor = NSColor.controlAccentColor.cgColor
        addSubview(outline)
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
