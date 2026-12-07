import AVFoundation
import SwiftUI
import ForgeCore

/// The camera until it reads one QR code.
struct QRScanner: View {
    let found: (String) -> Void
    @State private var refused = false

    var body: some View {
        Group {
            if refused {
                VStack(spacing: 10) {
                    Image(systemName: "video.slash").font(.title).accessibilityHidden(true)
                    Text("Forge has no access to the camera. Allow it in Settings, or paste the link.").multilineTextAlignment(.center)
                }
                .foregroundStyle(.secondary).padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity).background(.quaternary.opacity(0.5))
            } else { CameraView(found: found) { refused = true } }
        }
        .task { if await !AVCaptureDevice.requestAccess(for: .video) { refused = true } }
    }
}

private struct CameraView: PlatformViewRepresentable {
    let found: (String) -> Void
    let failed: () -> Void

    func makeCoordinator() -> Camera { Camera(found: found) }

    private func make(_ context: Context) -> CameraLayerView {
        let view = CameraLayerView()
        view.preview.session = context.coordinator.session
        view.preview.videoGravity = .resizeAspectFill
        if !context.coordinator.start() { DispatchQueue.main.async(execute: failed) }
        return view
    }

    #if os(iOS)
    func makeUIView(context: Context) -> CameraLayerView { make(context) }
    func updateUIView(_ view: CameraLayerView, context: Context) {}
    static func dismantleUIView(_ view: CameraLayerView, coordinator: Camera) { coordinator.stop() }
    #else
    func makeNSView(context: Context) -> CameraLayerView { make(context) }
    func updateNSView(_ view: CameraLayerView, context: Context) {}
    static func dismantleNSView(_ view: CameraLayerView, coordinator: Camera) { coordinator.stop() }
    #endif
}

final class Camera: NSObject, AVCaptureMetadataOutputObjectsDelegate {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: ForgeIdentity.base + ".camera")
    private let found: (String) -> Void
    private var done = false

    init(found: @escaping (String) -> Void) { self.found = found }

    func start() -> Bool {
        guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return false }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return false }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return false }
        output.metadataObjectTypes = [.qr]
        let session = session
        queue.async { session.startRunning() }
        return true
    }

    func stop() {
        let session = session
        queue.async { session.stopRunning() }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !done, let text = objects.lazy.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
        done = true
        stop()
        found(text)
    }
}
