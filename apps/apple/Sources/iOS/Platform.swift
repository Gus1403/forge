import AVFoundation
import SwiftUI
import UserNotifications
import WebKit
import ForgeCore

typealias PlatformViewRepresentable = UIViewRepresentable
typealias PlatformView = UIView

enum PlatformColor { static let background = Color(uiColor: .systemBackground) }

@MainActor var deviceName: String { UIDevice.current.name }
let devicePlatform = DevicePlatform.ios
@MainActor var isFrontmost: Bool { UIApplication.shared.applicationState == .active }
@MainActor func endEditing() { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
@MainActor func registerForRemoteNotifications() { UIApplication.shared.registerForRemoteNotifications() }
func setBadge(_ count: Int) { UNUserNotificationCenter.current().setBadgeCount(count) }

@MainActor func openOutside(_ url: URL) {
    guard ["http", "https", "mailto", "tel", "sms"].contains(url.scheme?.lowercased() ?? "") else { return }
    UIApplication.shared.open(url)
}

final class ForgeWebView: WKWebView {
    func prepare() {
        // the page draws under the notch and the home bar itself (viewport-fit=cover)
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.bounces = false
        isOpaque = false
        backgroundColor = .systemBackground
        allowsBackForwardNavigationGestures = true
        allowsLinkPreview = false
    }
}

final class CameraLayerView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
}

@MainActor private func topController() -> UIViewController? {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    var top = scene?.keyWindow?.rootViewController
    while let next = top?.presentedViewController { top = next }
    return top
}

@MainActor func dialog(_ message: String, cancel: Bool, over view: WKWebView) async -> Bool {
    guard let top = topController() else { return false }
    return await withCheckedContinuation { done in
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        if cancel { alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in done.resume(returning: false) }) }
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { _ in done.resume(returning: true) })
        top.present(alert, animated: true)
    }
}

func downloadTarget(_ name: String) -> URL? {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("download-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder.appendingPathComponent(name)
}

@MainActor func downloaded(_ file: URL) {
    guard let top = topController() else { return }
    let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    share.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    share.popoverPresentationController?.sourceView = top.view
    top.present(share, animated: true)
}
