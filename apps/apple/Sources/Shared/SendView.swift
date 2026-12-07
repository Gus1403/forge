import SwiftUI
import ForgeCore
#if os(macOS)
import QuickLookThumbnailing
#endif

/// Files and text on their way to one thread: from the Share Extension, a drop on the window or the Dock icon.
@MainActor
final class SendModel: ObservableObject {
    enum Phase: Equatable { case loading, ready, sending(Double), failed(String), sent }

    @Published var phase: Phase = .loading
    @Published var threads: [ForgeThread] = []
    @Published var selected: String?
    @Published var search = ""
    /// Editing the message or the files makes it a new message, with a new key.
    @Published var message: String { didSet { if message != oldValue { key = UUID().uuidString } } }
    @Published private(set) var files: [URL] { didSet { if files != oldValue { key = UUID().uuidString } } }
    /// The same message keeps one key through every try, automatic or "Try again": the board delivers it once.
    private(set) var key = UUID().uuidString

    private let client: ThreadClient
    /// The thread on screen when the files arrived: first in the list, and chosen.
    private let current: String?
    private let onUnpaired: () -> Void
    private var work: Task<Void, Never>?

    init(device: DeviceCredentials, files: [URL] = [], message: String = "", thread: String? = nil, onUnpaired: @escaping () -> Void = {}) {
        client = ThreadClient(device: device)
        self.files = files
        self.message = message
        selected = thread
        current = thread
        self.onUnpaired = onUnpaired
    }

    var shown: [ForgeThread] {
        let recent = Preferences.recentThreads
        let rank = Dictionary(recent.enumerated().map { ($1, $0) }, uniquingKeysWith: min)
        let ordered = threads.enumerated().sorted { a, b in
            if (a.element.id == current) != (b.element.id == current) { return a.element.id == current }
            let x = rank[a.element.id] ?? Int.max, y = rank[b.element.id] ?? Int.max
            return x == y ? a.offset < b.offset : x < y
        }.map(\.element)
        let words = search.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil).split(separator: " ")
        guard !words.isEmpty else { return ordered }
        return ordered.filter { thread in
            let hay = "\(thread.name) \(thread.board) \(thread.work)".folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil)
            return words.allSatisfy { hay.contains($0) }
        }
    }

    var target: ForgeThread? { threads.first { $0.id == selected } }
    var busy: Bool { if case .sending = phase { return true } else { return false } }
    var canSend: Bool {
        let empty = files.isEmpty && message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return target != nil && !empty && !busy && phase != .sent
    }

    func add(files more: [URL], text: String? = nil) {
        files += more
        if let text, !text.isEmpty { message = message.isEmpty ? text : message + "\n" + text }
    }

    func remove(_ file: URL) { files.removeAll { $0 == file } }

    func load() async {
        do {
            threads = try await client.board().threads
            if target == nil { selected = nil }
            phase = .ready
        } catch { fail(error) }
    }

    func send() {
        guard let thread = target, canSend else { return }
        guard files.count <= 20 else { phase = .failed(String(localized: "Up to 20 files at once.")); return }
        phase = .sending(0)
        work = Task {
            do {
                try await client.send(text: message, files: files, to: thread, key: key, progress: { done in
                    Task { @MainActor in if self.busy { self.phase = .sending(done) } }
                }, retrying: {
                    Task { @MainActor in if self.busy { self.phase = .sending(0) } }
                })
                Preferences.touch(thread: thread.id)
                key = UUID().uuidString
                phase = .sent
            } catch is CancellationError { phase = .ready } catch { fail(error) }
        }
    }

    func cancel() { work?.cancel() }

    private func fail(_ error: Error) {
        phase = .failed(error.forgeMessage)
        if error as? ForgeError == .unpaired { onUnpaired() }
    }
}

struct SendView: View {
    @ObservedObject var model: SendModel
    let close: () -> Void
    @FocusState private var writing: Bool

