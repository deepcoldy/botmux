#!/usr/bin/env bun
/**
 * Run an ad-hoc probe / mutation harness / one-off script behind the same
 * fences the test runners use:
 *
 *   bun scripts/fenced-run.ts [--keep-user-bus] -- <command> [args...]
 *   e.g. bun scripts/fenced-run.ts -- bun /tmp/my-probe.ts
 *        bun scripts/fenced-run.ts -- npx vitest run --config /tmp/my.config.ts
 *
 * WHY: vitest.config.ts and bunfig.toml fence HOME and tmux for `vitest` /
 * `bun test`, but a probe started with `bun /tmp/probe.ts`, or a hand-written
 * vitest config without the repo's setupFiles, has NO fence. On 2026-11-06 two
 * such probes reached live state: one called enableAutostart() without a
 * redirected HOME and rewrote the real ~/.config/systemd/user/botmux*.service
 * (ExecStart=/opt/botmux, the crash watchdog then failed every 30s for 5h), and
 * a mutation harness used a custom vitest config that dropped every fence.
 *
 * What the child gets (the command is spawned fresh, so even Bun — whose
 * os.homedir() is frozen at process start — sees the fenced home):
 *   - HOME / USERPROFILE → a new temp home, plus the same CLI-home / XDG
 *     rewrites as the unit fence (test/helpers/fence-home-env.ts);
 *   - SESSION_DATA_DIR / BOTMUX_MOJO_WORKSPACE_ROOT → under the temp home, and
 *     inherited session-turn markers + the live daemon's IPC port + the turn
 *     cli-identity binding are scrubbed (scrubSessionTurnMarkerEnv);
 *   - TMUX_TMPDIR → a private existing directory, TMUX/TMUX_PANE dropped, and
 *     the tmux shim first on PATH that refuses any host socket (including the
 *     fleet's `-L botmux`); any refusal fails this run with exit 3;
 *   - the hc fence (test/helpers/hc-fence.ts): XDG_RUNTIME_DIR → a private
 *     existing short directory, a unique HC_SESSION, XDG_STATE_HOME /
 *     XDG_CONFIG_HOME under the temp home, no inherited HC_*, and `hc` /
 *     `herdr-core` shims first on PATH (BOTMUX_HC_BIN names one) that refuse
 *     the host's cores and run BOTMUX_HC_TEST_BIN; any refusal fails this run
 *     with exit 3. Deleting XDG_RUNTIME_DIR instead would send hc to
 *     /run/user/<uid>, onto the live core's socket;
 *   - unless --keep-user-bus: no DBUS_SESSION_BUS_ADDRESS, and the only
 *     XDG_RUNTIME_DIR is the hc fence's, which holds no bus, so
 *     `systemctl --user` / `busctl --user` cannot touch the real user manager
 *     (enable/stop units, stop a live session scope). botmux's own scope code
 *     sees BOTMUX_FENCED_RUN=1 (kept through strict envPolicy too) and uses only
 *     the bus variables it is given, never deriving /run/user/<uid>/bus
 *     (userSystemdBusEnv), so it cannot reach the user manager either.
 *     With --keep-user-bus the child gets the invoker's bus variables, or the
 *     bus botmux would derive when the invoker exported none; the hc shim then
 *     refuses every hc call, as XDG_RUNTIME_DIR is the host's again.
 *
 * Not covered: absolute paths the command hard-codes (e.g. /root/...), and
 * tmux or hc invoked by absolute path. Pass paths through HOME in your probe.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fenceHomeRootedEnv } from '../test/helpers/fence-home-env.js';
import {
  applyHcFenceEnv,
  createHcFence,
  hcFenceDenialError,
  readHcFenceDenials,
  teardownHcFence,
  type HcFence,
} from '../test/helpers/hc-fence.js';
import {
  applyTmuxFenceEnv,
  createTmuxFence,
  readTmuxFenceDenials,
  teardownTmuxFence,
  tmuxFenceDenialError,
  type TmuxFence,
} from '../test/helpers/tmux-fence.js';
import { scrubSessionTurnMarkerEnv } from '../src/utils/child-env.js';
import { userSystemdBusEnv } from '../src/core/session-scope.js';

export const FENCE_DENIED_EXIT = 3;

/** Ports above the base reserved for bot indices and startIpcServer's probe span. */
export const FENCED_RUN_IPC_HEADROOM_PORTS = 256;
const MAX_TCP_PORT = 65_535;
const MAX_IPC_ALLOCATION_ATTEMPTS = 32;

/**
 * Allocate a free loopback port for the fenced child's daemon IPC base. The
 * kernel-assigned port lives in the ephemeral range, so a fenced supervisor
 * fleet can never fall back onto the production segment 7950+botIndex (the
 * 2026-11-30 F1 collision: an orphaned fenced fleet held 7950/7951 and crashed
 * production bot index 0/1 for 2h16m). The socket is closed before the child
 * starts; the race window is negligible for probe workloads and the daemon's
 * probe-fallback scan handles the rare reuse.
 *
 * A free base near 65535 is not enough: daemon.ts adds botIndex and the IPC
 * listener may probe upward, neither of which can recover from an invalid port.
 * Retry high allocations until the whole reserved span fits in the TCP range.
 */
function requestOnlyLoopsbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function allocateOnlyLoopsbackPort(
  requestPort: () => Promise<number> = requestOnlyLoopsbackPort,
): Promise<number> {
  for (let attempt = 0; attempt < MAX_IPC_ALLOCATION_ATTEMPTS; attempt++) {
    const port = await requestPort();
    if (Number.isInteger(port) && port > 1024
      && port + FENCED_RUN_IPC_HEADROOM_PORTS <= MAX_TCP_PORT) return port;
  }
  throw new Error(
    `could not allocate a loopback IPC base with ${FENCED_RUN_IPC_HEADROOM_PORTS} ports of headroom`,
  );
}

export function parseFencedRunArgs(argv: readonly string[]): { keepUserBus: boolean; command: string[] } | { error: string } {
  const sep = argv.indexOf('--');
  const flags = sep === -1 ? [] : argv.slice(0, sep);
  const command = sep === -1 ? [...argv] : argv.slice(sep + 1);
  const unknown = flags.filter(flag => flag !== '--keep-user-bus');
  if (unknown.length > 0) return { error: `unknown option(s): ${unknown.join(' ')}` };
  if (command.length === 0) return { error: 'usage: bun scripts/fenced-run.ts [--keep-user-bus] -- <command> [args...]' };
  return { keepUserBus: flags.includes('--keep-user-bus'), command };
}

/** Build the child environment. Pure apart from creating the fence dirs. */
export function fencedRunEnv(
  base: NodeJS.ProcessEnv,
  home: string,
  fences: { tmux: TmuxFence; hc: HcFence },
  opts: { keepUserBus: boolean; isBusSocket?: (path: string) => boolean; ipcBasePort?: number },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  env.HOME = home;
  if (process.platform === 'win32') env.USERPROFILE = home;
  fenceHomeRootedEnv(home, env);
  applyTmuxFenceEnv(fences.tmux, env);
  applyHcFenceEnv(fences.hc, env, { home });
  // config.session.dataDir honours SESSION_DATA_DIR BEFORE the HOME-derived
  // fallback, so a redirected HOME alone does not keep a probe out of the live
  // fleet's data dir. BOTMUX_MOJO_WORKSPACE_ROOT is the same shape for mojo.
  // Both mirror what test/unit-setup.ts / test/bun-test-fence.ts do.
  env.SESSION_DATA_DIR = join(home, '.botmux', 'data');
  env.BOTMUX_MOJO_WORKSPACE_ROOT = join(home, 'mojo-workspaces');
  // Drop per-session identity/capability injected by the daemon that spawned
  // this shell: turn/chat markers, the live daemon's IPC port, the turn cli
  // identity binding. Without this a probe can talk to the real daemon / act
  // as this session even with a fenced HOME.
  scrubSessionTurnMarkerEnv(env);
  // The scrub above removes the per-session BOTMUX_DAEMON_IPC_PORT, but a
  // spawned supervisor/daemon resolves its BASE from BOTMUX_DAEMON_IPC_BASE_PORT
  // and otherwise defaults to the production 7950 segment. Give every fenced
  // run a private allocated base unless the invoker explicitly chose one.
  if (!env.BOTMUX_DAEMON_IPC_BASE_PORT && opts.ipcBasePort) {
    env.BOTMUX_DAEMON_IPC_BASE_PORT = String(opts.ipcBasePort);
  }
  if (!opts.keepUserBus) {
    delete env.DBUS_SESSION_BUS_ADDRESS;
  } else {
    if (base.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = base.XDG_RUNTIME_DIR;
    else delete env.XDG_RUNTIME_DIR;
    if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) {
      // Behind BOTMUX_FENCED_RUN botmux uses these variables as given and derives nothing.
      Object.assign(env, userSystemdBusEnv({ env: base, isSocket: opts.isBusSocket }));
    }
  }
  env.BOTMUX_FENCED_RUN = '1';
  return env;
}

async function main(): Promise<number> {
  const parsed = parseFencedRunArgs(process.argv.slice(2));
  if ('error' in parsed) {
    console.error(`fenced-run: ${parsed.error}`);
    return 2;
  }
  const home = mkdtempSync(join(tmpdir(), 'bmx-fenced-home-'));
  // Host socket dirs / hc config are detected from the INVOKING env, before it is fenced.
  const fences = { tmux: createTmuxFence(process.env), hc: createHcFence(process.env) };
  let status = 1;
  try {
    const ipcBasePort = await allocateOnlyLoopsbackPort();
    const env = fencedRunEnv(process.env, home, fences, { ...parsed, ipcBasePort });
    const [cmd, ...args] = parsed.command;
    const child = spawnSync(cmd!, args, { stdio: 'inherit', env });
    if (child.error) {
      console.error(`fenced-run: failed to start ${cmd}: ${child.error.message}`);
      status = 127;
    } else {
      status = child.status ?? 1;
    }
    const tmuxDenials = readTmuxFenceDenials(fences.tmux);
    if (tmuxDenials.length > 0) {
      console.error(`fenced-run: ${tmuxFenceDenialError(tmuxDenials).message}`);
      status = FENCE_DENIED_EXIT;
    }
    const hcDenials = readHcFenceDenials(fences.hc);
    if (hcDenials.length > 0) {
      console.error(`fenced-run: ${hcFenceDenialError(hcDenials).message}`);
      status = FENCE_DENIED_EXIT;
    }
  } finally {
    teardownTmuxFence(fences.tmux);
    teardownHcFence(fences.hc);
    rmSync(home, { recursive: true, force: true });
  }
  return status;
}

if (import.meta.main) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error('fenced-run:', err);
    process.exit(1);
  });
}
