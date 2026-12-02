# macOS Desktop App

Botmux Desktop is the Mac app for botmux. It ships with its own runtime, so you **don't need Node or a global `botmux` command**. Double-click it to start the background service, browse the Dashboard, and read logs.

It's a good fit when:

- You run botmux on a Mac and want a window with start / stop buttons instead of remembering commands.
- You'd rather not deal with Node versions on your machine.
- You want botmux to start in the background when you log in to your Mac.

> For Linux servers or dev boxes, keep using the command-line install in [Quick Start](/en/quickstart). The desktop app is macOS only.

## How it relates to the CLI

| | Desktop app | CLI (curl / npm install) |
|---|---|---|
| Runtime | Bundled in the app, same version as the app | The `botmux` program you installed |
| Config, sessions, logs | All in `~/.botmux` | All in `~/.botmux` (**the same one**) |
| Bot processes | Started by the app's runtime | Started by `botmux start` |

Both sides read and write **the same `~/.botmux`**: bot config (`bots.json`), sessions, logs, and the background process records are shared. Moving from the CLI to the desktop app doesn't require reconfiguring your bots.

But **only one side can manage the bots at a time**. When the app opens it first identifies which install is running the fleet: it follows a locatable CLI install, and only takes over with its bundled runtime when the owner cannot be located; see [What happens when the app opens](#what-happens-when-the-app-opens).

## Install

1. Open [GitHub Releases](https://github.com/deepcoldy/botmux/releases) and find the latest stable release.
2. Download `Botmux-<version>-mac-universal.dmg` (or the `.zip` with the same name) from the assets.
   - It's a Universal build: works on both Intel and Apple silicon (M-series) Macs.
   - The package is signed and notarized by Apple, so macOS won't block it when you open it.
3. Open the DMG and drag **Botmux** into the Applications folder.
4. Launch Botmux from Applications or Launchpad.

> Only stable releases include the desktop package. Preview builds such as `-canary` or `-beta` are CLI only. The package is attached after the release is published, so it may not show up during the first few minutes.

**Before you start**: the AI CLIs you plan to use (such as `claude` or `codex`) still need to be installed and logged in from a terminal, and tmux is required by default. See [Prerequisites](/en/prerequisites). The app reads the PATH from your shell config (zsh / bash / fish profile and rc files), so any command your terminal can find, the app's bots can find too.

## First run

**You've used the CLI before**: just open the app. The app reads the records in `~/.botmux`: if the CLI fleet is running and its launcher can be located (the standalone binary the curl installer puts at `~/.botmux/bin/botmux`, an npm/pnpm global install, or a source checkout), the app **follows** it and routes start/stop/restart through the CLI's own program; if the CLI is not currently running, the app starts the fleet with its bundled runtime; it only takes over with the bundled runtime when a fleet is running but its launcher cannot be located.

**You've never configured a bot**: just double-click the app — no terminal or pre-installed CLI needed. The app automatically starts a local-only (`127.0.0.1`) dashboard and opens the "Add Bot" wizard:

- **Feishu QR scan** (recommended): scan once in Feishu to automatically create the app, configure permissions, and bring the bot online.
- **Manual App ID / Secret**: if you already have a Feishu or Lark Open Platform app, switch to "Manual App ID / Secret" and enter the credentials and administrator.
- **Local only**: create a local bot without connecting to Feishu.

Once the first bot is saved, the app brings it online and transitions to Running automatically — no app restart needed. If you quit the app before configuring any bot, the local onboarding service is cleanly stopped too. You can add more bots any time via "Add bot" in the top bar.

## Everyday use

The app has three areas:

| Area | What it does |
|---|---|
| Left sidebar | Dashboard pages (Overview, Sessions, Groups, Schedules, Bot Profiles, etc.); at the bottom, the runtime status, "Start / Stop / Restart" buttons, and the "Launch app at login" switch |
| Top bar | Online daemons, items needing attention, configured bots; "Create session", "Add bot", "Docs", "Logs", "Open folder"; 中 / EN switch |
| Center | The embedded Dashboard, used exactly like in a browser; see [Dashboard](/en/dashboard) |

Common tasks:

| I want to… | Do this |
|---|---|
| Start / stop / restart all bots | The buttons in the bottom-left corner, or Start / Stop / Restart Botmux in the menu bar icon |
| Read logs | "Logs" in the top bar; pick a process in the drawer and copy with one click. "Open folder" opens `~/.botmux/logs` |
| Run automatically after logging in | Turn on "Launch app at login". The app starts quietly in the background and brings the bots up |
| Close the window | The red close button only **hides the window**; bots keep running. Click the menu bar icon to reopen it |

The menu bar icon's menu:

```
Show Console        Open the window
Start Botmux        Start
Stop Botmux         Stop
Restart Botmux      Restart
Open Logs           Open the logs folder
Open Botmux Home    Open ~/.botmux
Quit App            Quit the app
```

> "Quit App" only quits the app itself; it **does not stop the bots**. To stop them too, click "Stop" before quitting.

## What happens when the app opens

On launch, the app checks who is currently running the bots and keeps using whichever launcher it can locate:

| Current state | What the app does |
|---|---|
| Nothing running | Starts them with the bundled runtime |
| Already run by the app | Nothing; it just shows the status |
| The bots are managed by the CLI `botmux` and its launcher can be located (the standalone binary the curl installer puts at `~/.botmux/bin/botmux`, an npm/pnpm global install, or a source checkout) | The app **follows** that CLI install: the footer indicates that it is following the installed botmux CLI and has not taken over, and start/stop/restart run through the CLI's own program without replacing its core processes |
| A botmux fleet is running but its launcher cannot be located (for example the launcher file was deleted) | The footer reports that a runtime started by another botmux installation was detected but its launch method could not be located; when bots are configured or a daemon is online, the app recovers with its bundled runtime via the takeover flow below |

A takeover (the last case above, or an explicit switch to the app runtime) is a **normal handover**; your CLI install isn't being broken:

- Nothing in `~/.botmux` is deleted or changed.
- Like a regular `botmux restart`, sessions in progress are restored after the restart.
- Only botmux's own core processes are replaced; plugin services are left alone.

Automatic takeover only triggers when bots are configured or a daemon is online. The extreme 0-bot onboarding record (empty `bots.json`, dashboard process only) does not meet the trigger condition: run `botmux stop` in a terminal to clear the record, reopen the app, and use the Add Bot wizard.

Also, **while the app is open**, if you run `botmux restart` / `botmux start` in a terminal: as long as that CLI install can be located, the app notices within a few seconds and keeps following it; if the runtime becomes unlocatable, the app runs the takeover flow above. This keeps two versions from connecting to the same bots at once.

## Switching back to the CLI

To manage the bots with the `botmux` command in your terminal again:

1. Click "Stop" in the app (optional, but saves one restart).
2. Turn off "Launch app at login" so the app shell doesn't stay resident at your next login (with the current behavior it would follow a locatable CLI instead of taking over, but keeping both shells resident is unnecessary).
3. Choose "Quit App" from the menu bar icon (or press ⌘Q).
4. In a terminal, run `botmux start` (if you stopped first) or `botmux restart` (if you didn't).

As long as the app isn't open, the CLI keeps managing the bots. If you open the app again later, it identifies the install and follows or takes over using the rules above.

> If both autostarts are on (the app's "Launch app at login" and the CLI's `botmux autostart enable`), the CLI brings the bots up at login first; the current app recognizes and follows that CLI install, usually without an extra restart. Keep just one autostart to avoid both shells staying resident: if you use the app, run `botmux autostart disable`; if you use the CLI, turn off the app's switch.

## Upgrading

Download the new DMG, drag the new Botmux into Applications to replace the old one, and open the app.

After replacing the DMG and reopening the app: if the app's bundled runtime manages the fleet, click "Restart" once in the bottom-left corner to pick up the new bundled runtime (in-progress sessions are restored automatically); if the app is following a CLI install, upgrading the app does not touch that CLI — upgrade the CLI separately with `botmux update` or by re-running the curl install script, and the two versions may differ. Desktop upgrades follow the app only.

## FAQ

**The app keeps showing "Needs attention" and the dashboard won't load?**
Open "Logs" in the top bar first. Common causes: `~/.botmux/bots.json` is malformed (the bottom-left corner tells you which entry is wrong), or the app is identifying an external fleet / running a takeover; wait a few seconds.

**Bots say they can't find `claude` / `codex`?**
The app uses the PATH from your shell config. First make sure `which claude` works in a freshly opened terminal. If you installed the CLI or changed your shell config after the app was opened: quit the app ("Quit App" in the menu bar), open it again, then click "Restart" so the bots pick up the new PATH. Reopening the app alone isn't enough, because quitting the app doesn't stop the running bots.

**The app quits right after opening?**
Usually the app bundle is incomplete (for example, an interrupted copy). Download the DMG again and reinstall over it.

**Bots still reply after I quit the app?**
That's expected. Quitting the app doesn't stop the service; click "Stop" first.

**Can I use the desktop app and the CLI together?**
You can keep both installed and they share the same config. When the app opens it identifies the running install: if the CLI can be located it follows it (the start/stop/restart buttons actually invoke the CLI's own program, and its core processes stay managed by the CLI); it only takes over with its bundled runtime when the owner cannot be located. After you quit the app, the CLI keeps managing the fleet. CLI commands that only look and don't change anything (such as `botmux status` or `botmux logs`) work any time.
