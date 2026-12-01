import SwiftUI
import ForgeCore

/// The settings both apps share.
struct DeviceSettings: View {
    @ObservedObject var model: AppModel
    @State private var asking = false

    var body: some View {
        Section("Security") {
            Toggle("Ask for Face ID or Touch ID to open", isOn: Binding(get: { model.lockEnabled }, set: { on in Task { await model.setLock(on) } }))
        }
        Section("This device") {
            if let device = model.device {
                LabeledContent("Forge", value: device.host.name)
                Button("Unpair this device", role: .destructive) { asking = true }
                    .confirmationDialog("Unpair this device?", isPresented: $asking, titleVisibility: .visible) {
                        Button("Unpair", role: .destructive) { Task { await model.unpair() } }
                    } message: { Text("You will need a new code to use Forge here again.") }
            } else { Text("Not paired").foregroundStyle(.secondary) }
        }
    }
}
