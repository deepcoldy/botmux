import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatSupervisorStatusHeader,
  isFleetStatusStoppedEmpty,
  projectFleetStatus,
  readFleetStatus,
  readFleetStatusSnapshot,
  readFleetDaemonEnvFile,
  waitFleetOnline,
  resolveFleetDaemonEnv,
  inspectSupervisorState,
  liveSupervisorTarget,
  resolveFleetMembers,
  resolveTopicIndexSpec,
  fleetHealthMembers,
} from '../src/core/fleet-runtime.js';
import { writeFleetState } from '../src/core/fleet-state-store.js';
import type { FleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { freshProc, type FleetState } from '../src/core/fleet-supervisor-policy.js';
import { sessionTempDir } from '../src/core/session-temp.js';
import { resolveEntrySpawn, entryForSubcommand } from '../src/core/self-spawn.js';

const dirs: string[] = [];
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'fleet-runtime-')); dirs.push(d); return d; }
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const online = (name: string, pid: number): ReturnType<typeof freshProc> => freshProc(name, `cli_${name}`, pid, 'T');

describe('topic index fleet member', () => {
  it('has both runtime entry forms and is excluded from restart health gates', () => {
    try {
      vi.stubEnv('BOTMUX_TOPIC_SEARCH', '1');
      expect(resolveFleetMembers()).toContainEqual(resolveTopicIndexSpec());
      expect(fleetHealthMembers().map(m => m.name)).not.toContain('topic-index');
      expect(entryForSubcommand('__topic-indexer')).toBe('topic-indexer');
      expect(resolveEntrySpawn('topic-indexer', '/private/dist').args.at(-1)).toBe('/private/dist/index-topic-indexer.js');
      expect(entryForSubcommand('__topic-search-query')).toBe('topic-search-query');
      expect(resolveEntrySpawn('topic-search-query', '/private/dist').args.at(-1)).toBe('/private/dist/index-topic-search-query.js');
      expect(resolveFleetMembers().some(member => member.entry === 'topic-search-query')).toBe(false);
      vi.stubEnv('BOTMUX_TOPIC_SEARCH', '0');
      expect(resolveFleetMembers().some(member => member.name === 'topic-index')).toBe(false);
      vi.stubEnv('BOTMUX_TOPIC_SEARCH', 'false');
      expect(resolveFleetMembers().some(member => member.name === 'topic-index')).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('projectFleetStatus', () => {
  it('reports supervisor + rows, cross-checking liveness with the injected probe', () => {
    const state: FleetState = {
      supervisorPid: 100,
      supervisorStartedAt: '2026-01-01T00:00:00Z',
      procs: [online('botmux-0', 200), online('botmux-1', 201)],
    };
    // Probe says 100 + 200 alive, 201 dead.
    const alive = new Set([100, 200]);
    const status = projectFleetStatus(state, (pid) => alive.has(pid));
    expect(status.supervisorPid).toBe(100);
    expect(status.supervisorAlive).toBe(true);
    expect(status.rows).toHaveLength(2);
    expect(status.rows[0]).toMatchObject({ name: 'botmux-0', pid: 200, status: 'online', alive: true });
    // 201 recorded 'online' but the probe says dead → alive:false (status must
    // never lie about liveness between the supervisor's reconcile ticks).
    expect(status.rows[1]).toMatchObject({ name: 'botmux-1', pid: 201, status: 'online', alive: false });
    expect(status.rows.every(row => row.attestedAlive === undefined)).toBe(true);
  });

  it('null state → empty projection', () => {
    const status = projectFleetStatus(null, () => false);
    expect(status.supervisorPid).toBe(0);
    expect(status.supervisorAlive).toBe(false);
    expect(status.rows).toEqual([]);
  });

  it('default probe treats pid 0 / stopped rows as not alive', () => {
    const state: FleetState = {
      supervisorPid: 0,
      supervisorStartedAt: '',
      procs: [{ ...online('botmux-0', 0), status: 'stopped', pid: 0 }],
    };
    const status = projectFleetStatus(state); // real pidAlive
    expect(status.supervisorAlive).toBe(false);
    expect(status.rows[0].alive).toBe(false);
  });
});

describe('identity-attested member projection', () => {
  it('separates exact, recycled, legacy, unverifiable and wrong-command rows without changing raw alive', () => {
    const state: FleetState = {
      supervisorPid: 0,
      supervisorStartedAt: '',
      procs: [
        { ...online('botmux-exact', 61), entry: 'daemon', processStart: 'birth-61', pidNamespace: 'pid:[100]' },
        { ...online('botmux-recycled', 62), entry: 'daemon', processStart: 'recorded-old', pidNamespace: 'pid:[100]' },
        { ...online('botmux-legacy', 63), entry: 'daemon' },
        { ...online('botmux-unreadable', 64), entry: 'daemon', processStart: 'birth-64', pidNamespace: 'pid:[100]' },
        { ...online('botmux-wrong-command', 65), entry: 'daemon', processStart: 'birth-65', pidNamespace: 'pid:[100]' },
        { ...online('botmux-no-namespace', 66), entry: 'daemon', processStart: 'birth-66' },
      ],
    };
    const evidence: Record<number, { identity?: string; commandLine?: string; namespace?: string }> = {
      61: { identity: 'birth-61', commandLine: 'node /opt/dist/index-daemon.js', namespace: 'pid:[100]' },
      62: { identity: 'current-unrelated', commandLine: 'node /opt/dist/index-daemon.js', namespace: 'pid:[100]' },
      63: { identity: 'birth-63', commandLine: 'node /opt/dist/index-daemon.js', namespace: 'pid:[100]' },
      64: { identity: 'birth-64', commandLine: undefined, namespace: 'pid:[100]' },
      65: { identity: 'birth-65', commandLine: '/usr/bin/other-process', namespace: 'pid:[100]' },
      66: { identity: 'birth-66', commandLine: 'node /opt/dist/index-daemon.js', namespace: 'pid:[100]' },
    };
    const runtime: FleetProcessIdentityRuntime = {
      readIdentity: pid => evidence[pid]?.identity,
      readCommandLine: pid => evidence[pid]?.commandLine,
      readPidNamespace: pid => evidence[pid]?.namespace,
      pidExists: () => true,
    };

    const status = projectFleetStatus(state, () => true, runtime, { inspectMembers: true });

    // The legacy kill-0 value is retained for existing control paths, while the
    // attested projection refuses to treat those raw PID hits as identity proof.
    expect(status.rows.map(row => row.alive)).toEqual([true, true, true, true, true, true]);
    expect(status.rows.map(row => row.attestedAlive)).toEqual([
      true,
      false,
      null,
      null,
      false,
      process.platform === 'linux' ? null : true,
    ]);
    expect(status.rows[0]).toMatchObject({ processStart: 'birth-61', pidNamespace: 'pid:[100]' });
  });

  it('keeps legacy Darwin lstart unknown while accepting the versioned birth format', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const legacy = 'Fri Nov 27 20:00:00 2026';
    const versioned = 'lstart-utc-v1:Fri Nov 27 20:00:00 2026';
    const identities: Record<number, string> = { 61: legacy, 62: versioned };
    const runtime: FleetProcessIdentityRuntime = {
      readIdentity: pid => identities[pid],
      readCommandLine: () => 'node /opt/dist/index-daemon.js',
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };
    try {
      const status = projectFleetStatus({
        supervisorPid: 0,
        supervisorStartedAt: '',
        procs: [
          { ...online('botmux-legacy-darwin', 61), entry: 'daemon', processStart: legacy },
          { ...online('botmux-versioned-darwin', 62), entry: 'daemon', processStart: versioned },
        ],
      }, () => true, runtime, { inspectMembers: true });
      expect(status.rows.map(row => row.attestedAlive)).toEqual([null, true]);
    } finally {
      platform.mockRestore();
    }
  });
});

describe('inspectSupervisorState', () => {
  const base: FleetState = {
    supervisorPid: 61, supervisorStartedAt: 'T', supervisorEntry: '/opt/botmux',
    supervisorProcessStart: 'boot-a:123', supervisorCommand: '/opt/botmux __supervisor', procs: [],
  };
  const runtime = (identity: string | undefined, command: string | undefined) => ({
    readIdentity: () => identity, readCommandLine: () => command, pidExists: () => true,
    readPidNamespace: () => undefined,
  });

  it('rejects the document incident shape: live pid belongs to an unrelated process', () => {
    expect(inspectSupervisorState(base, runtime('boot-a:999', '[ksoftirqd/9]'))).toEqual({ status: 'stale' });
  });

  it('accepts only the exact persisted supervisor generation and command', () => {
    expect(inspectSupervisorState(base, runtime('boot-a:123', '/opt/botmux __supervisor')).status).toBe('exact');
    expect(inspectSupervisorState(base, runtime('boot-a:123', '/opt/other __supervisor'))).toEqual({ status: 'stale' });
  });

  it('rejects an otherwise identical supervisor from another PID namespace', () => {
    const namespaced = { ...base, supervisorPidNamespace: 'pid:[100]' };
    const deps = runtime('boot-a:123', '/opt/botmux __supervisor');
    deps.readPidNamespace = () => 'pid:[999]';
    expect(inspectSupervisorState(namespaced, deps)).toEqual({ status: 'stale' });
  });

  it('supports legacy state only when its recorded entry still identifies a supervisor', () => {
    const legacy = { ...base, supervisorProcessStart: undefined, supervisorCommand: undefined };
    expect(inspectSupervisorState(legacy, runtime('boot-a:123', '/opt/botmux __supervisor')).status).toBe('exact');
    expect(inspectSupervisorState(legacy, runtime('boot-a:123', '[ksoftirqd/9]'))).toEqual({ status: 'stale' });
  });

  it('supports pre-identity state only when the live command is a built-in supervisor entry', () => {
    const malformed = { ...base, supervisorProcessStart: undefined, supervisorCommand: undefined, supervisorEntry: undefined };
    expect(inspectSupervisorState(malformed, runtime('boot-a:123', '/opt/botmux __supervisor')).status).toBe('exact');
    expect(inspectSupervisorState(malformed, runtime('boot-a:123', '/opt/other __daemon'))).toEqual({ status: 'stale' });
  });
});

describe('liveSupervisorTarget', () => {
  it('migrates a pre-identity state row after attesting the built-in supervisor command', () => {
    const p = join(tmp(), 'fleet.json');
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: 'T',
      procs: [],
    });
    const runtime = {
      readIdentity: () => 'boot-a:123',
      readCommandLine: () => '/opt/botmux __supervisor',
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    expect(liveSupervisorTarget(p, runtime)).toEqual({
      pid: process.pid,
      processStart: 'boot-a:123',
      commandLine: '/opt/botmux __supervisor',
    });
  });

  it('still fails closed when a pre-identity supervisor command is unreadable', () => {
    const p = join(tmp(), 'fleet.json');
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: 'T',
      procs: [],
    });
    const runtime = {
      readIdentity: () => 'boot-a:123',
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    expect(() => liveSupervisorTarget(p, runtime)).toThrow(
      `fleet: 无法核验 supervisor pid ${process.pid} 的进程身份；为避免双实例，已中止操作`,
    );
  });
});

describe('readFleetStatus (path-injected)', () => {
  it('does not call an arbitrary live pid a supervisor without matching identity', () => {
    const p = join(tmp(), 'fleet.json');
    // Use our own pid so the liveness cross-check sees it alive.
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: 'T',
      procs: [online('botmux-0', process.pid)],
    });
    const status = readFleetStatus(p);
    expect(status.supervisorAlive).toBe(false);
    expect(status.rows[0]).toMatchObject({ name: 'botmux-0', alive: true, status: 'online' });
  });

  it('absent file → empty, not-alive', () => {
    const status = readFleetStatus(join(tmp(), 'nope.json'));
    expect(status.supervisorPid).toBe(0);
    expect(status.supervisorAlive).toBe(false);
    expect(status.supervisorVerification).toBe('stale');
    expect(status.rows).toEqual([]);
  });

  it('preserves unverifiable supervisor state instead of folding it into not-running', () => {
    const p = join(tmp(), 'fleet.json');
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: '2026-12-07T00:00:00Z',
      supervisorProcessStart: 'lstart-utc-v1:Mon Dec  7 00:00:00 2026',
      supervisorCommand: '/opt/botmux __supervisor',
      procs: [online('botmux-0', process.pid)],
    });
    const unverifiableRuntime = {
      readIdentity: () => undefined,
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    const { kind, status } = readFleetStatusSnapshot(p, unverifiableRuntime);
    expect(kind).toBe('ready');
    expect(status.supervisorAlive).toBe(false);
    expect(status.supervisorVerification).toBe('unverifiable');
    expect(isFleetStatusStoppedEmpty({ ...status, rows: [] })).toBe(false);

    const header = formatSupervisorStatusHeader(status);
    expect(header).toContain(`pid ${process.pid}`);
    expect(header).not.toContain('未在运行');
  });

  it('threads the status retry option through the snapshot so a slow first probe recovers', () => {
    const p = join(tmp(), 'fleet.json');
    const identity = 'lstart-utc-v1:Tue Dec  8 07:27:50 2026';
    writeFleetState(p, {
      supervisorPid: 61,
      supervisorStartedAt: '2026-12-07T00:00:00Z',
      supervisorProcessStart: identity,
      supervisorCommand: '/opt/botmux __supervisor',
      procs: [],
    });
    let identityCalls = 0;
    const flakyRuntime = {
      // The first sample of the first round fails (simulating the 2s ps
      // timeout); every identity read from the retry round onward succeeds.
      readIdentity: () => {
        identityCalls += 1;
        return identityCalls === 1 ? undefined : identity;
      },
      readCommandLine: () => '/opt/botmux __supervisor',
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    const retried = readFleetStatusSnapshot(p, flakyRuntime, { retryTimeoutMs: 5_000 });
    expect(retried.status.supervisorVerification).toBe('exact');
    expect(retried.status.supervisorAlive).toBe(true);

    // Without the opt-in option the shared default stays a single inspection.
    identityCalls = 0;
    const single = readFleetStatusSnapshot(p, flakyRuntime);
    expect(single.status.supervisorVerification).toBe('unverifiable');
    expect(single.status.supervisorAlive).toBe(false);
  });

  it('formats distinct headers for exact, unverifiable, and stale supervisor states', () => {
    expect(formatSupervisorStatusHeader({
      supervisorPid: 72393,
      supervisorAlive: true,
      supervisorVerification: 'exact',
      supervisorStartedAt: '2026-12-07T00:00:00Z',
    })).toContain('pid 72393');

    const unverifiable = formatSupervisorStatusHeader({
      supervisorPid: 72393,
      supervisorAlive: false,
      supervisorVerification: 'unverifiable',
      supervisorStartedAt: '2026-12-07T00:00:00Z',
    });
    expect(unverifiable).toContain('72393');
    expect(unverifiable).not.toContain('未在运行');

    const stale = formatSupervisorStatusHeader({
      supervisorPid: 72393,
      supervisorAlive: false,
      supervisorVerification: 'stale',
      supervisorStartedAt: '2026-12-07T00:00:00Z',
    });
    expect(stale).toContain('未在运行');
    expect(isFleetStatusStoppedEmpty({
      supervisorAlive: false,
      supervisorVerification: 'stale',
      rows: [],
    })).toBe(true);
  });
});

