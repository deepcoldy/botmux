# macOS Desktop App

Botmux Desktop is a native Swift + WKWebView Mac app. It bundles the standalone `botmux` binary, so you **don't need Node or a pre-installed `botmux` CLI**. Double-click it to set up your first bot, manage the background service, browse the Dashboard, and read logs.

It's a good fit when:

- You run botmux on a Mac and want a lightweight native window and menu-bar icon instead of memorizing CLI commands.
- You'd rather not manage Node versions or multiple global CLI installs.
- You want botmux to start silently when you log in to macOS and keep its runtime up to date automatically.

> System requirement: **macOS 13.0 (Ventura) or later** (separate Apple Silicon `arm64` and Intel `x64` builds). For Linux servers or dev boxes, keep using the command-line install in [Quick Start](/en/quickstart).

## How it relates to the CLI

| | Desktop app (native `Botmux.app`) | CLI (curl / npm install) |
|---|---|---|
| Runtime | Seeded from the app bundle into `~/.botmux/app-runtime/botmux` (self-updatable in place) | The `botmux` binary/package you installed |
| Config, sessions, logs | All in `~/.botmux` | All in `~/.botmux` (**the same directory**) |
| Terminal / Agent CLI | Automatically maintains `~/.botmux/bin/botmux` shim when missing or dangling (never overwrites a working CLI) | Existing global command |
| Bot processes | Managed by the app runtime, or coexists with an external CLI | Started by `botmux start` |

Both sides share **the same `~/.botmux`**: bot configuration (`bots.json`), sessions, logs, and fleet state are identical. Moving between the CLI and the desktop app requires no reconfiguration, and agents/terminals work out of the box with `botmux`.

