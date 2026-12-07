import SwiftUI
import WebKit
import ForgeCore

/// The one web view with the board. It lives as long as the app, so closing the Mac's window keeps the page.
@MainActor
final class WebModel: NSObject, ObservableObject {
    weak var model: AppModel?
    @Published var failure: String?
    @Published private(set) var loading = false
    private(set) var view: ForgeWebView
    private var host: DeviceHost?
    private var queued: [String] = []
    private var loaded = false
    private let downloads = Downloads()

    static let dataStore: WKWebsiteDataStore = ForgeEnvironment.isDemo ? .nonPersistent() : .default()

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = Self.dataStore
        config.applicationNameForUserAgent = "ForgeApp/1.0"
        config.mediaTypesRequiringUserActionForPlayback = []
        #if os(iOS)
        config.allowsInlineMediaPlayback = true
        #endif
        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(source: Bridge.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController = controller
        view = ForgeWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 800), configuration: config)
        super.init()
        controller.add(WeakHandler(self), name: Bridge.handler)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.prepare()
    }

    /// Puts the device's cookie in the store, then loads the board.
    func start(_ device: DeviceCredentials) {
        host = device.host
        failure = nil
        loading = true
        loaded = false
        Task {
            if let cookie = device.cookie() { await Self.dataStore.httpCookieStore.setCookie(cookie) }
            guard host == device.host else { return }
            // after the app restarted itself for an update, the page it was on
            let resume = Preferences.takeResumePage().flatMap { device.host.owns($0) ? $0 : nil }
            view.load(URLRequest(url: resume ?? device.host.url))
        }
    }

    func reload() {
        failure = nil
        guard let host else { return }
        loading = true
        if host.owns(view.url) { view.reload() } else { view.load(URLRequest(url: host.url)) }
    }

    func load(_ url: URL) {
        guard let host, host.owns(url) else { return }
        view.load(URLRequest(url: url))
    }

    /// Whether the page holds something a restart would lose (an attached file, a held paste, an upload; typed text is
    /// kept by the page itself): the board answers `forgeUnsent()`. nil when the page does not answer within 10 s (a
    /// hidden window can keep its page asleep); a page that is not loaded holds nothing.
    func unsent(_ done: @escaping (Bool?) -> Void) {
        guard loaded else { done(false); return }
        var answered = false
        let finish: (Bool?) -> Void = { value in
            guard !answered else { return }
            answered = true
            done(value)
        }
        view.evaluateJavaScript("typeof window.forgeUnsent === 'function' ? window.forgeUnsent() === true : false") { result, error in
            MainActor.assumeIsolated { finish(error == nil ? (result as? Bool ?? false) : nil) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { MainActor.assumeIsolated { finish(nil) } }
    }

    /// The page to open again when the app starts next (an update restarts it).
    func rememberPage() {
        guard let url = view.url, let host, host.owns(url) else { return }
        Preferences.resumePage = url
    }

    /// Runs once the board is loaded: a notification may open the app.
    func run(_ script: String) {
        guard loaded else { queued = [script]; return }
        view.evaluateJavaScript(script)
    }

    /// Everything the page left on this device, cookie included.
    func wipe() async {
        host = nil
        loaded = false
        queued = []
        view.stopLoading()
        view.loadHTMLString("", baseURL: nil)
        await Self.dataStore.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    private final class WeakHandler: NSObject, WKScriptMessageHandler {
        weak var target: WebModel?
        init(_ target: WebModel) { self.target = target }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            target?.received(message)
        }
    }

    private func received(_ message: WKScriptMessage) {
        let frame = message.frameInfo
        guard let host, frame.isMainFrame,
              host.owns(scheme: frame.securityOrigin.protocol, host: frame.securityOrigin.host, port: frame.securityOrigin.port),
              let decoded = try? BridgeMessage.decode(message.body) else { return }
        model?.received(decoded)
    }
}

extension WebModel: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if action.shouldPerformDownload { return host?.owns(url) == true || url.scheme == "blob" ? .download : .cancel }
        if host?.owns(url) == true || ["about", "blob", "data"].contains(url.scheme) { return .allow }
        if action.targetFrame?.isMainFrame == false, url.scheme == "https" { return .allow }
        if url.scheme == "forge" { model?.open(link: url) } else { openOutside(url) }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let http = response.response as? HTTPURLResponse
        if response.isForMainFrame, http?.statusCode == 401, host?.owns(http?.url) == true {
            model?.sessionRejected()
            return .cancel
        }
        let attachment = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") ?? false
        return response.canShowMIMEType && !attachment ? .allow : .download
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { downloads.take(download) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { downloads.take(download) }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loading = false
        guard host?.owns(webView.url) == true else { return }
        failure = nil
        loaded = true
        queued.forEach { webView.evaluateJavaScript($0) }
        queued = []
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    private func failed(_ error: Error) {
        loading = false
        let error = error as NSError
        // a cancelled load, or one this app answered itself (a download, a 401)
        if error.code == NSURLErrorCancelled || (error.domain == "WebKitErrorDomain" && error.code == 102) { return }
        failure = ForgeError.unreachable.forgeMessage
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reload() }
}

extension WebModel: WKUIDelegate {
    /// `target=_blank`: the board's own pages open inside the app (they need the cookie), everything else outside.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if host?.owns(url) == true { model?.openPage(url) } else if url.scheme != "about", url.scheme != "blob" { openOutside(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin, initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        let mine = host?.owns(scheme: origin.protocol, host: origin.host, port: origin.port) == true
        return mine && frame.isMainFrame && type == .microphone ? .grant : .deny
    }

    #if os(macOS)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        await pickFiles(parameters)
    }
    #endif

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await dialog(message, cancel: false, over: webView)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await dialog(message, cancel: true, over: webView)
    }
}

