import SwiftUI
import ForgeCore

struct MenuBarLabel: View {
    @ObservedObject var model: AppModel
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        HStack(spacing: 3) {
            Image("AnvilMenu")
            if model.needsCount > 0 { Text(verbatim: String(model.needsCount)) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("Forge, \(model.needsCount) need you"))
        .onAppear {
            model.showWindow = {
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
            }
            model.openPageWindow = { openWindow(value: $0) }
        }
        .onChange(of: model.settingsShown) { _, shown in
            guard shown else { return }
            model.settingsShown = false
            openSettings()
        }
    }
}

struct MenuBarPanel: View {
    @ObservedObject var model: AppModel
    @ObservedObject var host: MacHostModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            title("Needs you")
            needs
            Divider().padding(.vertical, 8)
            title("Mac host")
            MacHostRow(host: host).padding(.horizontal, 14).padding(.vertical, 4)
            Divider().padding(.vertical, 8)
            HStack {
                Button("Open Forge") { dismiss(); model.showWindow() }
                Spacer()
                Button { dismiss(); NSApp.activate(ignoringOtherApps: true); openSettings() } label: { Image(systemName: "gearshape") }
                    .accessibilityLabel(Text("Settings")).help(Text("Settings"))
                Button { NSApp.terminate(nil) } label: { Image(systemName: "power") }
                    .accessibilityLabel(Text("Quit Forge")).help(Text("Quit Forge"))
            }
            .padding(.horizontal, 14)
        }
        .padding(.vertical, 12)
        .frame(width: 320)
        .tint(Color("AccentColor"))
        .onAppear { model.refresh() }
    }

    private func title(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            .padding(.horizontal, 14).padding(.bottom, 4).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private var needs: some View {
        if model.device == nil {
            line("Not paired")
        } else if model.covered {
            line("Unlock Forge to see them")
        } else if model.needs.isEmpty {
            line("Nothing needs you")
        } else {
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(model.needs) { need in NeedRow(need: need) { dismiss(); model.open(need) } }
                }
            }
            .frame(maxHeight: 320).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func line(_ text: LocalizedStringKey) -> some View {
        Text(text).foregroundStyle(.secondary).padding(.horizontal, 14).padding(.vertical, 4)
    }
}

private struct NeedRow: View {
    let need: NeedsYou
    let open: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 1) {
                Text(need.title).fontWeight(.medium).lineLimit(1)
                if !need.line.isEmpty { Text(need.line).font(.callout).foregroundStyle(.secondary).lineLimit(2) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(hover ? AnyShapeStyle(.quaternary) : AnyShapeStyle(.clear), in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).padding(.horizontal, 6)
        .onHover { hover = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityHint(Text("Opens the thread"))
    }
}