describe('waitFleetOnline', () => {
  it('empty expected set → healthy immediately', () => {
    const r = waitFleetOnline([], 100, join(tmp(), 'nope.json'));
    expect(r).toMatchObject({ healthy: true, online: 0, expected: 0, pending: [] });
  });

  it('does not accept live member pids while the supervisor identity is stale', () => {
    const p = join(tmp(), 'fleet.json');
    // Two DISTINCT live pids (projection identity forbids a shared live pid):
    // our own pid and our parent's, both alive for the duration of the test.
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: 'T',
      procs: [online('botmux-0', process.pid), online('botmux-1', process.ppid)],
    });
    const r = waitFleetOnline(['botmux-0', 'botmux-1'], 0, p);
    expect(r).toEqual({
      healthy: false, online: 0, expected: 2, pending: ['botmux-0', 'botmux-1'],
    });
  });

  it('times out reporting the pending (never-online) bots', () => {
    const p = join(tmp(), 'fleet.json');
    // botmux-0 online+alive; botmux-1 recorded but pid dead → stays pending.
    writeFleetState(p, {
      supervisorPid: process.pid,
      supervisorStartedAt: 'T',
      procs: [online('botmux-0', process.pid), { ...online('botmux-1', 999_999), status: 'launching', pid: 0 }],
    });
    const r = waitFleetOnline(['botmux-0', 'botmux-1'], 300, p);
    expect(r.healthy).toBe(false);
    expect(r.expected).toBe(2);
    expect(r.online).toBe(0);
    expect(r.pending).toEqual(['botmux-0', 'botmux-1']);
  });

  it('times out when the state file is absent', () => {
    const r = waitFleetOnline(['botmux-0'], 300, join(tmp(), 'absent.json'));
    expect(r.healthy).toBe(false);
    expect(r.pending).toEqual(['botmux-0']);
  });
});

