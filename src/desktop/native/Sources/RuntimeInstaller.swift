import Darwin
import Foundation

/// The botmux binary the app actually runs lives OUTSIDE the bundle, at
/// `~/.botmux/app-runtime/botmux`:
///  · `botmux update` / dashboard / maintenance can replace it in place (it is
///    classified like an install.sh binary), without touching the signed .app
///  · the fleet, the `~/.botmux/bin/botmux` launcher and launchd keep a stable
///    path when the app is moved or reinstalled
/// The bundle carries a seed copy; whichever of the two is newer wins.
///
/// Cold-start performance: a tiny metadata sidecar (`.seed-meta.json`) records
/// the last verified `(size, mtime)` of both the bundled seed and the installed
/// runtime. When neither file changed on disk, startup skips spawning `--version`
/// probes and skips scanning 100 MB binaries completely. All probing/copying also
/// runs off the main thread via `ensureAsync` / `versionAsync`.
enum RuntimeInstaller {
    struct Result {
        let binary: URL
        /// The runtime file was just (re)seeded from the bundle — a fleet already
        /// running from that path must be restarted to pick the new build up.
        let replaced: Bool
        let version: String?
    }

    private struct FileFingerprint: Equatable {
        let size: Int64
        let mtimeUs: Int64
    }

    private struct SeedMetadata: Codable {
        let bundledPath: String
        let bundledSize: Int64
        let bundledMtimeUs: Int64
        let bundledVersion: String
        let targetSize: Int64
        let targetMtimeUs: Int64
        let installedVersion: String
    }

    private static let workerQueue = DispatchQueue(label: "botmux.desktop.runtime-installer", qos: .userInitiated)
    private static let timeoutQueue = DispatchQueue(label: "botmux.desktop.runtime-probe-timeout", qos: .utility)

