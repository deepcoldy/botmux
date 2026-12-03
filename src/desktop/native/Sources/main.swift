import AppKit
import ServiceManagement

/// Botmux.app — native shell around the botmux binary.
///
/// Bundle layout (assembled by scripts/build-native-desktop.mjs):
///   Contents/MacOS/Botmux             this executable
///   Contents/Resources/bin/botmux     seed copy of the compiled botmux CLI (arm64 or x64)
///   Contents/Resources/status/        local page shown while the fleet is down
///   Contents/Resources/bridge.js      window.botmuxDesktop for that page
/// The runtime itself runs from ~/.botmux/app-runtime/botmux (see RuntimeInstaller).
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var singleInstanceLock: SingleInstanceLock?
    private var host: HostProcess?
    private var windowController: MainWindowController?
    private var statusItem: NSStatusItem?
    private var runtimeVersion: String?
    private var overview: [String: Any] = [:]
    private var terminating = false
    private let notifier = UpdateNotifier()
    private static var shellVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0.0.0"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let launchedAsLoginItem = Self.wasLaunchedAsLoginItem()

        // Single-instance guard: prevent duplicate launches from double-click or
        // login autostart, and bring the existing window forward instead.
        switch SingleInstanceLock.acquire() {
        case .acquired(let lock):
            self.singleInstanceLock = lock
            lock.observeReopen { [weak self] in
                self?.windowController?.show()
            }
        case .alreadyRunning(let existingPid):
            if !launchedAsLoginItem {
                SingleInstanceLock.notifyExistingInstance(existingPid: existingPid)
            }
            // Give DistributedNotificationCenter a brief runloop tick to flush before terminating.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                NSApp.terminate(nil)
            }
            return
        case .unavailable(let reason):
            NSLog("[botmux] single-instance lock unavailable (\(reason)); continuing startup")
        }

        let resources = Bundle.main.resourceURL!
        let env = ProcessInfo.processInfo.environment
        let isDevOverride = env["BOTMUX_DESKTOP_BINARY"] != nil
        let bundled = env["BOTMUX_DESKTOP_BINARY"].map(URL.init(fileURLWithPath:))
            ?? resources.appendingPathComponent("bin/botmux")
        let statusDir = env["BOTMUX_DESKTOP_STATUS_DIR"].map(URL.init(fileURLWithPath:))
            ?? resources.appendingPathComponent("status")
        let bridgeScript = (try? String(contentsOf: resources.appendingPathComponent("bridge.js"), encoding: .utf8)) ?? ""

        installMainMenu()
        installStatusItem(resources: resources)

        let controller = MainWindowController(host: nil, statusDir: statusDir, bridgeScript: bridgeScript)
        controller.nativeMethods = [
            "getLoginItem": { _, reply in reply(Self.loginItemState(), nil) },
            "setLoginItem": { params, reply in
                guard let enabled = params.first as? Bool else { return reply(nil, "setLoginItem expects a boolean") }
                do {
                    try Self.setLoginItem(enabled)
                    reply(Self.loginItemState(), nil)
                } catch {
                    reply(nil, error.localizedDescription)
                }
            },
            "openLogsDir": { _, reply in reply(Self.openHomePath(".botmux/logs"), nil) },
            "openBotmuxHome": { _, reply in reply(Self.openHomePath(".botmux"), nil) },
            "getLanguage": { _, reply in reply(L10n.langCode, nil) },
            "setLanguage": { [weak self] params, reply in
                guard let code = params.first as? String else { return reply(nil, "setLanguage expects a string") }
                L10n.setLanguage(code)
                self?.applyLanguageChange()
                reply(L10n.langCode, nil)
            },
        ]
        self.windowController = controller

        notifier.onAction = { [weak self] action, _ in
            guard let self else { return }
            switch action {
            case .updateRuntime: self.applyUpdate()
            case .downloadShell: self.downloadShell()
            case .restartFleet: self.runtimeAction("restart")
            case .show: self.windowController?.show()
            }
        }

        // Show the window immediately (unless launched as login item) while
        // RuntimeInstaller probes/seeds off the main thread.
        if !launchedAsLoginItem { controller.show() }

        RuntimeInstaller.ensureAsync(bundled: bundled, isDevOverride: isDevOverride) { [weak self] runtime in
            guard let self, !self.terminating else { return }
            self.runtimeVersion = runtime.version

            // Host = the bundled binary (protocol always matches this shell);
            // fleet = the self-updatable runtime copy.
            let host = HostProcess(binaryURL: bundled)
            host.env["BOTMUX_DESKTOP_SHELL_VERSION"] = Self.shellVersion
            host.env["BOTMUX_DESKTOP_RUNTIME"] = runtime.binary.path
            // Auto-takeover of an older install is an app-launch decision only.
            host.oneShotEnv["BOTMUX_DESKTOP_APP_LAUNCH"] = "1"
            host.onEvent = { [weak self] name, data in
                guard let self else { return }
                if name == "ready", let info = data as? [String: Any], let version = info["version"] as? String {
                    self.runtimeReady(version)
                    return
                }
                guard name == "overview", let overview = data as? [String: Any] else { return }
                self.overview = overview
                self.windowController?.apply(overview: overview)
                self.updateStatusIcon()
                self.remindIfNeeded()
            }
            self.host = host
            // Start the host's serial queue first: HostProcess.call enqueues on
            // the same serial queue as launch(), so launch runs and creates
            // stdinHandle before attach() flushes the status page's queued
            // getOverview / early clicks. Reversing this order made those calls
            // deterministically fail with "host is not running".
            host.start()
            self.windowController?.attach(host: host)
            self.updateStatusIcon()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        windowController?.show()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationWillTerminate(_ notification: Notification) {
        // Ends the host only. The supervised fleet keeps running after Quit,
        // exactly like closing a terminal after `botmux start`.
        terminating = true
        host?.stop()
        singleInstanceLock?.release()
        singleInstanceLock = nil
    }

    private func applyLanguageChange() {
        installMainMenu()
        notifier.refreshCategories()
        updateStatusIcon()
    }

    // MARK: - Menu-bar item (rebuilt from the latest overview each time it opens)

    private func installStatusItem(resources: URL) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let image = NSImage(contentsOf: resources.appendingPathComponent("trayTemplate.png")) {
            image.isTemplate = true
            image.size = NSSize(width: 18, height: 18)
            item.button?.image = image
        } else {
            item.button?.title = "B"
        }
        item.button?.toolTip = "Botmux"
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        statusItem = item
    }

    private func updateStatusIcon() {
        let state = overview["state"] as? [String: Any] ?? [:]
        let status = state["status"] as? String ?? "unknown"
        statusItem?.button?.appearsDisabled = status != "running"
        // A small badge next to the icon while an update / restart is actionable.
        let badge = actionableUpdate() != nil
        statusItem?.length = badge ? NSStatusItem.variableLength : NSStatusItem.squareLength
        statusItem?.button?.imagePosition = badge ? .imageLeft : .imageOnly
        statusItem?.button?.title = badge ? "●" : ""
        statusItem?.button?.toolTip = "Botmux · \(Self.statusLabel(status))" + (actionableUpdate().map { " · \($0)" } ?? "")
    }

    /// Short description of what the user can act on, if anything.
    private func actionableUpdate() -> String? {
        let update = overview["update"] as? [String: Any] ?? [:]
        let shell = update["shell"] as? [String: Any] ?? [:]
        if (update["restartPending"] as? Bool) == true {
            return L10n.t("重启后生效", "Restart pending")
        }
        if (update["available"] as? Bool) == true, (update["policy"] as? String) == "remind", let latest = update["latest"] as? String {
            return L10n.t("botmux \(latest) 可用", "botmux \(latest) available")
        }
        if (shell["available"] as? Bool) == true, let latest = shell["latest"] as? String {
            return L10n.t("Botmux.app \(latest) 可下载", "Botmux.app \(latest) available")
        }
        return nil
    }

    private func remindIfNeeded() {
        let update = overview["update"] as? [String: Any] ?? [:]
        let shell = update["shell"] as? [String: Any] ?? [:]
        if (update["available"] as? Bool) == true, (update["policy"] as? String) == "remind",
           (update["inProgress"] as? Bool) != true, let latest = update["latest"] as? String {
            notifier.notifyOnce(
                key: "runtime-\(latest)",
                title: L10n.t("botmux \(latest) 可用", "botmux \(latest) Available"),
                body: L10n.t(
                    "当前 \(runtimeVersion ?? "?")。更新后自动重启由 App 运行的 fleet。",
                    "Current version \(runtimeVersion ?? "?"). Updating will restart the app-managed fleet automatically."
                ),
                category: "runtime-update"
            )
        }
        if (update["restartPending"] as? Bool) == true {
            notifier.notifyOnce(
                key: "restart-\(runtimeVersion ?? "?")",
                title: L10n.t("botmux 已更新到 \(runtimeVersion ?? "新版本")", "botmux Updated to \(runtimeVersion ?? "new version")"),
                body: L10n.t("fleet 仍在运行旧版本，重启后生效。", "The fleet is still running the previous build. Restart to apply."),
                category: "restart-pending"
            )
        }
        if (shell["available"] as? Bool) == true, let latest = shell["latest"] as? String {
            notifier.notifyOnce(
                key: "shell-\(latest)",
                title: L10n.t("Botmux.app \(latest) 可下载", "Botmux.app \(latest) Available"),
                body: L10n.t(
                    "App 外壳有新版本（当前 \(Self.shellVersion)）。运行时会继续自动更新，不受影响。",
                    "A new App shell is available (current \(Self.shellVersion)). The bundled runtime continues updating independently."
                ),
                category: "shell-update"
            )
        }
    }

    /// The host (re)started: after an update it relaunches from the new binary.
    private func runtimeReady(_ version: String) {
        let previous = runtimeVersion
        runtimeVersion = version
        if let previous, RuntimeInstaller.compare(version, previous) > 0 {
            notifier.notifyOnce(
                key: "updated-\(version)",
                title: L10n.t("botmux 已更新到 \(version)", "botmux Updated to \(version)"),
                body: L10n.t("由 \(previous) 更新。", "Updated from \(previous).")
            )
        }
    }

    @objc private func downloadShell() {
        let update = overview["update"] as? [String: Any] ?? [:]
        let shell = update["shell"] as? [String: Any] ?? [:]
        if let raw = shell["url"] as? String, let url = URL(string: raw) { NSWorkspace.shared.open(url) }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let state = overview["state"] as? [String: Any] ?? [:]
        let status = state["status"] as? String ?? "unknown"
        let alignment = overview["alignment"] as? [String: Any] ?? [:]
        let update = overview["update"] as? [String: Any] ?? [:]
        let running = status == "running" || status == "degraded"
        let hostReady = host != nil

        var header = "Botmux · \(Self.statusLabel(status))"
        if let online = state["onlineDaemonCount"] as? Int, let bots = state["botCount"] as? Int, running {
            header += L10n.t("（\(online)/\(bots) 在线）", " (\(online)/\(bots) online)")
        }
        menu.addItem(info(header))
        menu.addItem(info(L10n.t("App 运行时 \(runtimeVersion ?? "?")", "App Runtime \(runtimeVersion ?? "?")")))
        if (state["runtimeSource"] as? String) == "global-cli", let path = state["runtimePath"] as? String {
            let version = (state["runtimeVersion"] as? String).map { " \($0)" } ?? ""
            menu.addItem(info(L10n.t("当前 fleet：已安装的 CLI\(version)", "Active fleet: external CLI\(version)")))
            menu.addItem(info("  \(Self.abbreviate(path))"))
        }
        menu.addItem(.separator())

        if status == "degraded", (state["runtimeManaged"] as? Bool) == false {
            let align = item(L10n.t("切换到 App 运行时（重启 fleet）", "Switch to App Runtime (Restart Fleet)"), #selector(alignFleet))
            align.isEnabled = hostReady
            menu.addItem(align)
        }
        switch alignment["kind"] as? String {
        case "owner-older":
            let app = alignment["appVersion"] as? String ?? ""
            let align = item(
                L10n.t("对齐到 App 版本 \(app)（切换 fleet）", "Align to App Version \(app) (Switch Fleet)"),
                #selector(alignFleet)
            )
            align.isEnabled = hostReady
            menu.addItem(align)
        case "owner-newer":
            let owner = alignment["ownerVersion"] as? String ?? ""
            menu.addItem(info(L10n.t(
                "CLI \(owner) 比 App 新，建议更新 App 运行时",
                "CLI \(owner) is newer than App; update App runtime"
            )))
        default:
            break
        }
        if (update["restartPending"] as? Bool) == true {
            let restartNew = item(
                L10n.t("重启 fleet 以应用 \(runtimeVersion ?? "新版本")", "Restart Fleet to Apply \(runtimeVersion ?? "New Build")"),
                #selector(restartRuntime)
            )
            restartNew.isEnabled = hostReady
            menu.addItem(restartNew)
        }
        if (update["available"] as? Bool) == true, let latest = update["latest"] as? String {
            let busy = (update["inProgress"] as? Bool) == true
            let updateItem = item(
                busy
                    ? L10n.t("正在更新到 \(latest)…", "Updating to \(latest)…")
                    : L10n.t("更新运行时到 \(latest)", "Update Runtime to \(latest)"),
                #selector(applyUpdate)
            )
            updateItem.isEnabled = hostReady && !busy
            menu.addItem(updateItem)
            if (update["policy"] as? String) == "cli-auto" {
                let time = (update["autoUpdateTime"] as? String)
                    .map { L10n.t("每天 \($0)", "daily at \($0)") }
                    ?? L10n.t("按计划", "on schedule")
                menu.addItem(info(L10n.t(
                    "  已开启自动更新，将在\(time)由 daemon 更新",
                    "  Auto-update enabled; daemon updates \(time)"
                )))
            }
        }
        if let shell = update["shell"] as? [String: Any], (shell["available"] as? Bool) == true, let latest = shell["latest"] as? String {
            menu.addItem(item(L10n.t("下载 Botmux.app \(latest)…", "Download Botmux.app \(latest)…"), #selector(downloadShell)))
        }
        let check = item(L10n.t("检查更新", "Check for Updates"), #selector(checkUpdate))
        check.isEnabled = hostReady
        menu.addItem(check)
        menu.addItem(.separator())

        menu.addItem(item(L10n.t("显示控制台", "Show Console"), #selector(showConsole)))
        let managed = (state["runtimeManaged"] as? Bool) == true
        let bundled = (state["runtimeSource"] as? String) == "bundled"
        let start = item(
            status == "not_configured"
                ? L10n.t("开始配置 / 添加机器人", "Set Up / Add Bot")
                : L10n.t("启动 Botmux", "Start Botmux"),
            #selector(startRuntime)
        )
        start.isEnabled = hostReady && ((status == "stopped" && managed) || (status == "not_configured" && managed && bundled))
        menu.addItem(start)
        let stop = item(L10n.t("停止", "Stop"), #selector(stopRuntime))
        stop.isEnabled = hostReady && running
        menu.addItem(stop)
        let restart = item(L10n.t("重启", "Restart"), #selector(restartRuntime))
        restart.isEnabled = hostReady && running
        menu.addItem(restart)
        menu.addItem(.separator())

        let loginState = Self.loginItemState()
        let login = item(L10n.t("开机启动", "Launch at Login"), #selector(toggleLoginItem))
        login.state = (loginState["openAtLogin"] as? Bool) == true ? .on : .off
        menu.addItem(login)
        if (loginState["legacyAutostart"] as? Bool) == true {
            menu.addItem(info(L10n.t(
                "  检测到旧版 CLI 自启（建议运行 botmux autostart disable）",
                "  Legacy CLI LaunchAgent detected (run: botmux autostart disable)"
            )))
        }
        menu.addItem(item(L10n.t("打开日志目录", "Open Logs Folder"), #selector(openLogs)))
        menu.addItem(item(L10n.t("打开 ~/.botmux", "Open ~/.botmux"), #selector(openHome)))
        menu.addItem(.separator())
        let quit = NSMenuItem(
            title: L10n.t("退出 Botmux", "Quit Botmux"),
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        quit.target = NSApp
        menu.addItem(quit)
    }

    private func info(_ title: String) -> NSMenuItem {
        let menuItem = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        menuItem.isEnabled = false
        return menuItem
    }

    private func item(_ title: String, _ action: Selector) -> NSMenuItem {
        let menuItem = NSMenuItem(title: title, action: action, keyEquivalent: "")
        menuItem.target = self
        return menuItem
    }

    @objc private func showConsole() { windowController?.show() }
    @objc private func startRuntime() { runtimeAction("start") }
    @objc private func stopRuntime() { runtimeAction("stop") }
    @objc private func restartRuntime() { runtimeAction("restart") }
    @objc private func alignFleet() { runtimeAction("takeover") }
    @objc private func reloadWindow() { windowController?.reload() }
    @objc private func openLogs() { _ = Self.openHomePath(".botmux/logs") }
    @objc private func openHome() { _ = Self.openHomePath(".botmux") }

    @objc private func checkUpdate() {
        guard let host else { return }
        host.call("checkUpdate") { [weak self] result in
            guard case .success(let value) = result, let update = value as? [String: Any] else {
                if case .failure(let error) = result {
                    Self.alert(L10n.t("检查更新失败", "Update Check Failed"), error.localizedDescription)
                }
                return
            }
            if (update["available"] as? Bool) == true, let latest = update["latest"] as? String {
                let alert = NSAlert()
                alert.messageText = L10n.t("botmux \(latest) 可用", "botmux \(latest) Available")
                alert.informativeText = L10n.t(
                    "当前 App 运行时 \(self?.runtimeVersion ?? "?")。更新会替换 ~/.botmux/app-runtime/botmux，并重启由 App 运行的 fleet。",
                    "Current App runtime: \(self?.runtimeVersion ?? "?"). Updating replaces ~/.botmux/app-runtime/botmux and restarts the app-managed fleet."
                )
                alert.addButton(withTitle: L10n.t("更新", "Update"))
                alert.addButton(withTitle: L10n.t("稍后", "Later"))
                if alert.runModal() == .alertFirstButtonReturn { self?.applyUpdate() }
            } else if let error = update["error"] as? String {
                Self.alert(L10n.t("检查更新失败", "Update Check Failed"), error)
            } else {
                Self.alert(
                    L10n.t("已是最新版本", "Up to Date"),
                    L10n.t("App 运行时 \(self?.runtimeVersion ?? "?")", "App runtime \(self?.runtimeVersion ?? "?")")
                )
            }
        }
    }

    @objc private func applyUpdate() {
        guard let host else { return }
        host.call("applyUpdate") { [weak self] result in
            switch result {
            case .success(let value):
                let outcome = value as? [String: Any] ?? [:]
                if (outcome["ok"] as? Bool) == true {
                    RuntimeInstaller.versionAsync(of: RuntimeInstaller.runtimeURL) { version in
                        if let version { self?.runtimeVersion = version }
                    }
                } else {
                    Self.alert(L10n.t("更新失败", "Update Failed"), outcome["message"] as? String ?? "")
                }
            case .failure(let error):
                // The host exits on success to relaunch from the new binary; a
                // reply lost to that exit is not a failure.
                let previousVersion = self?.runtimeVersion
                RuntimeInstaller.versionAsync(of: RuntimeInstaller.runtimeURL) { version in
                    if let version, version != previousVersion {
                        self?.runtimeVersion = version
                    } else {
                        Self.alert(L10n.t("更新失败", "Update Failed"), error.localizedDescription)
                    }
                }
            }
        }
    }

    @objc private func toggleLoginItem() {
        do {
            try Self.setLoginItem(SMAppService.mainApp.status != .enabled)
        } catch {
            Self.alert(L10n.t("无法修改开机启动", "Failed to Update Launch at Login"), error.localizedDescription)
        }
    }

    private func runtimeAction(_ method: String) {
        guard let host else { return }
        host.call(method) { result in
            switch result {
            case .success(let value):
                let run = value as? [String: Any] ?? [:]
                if let code = run["code"] as? Int, code != 0 {
                    Self.alert(
                        L10n.t("\(method) 失败", "\(method) Failed"),
                        (run["stderr"] as? String) ?? (run["stdout"] as? String) ?? "exit \(code)"
                    )
                }
            case .failure(let error):
                Self.alert(L10n.t("\(method) 失败", "\(method) Failed"), error.localizedDescription)
            }
        }
    }

    // MARK: - Main menu (also needed for ⌘C/⌘V/⌘Q inside the web view)

    private func installMainMenu() {
        let main = NSMenu()

        let appMenu = NSMenu()
        appMenu.addItem(withTitle: L10n.t("关于 Botmux", "About Botmux"), action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        let check = NSMenuItem(title: L10n.t("检查更新…", "Check for Updates…"), action: #selector(checkUpdate), keyEquivalent: "")
        check.target = self
        appMenu.addItem(check)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: L10n.t("隐藏 Botmux", "Hide Botmux"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: L10n.t("退出 Botmux", "Quit Botmux"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        main.addItem(submenu: appMenu, title: "Botmux")

        let edit = NSMenu(title: L10n.t("编辑", "Edit"))
        edit.addItem(withTitle: L10n.t("撤销", "Undo"), action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: L10n.t("重做", "Redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: L10n.t("剪切", "Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: L10n.t("拷贝", "Copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: L10n.t("粘贴", "Paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: L10n.t("全选", "Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        main.addItem(submenu: edit, title: L10n.t("编辑", "Edit"))

        let view = NSMenu(title: L10n.t("显示", "View"))
        let reload = NSMenuItem(title: L10n.t("重新加载", "Reload"), action: #selector(reloadWindow), keyEquivalent: "r")
        reload.target = self
        view.addItem(reload)
        main.addItem(submenu: view, title: L10n.t("显示", "View"))

        let window = NSMenu(title: L10n.t("窗口", "Window"))
        window.addItem(withTitle: L10n.t("最小化", "Minimize"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: L10n.t("关闭", "Close"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        main.addItem(submenu: window, title: L10n.t("窗口", "Window"))
        NSApp.windowsMenu = window

        NSApp.mainMenu = main
    }

    // MARK: - Helpers

    private static func wasLaunchedAsLoginItem() -> Bool {
        let event = NSAppleEventManager.shared().currentAppleEvent
        return event?.eventID == AEEventID(kAEOpenApplication)
            && event?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == AEEventClass(keyAELaunchedAsLogInItem)
    }

    static func statusLabel(_ status: String) -> String {
        switch status {
        case "running": return L10n.t("运行中", "Running")
        case "stopped": return L10n.t("已停止", "Stopped")
        case "starting": return L10n.t("启动中", "Starting")
        case "degraded": return L10n.t("需要处理", "Needs Attention")
        case "not_configured": return L10n.t("未配置机器人", "No Bot Configured")
        default: return L10n.t("检查中", "Checking")
        }
    }

    static func abbreviate(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return path.hasPrefix(home) ? "~" + path.dropFirst(home.count) : path
    }

    static func openHomePath(_ relative: String) -> String {
        let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(relative)
        guard FileManager.default.fileExists(atPath: url.path) else { return "Path does not exist: \(url.path)" }
        return NSWorkspace.shared.open(url) ? "" : "Failed to open \(url.path)"
    }

    static func loginItemState() -> [String: Any] {
        let legacy = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/com.botmux.daemon.plist")
        return [
            "openAtLogin": SMAppService.mainApp.status == .enabled,
            "legacyAutostart": FileManager.default.fileExists(atPath: legacy.path),
            "legacyPath": legacy.path,
        ]
    }

    static func setLoginItem(_ enabled: Bool) throws {
        if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    }

    static func alert(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = String(detail.prefix(1200))
        alert.addButton(withTitle: L10n.t("确定", "OK"))
        alert.runModal()
    }
}

private extension NSMenu {
    func addItem(submenu: NSMenu, title: String) {
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = submenu
        addItem(holder)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
