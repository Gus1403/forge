import Foundation

/// The few fields of `GET /api/state` the native side needs. Everything is optional on the wire: a card or an inbox row
/// this app does not understand is skipped, never an error for the whole board.
public struct Board: Decodable, Sendable {
    public let threads: [ForgeThread]
    public let needs: [NeedsYou]
    /// Para ti's count: each open decision plus each notice; old questions do not count (web/src/store.ts `paraTiCount`).
    public let needsCount: Int
    private let keys: [String: String]

    private enum Keys: String, CodingKey { case cards, inbox }
    private struct Lossy<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: Decoder) throws { value = try? T(from: decoder) }
    }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Keys.self)
        let cards = try box.decode([Lossy<ForgeThread>].self, forKey: .cards).compactMap(\.value)
        let inbox = (try? box.decode([Lossy<InboxRow>].self, forKey: .inbox))?.compactMap(\.value) ?? []
        self.init(cards: cards, inbox: inbox)
    }

    init(cards: [ForgeThread], inbox: [InboxRow]) {
        threads = cards.filter(\.takesMessages).sorted { $0.recency > $1.recency }
        let fresh = inbox.filter { !($0.old ?? false) }
        let decisions = fresh.filter { $0.priority == "decision" }
        let notices = fresh.filter { $0.priority != "decision" && $0.questionCount == 0 }
        needsCount = decisions.reduce(0) { $0 + max(1, $1.questionCount) } + notices.count
        needs = (decisions + notices).map { NeedsYou(id: $0.id, threadId: $0.cardId, title: $0.title ?? "", line: $0.line ?? "") }
        keys = Self.keys(cards)
    }

    /// The thread a `#/card/<key>` address names: an id first, then the readable key.
    public func thread(forKey key: String) -> ForgeThread? {
        threads.first { $0.id == key } ?? threads.first { keys[$0.id] == key }
    }

    public func thread(id: String) -> ForgeThread? { threads.first { $0.id == id } }

    /// Same rule as the web's `cardKeys`: the slug when it names one card only and is no other card's id.
    private static func keys(_ cards: [ForgeThread]) -> [String: String] {
        let ids = Set(cards.map(\.id))
        var count: [String: Int] = [:]
        for card in cards where !card.slug.isEmpty { count[card.slug, default: 0] += 1 }
        var out: [String: String] = [:]
        for card in cards {
            let slug = card.slug
            out[card.id] = !slug.isEmpty && count[slug] == 1 && (slug == card.id || !ids.contains(slug)) ? slug : card.id
        }
        return out
    }
}

struct InboxRow: Decodable {
    let id: String
    let cardId: String?
    let title: String?
    let priority: String?
    let line: String?
    let old: Bool?
    let questionCount: Int
    private enum Keys: String, CodingKey { case id, cardId, title, priority, line, old, questions }
    private struct Ignored: Decodable { init(from decoder: Decoder) throws {} }

    init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Keys.self)
        id = try box.decode(String.self, forKey: .id)
        cardId = try? box.decode(String.self, forKey: .cardId)
        title = try? box.decode(String.self, forKey: .title)
        priority = try? box.decode(String.self, forKey: .priority)
        line = try? box.decode(String.self, forKey: .line)
        old = try? box.decode(Bool.self, forKey: .old)
        questionCount = (try? box.decode([Ignored].self, forKey: .questions))?.count ?? 0
    }
}

public struct NeedsYou: Identifiable, Equatable, Sendable {
    public let id: String
    public let threadId: String?
    public let title: String
    public let line: String
    public init(id: String, threadId: String?, title: String, line: String) {
        self.id = id; self.threadId = threadId; self.title = title; self.line = line
    }
}

public struct ForgeThread: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let board: String
    public let work: String
    public let asleep: Bool
    public let canWake: Bool
    let slug: String
    let takesMessages: Bool
    let recency: Date

    private enum Keys: String, CodingKey { case id, kind, name, title, customer, board, work, asleep, canWake, closedAt, movedTo, activityAt, workedAt, updatedAt }
    private struct Customer: Decodable { let name: String? }
    private struct Moved: Decodable { let host: String }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Keys.self)
        func text(_ key: Keys) -> String? { (try? box.decode(String.self, forKey: key)).flatMap { $0.isEmpty ? nil : $0 } }
        let id = try box.decode(String.self, forKey: .id)
        let kind = text(.kind) ?? "session"
        let customer = (try? box.decode(Customer.self, forKey: .customer))?.name.flatMap { $0.isEmpty ? nil : $0 }
        let title = text(.title)
        self.id = id
        name = text(.name) ?? customer ?? title ?? id
        board = text(.board) ?? ""
        work = text(.work) ?? ""
        asleep = (try? box.decode(Bool.self, forKey: .asleep)) ?? false
        canWake = (try? box.decode(Bool.self, forKey: .canWake)) ?? false
        slug = Self.slug(customer ?? title ?? "")
        let moved = (try? box.decode(Moved.self, forKey: .movedTo)) != nil
        takesMessages = kind != "note" && text(.closedAt) == nil && !moved
        recency = [text(.activityAt), text(.workedAt), text(.updatedAt)].compactMap { $0 }.lazy.compactMap(Self.date).first ?? .distantPast
    }

    /// web/src/format.ts `cardSlug`
    static func slug(_ text: String) -> String {
        let plain = String(String.UnicodeScalarView(text.decomposedStringWithCanonicalMapping.unicodeScalars.filter { !(0x300...0x36f).contains($0.value) })).lowercased()
        let dashed = plain.replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
        return String(dashed.prefix(60)).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    static func date(_ text: String) -> Date? {
        let format = ISO8601DateFormatter()
        format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = format.date(from: text) { return date }
        format.formatOptions = [.withInternetDateTime]
        return format.date(from: text)
    }
}
