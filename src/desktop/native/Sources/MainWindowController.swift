import AppKit
import Darwin
import WebKit

/// One window, one WKWebView. While the fleet runs it shows the web dashboard
/// itself — its own sidebar, top bar, i18n and pages — so the app never
/// re-implements dashboard chrome. Otherwise it shows the bundled status page
/// (`status/index.html`), the only page that gets the privileged bridge.
final class MainWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate,
    WKScriptMessageHandlerWithReply, WKDownloadDelegate {
    private var host: HostProcess?
    private let statusDir: URL
    private let webView: WKWebView
    private var dashboardURL: URL?
    private var locating = false
    private var lastLocateAttempt = Date.distantPast
    private var lastLocateError: String?
    private var pendingHostCalls: [(method: String, params: [Any], reply: (Any?, String?) -> Void)] = []
    private var activeDownloads: [ObjectIdentifier: WKDownload] = [:]
    /// Chosen final destination plus a unique sibling temp file per download.
    /// The user's existing file is left untouched until `downloadDidFinish`
    /// atomically swaps the completed temp into place.
    private var downloadTargets: [ObjectIdentifier: DownloadTarget] = [:]

    private struct DownloadTarget {
        let finalURL: URL
        let tempURL: URL
    }
    private(set) var overview: [String: Any] = [:]

    /// Extra bridge methods handled natively (login item, language, folders, …).
    var nativeMethods: [String: ([Any], @escaping (Any?, String?) -> Void) -> Void] = [:]

    init(host: HostProcess? = nil, statusDir: URL, bridgeScript: String) {
        self.host = host
        self.statusDir = statusDir

        let config = WKWebViewConfiguration()
        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        config.userContentController = controller
        config.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: config)

        let screen = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: min(1480, screen.width - 48), height: min(920, screen.height - 48)),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Botmux"
        window.minSize = NSSize(width: 980, height: 640)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        super.init(window: window)
        if !window.setFrameUsingName("BotmuxMainWindow") { window.center() }
        window.setFrameAutosaveName("BotmuxMainWindow")

        controller.addScriptMessageHandler(self, contentWorld: .page, name: "botmux")
        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        if ProcessInfo.processInfo.environment["BOTMUX_DESKTOP_DEBUG"] == "1", #available(macOS 13.3, *) {
            webView.isInspectable = true
        }
        showStatusPage()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    /// Attach the `HostProcess` once background runtime seeding completes, and
    /// flush any bridge requests queued by the status page during startup.
    func attach(host: HostProcess) {
        self.host = host
        let queued = pendingHostCalls
        pendingHostCalls.removeAll()
        for call in queued {
            forwardToHost(call.method, params: call.params, reply: call.reply)
        }
    }

    func show() {
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func reload() {
        if dashboardURL != nil { webView.reload() } else { showStatusPage() }
    }

    // MARK: - Runtime state → which page

    func apply(overview: [String: Any]) {
        self.overview = overview
        pushOverviewToStatusPage()
        let state = overview["state"] as? [String: Any] ?? [:]
        let running = (state["status"] as? String) == "running"
        if running {
            if dashboardURL == nil { locateDashboard() }
        } else if dashboardURL != nil {
            dashboardURL = nil
            showStatusPage()
        }
    }

    func locateDashboard(force: Bool = false) {
        guard let host else { return }
        guard !locating, force || Date().timeIntervalSince(lastLocateAttempt) > 8 else { return }
        locating = true
        lastLocateAttempt = Date()
        host.call("locateDashboard") { [weak self] result in
            guard let self else { return }
            self.locating = false
            guard case .success(let value) = result, let located = value as? [String: Any] else {
                if case .failure(let error) = result { self.lastLocateError = error.localizedDescription }
                self.pushOverviewToStatusPage()
                return
            }
            if (located["ok"] as? Bool) == true, let raw = located["url"] as? String, let url = URL(string: raw) {
                self.lastLocateError = nil
                self.dashboardURL = url
                self.webView.load(URLRequest(url: url))
            } else {
                self.lastLocateError = located["message"] as? String ?? L10n.t("控制台暂不可用", "Dashboard unavailable")
                self.pushOverviewToStatusPage()
            }
        }
    }

    private func showStatusPage() {
        webView.loadFileURL(statusDir.appendingPathComponent("index.html"), allowingReadAccessTo: statusDir)
    }

    private func pushOverviewToStatusPage() {
        guard let currentURL = webView.url, Self.isAllowedStatusFileURL(currentURL, within: statusDir) else { return }
        var payload = overview
        if let error = lastLocateError { payload["dashboardError"] = error }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.botmuxStatus && window.botmuxStatus.render(\(json))")
    }

    private func forwardToHost(_ method: String, params: [Any], reply: @escaping (Any?, String?) -> Void) {
        guard let host else {
            pendingHostCalls.append((method: method, params: params, reply: reply))
            return
        }
        host.call(method, params: params) { result in
            switch result {
            case .success(let value): reply(value, nil)
            case .failure(let error): reply(nil, error.localizedDescription)
            }
        }
    }

    // MARK: - NSWindowDelegate

    /// Closing the window hides it; the fleet and the menu-bar item stay.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // MARK: - Bridge (status page only)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        // Only the bundled status page (within statusDir boundary) may drive the
        // runtime; the dashboard is HTTP content and never reaches this handler's privileges.
        guard message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "file",
              let frameURL = message.frameInfo.request.url,
              Self.isAllowedStatusFileURL(frameURL, within: statusDir),
              let body = message.body as? [String: Any],
              let method = body["method"] as? String else {
            replyHandler(nil, "bridge call rejected")
            return
        }
        let params = body["params"] as? [Any] ?? []
        if method == "retryDashboard" {
            lastLocateError = nil
            locateDashboard(force: true)
            replyHandler(true, nil)
            return
        }
        if let native = nativeMethods[method] {
            native(params, replyHandler)
            return
        }
        let allowed: Set<String> = ["getOverview", "start", "stop", "restart", "takeover", "checkUpdate", "applyUpdate", "listLogTargets", "tailLogs"]
        guard allowed.contains(method) else {
            replyHandler(nil, "unknown method: \(method)")
            return
        }
        forwardToHost(method, params: params, reply: replyHandler)
    }

    // MARK: - Navigation & Download Policy

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if url.isFileURL {
            return decisionHandler(Self.isAllowedStatusFileURL(url, within: statusDir) ? .allow : .cancel)
        }
        let scheme = url.scheme?.lowercased()
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            return decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
        }
        // Subframes (embedded terminals, previews) load freely inside the dashboard.
        if navigationAction.targetFrame?.isMainFrame == false {
            return decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
        }
        if let dashboard = dashboardURL, Self.origin(of: url) == Self.origin(of: dashboard) {
            return decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
        }
        if Self.isWeb(url) { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if !navigationResponse.canShowMIMEType || Self.isAttachmentResponse(navigationResponse.response) {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        attachDownload(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        attachDownload(download)
    }

    private func attachDownload(_ download: WKDownload) {
        activeDownloads[ObjectIdentifier(download)] = download
        download.delegate = self
    }

    // MARK: - WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let safeName = Self.sanitizedDownloadFilename(suggestedFilename)
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        panel.nameFieldStringValue = safeName

        let finish: (NSApplication.ModalResponse) -> Void = { [weak self] modalResponse in
            guard modalResponse == .OK, let destination = panel.url else {
                completionHandler(nil)
                return
            }
            // Write to a unique sibling temp file (same filesystem for the
            // final rename). The previously chosen destination — including an
            // existing file the user confirmed replacing — is NOT touched here;
            // downloadDidFinish swaps the temp into place only after the bytes
            // landed, and failure/cancel leaves the old file intact.
            let dir = destination.deletingLastPathComponent()
            let tempURL = dir.appendingPathComponent(".botmux-download-\(UUID().uuidString)-\(safeName)")
            self?.downloadTargets[ObjectIdentifier(download)] = DownloadTarget(
                finalURL: destination,
                tempURL: tempURL
            )
            completionHandler(tempURL)
        }

        if let window = self.window {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        activeDownloads.removeValue(forKey: key)
        guard let target = downloadTargets.removeValue(forKey: key) else { return }
        // Atomic replace via the POSIX rename(2) directly. FileManager.moveItem
        // does NOT overwrite an existing destination — its contract stops with
        // an error when a same-name item exists at dstURL — so using it here
        // would make the confirmed-replace main scenario fail after a successful
        // download (and the catch would discard the new temp). The temp is a
        // sibling of finalURL, so rename is intra-filesystem and atomically
        // replaces a regular-file destination; on failure (-1/errno) the old
        // destination stays untouched. This matches RuntimeInstaller's reseed
        // swap and the Node renameSync contract tested in desktop-native-build.
        let rc = rename(target.tempURL.path, target.finalURL.path)
        if rc != 0 {
            let error = NSError(
                domain: NSPOSIXErrorDomain,
                code: Int(errno),
                userInfo: [NSLocalizedDescriptionKey: "rename failed with errno \(errno)"]
            )
            try? FileManager.default.removeItem(at: target.tempURL)
            DispatchQueue.main.async {
                let alert = NSAlert()
                alert.messageText = L10n.t("下载保存失败", "Download Save Failed")
                alert.informativeText = String(error.localizedDescription.prefix(1200))
                alert.addButton(withTitle: L10n.t("确定", "OK"))
                alert.runModal()
            }
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        activeDownloads.removeValue(forKey: key)
        if let target = downloadTargets.removeValue(forKey: key) {
            try? FileManager.default.removeItem(at: target.tempURL)
        }
        let code = (error as NSError).code
        guard code != NSURLErrorCancelled else { return }
        DispatchQueue.main.async {
            let alert = NSAlert()
            alert.messageText = L10n.t("下载失败", "Download Failed")
            alert.informativeText = String(error.localizedDescription.prefix(1200))
            alert.runModal()
        }
    }

    // MARK: - Navigation Lifecycle

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let currentURL = webView.url, Self.isAllowedStatusFileURL(currentURL, within: statusDir) {
            pushOverviewToStatusPage()
        }
        if ProcessInfo.processInfo.environment["BOTMUX_DESKTOP_DEBUG"] == "1" {
            // Origin + hash only: the query can carry the dashboard token.
            let url = webView.url
            let shown = url.map { "\(Self.origin(of: $0) ?? $0.scheme ?? "")\($0.path)#\($0.fragment ?? "")" } ?? "nil"
            let probe = "JSON.stringify({title: document.title, sidebar: !!document.querySelector('.sidebar'), navItems: document.querySelectorAll('.sidebar a, .sidebar button').length, lang: document.documentElement.lang, nodes: document.querySelectorAll('*').length})"
            for delay in [0.0, 4.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                    webView.evaluateJavaScript(probe) { info, _ in
                        FileHandle.standardError.write(Data("[botmux-debug] +\(Int(delay))s \(shown) \(info ?? "")\n".utf8))
                    }
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        dashboardLoadFailed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        dashboardLoadFailed(error)
    }

    private func dashboardLoadFailed(_ error: Error) {
        let code = (error as NSError).code
        guard dashboardURL != nil, code != NSURLErrorCancelled, code != 102 /* frame load interrupted */ else { return }
        lastLocateError = error.localizedDescription
        dashboardURL = nil
        showStatusPage()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // MARK: - WKUIDelegate

    /// target=_blank / window.open: open in the browser, never a child window.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, Self.isWeb(url) { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: L10n.t("确定", "OK"))
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: L10n.t("确定", "OK"))
        alert.addButton(withTitle: L10n.t("取消", "Cancel"))
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: L10n.t("确定", "OK"))
        alert.addButton(withTitle: L10n.t("取消", "Cancel"))
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    /// <input type=file> in the dashboard (uploads, bundle import).
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }

    // MARK: - Helpers

    /// Trailing-slash boundary check after symlink & `..` normalization so a sibling
    /// directory like `status-evil/` or `status/../bridge.js` can never match `status/`.
    /// Only local file URLs (empty host) or `localhost` are accepted; a remote
    /// `file://host/...` URL is not the bundled status page.
    static func isAllowedStatusFileURL(_ url: URL, within statusDir: URL) -> Bool {
        guard url.isFileURL else { return false }
        let host = url.host?.lowercased() ?? ""
        if !host.isEmpty && host != "localhost" { return false }
        let base = statusDir.standardizedFileURL.resolvingSymlinksInPath().path
        let prefix = base.hasSuffix("/") ? base : base + "/"
        let target = url.standardizedFileURL.resolvingSymlinksInPath().path
        return target.hasPrefix(prefix)
    }

    static func isAttachmentResponse(_ response: URLResponse) -> Bool {
        guard let http = response as? HTTPURLResponse,
              let disposition = http.value(forHTTPHeaderField: "Content-Disposition") else {
            return false
        }
        return disposition.lowercased().contains("attachment")
    }

    static func sanitizedDownloadFilename(_ suggested: String) -> String {
        let base = URL(fileURLWithPath: suggested).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." || base == "/" {
            return "download"
        }
        return base
    }

    static func isWeb(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased()
        return scheme == "http" || scheme == "https"
    }

    static func origin(of url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else { return nil }
        return url.port.map { "\(scheme)://\(host):\($0)" } ?? "\(scheme)://\(host)"
    }
}
