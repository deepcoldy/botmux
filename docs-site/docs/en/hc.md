# hc Session Backend (herdr-core)

[herdr-core](https://github.com/herdrdev/herdr-core) (command `herdr-core` / `hc`) is a headless terminal server: a long-running core process hosts the terminals, and clients create, read and attach to them over a local socket. With `hc` as the botmux session backend, the CLI runs in an hc terminal: it survives daemon restarts, the in-browser Web Terminal works as usual, and you can attach to the same session from a local terminal with `botmux list`.

First, check whether it fits:

| You want | Use hc? |
|---|---|
| Many sessions on one machine, with the tmux server saturating a CPU core | Yes |
| A long-lived CLI that survives daemon restarts, plus the Web Terminal | Yes, same as tmux |
| A file sandbox (`sandbox`) | Yes, same as tmux |
| `/adopt` an existing terminal session | No, use tmux / Herdr / Zellij |
| A daemon running on macOS | Yes, using the officially signed herdr-core archive |

The default backend is still tmux, but **when tmux is missing, fails its probe, or is blocked by the runtime, botmux automatically prepares and falls back to hc**. hc is integrated out of the box and can also be selected explicitly. A session is refused only when both tmux and hc are unavailable.

## Why switch

With tmux, every session is handled by one single-threaded tmux server, and botmux also polls each screen to read it. With many sessions that server process becomes the bottleneck. In a load test with 200 terminals each redrawing 5 times a second, the tmux server used about 32% of a CPU core, and about 59% counting botmux's screen polling; under the same load hc used about 8% and 11%. At 20 redraws a second tmux capped out around 66%, while hc used about 33–36%.

hc pushes output to botmux, which keeps a local screen mirror, so reading a screen no longer means polling every session. With only a few sessions there is no noticeable difference; staying on tmux is fine.

## 1. Get herdr-core

The minimum supported version is **herdr-core 0.1.19** on **Linux or macOS**; the integrated pinned release is **0.1.23**.

botmux looks for the executable in this order and uses the first one it finds:

1. The absolute path in `BOTMUX_HC_BIN`. When set, only that path is probed; a failure never falls through or triggers a download.
2. The embedded/managed `bin/herdr-core` under the botmux data root (default `~/.botmux/bin/herdr-core`; it moves with a custom data directory).
3. `herdr-core` on `PATH`.
4. `hc` on `PATH`.

If none is usable, botmux releases the embedded 0.1.23 asset or downloads that exact platform archive. Both the archive and binary must match their pinned SHA256 digests, `--version` must pass, and installation into location 2 is atomic. Linux binaries are fully static (one binary serves glibc and musl); macOS uses the officially signed archive. Unowned existing binaries are never overwritten, and your own `~/.local/bin/hc` is never modified.

To pin your own binary, set `BOTMUX_HC_BIN` to its absolute path. As the **same system user** that runs the daemon, you can check:

```bash
/path/to/herdr-core --version   # should print hc 0.1.19 or newer
```

Checking the version starts no core; don't use this binary to run other subcommands by hand, for the reason given under "botmux's private core" below.

## 2. Turn on hc

**For a single bot (recommended)**, either way works:

- Dashboard → **Bot config** → set the bot's **Backend type** to `hc`. It applies to new sessions; running sessions keep their original backend.
- Add `backendType` to the bot in `~/.botmux/bots.json`:

  ```json
  {
    "name": "codex-hc",
    "cliId": "codex",
    "backendType": "hc"
  }
  ```

  Then run `botmux restart`.

**As the default for the whole deployment**: set this in `~/.botmux/.env`, then `botmux restart`.

```bash
BACKEND_TYPE=hc
```

A per-bot `backendType` takes priority over this global default.

Before every new hc session, botmux checks that herdr-core runs and is new enough. A default-tmux session checks tmux first and falls back to hc only when tmux is unavailable and there is no tmux session to reattach. It logs the fallback and freezes the effective backend and terminal address. If both are unavailable, startup is refused with both diagnoses.

The daemon also prepares and checks hc at startup: when tmux is unavailable but hc works, startup continues with an automatic-fallback notice. It hard-fails only when tmux and hc are both unavailable, or when every bot and active session is explicitly pinned to an unusable hc.

Historical `backendType: "pty"` / `BACKEND_TYPE=pty` values are normalized to hc with a one-time warning. New and edited configurations no longer offer pty.

The Dashboard backend selector lists only valid backends in both light and dark themes:

![Session backend selector in the light theme](/img/hc-backend-dashboard-light.png)
![Session backend selector in the dark theme](/img/hc-backend-dashboard-dark.png)

:::warning Check old sessions before switching
Each session remembers the backend it was created with, so changing a bot's `backendType` does not move existing sessions. The exception is sessions created by very early versions that never recorded a backend: they follow the bot's new setting, their original tmux session can no longer be reattached, and the next message cold-starts them.
:::

## 3. botmux's private core

botmux uses only its own hc core, fully separate from any hc you use yourself:

| Item | botmux's core |
|---|---|
| Core name (`HC_SESSION`) | `botmux` |
| Socket | `$XDG_RUNTIME_DIR/herdr-core/botmux.sock` when set. Otherwise `/run/user/<uid>/herdr-core/botmux.sock` on Linux, or `~/.botmux/hc/botmux.sock` under the botmux data root on macOS |
| Config directory | `~/.botmux/hc/config`; botmux writes its `herdr-core/config.toml` |
| State directory | `botmux.state` next to the socket |

- botmux never reads, connects to or modifies your own core (usually `default`) or the config in `~/.config/herdr-core`.
- When botmux calls hc it drops inherited `HC_*` variables and sets the items above explicitly, so `HC_SESSION` or `HC_SOCKET` in your shell cannot steer a session to another core.
- All bot daemons of the same system user share this one core. Every terminal carries its session's full ID as a label, and botmux checks that label before reattaching or closing, so it never touches another session's terminal.
- The CLI inside a terminal sees the daemon's own `XDG_CONFIG_HOME` / `XDG_STATE_HOME`, not the private directories botmux gives the core.
- The socket path is limited to 107 bytes. If `XDG_RUNTIME_DIR` is too long, new sessions are refused with a hint to use a shorter directory.

:::warning Don't run hc commands against botmux's socket by hand
Any hc command starts a core by itself when it cannot connect, and the new core passes the environment of the process that started it to every later terminal. Running hc by hand against botmux's socket can therefore start botmux's core with your shell's environment, including any `HC_*` settings in it. Use `botmux list` to look at or attach to sessions: it drops `HC_*` variables and pins botmux's private config when it calls hc, and checks that a terminal belongs to the session before attaching.
:::

## 4. Enter the same session locally

```bash
botmux list
```

The list shows the actual backend of each session; hc sessions show as `hc: bmx-xxxxxxxx`. Select one and press Enter to attach; press **Ctrl+\\** to detach (detaching leaves the session running). A suspended session is resumed first.

Before attaching, botmux asks the core directly whether the terminal is still live and labelled for this session, then attaches to that verified terminal address. It refuses, instead of opening an empty shell that pretends to be the original CLI, when:

- botmux's core is not running;
- the terminal has ended or no longer exists;
- a terminal with the same name belongs to another session.

On macOS, the **💻 Open …** button on Feishu cards uses the same ownership check when attaching to an hc session.

In the Dashboard, enable **Automatically create Herdr tabs** under **Bot Config → Advanced → Session backend**, or set `"hcHerdrTabs": true` on that bot in `bots.json`. The setting defaults to off and applies to hc sessions. When a session starts or a new worker reattaches, botmux registers one Tab per topic in a native Space grouped by working directory on its private core.

New tabs use the Botmux session title, falling back to the hc session name (`bmx-<first eight characters of the session ID>`). Registration works before Herdr App connects. Add the private core as a Machine in Herdr App to see the registered tabs. Turning it off applies when a session next starts or a new worker reattaches. Existing tabs can be managed in Herdr App, and a parked tab stays parked if the same worker reconnects. Botmux manages terminal recovery.

## 5. Session lifecycle

Each session maps to an hc terminal with a fixed name, `bmx-<first 8 characters of the session ID>`, labelled with the full session ID.

| What happened | The CLI | What botmux does |
|---|---|---|
| `botmux restart` | Keeps running | Reattaches without restarting the CLI |
| The hc core restarts or crashes | Keeps running | Reconnects, checks the terminal is still this session's, reattaches and refreshes the screen |
| The machine rebooted and the terminal is gone | Already exited | Keeps the session record; the next message resumes the previous conversation |
| `/close`, the close button, or `botmux delete` | Ended | Ends and removes the terminal after checking its label; a terminal with a different label is left alone |

If you run `botmux delete` while the daemon is offline and the terminal's label does not match, herdr-core is unavailable, or the query gives no answer, the delete is refused and the session is kept, rather than marking it closed and leaving an unmanaged CLI behind.

The core (socket) a terminal lives on is recorded when the session is first created. Even if the daemon's environment changes later (for example a different `XDG_RUNTIME_DIR`), botmux still looks for it on that original core.

On Linux, hc runs the core and its terminals in systemd user units when `XDG_RUNTIME_DIR` is `/run/user/<uid>`. For local macOS sessions, hc starts the core through launchd.

:::warning Upgrading herdr-core
Replacing the binary on disk does not replace a core that is already running. If the running botmux core is older than 0.1.19, new sessions are refused, and the error names that core's socket and pid. botmux does not restart it for you, because ending the core ends every terminal in it; once you have confirmed no session needs keeping, end that process and try again.
:::

## 6. Differences from tmux and limitations

- **No `/adopt`**: botmux does not scan terminals in hc. To adopt an existing external session, use tmux / Herdr / Zellij.
- **No tmux copy mode**: scrolling in the Web Terminal comes from the browser's own scrollback; when a worker reattaches it restores up to about 3000 lines of history.
- **Terminal size between workers**: while no worker is attached (for example during the few seconds of a daemon restart), the terminal stays at 160×50 instead of being resized.
- **Strict process environment, `launchShell`, and removing session environment variables** all take effect in the terminal's launch script, the same as with tmux.

## 7. Pending upstream fixes

botmux works around the following; once they are fixed upstream the workarounds can go:

- An observer attaching or detaching resets the terminal size to the core's default ([herdrdev/herdr-core#199](https://github.com/herdrdev/herdr-core/pull/199)).
- A core with a different state directory unconditionally removes an existing socket before binding, taking over from the core that is serving it ([herdrdev/herdr-core#200](https://github.com/herdrdev/herdr-core/pull/200)). botmux therefore pins the state directory next to the socket.
- Attaching with history adds one extra blank line where the history meets the screen.
- Features still under discussion upstream: turning off "start a core when none answers", removing environment variables when creating a terminal, and an input client that does not take over the size.

## 8. Troubleshooting

| Symptom | Check first |
|---|---|
| New sessions fail with herdr-core unavailable | As the daemon's user, run `~/.botmux/bin/herdr-core --version` (or wherever you put it) and confirm it prints `hc 0.1.19` or newer; when `BOTMUX_HC_BIN` is set, only that path is used |
| The core is reported older than 0.1.19 | See "Upgrading herdr-core" above |
| The runtime directory is missing or the socket path is too long | Check `XDG_RUNTIME_DIR` in the daemon's environment: the directory must exist and the path must be short enough |
| `botmux list` says the terminal has ended or no longer exists | Send the session a message in Feishu; it resumes the previous conversation, and you can attach after that |
| Your own `hc ls` doesn't show `bmx-*` terminals | Expected: they live in botmux's private core, not in your `default` core |

## For contributors

The default unit tests don't need herdr-core. Cases that start a real hc need a 0.1.19+ binary in `BOTMUX_HC_TEST_BIN` and are skipped without one; they all run in a private temporary `XDG_RUNTIME_DIR` and never reach the real sockets under `/run/user/<uid>`.
