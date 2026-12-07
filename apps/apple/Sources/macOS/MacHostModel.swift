import SwiftUI
import ForgeCore

@MainActor
final class MacHostModel: ObservableObject {
    @Published private(set) var state: MacHostState?
    @Published private(set) var busy = false
    @Published var failure: String?
    private let host: MacHost

    init(host: MacHost) { self.host = host }

    convenience init() {
        self.init(host: !ForgeEnvironment.isDemo ? .local() : MacHost(plist: URL(fileURLWithPath: "/")) { _ in .init(status: 0, text: "x = {\n\tstate = running\n\tpid = 4242\n}") })
    }

    func refresh() async {
        guard !busy else { return }
        do { state = try await host.state() } catch { failure = error.forgeMessage }
    }

    func start() async { await act { try await self.host.start() } }
    func stop() async { await act { try await self.host.stop() } }

    private func act(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        failure = nil
        do { try await work() } catch { failure = error.forgeMessage }
        // launchd answers before the process is up or gone
        try? await Task.sleep(nanoseconds: 700_000_000)
        busy = false
        await refresh()
    }
}

struct MacHostRow: View {
    @ObservedObject var host: MacHostModel
    @State private var asking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(label)
                Spacer()
                if host.busy { ProgressView().controlSize(.small).accessibilityLabel(Text("Working")) }
                switch host.state {
                case .running, .loaded: Button("Stop") { asking = true }.disabled(host.busy).accessibilityLabel(Text("Stop this Mac's host"))
                case .stopped: Button("Start") { Task { await host.start() } }.disabled(host.busy).accessibilityLabel(Text("Start this Mac's host"))
                default: EmptyView()
                }
            }
            if asking {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Forge will not reach the threads on this Mac until you start it again.").font(.callout).foregroundStyle(.secondary)
                    HStack {
                        Spacer()
                        Button("Cancel") { asking = false }
                        Button("Stop", role: .destructive) { asking = false; Task { await host.stop() } }
                    }
                }
            }
            if let failure = host.failure { Text(failure).font(.caption).foregroundStyle(.red) }
        }
        .task {
            while !Task.isCancelled {
                await host.refresh()
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
    }

    private var label: LocalizedStringKey {
        switch host.state {
        case nil: return "Checking…"
        case .running: return "Running"
        case .loaded: return "Not responding"
        case .stopped: return "Stopped"
        case .notInstalled: return "Not set up on this Mac"
        }
    }

    private var color: Color {
        switch host.state {
        case .running: return .green
        case .loaded: return .orange
        default: return .secondary
        }
    }
}