describe('resolveFleetDaemonEnv (migration: SESSION_DATA_DIR must survive pm2→supervisor)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('REGRESSION #4: injects SESSION_DATA_DIR so supervised children keep ~/.botmux/data', () => {
    // The old pm2 ecosystem injected `SESSION_DATA_DIR: DATA_DIR` into every bot
    // daemon AND the dashboard. The pm2→supervisor migration deleted the ecosystem
    // and did NOT re-inject it — so daemons/dashboard fell back to <pkg>/data
    // (config.session.dataDir is `SESSION_DATA_DIR ?? packagedDataDir`, and the
    // daemon entrypoints don't run the CLI's `??= resolveDataDir()`), silently
    // moving the data root on upgrade. resolveFleetDaemonEnv must pin it.
    const home = mkdtempSync(join(tmpdir(), 'fleet-home-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', ''); // simulate a clean CLI env (env unset)
    // stubEnv('') sets an empty string; delete it so `??=` sees genuinely-unset.
    delete process.env.SESSION_DATA_DIR;

    const env = resolveFleetDaemonEnv(process.env, '');
    // Resolves to the stable user data dir (~/.botmux/data under the stubbed HOME),
    // NOT the package dir — this is exactly what the old ecosystem's DATA_DIR was.
    expect(env.SESSION_DATA_DIR).toBe(join(home, '.botmux', 'data'));
  });

  it('does NOT override an explicitly-set SESSION_DATA_DIR (??= keeps ambient value)', () => {
    const home = mkdtempSync(join(tmpdir(), 'fleet-home-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', '/custom/data/root');
    const env = resolveFleetDaemonEnv(process.env, '');
    expect(env.SESSION_DATA_DIR).toBe('/custom/data/root'); // ambient override wins
  });

  it('drops a session scratch TMPDIR inherited from a restart run inside a session', () => {
    // `botmux restart` from a session shell carries that session's scratch as
    // TMPDIR/TMP/TEMP. Workers pin their Gateway socket root from it, so it
    // must not reach the fleet or g.sock exceeds macOS's AF_UNIX limit again.
    const home = mkdtempSync(join(tmpdir(), 'fleet-home-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    const scratch = sessionTempDir(join(home, '.botmux', 'data'), '6c255026-e993-495d-80ec-85d2c3c440dc');
    const env = resolveFleetDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      SESSION_DATA_DIR: '/custom/data/root',
      TMPDIR: `${scratch}/`,
      TMP: scratch,
      TEMP: scratch,
    }, '');

    expect(env.TMPDIR).toBeUndefined();
    expect(env.TMP).toBeUndefined();
    expect(env.TEMP).toBeUndefined();
  });

  it('keeps an operator-chosen TMPDIR outside the session scratch tree', () => {
    const home = mkdtempSync(join(tmpdir(), 'fleet-home-'));
    dirs.push(home);
    vi.stubEnv('HOME', home);
    const env = resolveFleetDaemonEnv({
      SESSION_DATA_DIR: '/custom/data/root',
      TMPDIR: '/var/tmp/botmux/',
      TMP: join(home, '.cache', 'botmux', 'session-tmp-other'),
    }, '');

    expect(env.TMPDIR).toBe('/var/tmp/botmux/');
    expect(env.TMP).toBe(join(home, '.cache', 'botmux', 'session-tmp-other'));
  });

  it('reloads WEB_HOST from .env before a session-origin restart spawns the supervisor', () => {
    const env = resolveFleetDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      WEB_HOST: '127.0.0.1',
      SESSION_DATA_DIR: '/custom/data/root',
    }, 'WEB_HOST=10.9.9.9');

    expect(env.WEB_HOST).toBe('10.9.9.9');
  });

  it('reloads persisted settings when the caller explicitly requests a refresh', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: '127.0.0.1',
      SESSION_DATA_DIR: '/custom/data/root',
    }, 'WEB_HOST=10.9.9.9', true);

    expect(env.WEB_HOST).toBe('10.9.9.9');
  });

  it('uses only the authenticated detached fallback when .env cannot be read', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: 'must-not-win',
      WEB_EXTERNAL_PORT: '9999',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'failed' }, {
      refreshPersistedEnv: true,
      readFailureFallback: { WEB_HOST: '127.0.0.1', WEB_EXTERNAL_PORT: '9000' },
    });

    expect(env.WEB_HOST).toBe('127.0.0.1');
    expect(env.WEB_EXTERNAL_PORT).toBe('9000');
  });

  it('preserves the legacy boolean refresh fallback on read failure', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_PORT: '9000',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'failed' }, true);

    expect(env.WEB_HOST).toBe('127.0.0.1');
    expect(env.WEB_EXTERNAL_PORT).toBe('9000');
  });

  it('preserves an inferred session refresh fallback on read failure', () => {
    const env = resolveFleetDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_PORT: '9000',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'failed' }, {});

    expect(env.WEB_HOST).toBe('127.0.0.1');
    expect(env.WEB_EXTERNAL_PORT).toBe('9000');
  });

  it('ignores the fallback snapshot when .env is loaded', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: 'inherited',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'loaded', text: 'WEB_HOST=10.9.9.9' }, {
      refreshPersistedEnv: true,
      readFailureFallback: { WEB_HOST: 'fallback' },
    });

    expect(env.WEB_HOST).toBe('10.9.9.9');
  });

  it('ignores the fallback snapshot when .env is confirmed missing', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: 'inherited',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'missing' }, {
      refreshPersistedEnv: true,
      readFailureFallback: { WEB_HOST: 'fallback', WEB_EXTERNAL_PORT: '9000' },
    });

    expect(env.WEB_HOST).toBe('0.0.0.0');
    expect(env.WEB_EXTERNAL_PORT).toBe('');
  });

  it('fails closed on read failure when no validated fallback exists', () => {
    const env = resolveFleetDaemonEnv({
      WEB_HOST: 'untrusted-inherited',
      WEB_EXTERNAL_PORT: '9999',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'failed' }, { refreshPersistedEnv: true });

    expect(env.WEB_HOST).toBe('0.0.0.0');
    expect(env.WEB_EXTERNAL_PORT).toBe('');
  });

  it('keeps the resolved snapshot stable when the supervisor parses a changed file again', () => {
    const first = resolveFleetDaemonEnv({
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_PORT: '9000',
      SESSION_DATA_DIR: '/custom/data/root',
    }, 'WEB_HOST=10.9.9.9\nWEB_EXTERNAL_PORT=9100', true);
    const second = resolveFleetDaemonEnv(
      first,
      'WEB_HOST=192.0.2.10\nWEB_EXTERNAL_PORT=9200',
      false,
    );

    expect(second.WEB_HOST).toBe('10.9.9.9');
    expect(second.WEB_EXTERNAL_PORT).toBe('9100');
  });

  it('pins a complete inherited snapshot after a read failure so supervisor retry cannot drift', () => {
    const first = resolveFleetDaemonEnv({
      WEB_HOST: '127.0.0.1',
      SESSION_DATA_DIR: '/custom/data/root',
    }, { status: 'failed' }, {
      refreshPersistedEnv: true,
      readFailureFallback: { WEB_HOST: '127.0.0.1' },
    });
    const second = resolveFleetDaemonEnv(
      first,
      'WEB_HOST=192.0.2.10\nWEB_EXTERNAL_PORT=9200',
      false,
    );

    expect(second.WEB_HOST).toBe('127.0.0.1');
    expect(second.WEB_EXTERNAL_PORT).toBe('');
  });
});