    static var runtimeURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".botmux/app-runtime/botmux")
    }

    /// Backup written before an in-place binary swap (`binary-self-update.ts`).
    static var previousRuntimeURL: URL {
        runtimeURL.deletingLastPathComponent().appendingPathComponent("botmux.prev")
    }

    /// Read and cleared by the host (desktop-host.ts launchPolicy).
    static var restartMarkerURL: URL {
        runtimeURL.deletingLastPathComponent().appendingPathComponent(".restart-needed")
    }

    private static var seedMetadataURL: URL {
        runtimeURL.deletingLastPathComponent().appendingPathComponent(".seed-meta.json")
    }

    /// Run `ensure` (or a dev-override `--version` probe) off the main thread and
    /// deliver the result back on the main queue.
    static func ensureAsync(bundled: URL, isDevOverride: Bool, completion: @escaping (Result) -> Void) {
        workerQueue.async {
            let result: Result
            if isDevOverride {
                result = Result(binary: bundled, replaced: false, version: version(of: bundled))
            } else {
                result = ensure(bundled: bundled)
            }
            DispatchQueue.main.async {
                completion(result)
            }
        }
    }

    /// Probe `<binary> --version` off the main thread and deliver on main.
    static func versionAsync(of binary: URL, completion: @escaping (String?) -> Void) {
        workerQueue.async {
            let detected = version(of: binary)
            DispatchQueue.main.async {
                completion(detected)
            }
        }
    }

    static func ensure(bundled: URL) -> Result {
        let fm = FileManager.default
        let target = runtimeURL
        let bundledPath = bundled.standardizedFileURL.path
        let bundledFp = fileFingerprint(at: bundled)
        var targetFp = fm.isExecutableFile(atPath: target.path) ? fileFingerprint(at: target) : nil
        let meta = loadMetadata()

        // Fast path: neither the bundled seed nor the installed runtime changed
        // since the last verified launch — skip process probes and byte compares.
        if let meta, let bundledFp, let targetFp,
           meta.bundledPath == bundledPath,
           meta.bundledSize == bundledFp.size,
           meta.bundledMtimeUs == bundledFp.mtimeUs,
           meta.targetSize == targetFp.size,
           meta.targetMtimeUs == targetFp.mtimeUs {
            return Result(binary: target, replaced: false, version: meta.installedVersion)
        }

        let bundledMatchesMeta = meta != nil
            && bundledFp != nil
            && meta!.bundledPath == bundledPath
            && meta!.bundledSize == bundledFp!.size
            && meta!.bundledMtimeUs == bundledFp!.mtimeUs
        let bundledVersion = bundledMatchesMeta ? meta!.bundledVersion : version(of: bundled)

        var installedVersion = targetFp != nil ? version(of: target) : nil

        // Auto-recover a broken installed runtime from its `.prev` backup when
        // the backup is healthy and newer than the bundled seed.
        if targetFp != nil && installedVersion == nil {
            let prev = previousRuntimeURL
            if fm.isExecutableFile(atPath: prev.path), let prevVersion = version(of: prev) {
                let prevOutranksBundle = bundledVersion.map { compare(prevVersion, $0) > 0 } ?? true
                if prevOutranksBundle, rename(prev.path, target.path) == 0 {
                    NSLog("[botmux] restored previous app runtime \(prevVersion) from \(prev.path)")
                    installedVersion = prevVersion
                    targetFp = fileFingerprint(at: target)
                }
            }
        }

        if let installed = installedVersion, let seed = bundledVersion {
            let order = compare(installed, seed)
            if order > 0 {
                saveMetadata(bundledPath: bundledPath, bundledFp: bundledFp, bundledVersion: seed, targetFp: targetFp, installedVersion: installed)
                return Result(binary: target, replaced: false, version: installed)
            }
            // Same version: check file size first before streaming a byte compare,
            // so a rebuilt binary of different size never pays a 100 MB scan.
            if order == 0, let bundledFp, let targetFp, targetFp.size == bundledFp.size, filesEqual(target, bundled) {
                saveMetadata(bundledPath: bundledPath, bundledFp: bundledFp, bundledVersion: seed, targetFp: targetFp, installedVersion: installed)
                return Result(binary: target, replaced: false, version: installed)
            }
        }
        if installedVersion != nil && bundledVersion == nil {
            return Result(binary: target, replaced: false, version: installedVersion)
        }

        do {
            try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            // Copy next to the target, then rename over it: a running fleet keeps
            // its old inode, and nothing ever execs a half-written file.
            let temp = target.deletingLastPathComponent().appendingPathComponent(".botmux.\(UUID().uuidString)")
            try fm.copyItem(at: bundled, to: temp)
            // copyItem keeps the bundle's (old) mtime; stamp "now" so the host's
            // restart-pending check sees this file as newer than a running fleet.
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: temp.path)
            if rename(temp.path, target.path) != 0 {
                try? fm.removeItem(at: temp)
                throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
            }
            let replaced = installedVersion != nil
            if replaced {
                // Persisted, not passed once: the host clears it only after the
                // restart onto this build succeeded, so a failed restart or a host
                // relaunch cannot silently leave the fleet on the old build.
                fm.createFile(atPath: restartMarkerURL.path, contents: Data(ISO8601DateFormatter().string(from: Date()).utf8))
            }
            if let seed = bundledVersion {
                saveMetadata(
                    bundledPath: bundledPath,
                    bundledFp: bundledFp,
                    bundledVersion: seed,
                    targetFp: fileFingerprint(at: target),
                    installedVersion: seed
                )
            }
            return Result(binary: target, replaced: replaced, version: bundledVersion)
        } catch {
            NSLog("[botmux] could not seed app runtime at \(target.path): \(error); using the bundled binary")
            return Result(binary: bundled, replaced: false, version: bundledVersion)
        }
    }

    /// `botmux --version`, probe mode (no side effects, no update checks).
    ///
    /// Bounded by `timeout` (default 15s): the probe is a single CLI process,
    /// but a child that ignores SIGTERM or a descendant that keeps the stdout
    /// pipe open must never hang `ensureAsync` (which would block host creation
    /// and broken-runtime recovery forever). The blocking pipe read runs on a
    /// utility queue; escalation is SIGTERM at `timeout`, SIGKILL after a 3s
    /// grace; after exit the reader gets a short grace to reach EOF, and the
    /// read end is closed on the pathological pipe-hold path. Completion is
    /// therefore guaranteed within ~`timeout + grace + 2s`.
    static func version(of binary: URL, timeout: TimeInterval = 15) -> String? {
        let proc = Process()
        proc.executableURL = binary
        proc.arguments = ["--version"]
        var env = ProcessInfo.processInfo.environment
        env["BOTMUX_INSTALL_PROBE"] = "1"
        proc.environment = env
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = FileHandle.nullDevice
        let outHandle = outPipe.fileHandleForReading

        do { try proc.run() } catch {
            return nil
        }
        let pid = proc.processIdentifier
        let grace: TimeInterval = 3

        let terminateWork = DispatchWorkItem {
            if proc.isRunning { proc.terminate() } // SIGTERM
        }
        let killWork = DispatchWorkItem {
            if proc.isRunning { kill(pid, SIGKILL) }
        }
        timeoutQueue.asyncAfter(deadline: .now() + timeout, execute: terminateWork)
        timeoutQueue.asyncAfter(deadline: .now() + timeout + grace, execute: killWork)

        // Single reader on a dedicated queue so the caller's serial worker
        // queue is never pinned by a blocking pipe read. readDataToEndOfFile
        // captures the complete output once the write end closes.
        let readGroup = DispatchGroup()
        readGroup.enter()
        var readData = Data()
        DispatchQueue.global(qos: .utility).async {
            readData = outHandle.readDataToEndOfFile()
            readGroup.leave()
        }

        proc.waitUntilExit()
        terminateWork.cancel()
        killWork.cancel()

        // The direct child is dead (SIGKILL escalates if needed), so its write
        // end is closed in the normal case. Give the reader a short grace; if a
        // descendant still holds the pipe, close the read end and treat the
        // probe as inconclusive (nil) rather than waiting forever.
        let readCompleted = readGroup.wait(timeout: .now() + 2.0) == .success
        if !readCompleted {
            try? outHandle.close()
        }
        try? outHandle.close()

        guard proc.terminationStatus == 0, readCompleted else { return nil }
        let text = String(data: readData, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return text.range(of: #"^\d+\.\d+\.\d+"#, options: .regularExpression) != nil ? text : nil
    }

    /// Semver precedence (core numerically; a release outranks its pre-releases).
    static func compare(_ a: String, _ b: String) -> Int {
        func split(_ v: String) -> ([Int], String?) {
            let parts = v.split(separator: "-", maxSplits: 1).map(String.init)
            let core = parts[0].split(separator: ".").map { Int($0) ?? 0 }
            return (core, parts.count > 1 ? parts[1] : nil)
        }
        let (ca, pa) = split(a)
        let (cb, pb) = split(b)
        for i in 0..<max(ca.count, cb.count) {
            let x = i < ca.count ? ca[i] : 0
            let y = i < cb.count ? cb[i] : 0
            if x != y { return x < y ? -1 : 1 }
        }
        switch (pa, pb) {
        case (nil, nil): return 0
        case (nil, _): return 1
        case (_, nil): return -1
        case let (x?, y?): return x == y ? 0 : (x.compare(y, options: .numeric) == .orderedAscending ? -1 : 1)
        }
    }

    // MARK: - Private helpers

    private static func fileFingerprint(at url: URL) -> FileFingerprint? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (attrs[.size] as? NSNumber)?.int64Value,
              let mtime = attrs[.modificationDate] as? Date else {
            return nil
        }
        let mtimeUs = Int64((mtime.timeIntervalSince1970 * 1_000_000).rounded())
        return FileFingerprint(size: size, mtimeUs: mtimeUs)
    }

    private static func loadMetadata() -> SeedMetadata? {
        guard let data = try? Data(contentsOf: seedMetadataURL) else { return nil }
        return try? JSONDecoder().decode(SeedMetadata.self, from: data)
    }

    private static func saveMetadata(
        bundledPath: String,
        bundledFp: FileFingerprint?,
        bundledVersion: String,
        targetFp: FileFingerprint?,
        installedVersion: String
    ) {
        guard let bundledFp, let targetFp else { return }
        let meta = SeedMetadata(
            bundledPath: bundledPath,
            bundledSize: bundledFp.size,
            bundledMtimeUs: bundledFp.mtimeUs,
            bundledVersion: bundledVersion,
            targetSize: targetFp.size,
            targetMtimeUs: targetFp.mtimeUs,
            installedVersion: installedVersion
        )
        guard let data = try? JSONEncoder().encode(meta) else { return }
        try? data.write(to: seedMetadataURL, options: .atomic)
    }

    private static func filesEqual(_ a: URL, _ b: URL) -> Bool {
        guard let fa = try? FileHandle(forReadingFrom: a),
              let fb = try? FileHandle(forReadingFrom: b) else {
            return false
        }
        defer {
            try? fa.close()
            try? fb.close()
        }
        let chunkSize = 1_048_576
        while true {
            let step: Bool? = autoreleasepool {
                do {
                    let da = try fa.read(upToCount: chunkSize) ?? Data()
                    let db = try fb.read(upToCount: chunkSize) ?? Data()
                    if da != db { return false }
                    if da.isEmpty { return true }
                    return nil
                } catch {
                    return false
                }
            }
            if let done = step { return done }
        }
    }
}
