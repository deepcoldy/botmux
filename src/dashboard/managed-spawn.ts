// Child processes the dashboard forks on the HOST: `botmux start-bot/stop-bot`
// (onboarding brings a bot online without a fleet restart), the global
// npm/pnpm/bun install behind the update button, and — for a local-dev
// checkout — the `git pull` / `bun run build` steps behind the local update button.
//
// One shared rule, and the reason this lives in its own module: every one of
// them runs with `redactChildEnv(process.env)`, never raw process.env. The
// dashboard holds the Feishu H5 login family by design (index-dashboard.ts is
// the only channel for it, APP_SECRET included) plus whatever the host
// environment carries; a global install additionally runs arbitrary npm
// lifecycle scripts, and `start-bot` hands its env to pm2, which persists it
// into the managed app's metadata and dump.pm2. Neither has any consumer for
// those credentials.
//
// Extracted from dashboard.ts so the env each child actually receives can be
// asserted in a test — dashboard.ts is a side-effect module (importing it binds
// ports and starts probes), so nothing inside it is reachable from a unit test.
import { spawn, spawnSync } from 'node:child_process';
import { botmuxCliEntry } from '../utils/install-info.js';
import { resolveCliSpawn } from '../core/self-spawn.js';
import { globalInstallUpdateCwd } from '../core/maintenance.js';
import { redactChildEnv } from '../utils/child-env.js';
import type { GlobalInstallPlan } from '../utils/global-install.js';

export interface BotLifecycleSpawnResult {
  ok: boolean;
  message?: string;
  /** Parsed start/stop-bot state; revert-direct requires a fresh incarnation. */
  state?: string;
  freshIncarnation?: true;
  generation?: number;
}

/** Kill a lifecycle CLI and any dependency installer it spawned. */
export function killBotLifecycleProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  try {
    if (pid && pid > 0 && process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    }
    if (pid && pid > 0) {
      process.kill(-pid, 'SIGKILL');
      return;
    }
  } catch { /* fall through to the direct child / already exited */ }
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
}

/** `botmux <verb>-bot <appId> --json` with a redacted env. */
function spawnBotLifecycleCli(
  verb: 'start-bot' | 'stop-bot',
  appId: string,
  timeoutMs: number,
  timeoutLabel: string,
  okMessage: (processName: string) => string,
  requireFreshIncarnation = false,
): Promise<BotLifecycleSpawnResult> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let settled = false;
    const done = (r: BotLifecycleSpawnResult) => { if (!settled) { settled = true; resolve(r); } };
    try {
      const { command, args } = resolveCliSpawn(botmuxCliEntry(), [
        verb,
        appId,
        '--json',
        ...(requireFreshIncarnation ? ['--require-fresh-incarnation'] : []),
      ]);
      const child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // NOT process.env: this child re-enters the botmux CLI, which invokes
        // pm2 — pm2 bakes the caller env into the managed app and into
        // dump.pm2, so a raw copy would persist the dashboard's H5 APP_SECRET
        // on disk and hand it to every bot daemon. The fresh daemon resolves
        // its own settings from ~/.botmux/.env (index-daemon.ts) and bots.json.
        env: redactChildEnv(process.env),
        // Run from HOME, not the dashboard's cwd (pm2 `cwd: PKG_ROOT`): a global
        // package update replaces that dir, so a still-running dashboard would spawn
        // start-bot in a deleted directory (uv_cwd/ENOENT). See globalInstallUpdateCwd.
        cwd: globalInstallUpdateCwd(),
        // Dependency provisioning may spawn brew/apt/curl. Own the POSIX process
        // group so a timeout cannot leave those installers running after failure.
        detached: process.platform !== 'win32',
      });
      const timer = setTimeout(() => {
        killBotLifecycleProcessTree(child);
        done({ ok: false, message: timeoutLabel });
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (d) => { out += String(d); });
      child.stderr?.on('data', (d) => { err += String(d); });
      child.on('error', (e) => {
        clearTimeout(timer);
        done({ ok: false, message: e instanceof Error ? e.message : String(e) });
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        // `<verb>-bot --json` prints a single result object; prefer its own
        // message/processName over the raw exit code.
        let parsed: any;
        try { parsed = JSON.parse(out.trim()); } catch { /* non-JSON → fall through */ }
        if (code === 0) {
          done({
            ok: true,
            message: parsed?.processName ? okMessage(parsed.processName) : undefined,
            ...(typeof parsed?.state === 'string' ? { state: parsed.state } : {}),
            ...(parsed?.freshIncarnation === true ? { freshIncarnation: true as const } : {}),
            ...(typeof parsed?.generation === 'number' ? { generation: parsed.generation } : {}),
          });
        } else {
          done({ ok: false, message: parsed?.message || err.trim() || `${verb} 退出码 ${code}` });
        }
      });
    } catch (e) {
      done({ ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  });
}

