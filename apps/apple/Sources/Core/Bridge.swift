import Foundation

/// What the page posts to `window.webkit.messageHandlers.forge` (docs/bridge.md). Numbers and strings only.
public enum BridgeMessage: Equatable, Sendable {
    /// Para ti's count, for the menu bar and the badge.
    case needs(count: Int)
    /// The thread on screen, by card id; nil when none is open.
    case thread(id: String?, title: String?)
    /// The page's address changed (posted by the app's own script): the fallback when the page sends no `thread`.
    case route(hash: String)

    public enum Failure: Error, Equatable { case malformed, unknownType }

    /// `body` is what WebKit hands over: a dictionary, or the same as a JSON string.
    public static func decode(_ body: Any) throws -> BridgeMessage {
        var value = body
        if let text = body as? String {
            guard text.utf8.count <= 65536, let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8)) else { throw Failure.malformed }
            value = parsed
        }
        guard let message = value as? [String: Any], let type = message["type"] as? String else { throw Failure.malformed }
        switch type {
        case "needs":
            guard let number = message["count"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let count = Int(exactly: number.doubleValue), (0...99_999).contains(count) else { throw Failure.malformed }
            return .needs(count: count)
        case "thread":
            let id = message["id"]
            if id == nil || id is NSNull { return .thread(id: nil, title: nil) }
            guard let id = id as? String, !id.isEmpty, id.count <= 300 else { throw Failure.malformed }
            return .thread(id: id, title: (message["title"] as? String).map { String($0.prefix(300)) })
        case "route":
            guard let hash = message["hash"] as? String, hash.count <= 2000 else { throw Failure.malformed }
            return .route(hash: hash)
        default: throw Failure.unknownType
        }
    }
}

public enum Bridge {
    public static let handler = "forge"

    /// Injected at document start in the main frame: tells the app the address, now and whenever it changes.
    public static let script = """
    (() => {
      const post = () => window.webkit?.messageHandlers?.forge?.postMessage({ type: 'route', hash: window.location.hash });
      window.addEventListener('hashchange', post);
      post();
    })();
    """

    /// App → web: the board's own address for a thread (it takes the card's id), plus an event the page may listen to.
    public static func openThread(_ id: String) -> String {
        let hash = "#/card/\(pathEncoded(id))"
        return """
        (() => {
          window.dispatchEvent(new CustomEvent('forge-native', { detail: { type: 'open-thread', id: \(quoted(id)) } }));
          window.location.hash = \(quoted(hash));
        })();
        """
    }

    public static func openInbox(_ item: String?) -> String {
        "window.location.hash = \(quoted("#/inbox" + (item.map { "/" + pathEncoded($0) } ?? "")));"
    }

    /// The key in `#/card/<key>`, nil on any other screen.
    public static func threadKey(inHash hash: String) -> String? {
        let parts = hash.drop { $0 == "#" }.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count >= 3, parts[1] == "card", !parts[2].isEmpty else { return nil }
        return String(parts[2]).removingPercentEncoding
    }

    /// A JavaScript string literal.
    static func quoted(_ text: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [text])) ?? Data("[\"\"]".utf8)
        let list = String(decoding: data, as: UTF8.self)
        return String(list.dropFirst().dropLast())
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}

/// Where a tapped notification leads: `url` points at the thread, and `thread-id` is the card's id.
public enum PushTarget: Equatable, Sendable {
    case thread(String)
    /// Another page of the board (a question's stored page), same host only.
    case page(URL)

    public static func parse(_ userInfo: [AnyHashable: Any], host: DeviceHost) -> PushTarget? {
        if let raw = userInfo["url"] as? String, let url = URL(string: raw, relativeTo: host.url)?.absoluteURL, host.owns(url) {
            if let key = url.fragment.flatMap({ Bridge.threadKey(inHash: "#" + $0) }) { return .thread(key) }
            return .page(url)
        }
        // an address on another of the board's hosts still names the thread
        if let raw = userInfo["url"] as? String, let hash = URL(string: raw)?.fragment, let key = Bridge.threadKey(inHash: "#" + hash) { return .thread(key) }
        if let aps = userInfo["aps"] as? [String: Any], let id = aps["thread-id"] as? String, !id.isEmpty { return .thread(id) }
        return nil
    }
}