    var body: some View {
        #if os(macOS)
        // A Mac sheet: title, attachments with their thumbnails, the message, the threads, and Cancel / Send at the
        // bottom right. Return sends, Esc cancels.
        VStack(alignment: .leading, spacing: 0) {
            Text("Send to Forge").font(.headline).accessibilityAddTraits(.isHeader).padding([.horizontal, .top], 18).padding(.bottom, 10)
            if !model.files.isEmpty { files }
            TextField("Message (optional)", text: $model.message)
                .textFieldStyle(.roundedBorder).padding(.horizontal, 18).padding(.vertical, 8)
                .focused($writing)
                .onSubmit { model.send() }
                .accessibilityLabel(Text("Message"))
            threads.background(.background).clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(.separator))
                .padding(.horizontal, 18).padding(.vertical, 8)
            status
            HStack {
                Spacer()
                Button("Cancel") { model.cancel(); close() }.keyboardShortcut(.cancelAction)
                Button("Send") { model.send() }.disabled(!model.canSend).keyboardShortcut(.defaultAction)
            }
            .controlSize(.large).padding(18)
        }
        .frame(minWidth: 480, idealWidth: 520, minHeight: 460, idealHeight: 560)
        .disabled(model.phase == .sent)
        .task { await model.load(); writing = true }
        .onChange(of: model.phase) { _, phase in if phase == .sent { close() } }
        #else
        VStack(spacing: 0) {
            header
            Divider()
            if !model.files.isEmpty { files; Divider() }
            TextField("Message (optional)", text: $model.message, axis: .vertical)
                .textFieldStyle(.plain).lineLimit(1...5).padding(14)
                .focused($writing)
                .accessibilityLabel(Text("Message"))
            Divider()
            threads
            status
        }
        .disabled(model.phase == .sent)
        .task { await model.load() }
        .onChange(of: model.phase) { _, phase in if phase == .sent { close() } }
        #endif
    }

    private var header: some View {
        HStack {
            Button("Cancel") { model.cancel(); close() }.keyboardShortcut(.cancelAction)
            Spacer()
            Text("Send to Forge").font(.headline).accessibilityAddTraits(.isHeader)
            Spacer()
            Button("Send") { model.send() }.disabled(!model.canSend).keyboardShortcut(.defaultAction)
        }
        .padding(14)
    }

    private var files: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.files, id: \.self) { file in
                    HStack(spacing: 6) {
                        #if os(macOS)
                        FileThumbnail(file: file).accessibilityHidden(true)
                        #else
                        Image(systemName: "doc").accessibilityHidden(true)
                        #endif
                        Text(file.lastPathComponent).lineLimit(1).truncationMode(.middle).frame(maxWidth: 180)
                        Button { model.remove(file) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                            .buttonStyle(.plain).disabled(model.busy)
                            .accessibilityLabel(Text("Remove \(file.lastPathComponent)"))
                    }
                    .font(.callout).padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.quaternary.opacity(0.6), in: Capsule())
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
        }
    }

    private var threads: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField("Search threads", text: $model.search).textFieldStyle(.plain)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            Divider()
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(model.shown) { thread in row(thread) }
                }
            }
            .overlay {
                if model.phase == .loading { ProgressView().accessibilityLabel(Text("Loading threads")) }
                else if model.shown.isEmpty, model.phase == .ready { Text("No threads").foregroundStyle(.secondary) }
            }
            .frame(maxHeight: .infinity)
        }
    }

    private func row(_ thread: ForgeThread) -> some View {
        let chosen = thread.id == model.selected
        return Button { model.selected = thread.id } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(thread.name).fontWeight(chosen ? .semibold : .regular).lineLimit(1)
                    if !thread.work.isEmpty { Text(thread.work).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
                Spacer(minLength: 8)
                if thread.asleep { Image(systemName: "moon.zzz").foregroundStyle(.secondary).accessibilityLabel(Text("Asleep")) }
                if chosen { Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityHidden(true) }
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(model.busy)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    @ViewBuilder private var status: some View {
        switch model.phase {
        case .sending(let done):
            Divider()
            HStack(spacing: 10) {
                Text("Sending…").font(.callout).foregroundStyle(.secondary)
                ProgressView(value: done).accessibilityLabel(Text("Sending"))
            }
            .padding(14)
        case .failed(let text):
            Divider()
            HStack(alignment: .firstTextBaseline) {
                Label(text, systemImage: "exclamationmark.triangle").foregroundStyle(.red).font(.callout)
                Spacer()
                if model.threads.isEmpty { Button("Try again") { Task { model.phase = .loading; await model.load() } } }
                else if model.target != nil { Button("Try again") { model.send() } }
            }
            .padding(14)
        default: EmptyView()
        }
    }
}

#if os(macOS)
/// An image's own picture, or the file's Finder icon, beside its name in the send sheet.
private struct FileThumbnail: View {
    let file: URL
    @State private var image: NSImage?

    var body: some View {
        Image(nsImage: image ?? NSWorkspace.shared.icon(forFile: file.path))
            .resizable().aspectRatio(contentMode: .fill)
            .frame(width: 36, height: 36).clipShape(RoundedRectangle(cornerRadius: 6))
            .task(id: file) {
                let request = QLThumbnailGenerator.Request(fileAt: file, size: CGSize(width: 72, height: 72), scale: 2, representationTypes: .thumbnail)
                image = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request).nsImage
            }
    }
}
#endif
