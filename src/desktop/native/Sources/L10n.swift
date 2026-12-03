import Foundation

/// Lightweight zh/en localization for the native macOS shell.
/// Precedence: `BOTMUX_DESKTOP_LANG` env override → saved user choice → system preferred language.
enum L10n {
    private static let defaultsKey = "desktop.lang"

    static var isChinese: Bool {
        if let forced = normalized(ProcessInfo.processInfo.environment["BOTMUX_DESKTOP_LANG"]) {
            return forced == "zh"
        }
        if let saved = normalized(UserDefaults.standard.string(forKey: defaultsKey)) {
            return saved == "zh"
        }
        let preferred = Locale.preferredLanguages.first?.lowercased() ?? "en"
        return preferred.hasPrefix("zh")
    }

    static var langCode: String {
        isChinese ? "zh" : "en"
    }

    static func setLanguage(_ code: String) {
        if let value = normalized(code) {
            UserDefaults.standard.set(value, forKey: defaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: defaultsKey)
        }
    }

    static func t(_ zh: String, _ en: String) -> String {
        isChinese ? zh : en
    }

    private static func normalized(_ raw: String?) -> String? {
        guard let lowered = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !lowered.isEmpty else { return nil }
        if lowered.hasPrefix("zh") { return "zh" }
        if lowered.hasPrefix("en") { return "en" }
        return nil
    }
}
