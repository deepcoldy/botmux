import AppKit
import Darwin
import Foundation

/// Process-level single-instance guard backed by a non-blocking POSIX `flock`
/// on `~/.botmux/desktop-app.lock`.
///
/// Key invariants:
///  - The lock FD is opened with `O_CLOEXEC` (and `F_SETFD`/`FD_CLOEXEC`) so
///    spawned child processes (`botmux __desktop-host`, supervisor, daemons)
///    NEVER inherit the lock and cannot wedge future app launches after Quit.
///  - If the process crashes or is SIGKILLed, the kernel releases `flock`
///    automatically; no stale lockfile can block the next launch.
///  - A second instance notifies the primary instance via
///    `DistributedNotificationCenter` and activates it, so even a window hidden
///    in the menu bar is brought back to the front.
final class SingleInstanceLock: NSObject {
    enum Acquisition {
        case acquired(SingleInstanceLock)
        case alreadyRunning(existingPid: pid_t?)
        case unavailable(String)
    }

    static let reopenNotificationName = Notification.Name("com.botmux.desktop.reopen")

    static var notificationObject: String {
        Bundle.main.bundleIdentifier ?? "com.botmux.desktop"
    }

    static var defaultLockURL: URL {
        if let custom = ProcessInfo.processInfo.environment["BOTMUX_DESKTOP_LOCK_PATH"], !custom.isEmpty {
            return URL(fileURLWithPath: custom)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".botmux/desktop-app.lock")
    }

    private var fd: Int32
    private var reopenHandler: (() -> Void)?

    private init(fd: Int32) {
        self.fd = fd
        super.init()
    }

    deinit {
        release()
    }

    static func acquire(at lockURL: URL = defaultLockURL) -> Acquisition {
        let fm = FileManager.default
        let parent = lockURL.deletingLastPathComponent()
        do {
            try fm.createDirectory(at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            return .unavailable("createDirectory failed: \(error.localizedDescription)")
        }

        let fd = Darwin.open(lockURL.path, O_CREAT | O_RDWR | O_CLOEXEC, mode_t(0o600))
        if fd < 0 {
            let code = errno
            return .unavailable("open lock failed (errno=\(code)): \(String(cString: strerror(code)))")
        }
        // Belt and braces: ensure FD_CLOEXEC even if a filesystem/overlay ignores O_CLOEXEC.
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)

        if flock(fd, LOCK_EX | LOCK_NB) == 0 {
            writePid(ProcessInfo.processInfo.processIdentifier, to: fd)
            return .acquired(SingleInstanceLock(fd: fd))
        }

        let code = errno
        if code == EWOULDBLOCK || code == EAGAIN {
            let existingPid = readPid(from: fd)
            Darwin.close(fd)
            return .alreadyRunning(existingPid: existingPid)
        }

        Darwin.close(fd)
        return .unavailable("flock failed (errno=\(code)): \(String(cString: strerror(code)))")
    }

    func observeReopen(_ handler: @escaping () -> Void) {
        reopenHandler = handler
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleReopenNotification(_:)),
            name: Self.reopenNotificationName,
            object: Self.notificationObject
        )
    }

    func release() {
        if reopenHandler != nil {
            DistributedNotificationCenter.default().removeObserver(self)
            reopenHandler = nil
        }
        if fd >= 0 {
            _ = flock(fd, LOCK_UN)
            Darwin.close(fd)
            fd = -1
        }
    }

    @objc private func handleReopenNotification(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            self?.reopenHandler?()
        }
    }

    static func notifyExistingInstance(existingPid: pid_t?) {
        DistributedNotificationCenter.default().postNotificationName(
            reopenNotificationName,
            object: notificationObject,
            userInfo: nil,
            deliverImmediately: true
        )

        let currentPid = ProcessInfo.processInfo.processIdentifier
        var targetApp: NSRunningApplication?
        if let pid = existingPid, pid > 0, pid != currentPid {
            targetApp = NSRunningApplication(processIdentifier: pid)
        }
        if targetApp == nil {
            targetApp = NSRunningApplication.runningApplications(withBundleIdentifier: notificationObject)
                .first(where: { $0.processIdentifier != currentPid })
        }
        if let app = targetApp {
            if #available(macOS 14.0, *) {
                app.activate()
            } else {
                app.activate(options: [.activateIgnoringOtherApps])
            }
        }
    }

    private static func writePid(_ pid: pid_t, to fd: Int32) {
        _ = ftruncate(fd, off_t(0))
        _ = lseek(fd, off_t(0), SEEK_SET)
        let line = Data("\(pid)\n".utf8)
        _ = line.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return -1 }
            return Darwin.write(fd, base, raw.count)
        }
        _ = fsync(fd)
    }

    private static func readPid(from fd: Int32) -> pid_t? {
        var buffer = [UInt8](repeating: 0, count: 64)
        let count = buffer.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return Darwin.pread(fd, base, raw.count, off_t(0))
        }
        guard count > 0 else { return nil }
        let text = String(bytes: buffer.prefix(count), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let value = Int32(text), value > 0 else { return nil }
        return pid_t(value)
    }
}
