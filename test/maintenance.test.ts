import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runMaintenanceTick,
  readMaintenanceStateTo,
  writeMaintenanceStateTo,
  buildRestartLauncher,
  consumeDetachedRestartEnvRefresh,
  DETACHED_RESTART_ENV_REFRESH,
  DETACHED_RESTART_ENV_FALLBACK,
  detachedRestartEnv,
  prepareRestartDriverContext,
  maintenanceRestartLogPath,
  globalInstallUpdateCwd,
  spawnDetachedRestart,
  autoUpdateDueNow,
  readPackageRestartTargetVersion,
  PENDING_RESTART_LOG_INTERVAL_MS,
  type MaintenanceDeps,
  type MaintenanceState,
  type PendingRestartState,
} from '../src/core/maintenance.js';
import type { MaintenanceConfig } from '../src/global-config.js';
import type { RestartIntent } from '../src/services/restart-intent-store.js';
import { diskVersionAt } from '../src/utils/install-info.js';
import { claimRestartLeaseTo } from '../src/services/restart-intent-store.js';
import { DASHBOARD_H5_ENV_KEYS, DASHBOARD_H5_ENV_PREFIX, WORKFLOW_WORKER_ENV_KEYS } from '../src/utils/child-env.js';
import { DAEMON_ENV_KEYS } from '../src/cli/daemon-lifecycle-env.js';
import { resolveFleetDaemonEnv } from '../src/core/fleet-runtime.js';
import { legacyDetachedRestartEnv } from './fixtures/legacy-detached-restart-sender.js';
import { spawnSyncTsEvalWithRepoImports, spawnSyncTsScript } from './helpers/ts-runner.js';

