import SwiftUI

struct MacSettings: View {
    @ObservedObject var model: AppModel
    @ObservedObject var hotKeys: HotKeyCenter
    @ObservedObject var host: MacHostModel

    var body: some View {
        Form {
            Section("Shortcut") {
                LabeledContent("Bring Forge forward") { HotKeyField(center: hotKeys) }
                if hotKeys.taken { Text("Another app uses this shortcut.").font(.callout).foregroundStyle(.red) }
            }
            Section("Mac host") { MacHostRow(host: host) }
            DeviceSettings(model: model)
        }
        .formStyle(.grouped)
        .frame(width: 460)
        .fixedSize(horizontal: false, vertical: true)
        .modifier(LockCover(model: model))
    }
}

private struct HotKeyField: View {
    @ObservedObject var center: HotKeyCenter
    @State private var monitor: Any?

    var body: some View {
        HStack {
            Button { monitor == nil ? record() : stop() } label: {
                if monitor != nil { Text("Press the keys…") }
                else if let key = center.current { Text(verbatim: key.label) }
                else { Text("Off") }
            }
            .accessibilityLabel(Text("Change the shortcut"))
            .accessibilityValue(Text(verbatim: center.current?.label ?? ""))
            if center.current != nil {
                Button { center.set(nil) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                    .buttonStyle(.plain).accessibilityLabel(Text("Turn off the shortcut"))
            }
        }
        .onDisappear(perform: stop)
    }

    private func record() {
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 53 { stop(); return nil } // Escape
            if let key = HotKey(event: event) { center.set(key); stop() }
            return nil
        }
    }

    private func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}