describe('readFleetDaemonEnvFile', () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

  it('loads a replacement that appears during the bounded ENOENT quiet period', () => {
    let readAttempt = 0;
    const readTextFile = vi.fn(() => {
      readAttempt += 1;
      if (readAttempt < 3) throw errno('ENOENT');
      return 'WEB_HOST=127.0.0.1';
    });
    const statFile = vi.fn(() => { throw errno('ENOENT'); });
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', readTextFile, statFile, {
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({
      status: 'loaded',
      text: 'WEB_HOST=127.0.0.1',
    });
    expect(waits).toEqual([10, 25]);
    expect(readTextFile).toHaveBeenCalledTimes(3);
    expect(statFile).toHaveBeenCalledTimes(2);
  });

  it('keeps uninterrupted ENOENT uncertain when no writer barrier can confirm deletion', () => {
    const readTextFile = vi.fn(() => { throw errno('ENOENT'); });
    const statFile = vi.fn(() => { throw errno('ENOENT'); });
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', readTextFile, statFile, {
      retryDelaysMs: [4, 9],
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({ status: 'failed' });
    expect(waits).toEqual([4, 9]);
    expect(readTextFile).toHaveBeenCalledTimes(3);
    expect(statFile).toHaveBeenCalledTimes(3);
  });

  it('does not classify the file as missing when any ENOENT round observes it present', () => {
    const readTextFile = vi.fn(() => { throw errno('ENOENT'); });
    const statFile = vi.fn()
      .mockImplementationOnce(() => ({}))
      .mockImplementation(() => { throw errno('ENOENT'); });
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', readTextFile, statFile, {
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({ status: 'failed' });
    expect(waits).toEqual([10, 25]);
    expect(readTextFile).toHaveBeenCalledTimes(3);
    expect(statFile).toHaveBeenCalledTimes(3);
  });

  it('reports a non-ENOENT read error immediately without probing or waiting', () => {
    const readTextFile = vi.fn(() => { throw errno('EACCES'); });
    const statFile = vi.fn(() => ({}));
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', readTextFile, statFile, {
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({ status: 'failed' });
    expect(statFile).not.toHaveBeenCalled();
    expect(waits).toEqual([]);
  });

  it('reports a non-ENOENT presence-probe error immediately without waiting', () => {
    const readTextFile = vi.fn(() => { throw errno('ENOENT'); });
    const statFile = vi.fn(() => { throw errno('EIO'); });
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', readTextFile, statFile, {
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({ status: 'failed' });
    expect(readTextFile).toHaveBeenCalledOnce();
    expect(statFile).toHaveBeenCalledOnce();
    expect(waits).toEqual([]);
  });

  it('returns an immediately loaded file without an initial stat or wait', () => {
    const statFile = vi.fn(() => ({}));
    const waits: number[] = [];

    expect(readFleetDaemonEnvFile('/fake/.env', () => 'WEB_HOST=127.0.0.1', statFile, {
      sleep: delayMs => waits.push(delayMs),
    })).toEqual({
      status: 'loaded',
      text: 'WEB_HOST=127.0.0.1',
    });
    expect(statFile).not.toHaveBeenCalled();
    expect(waits).toEqual([]);
  });
});