function spawnCurrentDetachedRestartSender(
  home: string,
  inherited: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const source = [
    "import { detachedRestartEnv } from './src/core/maintenance.js';",
    `const result = detachedRestartEnv(${JSON.stringify(inherited)});`,
    "process.stdout.write('BOTMUX_RESULT=' + JSON.stringify(result));",
  ].join('\n');
  const result = spawnSyncTsEvalWithRepoImports(source, {
    cwd: join(__dirname, '..'),
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  expect(result.status, result.stderr?.toString()).toBe(0);
  const output = result.stdout.toString();
  const marker = 'BOTMUX_RESULT=';
  const index = output.lastIndexOf(marker);
  expect(index, output).toBeGreaterThanOrEqual(0);
  return JSON.parse(output.slice(index + marker.length)) as NodeJS.ProcessEnv;
}

// 2026-06-07T04:00:00Z === 2026-06-07 12:00 local (Asia/Shanghai)
const NOON = Date.parse('2026-06-07T04:00:00.000Z');
const TODAY = '2026-06-07';

interface Opts {
  init?: MaintenanceState;
  startVer?: string;
  installTo?: string;   // on-disk version after runUpdate (same as startVer ⇒ no change)
  busy?: boolean;
  localDev?: boolean;
  updateThrows?: boolean;
  latest?: string | null; // registry latest looked up before the tick (undefined ⇒ dep not provided)
}

function makeDeps(cfg: MaintenanceConfig, opts: Opts = {}) {
  const state: MaintenanceState = JSON.parse(JSON.stringify(opts.init ?? {}));
  const calls = {
    update: 0,
    restart: 0,
    writes: 0,
    locks: 0,
    outsideLock: [] as string[],
    intents: [] as RestartIntent[],
    logs: [] as string[],
  };
  let ver = opts.startVer ?? '2.64.0';
  const installTo = opts.installTo ?? '2.65.0';
  let locked = false;
  const deps: MaintenanceDeps = {
    now: () => NOON,
    readConfig: () => cfg,
    readState: () => state,
    writeState: () => { calls.writes++; },
    anyBusy: () => opts.busy ?? false,
    isLocalDev: () => opts.localDev ?? false,
    withUpdateLock: (fn) => {
      calls.locks++;
      locked = true;
      try { fn(); } finally { locked = false; }
    },
    withPendingRestartLock: async (fn) => {
      calls.locks++;
      locked = true;
      try { return await fn(); } finally { locked = false; }
    },
    currentVersion: () => ver,
    readRestartTargetVersion: async () => ({ version: ver }),
    runUpdate: () => {
      if (!locked) calls.outsideLock.push('update');
      calls.update++;
      if (opts.updateThrows) throw new Error('npm fail');
      ver = installTo;
    },
    writeIntent: (i) => {
      if (!locked) calls.outsideLock.push('intent');
      calls.intents.push(i);
    },
    triggerRestart: () => {
      if (!locked) calls.outsideLock.push('restart');
      calls.restart++;
    },
    log: (m) => { calls.logs.push(m); },
    ...(opts.latest !== undefined ? { latestVersion: () => opts.latest ?? null } : {}),
  };
  return { deps, calls, state };
}

describe('runMaintenanceTick', () => {
  it('does nothing when auto-update is disabled (even if auto-restart is on)', () => {
    const { deps, calls } = makeDeps({ autoUpdate: { enabled: false, time: '12:00' }, autoRestart: { enabled: true } });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(calls.writes).toBe(0);
  });

  it('does nothing when there is no maintenance config', () => {
    const { deps, calls } = makeDeps({});
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
  });

  it('due + new version + auto-restart ON → installs, writes update intent, restarts, marks today', () => {
    const { deps, calls, state } = makeDeps({ autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(1);
    expect(calls.locks).toBe(1);
    expect(calls.outsideLock).toEqual([]);
    expect(calls.intents).toEqual([expect.objectContaining({ kind: 'update', oldVersion: '2.64.0', newVersion: '2.65.0' })]);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('due + new version + auto-restart OFF → installs but does NOT restart (applied on next restart)', () => {
    const { deps, calls, state } = makeDeps({ autoUpdate: { enabled: true, time: '12:00' } }); // no autoRestart
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(0);
    expect(calls.intents).toEqual([]);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('due but already on the latest version → installs (no-op), no restart, marks', () => {
    const { deps, calls } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { startVer: '2.65.0', installTo: '2.65.0' }, // install changes nothing
    );
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(0);
    expect(calls.intents).toEqual([]);
  });

  it('due but BUSY → does not even run npm, marks today (slips to next day)', () => {
    const { deps, calls, state } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { busy: true },
    );
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('due on a local-dev install → never runs npm, no restart, marks (skip)', () => {
    const { deps, calls, state } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { localDev: true },
    );
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('already handled today → no install, no restart, no state write', () => {
    const { deps, calls } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { init: { autoUpdate: { lastDate: TODAY } } },
    );
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(calls.writes).toBe(0);
  });

  it('missed (past grace) → no install, marks today', () => {
    const { deps, calls, state } = makeDeps({ autoUpdate: { enabled: true, time: '10:00' }, autoRestart: { enabled: true } });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('npm install failure → no restart, no intent (still marked, retries next day)', () => {
    const { deps, calls, state } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { updateThrows: true },
    );
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(0);
    expect(calls.intents).toEqual([]);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });
});

describe('runMaintenanceTick — a binary self-replace still triggers the restart', () => {
  /**
   * THE SUBTLE BUG THIS PINS. For a package-manager update the new version lands
   * in the install's package.json, so re-reading it afterwards observes the
   * change, and `after !== before` is what gates the restart.
   *
   * A compiled binary has NO package.json: its version is BAKED IN at compile time
   * and read from the RUNNING process's own env. MEASURED: after swapping the file
   * on disk, `currentVersion()` still returns the OLD version. So the naive tick
   * computes `after === before`, logs "already on the latest version", and never
   * restarts onto the binary it just installed — the update silently does not
   * take effect until something else restarts the fleet.
   *
   * `installedVersion()` is therefore authoritative when set.
   */
  function selfReplaceDeps(reported: string, running = '3.18.4') {
    const calls = { update: 0, restart: 0, intents: [] as RestartIntent[], logs: [] as string[] };
    const deps: MaintenanceDeps = {
      now: () => NOON,
      readConfig: () => ({ autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } }),
      readState: () => ({}),
      writeState: () => {},
      anyBusy: () => false,
      isLocalDev: () => false,
      withUpdateLock: (fn) => fn(),
      withPendingRestartLock: async (fn) => { return await fn(); },
      // Deliberately CONSTANT: a self-replace cannot change what this process reports.
      currentVersion: () => running,
      readRestartTargetVersion: async () => ({ version: reported }),
      runUpdate: () => { calls.update++; },
      installedVersion: () => reported,
      writeIntent: (i) => { calls.intents.push(i); },
      triggerRestart: () => { calls.restart++; },
      log: (m) => { calls.logs.push(m); },
    };
    return { deps, calls };
  }

  it('restarts using the version the self-replace reported, not the re-read one', () => {
    const { deps, calls } = selfReplaceDeps('3.19.0', '3.18.4');
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    // MUTATION CHECK: dropping `installedVersion` from the tick (i.e. going back
    // to `after = deps.currentVersion()`) makes both of these fail — restart 0 and
    // no intent — which is exactly the silent no-op described above.
    expect(calls.restart).toBe(1);
    expect(calls.intents).toEqual([
      { kind: 'update', oldVersion: '3.18.4', newVersion: '3.19.0', at: new Date(NOON).toISOString() },
    ]);
    expect(calls.logs.join('\n')).not.toMatch(/already on the latest/);
  });

  it('an unchanged version still means "already latest" (no spurious restart)', () => {
    // The guard must not fire merely because installedVersion is populated.
    const { deps, calls } = selfReplaceDeps('3.18.4', '3.18.4');
    runMaintenanceTick(deps);
    expect(calls.restart).toBe(0);
    expect(calls.intents).toEqual([]);
    expect(calls.logs.join('\n')).toMatch(/already on the latest/);
  });

  it('the package-manager path is unaffected: an empty report falls back to re-reading', () => {
    // Regression guard for the currently-working npm path — it reports '' and must
    // keep using the before/after comparison.
    const { deps, calls } = makeDeps(
      { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } },
      { startVer: '2.64.0', installTo: '2.65.0' },
    );
    (deps as MaintenanceDeps).installedVersion = () => '';
    runMaintenanceTick(deps);
    expect(calls.restart).toBe(1);
    expect(calls.intents[0]).toMatchObject({ oldVersion: '2.64.0', newVersion: '2.65.0' });
  });
});

describe('runMaintenanceTick — skips reinstalling the version already running', () => {
  /**
   * `npm install -g botmux@latest` on the version already installed is not a
   * no-op: it rewrites the whole install, compiled binary included. The daemon
   * keeps running the old image and (same version) never restarts, while workers
   * forked from the rewritten file exit before ready. Skip the install when the
   * registry's latest is what is already running.
   */
  const cfg = { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: true } };

  it('registry latest equals the running version → no install, no restart, still marks today', () => {
    const { deps, calls, state } = makeDeps(cfg, { startVer: '3.55.0', installTo: '3.55.0', latest: '3.55.0' });
    runMaintenanceTick(deps);
    // MUTATION CHECK: removing the latestVersion guard runs the install again.
    expect(calls.update).toBe(0);
    expect(calls.restart).toBe(0);
    expect(calls.intents).toEqual([]);
    expect(calls.logs.join('\n')).toMatch(/already on the latest version \(3\.55\.0\), install skipped/);
    expect(state.autoUpdate?.lastDate).toBe(TODAY);
  });

  it('registry has a newer version → installs and restarts as before', () => {
    const { deps, calls } = makeDeps(cfg, { startVer: '3.55.0', installTo: '3.56.0', latest: '3.56.0' });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(1);
    expect(calls.intents).toEqual([expect.objectContaining({ oldVersion: '3.55.0', newVersion: '3.56.0' })]);
  });

  it('lookup failed (null) → installs and compares like before', () => {
    const { deps, calls } = makeDeps(cfg, { startVer: '3.55.0', installTo: '3.55.0', latest: null });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
    expect(calls.restart).toBe(0);
    expect(calls.logs.join('\n')).toMatch(/already on the latest version$/m);
  });

  it('only an exact match skips: running a different version (e.g. a canary) still installs latest', () => {
    const { deps, calls } = makeDeps(cfg, { startVer: '3.56.0-canary.1', installTo: '3.55.0', latest: '3.55.0' });
    runMaintenanceTick(deps);
    expect(calls.update).toBe(1);
  });
});

describe('autoUpdateDueNow', () => {
  const base = { now: () => NOON, readState: () => ({}) as MaintenanceState };

  it('is true only when the tick would run the update, and marks nothing', () => {
    const state: MaintenanceState = {};
    expect(autoUpdateDueNow({ ...base, readConfig: () => ({ autoUpdate: { enabled: true, time: '12:00' } }),
      readState: () => state })).toBe(true);
    expect(state).toEqual({});
    expect(autoUpdateDueNow({ ...base, readConfig: () => ({ autoUpdate: { enabled: false, time: '12:00' } }) })).toBe(false);
    expect(autoUpdateDueNow({ ...base, readConfig: () => undefined })).toBe(false);
    expect(autoUpdateDueNow({ ...base, readConfig: () => ({ autoUpdate: { enabled: true, time: '12:00' } }),
      readState: () => ({ autoUpdate: { lastDate: TODAY } }) })).toBe(false);
    // Not yet time, and past the grace window ("missed"): the tick would not install either.
    expect(autoUpdateDueNow({ ...base, readConfig: () => ({ autoUpdate: { enabled: true, time: '13:00' } }) })).toBe(false);
    expect(autoUpdateDueNow({ ...base, readConfig: () => ({ autoUpdate: { enabled: true, time: '10:00' } }) })).toBe(false);
  });
});

describe('buildRestartLauncher', () => {
  const NODE = '/usr/bin/node';
  const CLI = '/opt/botmux/dist/cli.js';

  it('uses setsid to start the restart in a new session when available', () => {
    // The auto-restart driver must NOT be a descendant of the daemon it kills,
    // or PM2 tearing down botmux-0 interrupts the restart. setsid → new session.
    expect(buildRestartLauncher(NODE, CLI, true)).toEqual({ cmd: 'setsid', args: [NODE, CLI, 'restart'] });
  });

  it('falls back to a plain detached node spawn when setsid is unavailable', () => {
    expect(buildRestartLauncher(NODE, CLI, false)).toEqual({ cmd: NODE, args: [CLI, 'restart'] });
  });
});

describe('detachedRestartEnv', () => {
  it('carries the allowlisted runtime snapshot for old and lease-authenticated new receivers', () => {
    const inherited = {
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_HOST: '10.255.64.131',
      WEB_EXTERNAL_PORT: '9000',
      BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
      BOTMUX_WORKER_HOST: '::',
      BOTMUX_DASHBOARD_EXTERNAL_HOST: '10.255.64.131',
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: '7991',
      BOTMUX_DAEMON_IPC_BASE_PORT: '7992',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      // Mirrors DAEMON_ENV_KEYS: this snapshot is retained only as the safe
      // fallback when ~/.botmux/.env cannot be read. A successful refresh still
      // replaces it before the supervisor starts.
      BOTMUX_PUBLIC_URL: 'http://stale.proxy.example.com',
      ...Object.fromEntries(WORKFLOW_WORKER_ENV_KEYS.map((key) => [key, 'leaked'])),
      BOTMUX_SESSION_ID: 'session-secret',
      BOTMUX_OWNER_OPEN_ID: 'owner-secret',
      __OWNER_OPEN_ID: 'owner-secret',
      BOTMUX_ORIGIN_CHANNEL_ID: 'origin-secret',
      CLAUDE_CONFIG_DIR: '/secret/claude-home',
      CLAUDE_CODE_SESSION_ID: 'claude-secret',
      GITHUB_TOKEN: 'github-secret',
      LARK_APP_SECRET: 'lark-secret',
      [DETACHED_RESTART_ENV_REFRESH]: 'stale-marker',
      [DETACHED_RESTART_ENV_FALLBACK]: 'stale-payload',
      PATH: '/usr/bin',
    };

    const detached = detachedRestartEnv(inherited, { status: 'failed' });
    const expectedSnapshot = resolveFleetDaemonEnv(inherited, { status: 'failed' }, {
      refreshPersistedEnv: true,
      readFailureFallback: Object.fromEntries(DAEMON_ENV_KEYS
        .filter((key) => inherited[key] !== undefined)
        .map((key) => [key, inherited[key]])),
    });
    expect(detached).toMatchObject({
      PATH: '/usr/bin',
      ...Object.fromEntries(DAEMON_ENV_KEYS.map((key) => [key, expectedSnapshot[key]])),
    });
    expect(detached[DETACHED_RESTART_ENV_REFRESH]).toBeUndefined();
    expect(detached[DETACHED_RESTART_ENV_FALLBACK]).toBeUndefined();
    expect(detached.GITHUB_TOKEN).toBe('github-secret');
    expect(detached.LARK_APP_SECRET).toBe('lark-secret');
    expect(inherited.WEB_EXTERNAL_HOST).toBe('10.255.64.131');
    expect(inherited.BOTMUX_WORKFLOW).toBe('leaked');
  });

  it('keeps every lifecycle key in the cross-version outer snapshot', () => {
    const inherited = {
      ...Object.fromEntries(DAEMON_ENV_KEYS.map((key) => [key, 'stale'])),
      PATH: '/usr/bin',
    };

    const detached = detachedRestartEnv(inherited, { status: 'failed' });
    expect(detached).toEqual({
      PATH: '/usr/bin',
      ...Object.fromEntries(DAEMON_ENV_KEYS.map((key) => [
        key, key === 'BOTMUX_WORKER_HOST' ? '' : 'stale',
      ])),
    });
  });

  it('consumes the refresh marker exactly once', () => {
    const env = { [DETACHED_RESTART_ENV_REFRESH]: '1', PATH: '/usr/bin' };

    expect(consumeDetachedRestartEnvRefresh(env)).toBe(true);
    expect(env).toEqual({ PATH: '/usr/bin' });
    expect(consumeDetachedRestartEnvRefresh(env)).toBe(false);
  });

  it('recognizes an old detached sender by a valid lease even without the new marker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-old-restart-sender-'));
    const now = Date.now();
    try {
      const leaseId = claimRestartLeaseTo(dir, now)!;
      const env = legacyDetachedRestartEnv({
        BOTMUX_RESTART_LEASE_ID: leaseId,
        BOTMUX_RESTART_LEASE_DIR: dir,
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
        BOTMUX_WORKER_HTTP_HOST: '127.0.0.3',
        PATH: '/usr/bin',
      });

      const context = prepareRestartDriverContext(env, process.pid, now + 1);
      expect(context).toEqual({
        refreshPersistedEnv: true,
        readFailureFallback: {
          WEB_HOST: '127.0.0.1',
          WEB_EXTERNAL_PORT: '9000',
          BOTMUX_WEB_PROXY_BASE_PORT: '8800',
          BOTMUX_WORKER_HTTP_HOST: '127.0.0.3',
        },
      });
      expect(env).toEqual({ PATH: '/usr/bin' });

      const resolved = resolveFleetDaemonEnv(env, [
        'WEB_HOST=10.9.9.9',
        'WEB_EXTERNAL_PORT=9100',
        'BOTMUX_WEB_PROXY_BASE_PORT=8900',
        'BOTMUX_WORKER_HTTP_HOST=127.0.0.2',
      ].join('\n'), context);
      expect(resolved.WEB_HOST).toBe('10.9.9.9');
      expect(resolved.WEB_EXTERNAL_PORT).toBe('9100');
      expect(resolved.BOTMUX_WEB_PROXY_BASE_PORT).toBe('8900');
      expect(resolved.BOTMUX_WORKER_HTTP_HOST).toBe('127.0.0.2');

      const failed = resolveFleetDaemonEnv(env, { status: 'failed' }, context);
      expect(failed.WEB_HOST).toBe('127.0.0.1');
      expect(failed.WEB_EXTERNAL_PORT).toBe('9000');
      expect(failed.BOTMUX_WEB_PROXY_BASE_PORT).toBe('8800');
      expect(failed.BOTMUX_WORKER_HTTP_HOST).toBe('127.0.0.3');

      const missing = resolveFleetDaemonEnv(env, { status: 'missing' }, context);
      expect(missing.WEB_HOST).toBe('0.0.0.0');
      expect(missing.WEB_EXTERNAL_PORT).toBe('');
      expect(missing.BOTMUX_WEB_PROXY_BASE_PORT).toBe('');
      expect(missing.BOTMUX_WORKER_HTTP_HOST).toBe('0.0.0.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the outer snapshot only after binding its restart lease', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-new-restart-sender-'));
    const now = Date.now();
    try {
      const leaseId = claimRestartLeaseTo(dir, now)!;
      const detached = detachedRestartEnv(
        {
          WEB_HOST: '127.0.0.1',
          WEB_EXTERNAL_PORT: '9000',
          [DETACHED_RESTART_ENV_REFRESH]: 'stale-marker',
          [DETACHED_RESTART_ENV_FALLBACK]: 'stale-payload',
        },
        { status: 'failed' },
      );
      const env = {
        ...detached,
        BOTMUX_RESTART_LEASE_ID: leaseId,
        BOTMUX_RESTART_LEASE_DIR: dir,
      };

      expect(prepareRestartDriverContext(env, process.pid, now + 1)).toEqual({
        refreshPersistedEnv: true,
        readFailureFallback: expect.objectContaining({
          WEB_HOST: '127.0.0.1',
          WEB_EXTERNAL_PORT: '9000',
          BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
          BOTMUX_WORKER_HOST: '',
          BOTMUX_DASHBOARD_HOST: '0.0.0.0',
        }),
      });
      expect(env).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a large outer fallback snapshot without a second serialization limit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-large-restart-snapshot-'));
    const now = Date.now();
    try {
      const leaseId = claimRestartLeaseTo(dir, now)!;
      const oversizedHost = `127.0.0.1-${'x'.repeat(17 * 1024)}`;
      const env = {
        ...detachedRestartEnv(
          { WEB_HOST: oversizedHost, WEB_EXTERNAL_PORT: '9000' },
          { status: 'failed' },
        ),
        BOTMUX_RESTART_LEASE_ID: leaseId,
        BOTMUX_RESTART_LEASE_DIR: dir,
      };

      expect(env[DETACHED_RESTART_ENV_FALLBACK]).toBeUndefined();
      expect(env.WEB_HOST).toBe(oversizedHost);
      const context = prepareRestartDriverContext(env, process.pid, now + 1);
      expect(context).toEqual({
        refreshPersistedEnv: true,
        readFailureFallback: expect.objectContaining({
          WEB_HOST: oversizedHost,
          WEB_EXTERNAL_PORT: '9000',
        }),
      });
      expect(resolveFleetDaemonEnv(env, { status: 'failed' }, context).WEB_HOST).toBe(oversizedHost);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the sender-resolved file snapshot for legacy receivers when the file was readable', () => {
    const inherited = {
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_PORT: '9000',
      BOTMUX_WEB_PROXY_BASE_PORT: '8800',
    };
    const detached = detachedRestartEnv(inherited, {
      status: 'loaded',
      text: [
        'WEB_HOST=10.9.9.9',
        'WEB_EXTERNAL_PORT=9100',
        'BOTMUX_WEB_PROXY_BASE_PORT=8900',
      ].join('\n'),
    });

    expect(detached).toMatchObject({
      WEB_HOST: '10.9.9.9',
      WEB_EXTERNAL_PORT: '9100',
      BOTMUX_WEB_PROXY_BASE_PORT: '8900',
    });
    expect(detached[DETACHED_RESTART_ENV_REFRESH]).toBeUndefined();
    expect(detached[DETACHED_RESTART_ENV_FALLBACK]).toBeUndefined();
  });

  it('lets a legacy receiver observe the sender-resolved file snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-legacy-loaded-receiver-'));
    const envFile = join(dir, '.botmux', '.env');
    const envFileText = [
      'WEB_HOST=10.9.9.9',
      'WEB_EXTERNAL_PORT=9100',
      'BOTMUX_WEB_PROXY_BASE_PORT=8900',
      '',
    ].join('\n');
    mkdirSync(join(dir, '.botmux'), { recursive: true });
    writeFileSync(envFile, envFileText);
    const detached = {
      ...spawnCurrentDetachedRestartSender(dir, {
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      }),
      BOTMUX_RESTART_LEASE_ID: 'lease-123',
      BOTMUX_RESTART_LEASE_DIR: join(dir, '.botmux', 'data'),
    };
    try {
      const result = spawnSyncTsScript(
        join(__dirname, 'fixtures', 'legacy-restart-env-receiver.ts'),
        [envFile],
        { cwd: join(__dirname, '..'), env: detached, encoding: 'utf8' },
      );
      expect(result.status, result.stderr?.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual({
        WEB_HOST: '10.9.9.9',
        WEB_EXTERNAL_PORT: '9100',
        BOTMUX_WEB_PROXY_BASE_PORT: '8900',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the authenticated fallback when a bare ENOENT cannot prove deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-legacy-missing-receiver-'));
    const envFile = join(dir, '.botmux', '.env');
    const detached = {
      ...spawnCurrentDetachedRestartSender(dir, {
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      }),
      BOTMUX_RESTART_LEASE_ID: 'lease-123',
      BOTMUX_RESTART_LEASE_DIR: join(dir, '.botmux', 'data'),
    };
    try {
      const result = spawnSyncTsScript(
        join(__dirname, 'fixtures', 'legacy-restart-env-receiver.ts'),
        [envFile],
        { cwd: join(__dirname, '..'), env: detached, encoding: 'utf8' },
      );
      expect(result.status, result.stderr?.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual({
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scrubs stale one-shot fields and falls back to the current outer snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-stale-restart-payload-'));
    const now = Date.now();
    try {
      const leaseId = claimRestartLeaseTo(dir, now)!;
      const env = {
        BOTMUX_RESTART_LEASE_ID: leaseId,
        BOTMUX_RESTART_LEASE_DIR: dir,
        WEB_HOST: 'current-outer-value',
        [DETACHED_RESTART_ENV_REFRESH]: '1',
        [DETACHED_RESTART_ENV_FALLBACK]: JSON.stringify({
          version: 1,
          leaseId: 'older-generation',
          env: { WEB_HOST: 'stale-payload-value' },
        }),
      };

      expect(prepareRestartDriverContext(env, process.pid, now + 1)).toEqual({
        refreshPersistedEnv: true,
        readFailureFallback: { WEB_HOST: 'current-outer-value' },
      });
      expect(env).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let stale one-shot fields authorize a detached refresh without a lease', () => {
    const env = {
      WEB_HOST: 'shell-value',
      [DETACHED_RESTART_ENV_REFRESH]: '1',
      [DETACHED_RESTART_ENV_FALLBACK]: JSON.stringify({
        version: 1,
        leaseId: 'untrusted-lease',
        env: { WEB_HOST: 'payload-value' },
      }),
    };

    expect(prepareRestartDriverContext(env)).toEqual({ refreshPersistedEnv: false });
    expect(env).toEqual({ WEB_HOST: 'shell-value' });
  });

  it('keeps managed-session manual restart refresh behavior', () => {
    const env = { BOTMUX_SESSION_ID: 'session-1', WEB_HOST: 'session-value' };

    expect(prepareRestartDriverContext(env)).toEqual({
      refreshPersistedEnv: true,
      readFailureFallback: { WEB_HOST: 'session-value' },
    });
    expect(env).toEqual({ BOTMUX_SESSION_ID: 'session-1', WEB_HOST: 'session-value' });
  });

  it('rejects an invalid lease after scrubbing inherited one-shot fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-invalid-restart-lease-'));
    const env = {
      BOTMUX_RESTART_LEASE_ID: 'wrong-id',
      BOTMUX_RESTART_LEASE_DIR: dir,
      [DETACHED_RESTART_ENV_REFRESH]: '1',
      [DETACHED_RESTART_ENV_FALLBACK]: JSON.stringify({
        version: 1,
        leaseId: 'wrong-id',
        env: { WEB_HOST: 'payload' },
      }),
    };
    try {
      expect(() => prepareRestartDriverContext(env)).toThrow('failed to bind restart driver lease');
      expect(env).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores an inherited malformed payload and uses the current outer fallback after lease validation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-malformed-restart-payload-'));
    const now = Date.now();
    try {
      const leaseId = claimRestartLeaseTo(dir, now)!;
      const env = {
        BOTMUX_RESTART_LEASE_ID: leaseId,
        BOTMUX_RESTART_LEASE_DIR: dir,
        WEB_HOST: 'must-not-be-revived',
        BOTMUX_COMPANION_SECRET_FILE: '/run/secrets/companion',
        BOTMUX_COMPANION_BOT_APP_ID: 'local_test_bot',
        [DETACHED_RESTART_ENV_REFRESH]: '1',
        [DETACHED_RESTART_ENV_FALLBACK]: '{bad json',
      };

      const context = prepareRestartDriverContext(env, process.pid, now + 1);
      expect(context).toEqual({
        refreshPersistedEnv: true,
        readFailureFallback: {
          WEB_HOST: 'must-not-be-revived',
          BOTMUX_COMPANION_SECRET_FILE: '/run/secrets/companion',
          BOTMUX_COMPANION_BOT_APP_ID: 'local_test_bot',
        },
      });
      expect(env).toMatchObject({
        BOTMUX_COMPANION_SECRET_FILE: '/run/secrets/companion',
        BOTMUX_COMPANION_BOT_APP_ID: 'local_test_bot',
      });
      expect(env.WEB_HOST).toBeUndefined();
      expect(resolveFleetDaemonEnv(env, { status: 'failed' }, context).WEB_HOST)
        .toBe('must-not-be-revived');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an unpaired restart lease directory before starting the fleet', () => {
    const env = {
      BOTMUX_RESTART_LEASE_DIR: '/tmp/unpaired-restart-lease',
      [DETACHED_RESTART_ENV_REFRESH]: '1',
      [DETACHED_RESTART_ENV_FALLBACK]: JSON.stringify({
        version: 1,
        leaseId: 'unpaired-lease',
        env: { WEB_HOST: 'payload' },
      }),
    };

    expect(() => prepareRestartDriverContext(env)).toThrow('restart driver lease id is missing');
    expect(env).toEqual({});
  });

  it('keeps a new sender read-failure-compatible with a legacy receiver that ignores internal fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-legacy-receiver-'));
    const envFile = join(dir, '.botmux', '.env');
    mkdirSync(join(dir, '.botmux'), { recursive: true });
    mkdirSync(envFile);
    const detached = spawnCurrentDetachedRestartSender(dir, {
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_PORT: '9000',
      BOTMUX_WEB_PROXY_BASE_PORT: '8800',
    });
    try {
      const result = spawnSyncTsScript(
        join(__dirname, 'fixtures', 'legacy-restart-env-receiver.ts'),
        [envFile],
        { cwd: join(__dirname, '..'), env: detached, encoding: 'utf8' },
      );
      expect(result.status, result.stderr?.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual({
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not persist one-shot protocol fields through a legacy receiver', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-legacy-receiver-env-boundary-'));
    const envFile = join(dir, '.botmux', '.env');
    mkdirSync(join(dir, '.botmux'), { recursive: true });
    mkdirSync(envFile);
    const detached = {
      ...spawnCurrentDetachedRestartSender(dir, {
        WEB_HOST: '127.0.0.1',
        WEB_EXTERNAL_PORT: '9000',
        BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      }),
      BOTMUX_RESTART_LEASE_ID: 'lease-123',
      BOTMUX_RESTART_LEASE_DIR: join(dir, '.botmux', 'data'),
    };
    try {
      const result = spawnSyncTsScript(
        join(__dirname, 'fixtures', 'legacy-restart-env-receiver.ts'),
        [envFile, '--inspect-internal'],
        { cwd: join(__dirname, '..'), env: detached, encoding: 'utf8' },
      );
      expect(result.status, result.stderr?.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        WEB_HOST: '127.0.0.1',
        internalRestartKeys: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips the Dashboard H5 credential family the dashboard dotenv-loaded for itself', () => {
    // The H5 keys are deliberately OFF DAEMON_ENV_KEYS (never
    // included in the shared fleet env), but the DASHBOARD process legitimately
    // holds them: index-dashboard.ts dotenv-loads ~/.botmux/.env. The detached
    // `botmux restart` it spawns (update/restart button) inherits the
    // dashboard's env — the restart driver has no consumer for the family and
    // must not carry the APP_SECRET toward the fleet. Prefix sweep included, so a
    // future H5 knob is covered the day it ships.
    const inherited = {
      ...Object.fromEntries(DASHBOARD_H5_ENV_KEYS.map((key) => [key, 'secret'])),
      [`${DASHBOARD_H5_ENV_PREFIX}FUTURE_KNOB`]: 'secret',
      PATH: '/usr/bin',
    };

    const detached = detachedRestartEnv(inherited, { status: 'failed' });
    expect(detached.PATH).toBe('/usr/bin');
    expect(detached[DETACHED_RESTART_ENV_REFRESH]).toBeUndefined();
    expect(detached[DETACHED_RESTART_ENV_FALLBACK]).toBeUndefined();
    for (const key of [...DASHBOARD_H5_ENV_KEYS, `${DASHBOARD_H5_ENV_PREFIX}FUTURE_KNOB`]) {
      expect(detached[key]).toBeUndefined();
    }
    // In place on the copy only — the dashboard keeps its own working env.
    expect(inherited.BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET).toBe('secret');
  });
});

describe('maintenanceRestartLogPath', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('points at ~/.botmux/logs/maintenance-restart.log', () => {
    vi.stubEnv('HOME', '/home/bot');
    expect(maintenanceRestartLogPath()).toBe('/home/bot/.botmux/logs/maintenance-restart.log');
  });
});

describe('globalInstallUpdateCwd', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('runs npm global updates from HOME instead of inheriting the process cwd', () => {
    vi.stubEnv('HOME', '/home/bot');
    expect(globalInstallUpdateCwd()).toBe('/home/bot');
  });
});

describe('spawnDetachedRestart', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes the restart lease to the actual detached CLI driver', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-restart-driver-'));
    const packageRoot = join(dir, 'package');
    const output = join(dir, 'driver.json');
    const dataDir = join(dir, 'data');
    mkdirSync(join(packageRoot, 'dist'), { recursive: true });
    writeFileSync(join(packageRoot, 'dist', 'cli.js'), [
      "const { writeFileSync } = require('node:fs');",
      `writeFileSync(${JSON.stringify(output)}, JSON.stringify({`,
      '  id: process.env.BOTMUX_RESTART_LEASE_ID,',
      '  dir: process.env.BOTMUX_RESTART_LEASE_DIR,',
      '  marker: process.env.BOTMUX_INTERNAL_REFRESH_DAEMON_ENV,',
      '  payload: process.env.BOTMUX_INTERNAL_RESTART_ENV_FALLBACK,',
      '  args: process.argv.slice(2),',
      '}));',
    ].join('\n'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);

    try {
      const child = spawnDetachedRestart('test', packageRoot, 'lease-123');
      expect(child.pid).toEqual(expect.any(Number));
      // Wait for COMPLETE json, not mere existence: writeFileSync creates the
      // file empty before writing, and the detached driver chain (CLI → driver)
      // can take >1s on a loaded CI runner, where an existence-only 1s poll
      // read the empty file and failed JSON.parse (Unexpected EOF).
      let parsed: unknown;
      let attempts = 0;
      for (;;) {
        try {
          parsed = JSON.parse(readFileSync(output, 'utf8'));
          break;
        } catch {
          attempts += 1;
          if (attempts > 500) throw new Error('detached restart driver never wrote complete driver.json');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      expect(parsed).toEqual({
        id: 'lease-123',
        dir: dataDir,
        args: ['restart'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('maintenance-state store', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-mstate-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads {} when absent and round-trips after a write', () => {
    expect(readMaintenanceStateTo(dir)).toEqual({});
    writeMaintenanceStateTo(dir, { autoUpdate: { lastDate: '2026-06-07' } });
    expect(readMaintenanceStateTo(dir)).toEqual({ autoUpdate: { lastDate: '2026-06-07' } });
  });

  it('tolerates a corrupt state file (reads as {})', () => {
    writeMaintenanceStateTo(dir, { autoUpdate: { lastDate: '2026-06-07' } });
    rmSync(join(dir, 'maintenance-state.json'));
    expect(readMaintenanceStateTo(dir)).toEqual({});
  });

  it('keeps legacy maintenance-state.json files backwards compatible (no pendingRestart)', () => {
    writeFileSync(
      join(dir, 'maintenance-state.json'),
      JSON.stringify({ autoUpdate: { lastDate: '2026-06-07' } }) + '\n',
    );
    expect(readMaintenanceStateTo(dir)).toEqual({ autoUpdate: { lastDate: '2026-06-07' } });
  });

  it('treats missing, corrupt, and placeholder package versions as inconclusive', async () => {
    const packageRoot = join(dir, 'package');
    mkdirSync(packageRoot, { recursive: true });
    const manifest = join(packageRoot, 'package.json');

    // The legacy read collapses all of these failures to 0.0.0. Pending restart
    // validation must retain the record instead of interpreting that as rollback.
    expect(diskVersionAt(packageRoot)).toBe('0.0.0');
    expect(await readPackageRestartTargetVersion(packageRoot)).toBe('');
    writeFileSync(manifest, '{bad json');
    expect(await readPackageRestartTargetVersion(packageRoot)).toBe('');
    writeFileSync(manifest, JSON.stringify({ version: '0.0.0' }));
    expect(await readPackageRestartTargetVersion(packageRoot)).toBe('');
    writeFileSync(manifest, JSON.stringify({ version: '2.65.0' }));
    expect(await readPackageRestartTargetVersion(packageRoot)).toBe('2.65.0');
  });

  it('round-trips pendingRestart and drops malformed pendingRestart without losing autoUpdate', () => {
    const pending: PendingRestartState = {
      oldVersion: '2.64.0',
      newVersion: '2.65.0',
      installedAt: '2026-06-07T04:03:00.000Z',
      deferredCount: 2,
      lastDeferredAt: '2026-06-07T04:04:00.000Z',
      lastDeferredLogAt: '2026-06-07T04:03:00.000Z',
    };
    writeMaintenanceStateTo(dir, { autoUpdate: { lastDate: '2026-06-07' }, pendingRestart: pending });
    expect(readMaintenanceStateTo(dir)).toEqual({
      autoUpdate: { lastDate: '2026-06-07' },
      pendingRestart: pending,
    });

    // Malformed pendingRestart should be ignored while autoUpdate is preserved.
    writeFileSync(
      join(dir, 'maintenance-state.json'),
      JSON.stringify({ autoUpdate: { lastDate: '2026-06-07' }, pendingRestart: { oldVersion: '2.64.0' } }) + '\n',
    );
    expect(readMaintenanceStateTo(dir)).toEqual({ autoUpdate: { lastDate: '2026-06-07' } });

    // Partial pendingRestart without optional counters fills safe defaults.
    writeFileSync(
      join(dir, 'maintenance-state.json'),
      JSON.stringify({
        autoUpdate: { lastDate: '2026-06-07' },
        pendingRestart: {
          oldVersion: '2.64.0',
          newVersion: '2.65.0',
          installedAt: '2026-06-07T04:03:00.000Z',
        },
      }) + '\n',
    );
    expect(readMaintenanceStateTo(dir)).toEqual({
      autoUpdate: { lastDate: '2026-06-07' },
      pendingRestart: {
        oldVersion: '2.64.0',
        newVersion: '2.65.0',
        installedAt: '2026-06-07T04:03:00.000Z',
        deferredCount: 0,
        lastDeferredAt: '2026-06-07T04:03:00.000Z',
      },
    });
  });
});

describe('runMaintenanceTick — post-install second busy gate & pendingRestart', () => {
  const cfg: MaintenanceConfig = {
    autoUpdate: { enabled: true, time: '12:00' },
    autoRestart: { enabled: true },
  };
  const MIN = 60_000;

  function makeInteractiveDeps(options: {
    config?: MaintenanceConfig;
    init?: MaintenanceState;
    startVer?: string;
    runningVer?: string;
    installTo?: string;
    installedReport?: string;
    busy?: boolean;
    onUpdate?: () => void;
    restartThrows?: () => boolean;
  } = {}) {
    let nowMs = NOON;
    let busy = options.busy ?? false;
    let diskVer = options.startVer ?? '2.64.0';
    let targetVer = diskVer;
    let runningVer = options.runningVer ?? diskVer;
    const installTo = options.installTo ?? '2.65.0';
    const state: MaintenanceState = JSON.parse(JSON.stringify(options.init ?? {}));
    let locked = false;
    const calls = {
      update: 0,
      restart: 0,
      restartTargets: [] as (string | undefined)[],
      writes: 0,
      locks: 0,
      busyChecks: 0,
      targetChecks: 0,
      outsideLock: [] as string[],
      intents: [] as RestartIntent[],
      logs: [] as string[],
    };

    const deps: MaintenanceDeps = {
      now: () => nowMs,
      readConfig: () => options.config ?? cfg,
      readState: () => state,
      writeState: () => { calls.writes++; },
      anyBusy: () => {
        calls.busyChecks++;
        return busy;
      },
      isLocalDev: () => false,
      withUpdateLock: (fn) => {
        calls.locks++;
        locked = true;
        try { fn(); } finally { locked = false; }
      },
      withPendingRestartLock: async (fn) => {
        calls.locks++;
        locked = true;
        try { return await fn(); } finally { locked = false; }
      },
      runningVersion: () => runningVer,
      currentVersion: () => diskVer,
      readRestartTargetVersion: async () => {
        if (!locked) calls.outsideLock.push('target-probe');
        calls.targetChecks++;
        return { version: targetVer };
      },
      runUpdate: () => {
        if (!locked) calls.outsideLock.push('update');
        calls.update++;
        options.onUpdate?.();
        diskVer = installTo;
        targetVer = options.installedReport || installTo;
      },
      ...(options.installedReport !== undefined ? { installedVersion: () => options.installedReport! } : {}),
      writeIntent: (i) => {
        if (!locked) calls.outsideLock.push('intent');
        calls.intents.push(i);
      },
      triggerRestart: (verifiedExecutable) => {
        if (!locked) calls.outsideLock.push('restart');
        if (options.restartThrows?.()) throw new Error('restart already pending');
        calls.restart++;
        calls.restartTargets.push(verifiedExecutable);
      },
      log: (m) => { calls.logs.push(m); },
    };

    return {
      deps,
      calls,
      state,
      setNow: (ms: number) => { nowMs = ms; },
      advance: (deltaMs: number) => { nowMs += deltaMs; },
      setBusy: (b: boolean) => { busy = b; },
      setRunningVer: (v: string) => { runningVer = v; },
      setTargetVer: (v: string) => { targetVer = v; },
    };
  }

  it('defers restart and persists pendingRestart when a session becomes busy during runUpdate (TOCTOU guard)', async () => {
    const h = makeInteractiveDeps({
      startVer: '2.64.0',
      installTo: '2.65.0',
      onUpdate: () => {
        // Simulate a 3-minute download during which a user starts an active turn.
        h.advance(3 * MIN);
        h.setBusy(true);
      },
    });

    await runMaintenanceTick(h.deps);

    expect(h.calls.update).toBe(1);
    expect(h.calls.busyChecks).toBe(2); // pre-install gate + post-install gate
    expect(h.calls.restart).toBe(0);
    expect(h.calls.intents).toEqual([]);
    expect(h.state.autoUpdate?.lastDate).toBe(TODAY);
    const expectedIso = new Date(NOON + 3 * MIN).toISOString();
    expect(h.state.pendingRestart).toEqual({
      oldVersion: '2.64.0',
      newVersion: '2.65.0',
      installedAt: expectedIso,
      deferredCount: 1,
      lastDeferredAt: expectedIso,
      lastDeferredLogAt: expectedIso,
    });
    expect(h.calls.logs.join('\n')).toMatch(/deferring restart until idle/);
  });

  it('applies pendingRestart on a subsequent idle tick even when today is already marked in autoUpdate.lastDate', async () => {
    const h = makeInteractiveDeps({
      startVer: '2.64.0',
      installTo: '2.65.0',
      onUpdate: () => {
        h.advance(2 * MIN);
        h.setBusy(true);
      },
    });

    // Tick 1: installs 2.65.0 on disk (so currentVersion() is now 2.65.0 under Node,
    // while runningVersion() is still 2.64.0), then defers restart because busy.
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart?.newVersion).toBe('2.65.0');

    // Tick 2 (+1 min): still busy — increments deferredCount, throttles log, does not re-install.
    h.advance(1 * MIN);
    const logsAfterTick1 = h.calls.logs.length;
    await runMaintenanceTick(h.deps);
    expect(h.calls.update).toBe(1);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart?.deferredCount).toBe(2);
    expect(h.state.pendingRestart?.lastDeferredAt).toBe(new Date(NOON + 3 * MIN).toISOString());
    expect(h.calls.logs.length).toBe(logsAfterTick1); // throttled

    // Tick 3 (+14 min, total 15 min since initial log): still busy — emits one throttled log.
    h.advance(PENDING_RESTART_LOG_INTERVAL_MS - 1 * MIN);
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart?.deferredCount).toBe(3);
    expect(h.calls.logs.length).toBe(logsAfterTick1 + 1);
    expect(h.calls.logs[h.calls.logs.length - 1]).toMatch(/still deferred.*deferred 3 times/);

    // Tick 4 (+1 min): still busy — throttled again right after the previous log.
    h.advance(1 * MIN);
    await runMaintenanceTick(h.deps);
    expect(h.calls.logs.length).toBe(logsAfterTick1 + 1);
    expect(h.state.pendingRestart?.deferredCount).toBe(4);

    // Tick 5 (+1 min): fleet becomes idle — immediately flushes pendingRestart inside lock.
    h.advance(1 * MIN);
    h.setBusy(false);
    await runMaintenanceTick(h.deps);
    expect(h.calls.update).toBe(1); // never re-ran npm/self-update
    expect(h.calls.restart).toBe(1);
    expect(h.calls.outsideLock).toEqual([]);
    expect(h.calls.intents).toEqual([
      {
        kind: 'update',
        oldVersion: '2.64.0',
        newVersion: '2.65.0',
        at: new Date(NOON + 2 * MIN + PENDING_RESTART_LOG_INTERVAL_MS + 2 * MIN).toISOString(),
      },
    ]);
    expect(h.state.pendingRestart).toBeUndefined();
    expect(h.calls.logs[h.calls.logs.length - 1]).toMatch(/fleet idle, restarting to apply 2\.64\.0 → 2\.65\.0/);
  });

  it('works identically for standalone binary self-replace (currentVersion stays baked at old version)', async () => {
    const h = makeInteractiveDeps({
      startVer: '3.18.4',
      runningVer: '3.18.4',
      installTo: '3.18.4', // baked version does not change on disk
      installedReport: '3.19.0',
      onUpdate: () => {
        h.advance(1 * MIN);
        h.setBusy(true);
      },
    });

    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart?.newVersion).toBe('3.19.0');

    h.advance(2 * MIN);
    h.setBusy(false);
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(1);
    expect(h.calls.intents).toEqual([
      expect.objectContaining({ kind: 'update', oldVersion: '3.18.4', newVersion: '3.19.0' }),
    ]);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  function pendingTwoSixFive(): PendingRestartState {
    return {
      oldVersion: '2.64.0',
      newVersion: '2.65.0',
      installedAt: new Date(NOON).toISOString(),
      deferredCount: 1,
      lastDeferredAt: new Date(NOON).toISOString(),
    };
  }

  it.each(['2.64.0', '2.63.0'])(
    'clears pendingRestart without restarting after an external rollback to %s',
    async rolledBackTo => {
      const h = makeInteractiveDeps({
        init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
        startVer: rolledBackTo,
        runningVer: rolledBackTo,
        busy: false,
      });

      await runMaintenanceTick(h.deps);

      expect(h.calls.update).toBe(0);
      expect(h.calls.restart).toBe(0);
      expect(h.calls.targetChecks).toBe(1);
      expect(h.calls.intents).toEqual([]);
      expect(h.calls.outsideLock).toEqual([]);
      expect(h.state.pendingRestart).toBeUndefined();
    },
  );

  it('still flushes when the old process is running but the disk target is the pending newVersion', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });

    await runMaintenanceTick(h.deps);

    expect(h.calls.targetChecks).toBe(1);
    expect(h.calls.restart).toBe(1);
    expect(h.calls.intents).toEqual([
      expect.objectContaining({ kind: 'update', oldVersion: '2.64.0', newVersion: '2.65.0' }),
    ]);
    expect(h.calls.outsideLock).toEqual([]);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('uses an out-of-band newer disk target and reports that actual version', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.66.0',
      runningVer: '2.64.0',
      busy: false,
    });

    await runMaintenanceTick(h.deps);

    expect(h.calls.restart).toBe(1);
    expect(h.calls.intents).toEqual([
      expect.objectContaining({ kind: 'update', oldVersion: '2.64.0', newVersion: '2.66.0' }),
    ]);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('retains pendingRestart after an inconclusive target probe and retries without a stale intent', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });
    h.setTargetVer('');

    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.calls.intents).toEqual([]);
    expect(h.state.pendingRestart?.newVersion).toBe('2.65.0');

    h.setTargetVer('2.65.0');
    h.advance(MIN);
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(1);
    expect(h.calls.intents).toEqual([
      expect.objectContaining({ kind: 'update', oldVersion: '2.64.0', newVersion: '2.65.0' }),
    ]);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('defers again when a session becomes busy during the asynchronous target probe', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });
    const probe = h.deps.readRestartTargetVersion;
    h.deps.readRestartTargetVersion = async pending => {
      const result = await probe(pending);
      h.advance(30_000);
      h.setBusy(true);
      return result;
    };

    await runMaintenanceTick(h.deps);

    expect(h.calls.targetChecks).toBe(1);
    expect(h.calls.busyChecks).toBe(2);
    expect(h.calls.restart).toBe(0);
    expect(h.calls.intents).toEqual([]);
    expect(h.state.pendingRestart?.deferredCount).toBe(2);
    expect(h.state.pendingRestart?.lastDeferredAt).toBe(new Date(NOON + 30_000).toISOString());
    expect(h.calls.outsideLock).toEqual([]);
  });

  it.each(['autoRestart', 'autoUpdate'] as const)('honors %s being disabled during the target probe', async setting => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });
    let current: MaintenanceConfig = {
      autoUpdate: { enabled: true, time: '12:00' },
      autoRestart: { enabled: true },
    };
    h.deps.readConfig = () => current;
    const probe = h.deps.readRestartTargetVersion;
    h.deps.readRestartTargetVersion = async pending => {
      const result = await probe(pending);
      current = setting === 'autoRestart'
        ? { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: false } }
        : { autoUpdate: { enabled: false, time: '12:00' }, autoRestart: { enabled: true } };
      return result;
    };

    await runMaintenanceTick(h.deps);

    expect(h.calls.targetChecks).toBe(1);
    expect(h.calls.restart).toBe(0);
    expect(h.calls.intents).toEqual([]);
    if (setting === 'autoRestart') {
      expect(h.state.pendingRestart).toBeUndefined();
    } else {
      expect(h.state.pendingRestart?.newVersion).toBe('2.65.0');
    }
  });

  it('does not restart when maintenance stops while the target probe is in flight', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });
    let running = true;
    h.deps.shouldContinue = () => running;
    const probe = h.deps.readRestartTargetVersion;
    h.deps.readRestartTargetVersion = async pending => {
      const result = await probe(pending);
      running = false;
      return result;
    };

    await runMaintenanceTick(h.deps);
    expect(h.calls.targetChecks).toBe(1);
    expect(h.calls.restart).toBe(0);
    expect(h.calls.intents).toEqual([]);
    expect(h.state.pendingRestart?.newVersion).toBe('2.65.0');

    running = true;
    h.deps.readRestartTargetVersion = probe;
    h.advance(MIN);
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(1);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('passes the exact verified executable through to the restart handoff', async () => {
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pendingTwoSixFive() },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });
    h.deps.readRestartTargetVersion = async () => ({
      version: '2.65.0',
      executable: '/verified/botmux',
    });

    await runMaintenanceTick(h.deps);

    expect(h.calls.restart).toBe(1);
    expect(h.calls.restartTargets).toEqual(['/verified/botmux']);
    expect(h.calls.outsideLock).toEqual([]);
  });

  it('auto-clears stale pendingRestart when an external restart already moved to newVersion or newer', () => {
    const pending: PendingRestartState = {
      oldVersion: '2.64.0',
      newVersion: '2.65.0',
      installedAt: new Date(NOON).toISOString(),
      deferredCount: 2,
      lastDeferredAt: new Date(NOON + MIN).toISOString(),
    };

    // Case 1: externally restarted onto exact target version 2.65.0.
    const exact = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pending },
      startVer: '2.65.0',
      runningVer: '2.65.0',
      busy: true, // even while busy, stale pendingRestart is cleaned up without restarting
    });
    runMaintenanceTick(exact.deps);
    expect(exact.calls.restart).toBe(0);
    expect(exact.calls.update).toBe(0);
    expect(exact.state.pendingRestart).toBeUndefined();
    expect(exact.calls.writes).toBe(1);
    expect(exact.calls.logs.join('\n')).toMatch(/cleared stale pending restart.*2\.65\.0/);

    // Case 2: externally upgraded & restarted onto an even newer version 2.66.0.
    const newer = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pending },
      startVer: '2.66.0',
      runningVer: '2.66.0',
    });
    runMaintenanceTick(newer.deps);
    expect(newer.calls.restart).toBe(0);
    expect(newer.state.pendingRestart).toBeUndefined();
    expect(newer.calls.logs.join('\n')).toMatch(/cleared stale pending restart.*2\.66\.0/);

    // Case 3: stale pendingRestart from yesterday is cleared AND today's due update still runs.
    const nextDay = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: '2026-06-06' }, pendingRestart: pending },
      startVer: '2.65.0',
      runningVer: '2.65.0',
      installTo: '2.66.0',
    });
    runMaintenanceTick(nextDay.deps);
    expect(nextDay.state.pendingRestart).toBeUndefined();
    expect(nextDay.calls.update).toBe(1);
    expect(nextDay.calls.restart).toBe(1);
    expect(nextDay.calls.intents).toEqual([
      expect.objectContaining({ oldVersion: '2.65.0', newVersion: '2.66.0' }),
    ]);
  });

  it('does not falsely clear pendingRestart on a canary-to-stable channel switch before restarting', async () => {
    const pending: PendingRestartState = {
      oldVersion: '3.56.0-canary.1',
      newVersion: '3.55.0',
      installedAt: new Date(NOON).toISOString(),
      deferredCount: 1,
      lastDeferredAt: new Date(NOON).toISOString(),
    };
    const h = makeInteractiveDeps({
      init: { autoUpdate: { lastDate: TODAY }, pendingRestart: pending },
      startVer: '3.55.0',
      runningVer: '3.56.0-canary.1',
      busy: false,
    });

    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(1);
    expect(h.calls.intents).toEqual([
      expect.objectContaining({ oldVersion: '3.56.0-canary.1', newVersion: '3.55.0' }),
    ]);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('preserves pendingRestart if triggerRestart fails transiently, then succeeds on next idle tick', async () => {
    let shouldFail = true;
    const h = makeInteractiveDeps({
      init: {
        autoUpdate: { lastDate: TODAY },
        pendingRestart: {
          oldVersion: '2.64.0',
          newVersion: '2.65.0',
          installedAt: new Date(NOON).toISOString(),
          deferredCount: 1,
          lastDeferredAt: new Date(NOON).toISOString(),
        },
      },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
      restartThrows: () => shouldFail,
    });

    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart?.newVersion).toBe('2.65.0');
    expect(h.calls.logs.join('\n')).toMatch(/pending restart to 2\.65\.0 failed/);

    shouldFail = false;
    h.advance(1 * MIN);
    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(1);
    expect(h.state.pendingRestart).toBeUndefined();
  });

  it('clears pendingRestart without restarting if autoRestart was turned off', async () => {
    const h = makeInteractiveDeps({
      config: { autoUpdate: { enabled: true, time: '12:00' }, autoRestart: { enabled: false } },
      init: {
        autoUpdate: { lastDate: TODAY },
        pendingRestart: {
          oldVersion: '2.64.0',
          newVersion: '2.65.0',
          installedAt: new Date(NOON).toISOString(),
          deferredCount: 1,
          lastDeferredAt: new Date(NOON).toISOString(),
        },
      },
      startVer: '2.65.0',
      runningVer: '2.64.0',
      busy: false,
    });

    await runMaintenanceTick(h.deps);
    expect(h.calls.restart).toBe(0);
    expect(h.state.pendingRestart).toBeUndefined();
    expect(h.calls.logs.join('\n')).toMatch(/auto-restart disabled/);
  });
});