/// One of the board's pages in its own sheet or window: same cookie, no bridge.
struct PageWebView: PlatformViewRepresentable {
    let url: URL
    let host: DeviceHost
    let locked: Bool

    func makeCoordinator() -> Coordinator { Coordinator(host: host) }

    private func make(_ context: Context) -> WebContainer {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WebModel.dataStore
        config.applicationNameForUserAgent = "ForgeApp/1.0"
        let view = ForgeWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.load(URLRequest(url: url))
        return WebContainer(view)
    }

    #if os(iOS)
    func makeUIView(context: Context) -> WebContainer { make(context) }
    func updateUIView(_ view: WebContainer, context: Context) { view.show(!locked) }
    #else
    func makeNSView(context: Context) -> WebContainer { make(context) }
    func updateNSView(_ view: WebContainer, context: Context) { view.show(!locked) }
    #endif

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        private let host: DeviceHost
        private let downloads = Downloads()
        init(host: DeviceHost) { self.host = host }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if action.shouldPerformDownload { return host.owns(url) || url.scheme == "blob" ? .download : .cancel }
            if host.owns(url) || ["about", "blob", "data"].contains(url.scheme) { return .allow }
            if action.targetFrame?.isMainFrame == false, url.scheme == "https" { return .allow }
            if action.navigationType == .linkActivated { openOutside(url) }
            return .cancel
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
            response.canShowMIMEType ? .allow : .download
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { downloads.take(download) }
        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { downloads.take(download) }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url { if host.owns(url) { webView.load(URLRequest(url: url)) } else { openOutside(url) } }
            return nil
        }

        #if os(macOS)
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
            await pickFiles(parameters)
        }
        #endif

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
            _ = await dialog(message, cancel: false, over: webView)
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
            await dialog(message, cancel: true, over: webView)
        }
    }
}

struct BoardWebView: PlatformViewRepresentable {
    let view: ForgeWebView
    let locked: Bool
    #if os(iOS)
    func makeUIView(context: Context) -> WebContainer { WebContainer(view) }
    func updateUIView(_ view: WebContainer, context: Context) { view.show(!locked) }
    #else
    func makeNSView(context: Context) -> WebContainer { WebContainer(view) }
    func updateNSView(_ view: WebContainer, context: Context) { view.show(!locked) }
    #endif
}

/// Takes the web view out of the window while locked, still loaded. Covering or hiding it is not enough: the page's
/// accessibility tree comes from WebKit's own process, and VoiceOver would read it behind the lock.
final class WebContainer: PlatformView {
    private let web: ForgeWebView

    init(_ web: ForgeWebView) {
        self.web = web
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { nil }

    func show(_ shown: Bool) {
        guard shown else { if web.superview === self { web.removeFromSuperview() }; return }
        guard web.superview !== self else { return }
        web.frame = bounds
        #if os(iOS)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        #else
        web.autoresizingMask = [.width, .height]
        #endif
        addSubview(web)
    }
}

/// Downloads go to a temporary file first; each platform then hands it over (Downloads folder, or the share sheet).
@MainActor
final class Downloads: NSObject, WKDownloadDelegate {
    private var targets: [ObjectIdentifier: URL] = [:]

    func take(_ download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename name: String) async -> URL? {
        let target = downloadTarget(name)
        targets[ObjectIdentifier(download)] = target
        return target
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let target = targets.removeValue(forKey: ObjectIdentifier(download)) { downloaded(target) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { targets[ObjectIdentifier(download)] = nil }
}