But **only one side can manage the bots at a time**. When the app opens it first identifies which install is running the fleet: an older locatable packaged CLI is aligned to the app runtime on first launch; a source checkout or a newer CLI is followed instead; a runtime whose launcher cannot be located requires a manual align/takeover. See [What happens when the app opens](#what-happens-when-the-app-opens-alignment--cli-coexistence).

## Install

1. Open [GitHub Releases](https://github.com/deepcoldy/botmux/releases) and find the latest stable release.
2. Download the package matching your Mac's architecture (`.dmg` or `.zip`):
   - **Apple Silicon (M1 / M2 / M3 / M4, etc.)**: `Botmux-<version>-mac-arm64.dmg`
   - **Intel Mac**: `Botmux-<version>-mac-x64.dmg`
   - Both the app bundle and its embedded CLI are signed with Apple Developer ID and notarized, so Gatekeeper opens them cleanly. The embedded CLI pins identifier `com.botmux.cli` so macOS TCC permissions survive runtime self-updates.
3. Open the DMG and drag **Botmux** into the **Applications** folder.
4. Launch Botmux from Applications or Launchpad (single-instance lock prevents duplicate windows and brings the existing window forward on reopen).

> Only stable releases ship desktop packages. Preview tags (`-canary`, `-beta`, `-rc`) are CLI only. Desktop packages attach asynchronously after the release is published, so they may take a few minutes to appear.

**Before you start**: the AI CLIs you plan to use (such as `claude` or `codex`) still need to be installed and logged in from a terminal, and tmux is required by default. See [Prerequisites](/en/prerequisites). The app probes your login shell PATH (zsh / bash / fish), so commands available in your terminal are available to bots started by the app.

## First run

**You've never configured a bot**: just double-click the app — no terminal or pre-installed CLI needed. The app automatically starts a local-only (`127.0.0.1`) onboarding dashboard and opens the "Add Bot" wizard:

- **Feishu QR scan** (recommended): scan once in Feishu to automatically create the app, configure permissions, and bring the bot online.
- **Manual App ID / Secret**: if you already have a Feishu or Lark Open Platform app, switch to "Manual App ID / Secret" and enter credentials and administrator details.
- **Local only**: create a local bot without connecting to Feishu.

Once the first bot is saved, the service starts it and transitions to Running automatically — no app restart needed. If you quit before configuring any bot, the local onboarding service is cleanly stopped too.

**You've used the CLI before**: just open the app. It reads the existing bots and run records in `~/.botmux` and aligns to or follows them according to the version rules below.

## Everyday use

- **When running**: the window renders the full Web Dashboard directly (Overview, Sessions, Groups, Schedules, Bot Profiles, Settings, bundle/media export downloads, and 中 / EN switch), identical to the browser experience; see [Dashboard](/en/dashboard).
- **When stopped / unconfigured / degraded**: the window shows a lightweight native status page with Start / Restart / Align / Update Runtime / View Logs / Logs Folder / Launch at Login controls and a 中 / EN toggle. If a legacy CLI LaunchAgent (`~/Library/LaunchAgents/com.botmux.daemon.plist`) is detected, both the status page and the menu bar warn you to run `botmux autostart disable` to avoid duplicate login launches.

Common tasks:

| I want to… | Do this |
|---|---|
| Start / stop / restart all bots | Use **Start Botmux / Stop / Restart** in the menu bar icon, or the buttons on the status page |
| Read logs | Click **Open Logs Folder** (`~/.botmux/logs`) in the menu bar, or **View Logs** on the status page |
| Run automatically at login | Enable **Launch at Login** (native macOS `SMAppService`). The app launches silently in the menu bar and brings the service up |
| Close the window | The red close button only **hides the window**; bots keep running in the background. Click the menu bar icon or reopen the app to bring it back |
| Switch UI language | Click **EN / 中文** in the status page header to switch both the status page and native menus (defaults to macOS system language) |

Menu bar icon menu (automatically localized in Chinese or English):

```
Botmux · Running (N/M online)
App Runtime <version>
──────────────────────────
Check for Updates / Update Runtime to <ver> / Download Botmux.app <ver>…
──────────────────────────
Show Console
Start Botmux / Stop / Restart
──────────────────────────
Launch at Login
Open Logs Folder
Open ~/.botmux
──────────────────────────
Quit Botmux (⌘Q)
```

> **Quit Botmux** exits the desktop shell only; it **does not stop configured bots** (just like closing a terminal after `botmux start`). Click **Stop** first if you want the bots stopped too.

## What happens when the app opens (alignment & CLI coexistence)

On launch, the app checks `~/.botmux/app-runtime/botmux` and any running fleet, and keeps using whichever launcher it can locate:

| Current state | What the app does |
|---|---|
| Nothing running | Starts with `~/.botmux/app-runtime/botmux` (or local onboarding if 0 bots configured) |
| Already run by the app runtime | Shows the Dashboard directly; if a newer `Botmux.app` was just installed, smoothly restarts onto the new runtime |
| Run by an **older, locatable packaged CLI** (the standalone binary the curl installer puts at `~/.botmux/bin/botmux`, or an npm/pnpm global install), with configured bots or an online daemon | On first app launch it automatically aligns the fleet to the app runtime (a normal handover: sessions restore automatically, config is untouched); the app runtime manages the fleet afterwards |
| Run by a **git source checkout** or a **newer CLI** | **Never silently hijacks or downgrades**; it keeps following that install, routes start/stop/restart through its own program, and offers manual align / update actions in the menu bar and status page |
| A botmux fleet is running but its launcher cannot be located (for example the launcher file was deleted) | It does not take over automatically; the menu-bar menu shows a **Switch to App Runtime (Restart Fleet)** entry to recover with the bundled runtime manually (when bots are configured or a daemon is online). The status page's **Align** button covers the older locatable-CLI row above |

An alignment or takeover is a **normal handover**; your CLI install isn't being broken:

- It never deletes or changes the configuration in `~/.botmux`.
- In-progress sessions resume after the restart, just like with `botmux restart`.
- Only botmux's own core processes are replaced; plugin services are unaffected.

Automatic alignment only triggers when bots are configured or a daemon is online. The extreme 0-bot onboarding record (empty `bots.json`, dashboard process only) does not meet the trigger condition: run `botmux stop` in a terminal to clear the record, reopen the app, and use the Add Bot wizard.

CLI shim (`~/.botmux/bin/botmux`):

- On an app-only machine, the app creates `~/.botmux/bin/botmux` pointing to `~/.botmux/app-runtime/botmux`, and adds `~/.botmux/bin` to your shell profile at most once when no `botmux` is already on PATH (it does not rewrite the entry if you remove it yourself).
- If a working external CLI install already owns `~/.botmux/bin/botmux`, the app leaves it untouched and only repairs missing or dangling launchers.

Also, **while the app is open**, if you run `botmux restart` / `botmux start` in a terminal, a locatable install is re-detected within a few seconds: a source checkout or newer CLI keeps being followed; an older packaged CLI is handled by the alignment rules above. This keeps two versions from connecting to the same bots at once.

## Upgrading & runtime self-updates

The **runtime** and the **native shell** update independently:

- **In-app / automatic runtime updates**:
  - Shares the single `maintenance.autoUpdate` setting (in Dashboard Settings or `~/.botmux/config.json`): when enabled, updates apply on the daemon schedule (or automatically by the app when the fleet is not app-managed); when disabled, the menu bar shows a `●` badge and a macOS notification so you can click **Update Runtime** or **Check for Updates** to upgrade `~/.botmux/app-runtime/botmux` in place **without re-downloading a DMG**.
  - Every runtime update enforces cryptographic verification (SHA-512 for registry packages, fail-closed `.sha256` for GitHub Releases — a missing checksum rejects the update), keeps a `botmux.prev` backup before swapping, and automatically rolls back to the previous working runtime if post-swap probing or fleet restart fails.
- **App shell updates**:
  - When a newer `Botmux.app` shell is published for your architecture (`arm64` or `x64`), the menu bar and notifications offer **Download Botmux.app `<version>`…**. Download the new DMG and drag it into Applications to replace the old bundle.
  - After replacing the DMG and reopening the app: if the app runtime manages the fleet, the app seeds the new build into `~/.botmux/app-runtime` and smoothly restarts onto it (in-progress sessions are restored automatically); if the app is following a CLI install, upgrading the shell does not touch that CLI — upgrade the CLI separately with `botmux update` or by re-running the curl install script, and the two versions may differ.

## Switching back to the CLI

To manage bots purely from the terminal again:

1. Click **Stop** in the menu bar (optional, avoids an extra restart).
2. Turn off **Launch at Login** in the menu bar or status page.
3. Choose **Quit Botmux** (or press ⌘Q).
4. In a terminal, run `botmux start` (if you stopped first) or `botmux restart` (if still running).

As long as the app isn't open, the CLI keeps managing the bots; if you open the app again later, it identifies the install and follows, aligns, or takes over using the rules above.

> Keeping both **Launch at Login** and the CLI's `botmux autostart enable` active brings the CLI up at login first; the current app recognizes locatable CLI installs (a source checkout or newer CLI is followed; an older packaged CLI is aligned by the rules) and usually avoids an extra restart. Keep just one autostart to avoid both shells staying resident: run `botmux autostart disable` when using the desktop app, or turn off **Launch at Login** when using the CLI.

## FAQ

**The app stays on "Needs Attention" and the dashboard won't open?**
Open **View Logs** on the status page or **Open Logs Folder** from the menu bar. Common causes include malformed `~/.botmux/bots.json` or a port conflict; if the app is identifying an external fleet or running an alignment handover, wait a few seconds.

**Bots say they can't find `claude` / `codex`?**
The app inherits PATH from your login shell config. Verify `which claude` works in a new terminal; if you installed a CLI or edited your shell config after opening the app, quit (`⌘Q`), reopen the app, and click **Restart** so the background service picks up the new PATH.

**Bots still reply after I quit the app?**
Expected by design. Quitting the shell leaves the background service running; click **Stop** first to shut bots down.

**Can I use both the desktop app and the CLI?**
Yes. Both share `~/.botmux`, read-only commands (`botmux status`, `botmux logs`) work anytime, and the app maintains `~/.botmux/bin/botmux` for terminals and agents. When the app opens it identifies the running install: a locatable source checkout or newer CLI is followed (the start/stop/restart buttons actually invoke that CLI's program, and its core processes stay managed by the CLI); an older packaged CLI is aligned to the app runtime on first launch by the rules above; an unlocatable launcher can be aligned manually. After you quit the app, the CLI keeps managing the fleet.