export function spawnStartBotLive(
  appId: string,
  options: { requireFreshIncarnation?: boolean } = {},
): Promise<BotLifecycleSpawnResult> {
  // 120s budget covers 0->1 cold-machine dependency provisioning (e.g. brew bottle
  // install of tmux capped at 90s) while healthy hosts still return in ~1-2s.
  return spawnBotLifecycleCli(
    'start-bot',
    appId,
    120_000,
    'start-bot 超时（120s）',
    name => `${name} 已上线`,
    options.requireFreshIncarnation === true,
  );
}

export function spawnStopBotLive(appId: string): Promise<BotLifecycleSpawnResult> {
  return spawnBotLifecycleCli('stop-bot', appId, 30_000, 'stop-bot 超时（30s）', name => `${name} 已停止`);
}

/**
 * Run the ownership-aware npm/pnpm/Bun update for the manual-update flow WITHOUT blocking
 * the event loop (async spawn, not execSync — the dashboard must keep serving
 * during the ~10-30s install). Resolves on exit 0; rejects with the tail of
 * stdout/stderr on a non-zero exit, spawn error, or 3-minute timeout. Args are
 * a fixed literal — no shell interpolation of untrusted input.
 */
export function runGlobalInstall(plan: GlobalInstallPlan): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(plan.command, plan.args, {
      cwd: globalInstallUpdateCwd(),
      // A package install runs arbitrary lifecycle scripts (preinstall/postinstall
      // of botmux AND of every dependency) with this env. `plan.env` still wins —
      // it carries the registry/ownership knobs the plan resolved.
      env: { ...redactChildEnv(process.env), ...plan.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32', // resolve npm.cmd / pnpm.cmd / bun.exe
    });
    let tail = '';
    const capture = (d: Buffer): void => { tail = (tail + d.toString()).slice(-2000); };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${plan.manager} install timed out after 180s`));
    }, 180_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${plan.manager} exited ${code}: ${tail.trim().slice(-500)}`));
    });
  });
}

/**
 * Run one local-dev update step (`git pull --ff-only` / `bun run build`) in `dir`,
 * capturing output so a failure surfaces an actionable tail rather than a bare
 * exit code. Like the other host children this runs on `redactChildEnv` — the
 * git/bun child (and any lifecycle/hook it spawns) must not inherit the
 * dashboard's Feishu H5 credentials; the denylist still keeps PATH/HOME/etc. so
 * the tools resolve normally. 300s timeout (a cold `bun run build` is slower than a
 * package install). No shell interpolation of untrusted input.
 */
export function runLocalDevStep(dir: string, command: string, args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: dir,
      env: redactChildEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32', // resolve git / pnpm .cmd shims on win32
    });
    let tail = '';
    const capture = (d: Buffer): void => { tail = (tail + d.toString()).slice(-4000); };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`\`${command} ${args.join(' ')}\` timed out after 300s`));
    }, 300_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`\`${command} ${args.join(' ')}\` exited ${code}: ${tail.trim().slice(-800)}`));
    });
  });
}

/**
 * Run `dsh plugin --profile <name> add <pkg>` to install profile dependencies
 * after seeding a new profile skeleton. Synchronous — the dashboard only calls
 * this during POST /api/dsh/profiles creation, which is already a short-lived
 * request handler. Uses redacted env (no Feishu H5 credentials for the child).
 * Throws on failure so the caller can surface the error. */
export function installDshProfileDeps(profileName: string, dshBin: string): void {
  const result = spawnSync(dshBin, ['plugin', '--profile', profileName, 'add', '@deepseek-ai/dsh-sdk-jsonrpc-server@next'], {
    env: redactChildEnv(process.env),
    stdio: 'pipe',
    timeout: 120_000,
  });
  if (result.status !== 0 || result.error) {
    const stderr = result.stderr?.toString().trim() || '';
    const msg = `dsh plugin add failed for profile "${profileName}" (exit ${result.status ?? 'error'}): ${stderr || result.error?.message || 'unknown error'}`;
    throw new Error(msg);
  }
}
