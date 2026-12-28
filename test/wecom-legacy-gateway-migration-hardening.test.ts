import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { wecomConfigId } from '../src/im/wecom/config/discovery.js';
import {
  readWecomFleetDesiredState,
  setWecomFleetDesiredState,
  setWecomFleetDesiredStopped,
  wecomFleetDesiredStatePath,
} from '../src/im/wecom/config/fleet-desired-state.js';
import { listWecomFleetConnections } from '../src/im/wecom/config/fleet-members.js';
import { wecomBotRoot } from '../src/im/wecom/config/runtime.js';
import type { FleetProcessAttestation, FleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import {
  LEGACY_GATEWAY_MIGRATION_MAX_WAIT_MS,
  LEGACY_GATEWAY_STOP_GRACE_MS,
  MAX_STATE_FILE_BYTES,
  migrateLegacyDashboardGateways,
  productionLegacyMigrationDeps,
  readParentPid,
  type LegacyGatewayMigrationDeps,
} from '../src/cli/wecom/legacy-gateway-migration.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface MockProcess {
  start: string;
  /** Optional alternate format returned when readIdentity omits recordedProcessStart. */
  defaultIdentity?: string;
  ppid: number;
  pidNamespace?: string;
  alive: boolean;
  onTerm: 'exit-with-core' | 'exit' | 'ignore';
  exitDelayMs: number;
  core?: number;
  unkillable?: boolean;
}

class MockWorld {
  clock = 0;
  totalSleptMs = 0;
  readonly procs = new Map<number, MockProcess>();
  readonly signals: Array<{ pid: number; pidNamespace?: string; signal: NodeJS.Signals; at: number }> = [];
  private readonly pending: Array<{ at: number; run: () => void }> = [];
  readIdentityOverride?: (pid: number, recorded?: string) => string | undefined;
  readNamespaceOverride?: (pid: number) => string | undefined;

  spawn(pid: number, proc: Partial<MockProcess> & { start: string }): void {
    this.procs.set(pid, {
      ppid: 1,
      alive: true,
      onTerm: 'exit',
      exitDelayMs: 100,
      ...proc,
    });
  }

  private exit(pid: number): void {
    const proc = this.procs.get(pid);
    if (!proc || !proc.alive) return;
    proc.alive = false;
    for (const child of this.procs.values()) if (child.ppid === pid) child.ppid = 1;
  }

  readonly runtime: FleetProcessIdentityRuntime = {
    readIdentity: (pid, recorded) => {
      if (this.readIdentityOverride) return this.readIdentityOverride(pid, recorded);
      const proc = this.procs.get(pid);
      if (!proc?.alive) return undefined;
      if (recorded === undefined) return proc.defaultIdentity ?? proc.start;
      if (recorded === proc.start) return proc.start;
      if (proc.defaultIdentity !== undefined && recorded === proc.defaultIdentity) return proc.defaultIdentity;
      return proc.defaultIdentity ?? proc.start;
    },
    readCommandLine: () => 'wecom-gateway',
    readPidNamespace: pid => {
      if (this.readNamespaceOverride) return this.readNamespaceOverride(pid);
      const proc = this.procs.get(pid);
      return proc?.alive ? proc.pidNamespace : undefined;
    },
    pidExists: pid => !!this.procs.get(pid)?.alive,
  };

  signal = (target: FleetProcessAttestation, signal: NodeJS.Signals): boolean => {
    const proc = this.procs.get(target.pid);
    const identityMatches = proc?.alive && (
      proc.start === target.processStart
      || (proc.defaultIdentity !== undefined && proc.defaultIdentity === target.processStart)
    );
    if (!identityMatches) return false;
    if (target.pidNamespace && proc.pidNamespace !== target.pidNamespace) return false;
    this.signals.push({ pid: target.pid, pidNamespace: target.pidNamespace, signal, at: this.clock });
    if (signal === 'SIGKILL') {
      if (!proc.unkillable) this.exit(target.pid);
    } else if (proc.onTerm !== 'ignore') {
      this.pending.push({
        at: this.clock + proc.exitDelayMs,
        run: () => {
          if (proc.onTerm === 'exit-with-core' && proc.core) this.exit(proc.core);
          this.exit(target.pid);
        },
      });
    }
    return true;
  };

  async sleep(ms: number): Promise<void> {
    this.totalSleptMs += ms;
    this.clock += ms;
    for (const event of this.pending.filter(e => e.at <= this.clock)) {
      this.pending.splice(this.pending.indexOf(event), 1);
      event.run();
    }
  }
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wecom-mig-harden-'));
  tempDirs.push(root);
  return {
    root,
    world: new MockWorld(),
    warnings: [] as string[],
    infos: [] as string[],
  };
}

type Fixture = ReturnType<typeof makeFixture>;

const JOB_CREATED = Date.parse('2026-11-10T08:00:00.000Z');
const AFTER_JOB = () => new Date(JOB_CREATED + 60_000);

function addConnection(
  f: Fixture,
  name: string,
  extra: Record<string, unknown> = {},
  managedCoreOverrides: Record<string, unknown> = {},
) {
  const file = join(f.root, name, 'config.json');
  const stateDir = join(f.root, name, 'core-state');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    botId: `bot-${name}`,
    coreUrl: 'http://127.0.0.1:18080',
    allowedUsers: ['u'],
    managedCore: {
      botId: `local_${name}`,
      cli: 'codex',
      backend: 'pty',
      workingDirectory: f.root,
      port: 18080,
      stateDir,
      ...managedCoreOverrides,
    },
    ...extra,
  }));
  const registry = join(f.root, 'config-registry.json');
  const paths: string[] = existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf8')).paths : [];
  writeFileSync(registry, JSON.stringify({ version: 1, paths: [...paths, file] }));
  return { configId: wecomConfigId(file), file, stateDir };
}

function writeJob(
  f: Fixture,
  configId: string,
  fields: Record<string, unknown>,
): string {
  const path = join(f.root, 'dashboard-jobs', `${configId}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 1,
    configId,
    botKey: 'k',
    launchId: 'l',
    createdAt: JOB_CREATED,
    ...fields,
  }));
  return path;
}

function writeCoreDescriptor(stateDir: string, botId: string, payload: Record<string, unknown>): string {
  const dir = join(stateDir, 'dashboard-daemons');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${botId}.json`);
  writeFileSync(file, JSON.stringify(payload));
  return file;
}

function makeDeps(f: Fixture, overrides: Partial<LegacyGatewayMigrationDeps> = {}): LegacyGatewayMigrationDeps {
  return {
    root: f.root,
    listConnections: () => listWecomFleetConnections(f.root),
    readDesired: () => {
      const snapshot = readWecomFleetDesiredState(f.root);
      if (snapshot.status !== 'ok') throw new Error(snapshot.reason);
      return snapshot.connections;
    },
    markRunning: ids => {
      // Fall back to production-style update when tests exercise the legacy path.
      const prod = productionLegacyMigrationDeps({ warn: () => {}, info: () => {} }, { root: f.root });
      prod.markRunning(ids);
    },
    runtime: f.world.runtime,
    readStartIdentity: pid => (f.world.procs.get(pid)?.alive ? f.world.procs.get(pid)!.start : undefined),
    readParentPid: pid => f.world.procs.get(pid)?.ppid,
    readBootId: () => undefined,
    isZombie: () => false,
    signal: f.world.signal,
    now: () => f.world.clock,
    sleep: ms => f.world.sleep(ms),
    warn: line => f.warnings.push(line),
    info: line => f.infos.push(line),
    ...overrides,
  };
}

function setupOrphan(f: Fixture, name: string, gatewayPid: number, corePid: number, port = 18080) {
  const conn = addConnection(f, name, {}, { port });
  f.world.spawn(corePid, { start: `c${corePid}`, ppid: 1, onTerm: 'exit', exitDelayMs: 400 });
  const descriptor = writeCoreDescriptor(conn.stateDir, `local_${name}`, {
    pid: corePid,
    processStartIdentity: `c${corePid}`,
    ipcPort: port,
  });
  const job = writeJob(f, conn.configId, { pid: gatewayPid, processStart: `g${gatewayPid}` });
  const lock = join(wecomBotRoot(`bot-${name}`, f.root), 'instance.lock');
  return { ...conn, descriptor, job, lock };
}

describe('isGone: macOS legacy lstart compatibility, fail-closed probes, and pidNamespace verification', () => {
  it('waits full grace period and escalates to SIGKILL for a macOS legacy lstart gateway ignoring SIGTERM', async () => {
    const f = fixtureWithLegacyMacOsGateway();
    const { conn, job } = f;

    const summary = await migrateLegacyDashboardGateways(makeDeps(f.fixture));

    expect(f.fixture.world.signals.map(s => [s.pid, s.signal])).toEqual([
      [100, 'SIGTERM'],
      [100, 'SIGKILL'],
      [101, 'SIGTERM'],
    ]);
    // SIGKILL must occur after the full grace period, never at 0ms.
    const killEvent = f.fixture.world.signals.find(s => s.pid === 100 && s.signal === 'SIGKILL');
    expect(killEvent?.at).toBeGreaterThanOrEqual(LEGACY_GATEWAY_STOP_GRACE_MS);
    expect(f.fixture.world.procs.get(100)!.alive).toBe(false);
    expect(f.fixture.world.procs.get(101)!.alive).toBe(false);
    expect(existsSync(job)).toBe(false);
    expect(summary.migrated).toEqual([conn.configId]);
  });

  it('deduplicates legacy and normalized macOS identities for the same journaled core', async () => {
    const f = fixtureWithLegacyMacOsGateway();
    const legacyCore = f.fixture.world.procs.get(101)!.start;
    Object.assign(f.fixture.world.procs.get(101)!, { onTerm: 'ignore' });
    writeJob(f.fixture, f.conn.configId, {
      pid: 100,
      processStart: f.fixture.world.procs.get(100)!.start,
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: legacyCore },
      },
    });

    await migrateLegacyDashboardGateways(makeDeps(f.fixture));

    expect(f.fixture.world.signals.filter(s => s.pid === 101).map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(f.job)).toBe(false);
  });

  it('fails closed when readIdentity transiently returns undefined for a live process and never drops its job', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'a');
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore', unkillable: true });
    const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    let signalledTerm = false;
    const baseSignal = f.world.signal;
    f.world.readIdentityOverride = (pid, recorded) => {
      const proc = f.world.procs.get(pid);
      if (!proc?.alive) return undefined;
      // After SIGTERM, simulate transient probe timeouts/failures while the PID stays alive.
      if (signalledTerm && pid === 100) return undefined;
      return recorded === undefined && proc.defaultIdentity ? proc.defaultIdentity : proc.start;
    };

    const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
      signal: (target, sig) => {
        if (target.pid === 100 && sig === 'SIGTERM') signalledTerm = true;
        return baseSignal(target, sig);
      },
    }));

    expect(f.world.signals.map(s => [s.pid, s.signal])).toEqual([
      [100, 'SIGTERM'],
      [100, 'SIGKILL'],
    ]);
    expect(f.world.totalSleptMs).toBeGreaterThanOrEqual(LEGACY_GATEWAY_STOP_GRACE_MS);
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(existsSync(job)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);
    expect(summary.migrated).toEqual([]);
  });

  it('checks pidNamespace in isGone: fails closed when unreadable, treats namespace change as exited', async () => {
    // Part A: unreadable namespace while alive -> fail closed (wait + SIGKILL + keep job if unkillable)
    {
      const f = makeFixture();
      const conn = addConnection(f, 'ns-unreadable');
      f.world.spawn(100, { start: 'g100', pidNamespace: 'pid:[4026532000]', onTerm: 'ignore', unkillable: true });
      const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100', pidNamespace: 'pid:[4026532000]' });

      let afterTerm = false;
      const baseSignal = f.world.signal;
      f.world.readNamespaceOverride = pid => {
        if (afterTerm && pid === 100) return undefined;
        return f.world.procs.get(pid)?.alive ? f.world.procs.get(pid)!.pidNamespace : undefined;
      };

      const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
        signal: (target, sig) => {
          if (target.pid === 100 && sig === 'SIGTERM') afterTerm = true;
          return baseSignal(target, sig);
        },
      }));

      expect(f.world.signals.map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(existsSync(job)).toBe(true);
      expect(summary.remaining).toEqual([conn.configId]);
    }

    // Part B: PID reused in a different pidNamespace -> recognized as gone without sending SIGKILL
    {
      const f = makeFixture();
      const conn = addConnection(f, 'ns-changed');
      f.world.spawn(100, { start: 'g100', pidNamespace: 'pid:[4026532000]', onTerm: 'ignore' });
      const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100', pidNamespace: 'pid:[4026532000]' });

      const baseSignal = f.world.signal;
      const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
        signal: (target, sig) => {
          const ok = baseSignal(target, sig);
          if (sig === 'SIGTERM') {
            // Original exited and another namespace reused the exact same PID + start string.
            f.world.procs.set(100, {
              start: 'g100',
              pidNamespace: 'pid:[4026539999]',
              ppid: 1,
              alive: true,
              onTerm: 'ignore',
              exitDelayMs: 100,
            });
          }
          return ok;
        },
      }));

      expect(f.world.signals.map(s => s.signal)).toEqual(['SIGTERM']);
      expect(f.world.procs.get(100)!.alive).toBe(true);
      expect(existsSync(job)).toBe(false);
      expect(summary.migrated).toEqual([conn.configId]);
    }
  });
});

function fixtureWithLegacyMacOsGateway() {
  const f = makeFixture();
  const conn = addConnection(f, 'mac');
  const legacyLstart = 'Tue Nov 10 08:00:00 2026';
  const normalizedV1 = 'lstart-utc-v1:1794297600';
  f.world.spawn(100, {
    start: legacyLstart,
    defaultIdentity: normalizedV1,
    onTerm: 'ignore',
    core: 101,
    exitDelayMs: 100,
  });
  f.world.spawn(101, {
    start: 'Tue Nov 10 08:00:01 2026',
    defaultIdentity: 'lstart-utc-v1:1794297601',
    ppid: 100,
    onTerm: 'exit',
    exitDelayMs: 200,
  });
  writeCoreDescriptor(conn.stateDir, 'local_mac', {
    pid: 101,
    processStartIdentity: 'Tue Nov 10 08:00:01 2026',
    ipcPort: 18080,
  });
  const job = writeJob(f, conn.configId, { pid: 100, processStart: legacyLstart });
  return { fixture: f, conn, job };
}

describe('symlink, dangling lock, size limit, and non-regular file guards', () => {
  it('refuses to follow a symlinked dashboard-jobs directory and leaves external files untouched', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'a');
    f.world.spawn(100, { start: 'g100' });

    const externalDir = join(f.root, 'external-jobs');
    mkdirSync(externalDir, { recursive: true });
    const externalJob = join(externalDir, `${conn.configId}.json`);
    const payload = JSON.stringify({
      version: 1,
      configId: conn.configId,
      botKey: 'k',
      launchId: 'l',
      pid: 100,
      processStart: 'g100',
      createdAt: JOB_CREATED,
    });
    writeFileSync(externalJob, payload);
    symlinkSync(externalDir, join(f.root, 'dashboard-jobs'));

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(readFileSync(externalJob, 'utf8')).toBe(payload);
    expect(summary).toEqual({ migrated: [], keptStopped: [], forgotten: [], orphansStopped: [], remaining: [] });
    expect(f.warnings).toHaveLength(1);
  });

  it('refuses symlinked (valid and dangling) and oversized job files without reading, journalling, or unlinking', async () => {
    const f = makeFixture();
    const connA = addConnection(f, 'a');
    const connB = addConnection(f, 'b');
    const connC = addConnection(f, 'c');
    f.world.spawn(100, { start: 'g100' });
    f.world.spawn(200, { start: 'g200' });

    const jobsDir = join(f.root, 'dashboard-jobs');
    mkdirSync(jobsDir, { recursive: true });

    const externalTarget = join(f.root, 'outside.json');
    const externalPayload = JSON.stringify({
      version: 1,
      configId: connA.configId,
      botKey: 'k',
      launchId: 'l',
      pid: 100,
      processStart: 'g100',
      createdAt: JOB_CREATED,
    });
    writeFileSync(externalTarget, externalPayload);
    const symlinkJob = join(jobsDir, `${connA.configId}.json`);
    symlinkSync(externalTarget, symlinkJob);

    const danglingJob = join(jobsDir, `${connB.configId}.json`);
    symlinkSync(join(f.root, 'does-not-exist.json'), danglingJob);

    const hugeJob = join(jobsDir, `${connC.configId}.json`);
    writeFileSync(hugeJob, JSON.stringify({
      version: 1,
      configId: connC.configId,
      botKey: 'k',
      launchId: 'l',
      pid: 200,
      processStart: 'g200',
      pad: 'x'.repeat(70 * 1024),
    }));

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(f.world.procs.get(200)!.alive).toBe(true);
    expect(readFileSync(externalTarget, 'utf8')).toBe(externalPayload);
    expect(lstatSync(symlinkJob).isSymbolicLink()).toBe(true);
    expect(lstatSync(danglingJob).isSymbolicLink()).toBe(true);
    expect(existsSync(hugeJob)).toBe(true);
    expect(summary).toEqual({ migrated: [], keptStopped: [], forgotten: [], orphansStopped: [], remaining: [] });
    expect(f.warnings).toHaveLength(3);
  });

  it('fails closed on a dangling or regular symlink instance.lock and never kills the core', async () => {
    for (const kind of ['dangling', 'target-stale'] as const) {
      const f = makeFixture();
      const a = setupOrphan(f, 'a', 100, 101);
      mkdirSync(dirname(a.lock), { recursive: true });
      if (kind === 'dangling') {
        symlinkSync(join(f.root, 'missing-lock-target'), a.lock);
      } else {
        const fakeLock = join(f.root, 'fake-lock');
        writeFileSync(fakeLock, JSON.stringify({ pid: 9999, procStart: 'dead' }));
        symlinkSync(fakeLock, a.lock);
      }

      const summary = await migrateLegacyDashboardGateways(makeDeps(f));

      expect(f.world.signals, kind).toEqual([]);
      expect(f.world.procs.get(101)!.alive, kind).toBe(true);
      expect(existsSync(a.job), kind).toBe(true);
      expect(summary.remaining, kind).toEqual([a.configId]);
      expect(summary.orphansStopped, kind).toEqual([]);
      expect(f.warnings, kind).toHaveLength(1);
    }
  });

  it('returns unconfirmed and keeps the job when dashboard-daemons or core descriptor is a symlink, dangling symlink, oversized, or has NUL stateDir', async () => {
    const cases: Array<[string, (f: Fixture) => { configId: string; job: string }]> = [
      ['dangling descriptor symlink', f => {
        const a = setupOrphan(f, 'a', 100, 101);
        rmSync(a.descriptor);
        symlinkSync(join(f.root, 'missing-desc.json'), a.descriptor);
        return a;
      }],
      ['valid descriptor symlink', f => {
        const a = setupOrphan(f, 'a', 100, 101);
        const external = join(f.root, 'external-desc.json');
        writeFileSync(external, readFileSync(a.descriptor, 'utf8'));
        rmSync(a.descriptor);
        symlinkSync(external, a.descriptor);
        return a;
      }],
      ['symlinked dashboard-daemons directory', f => {
        const a = setupOrphan(f, 'a', 100, 101);
        const externalDir = join(f.root, 'ext-daemons');
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, 'local_a.json'), readFileSync(a.descriptor, 'utf8'));
        rmSync(join(a.stateDir, 'dashboard-daemons'), { recursive: true });
        symlinkSync(externalDir, join(a.stateDir, 'dashboard-daemons'));
        return a;
      }],
      ['oversized descriptor', f => {
        const a = setupOrphan(f, 'a', 100, 101);
        writeFileSync(a.descriptor, JSON.stringify({
          pid: 101,
          processStartIdentity: 'c101',
          ipcPort: 18080,
          pad: 'z'.repeat(70 * 1024),
        }));
        return a;
      }],
      ['stateDir with NUL byte', f => {
        const conn = addConnection(f, 'nul', {}, { stateDir: `${f.root}/nul\0evil` });
        f.world.spawn(101, { start: 'c101', ppid: 1 });
        const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });
        return { configId: conn.configId, job };
      }],
    ];

    for (const [label, prepare] of cases) {
      const f = makeFixture();
      const target = prepare(f);
      const summary = await migrateLegacyDashboardGateways(makeDeps(f));
      expect(f.world.signals, label).toEqual([]);
      expect(f.world.procs.get(101)!.alive, label).toBe(true);
      expect(existsSync(target.job), label).toBe(true);
      expect(summary.remaining, label).toEqual([target.configId]);
      expect(summary.forgotten, label).toEqual([]);
      expect(f.warnings, label).toHaveLength(1);
    }
  });

  it('production fileWrittenAt uses lstatSync: returns mtimeMs for regular files and undefined for symlinks/directories', async () => {
    const f = makeFixture();
    const prod = productionLegacyMigrationDeps({ warn: () => {}, info: () => {} }, { root: f.root });

    const regular = join(f.root, 'regular.json');
    writeFileSync(regular, '{}');
    const linkToRegular = join(f.root, 'link.json');
    symlinkSync(regular, linkToRegular);
    const danglingLink = join(f.root, 'dangling.json');
    symlinkSync(join(f.root, 'nope.json'), danglingLink);
    const dirPath = join(f.root, 'subdir');
    mkdirSync(dirPath);

    expect(typeof prod.fileWrittenAt!(regular)).toBe('number');
    expect(Number.isFinite(prod.fileWrittenAt!(regular))).toBe(true);
    expect(prod.fileWrittenAt!(linkToRegular)).toBeUndefined();
    expect(prod.fileWrittenAt!(danglingLink)).toBeUndefined();
    expect(prod.fileWrittenAt!(dirPath)).toBeUndefined();
    expect(prod.fileWrittenAt!(`${regular}\0bad`)).toBeUndefined();

    // End-to-end: symlinked descriptor never passes boot-time checks as stale and never drops the job.
    const a = setupOrphan(f, 'boot', 100, 101);
    const external = join(f.root, 'old-boot-desc.json');
    writeFileSync(external, readFileSync(a.descriptor, 'utf8'));
    rmSync(a.descriptor);
    symlinkSync(external, a.descriptor);
    const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
      readBootTime: () => ({ kind: 'known', ms: Date.now() + 60_000 }),
      fileWrittenAt: prod.fileWrittenAt,
    }));
    expect(existsSync(a.job)).toBe(true);
    expect(summary.remaining).toEqual([a.configId]);
    expect(summary.forgotten).toEqual([]);
  });

  it('refuses to unlink a job file if it was swapped to a symlink mid-migration', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'swap');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit', exitDelayMs: 50 });
    const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });
    const victim = join(f.root, 'victim.txt');
    writeFileSync(victim, 'keep-me');

    await migrateLegacyDashboardGateways(makeDeps(f, {
      afterStep: step => {
        if (step === 'cores-stopped') {
          rmSync(job);
          symlinkSync(victim, job);
        }
      },
    }));

    expect(readFileSync(victim, 'utf8')).toBe('keep-me');
    expect(lstatSync(job).isSymbolicLink()).toBe(true);
  });
});

describe('atomic desired-state reconciliation under file lock (markRunningIfAllowed)', () => {
  it('preserves a concurrent human wecom stop written before the lock commit and reports keptStopped', async () => {
    const f = makeFixture();
    const a = addConnection(f, 'a');
    const b = addConnection(f, 'b');
    const c = addConnection(f, 'c');

    f.world.spawn(100, { start: 'g100', onTerm: 'exit', exitDelayMs: 50 });
    f.world.spawn(200, { start: 'g200', onTerm: 'exit', exitDelayMs: 50 });
    f.world.spawn(300, { start: 'g300', onTerm: 'exit', exitDelayMs: 50 });
    writeJob(f, a.configId, { pid: 100, processStart: 'g100' });
    writeJob(f, b.configId, { pid: 200, processStart: 'g200' });
    writeJob(f, c.configId, { pid: 300, processStart: 'g300' });

    // b already has a newer human running record; c has a gateway self-stop with reason (must be overwritten).
    setWecomFleetDesiredState(b.configId, 'running', { root: f.root, now: AFTER_JOB });
    setWecomFleetDesiredStopped(c.configId, 'instance_busy', { root: f.root, now: AFTER_JOB });
    const bOriginalUpdatedAt = AFTER_JOB().toISOString();

    const prod = productionLegacyMigrationDeps({ warn: () => {}, info: () => {} }, { root: f.root });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
      markRunningIfAllowed: entries => {
        // Simulate a concurrent `botmux wecom stop <a>` landing right before the locked commit.
        setWecomFleetDesiredState(a.configId, 'stopped', { root: f.root, now: AFTER_JOB });
        return prod.markRunningIfAllowed!(entries);
      },
    }));

    const finalState = readWecomFleetDesiredState(f.root);
    expect(finalState.status).toBe('ok');
    if (finalState.status !== 'ok') return;

    expect(finalState.connections.get(a.configId)).toEqual({
      desired: 'stopped',
      updatedAt: AFTER_JOB().toISOString(),
    });
    expect(finalState.connections.get(b.configId)).toEqual({
      desired: 'running',
      updatedAt: bOriginalUpdatedAt,
    });
    expect(finalState.connections.get(c.configId)?.desired).toBe('running');
    expect(finalState.connections.get(c.configId)?.reason).toBeUndefined();

    expect(summary.keptStopped).toEqual([a.configId]);
    expect(summary.migrated.sort()).toEqual([b.configId, c.configId].sort());
  });

  it('performs no file write when every live connection already has a newer human intent', async () => {
    const f = makeFixture();
    const a = addConnection(f, 'a');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit', exitDelayMs: 50 });
    writeJob(f, a.configId, { pid: 100, processStart: 'g100' });

    setWecomFleetDesiredState(a.configId, 'stopped', { root: f.root, now: AFTER_JOB });
    const desiredFile = wecomFleetDesiredStatePath(f.root);
    const before = readFileSync(desiredFile, 'utf8');

    const prod = productionLegacyMigrationDeps({ warn: () => {}, info: () => {} }, { root: f.root });
    const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
      markRunningIfAllowed: prod.markRunningIfAllowed,
    }));

    expect(readFileSync(desiredFile, 'utf8')).toBe(before);
    expect(summary.keptStopped).toEqual([a.configId]);
  });
});

describe('prototype property lookup, empty lock/descriptor fields, and port range validation', () => {
  it('treats Object.prototype property names like toString/constructor as missing secretEnv', async () => {
    for (const secretEnv of ['toString', 'constructor', 'valueOf'] as const) {
      const f = makeFixture();
      const conn = addConnection(f, 'proto', { secretEnv });
      f.world.spawn(100, { start: 'g100' });
      const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

      const summary = await migrateLegacyDashboardGateways(makeDeps(f, { env: {} }));

      expect(f.world.signals, secretEnv).toEqual([]);
      expect(f.world.procs.get(100)!.alive, secretEnv).toBe(true);
      expect(existsSync(job), secretEnv).toBe(true);
      expect(summary.remaining, secretEnv).toEqual([conn.configId]);
      expect(summary.migrated, secretEnv).toEqual([]);
    }
  });

  it('fails closed on instance.lock with empty procStart or empty bootId for a live process', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['empty procStart', { pid: 500, procStart: '' }],
      ['empty bootId with empty procStart', { pid: 500, procStart: '', bootId: '' }],
      ['empty bootId with live matching procStart', { pid: 500, procStart: 's500', bootId: '' }],
    ];

    for (const [label, lockPayload] of cases) {
      const f = makeFixture();
      const a = setupOrphan(f, 'a', 100, 101);
      f.world.spawn(500, { start: 's500' });
      mkdirSync(dirname(a.lock), { recursive: true });
      writeFileSync(a.lock, JSON.stringify(lockPayload));

      const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
        readBootId: () => 'boot-now',
      }));

      expect(f.world.signals, label).toEqual([]);
      expect(f.world.procs.get(101)!.alive, label).toBe(true);
      expect(existsSync(a.job), label).toBe(true);
      expect(summary.remaining, label).toEqual([a.configId]);
      expect(summary.orphansStopped, label).toEqual([]);
    }
  });

  it('rejects empty processStartIdentity and out-of-range ports (0, negative, >65535) in orphan core verification', async () => {
    // Empty processStartIdentity must yield unconfirmed (never treated as "gone" / forgotten).
    {
      const f = makeFixture();
      const a = setupOrphan(f, 'empty-start', 100, 101);
      writeFileSync(a.descriptor, JSON.stringify({
        pid: 101,
        processStartIdentity: '',
        ipcPort: 18080,
      }));
      const summary = await migrateLegacyDashboardGateways(makeDeps(f));
      expect(f.world.signals).toEqual([]);
      expect(existsSync(a.job)).toBe(true);
      expect(summary.remaining).toEqual([a.configId]);
      expect(summary.forgotten).toEqual([]);
    }

    // Out-of-range ports must never confirm an orphan even if config and descriptor agree.
    for (const badPort of [0, -1, 65536] as const) {
      const f = makeFixture();
      const a = setupOrphan(f, 'bad-port', 100, 101, badPort);
      const summary = await migrateLegacyDashboardGateways(makeDeps(f));
      expect(f.world.signals, String(badPort)).toEqual([]);
      expect(f.world.procs.get(101)!.alive, String(badPort)).toBe(true);
      expect(existsSync(a.job), String(badPort)).toBe(true);
      expect(summary.remaining, String(badPort)).toEqual([a.configId]);
      expect(summary.orphansStopped, String(badPort)).toEqual([]);
    }
  });
});

describe('monotonic wait bounds and composite birthKey deduplication/isolation', () => {
  it('stays strictly within LEGACY_GATEWAY_MIGRATION_MAX_WAIT_MS when wall clock jumps backward by 1 hour or returns NaN', async () => {
    for (const mode of ['backward-1h', 'nan'] as const) {
      const f = makeFixture();
      const conn = addConnection(f, 'clock');
      f.world.spawn(100, { start: 'g100', onTerm: 'ignore', unkillable: true });
      writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

      let wallNow = 10_000_000;
      const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
        now: () => (mode === 'nan' ? Number.NaN : wallNow),
        sleep: async ms => {
          f.world.totalSleptMs += ms;
          // Jump backward 1 hour on every tick.
          wallNow -= 3_600_000;
        },
      }));

      expect(f.world.totalSleptMs, mode).toBeLessThanOrEqual(LEGACY_GATEWAY_MIGRATION_MAX_WAIT_MS);
      expect(f.world.signals.map(s => s.signal), mode).toEqual(['SIGTERM', 'SIGKILL']);
      expect(summary.remaining, mode).toEqual([conn.configId]);
    }
  });

  it('deduplicates signals when two jobs reference the same core and isolates identical PIDs across pidNamespaces', async () => {
    // Part A: two jobs pointing to the exact same core -> only 1 SIGTERM sent.
    {
      const f = makeFixture();
      const a = addConnection(f, 'dup-a');
      const b = addConnection(f, 'dup-b');
      f.world.spawn(101, { start: 'c101', ppid: 1, onTerm: 'exit', exitDelayMs: 200 });
      writeJob(f, a.configId, {
        pid: 100,
        processStart: 'g100',
        migration: { startedAt: '2026-11-10T08:01:00.000Z', core: { pid: 101, processStart: 'c101' }, orphan: true },
      });
      writeJob(f, b.configId, {
        pid: 200,
        processStart: 'g200',
        migration: { startedAt: '2026-11-10T08:01:00.000Z', core: { pid: 101, processStart: 'c101' }, orphan: true },
      });

      const summary = await migrateLegacyDashboardGateways(makeDeps(f));

      expect(f.world.signals.filter(s => s.pid === 101 && s.signal === 'SIGTERM')).toHaveLength(1);
      expect(summary.orphansStopped.sort()).toEqual([a.configId, b.configId].sort());
    }

    // Part B: same numeric PID in two different pidNamespaces -> survivor status does not bleed across namespaces.
    {
      const f = makeFixture();
      const nsA = addConnection(f, 'ns-a');
      const nsB = addConnection(f, 'ns-b');
      const jobA = writeJob(f, nsA.configId, {
        pid: 100,
        processStart: 'g100',
        migration: {
          startedAt: '2026-11-10T08:01:00.000Z',
          core: { pid: 300, processStart: 'c300-ns1', pidNamespace: 'pid:[1001]' },
          orphan: true,
        },
      });
      const jobB = writeJob(f, nsB.configId, {
        pid: 200,
        processStart: 'g200',
        migration: {
          startedAt: '2026-11-10T08:01:00.000Z',
          core: { pid: 300, processStart: 'c300-ns2', pidNamespace: 'pid:[1002]' },
          orphan: true,
        },
      });

      const byStart = new Map<string, { ns: string; alive: boolean; unkillable: boolean }>([
        ['c300-ns1', { ns: 'pid:[1001]', alive: true, unkillable: true }],
        ['c300-ns2', { ns: 'pid:[1002]', alive: true, unkillable: false }],
      ]);
      let activeNs = 'pid:[1001]';
      const signals: Array<{ start: string; ns?: string; signal: NodeJS.Signals }> = [];

      const customRuntime: FleetProcessIdentityRuntime = {
        readIdentity: (pid, recorded) => {
          if (pid !== 300 || !recorded) return undefined;
          const entry = byStart.get(recorded);
          if (entry?.alive) {
            activeNs = entry.ns;
            return recorded;
          }
          // When this target exited while another namespace still owns PID 300,
          // probing PID 300 observes the surviving process's identity.
          for (const [start, other] of byStart) {
            if (other.alive) {
              activeNs = other.ns;
              return start;
            }
          }
          return undefined;
        },
        readCommandLine: () => 'core',
        readPidNamespace: pid => (pid === 300 ? activeNs : undefined),
        pidExists: pid => pid === 300 && [...byStart.values()].some(e => e.alive),
      };

      const summary = await migrateLegacyDashboardGateways(makeDeps(f, {
        runtime: customRuntime,
        signal: (target, signal) => {
          const entry = byStart.get(target.processStart);
          if (!entry?.alive || entry.ns !== target.pidNamespace) return false;
          signals.push({ start: target.processStart, ns: target.pidNamespace, signal });
          if ((signal === 'SIGTERM' || signal === 'SIGKILL') && !entry.unkillable) entry.alive = false;
          return true;
        },
      }));

      expect(signals.filter(s => s.start === 'c300-ns2').map(s => s.signal)).toEqual(['SIGTERM']);
      expect(signals.filter(s => s.start === 'c300-ns1').map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(summary.remaining).toEqual([nsA.configId]);
      expect(summary.orphansStopped).toEqual([nsB.configId]);
      expect(existsSync(jobA)).toBe(true);
      expect(existsSync(jobB)).toBe(false);
    }
  });
});

describe('journal parsing, dirty-field sanitization, state monotonicity, and strict readParentPid', () => {
  it('ignores malformed migration fields (array, missing or empty startedAt) and classifies gone jobs as forgotten', async () => {
    for (const badMigration of [[], {}, { startedAt: '' }, { startedAt: 123, keptStopped: true }] as const) {
      const f = makeFixture();
      const conn = addConnection(f, 'malformed');
      const job = writeJob(f, conn.configId, {
        pid: 100,
        processStart: 'g100',
        migration: badMigration,
      });

      const summary = await migrateLegacyDashboardGateways(makeDeps(f));

      expect(existsSync(job)).toBe(false);
      expect(summary.forgotten).toEqual([conn.configId]);
      expect(summary.migrated).toEqual([]);
      expect(summary.keptStopped).toEqual([]);
    }
  });

  it('sanitizes dirty fields on journaledCore and rejects empty pidNamespace', async () => {
    // Part A: dirty extra fields on journaledCore are stripped on re-journal.
    {
      const f = makeFixture();
      const conn = addConnection(f, 'dirty');
      f.world.spawn(100, { start: 'g100', onTerm: 'ignore', unkillable: true });
      f.world.spawn(101, { start: 'c101', ppid: 999 });
      const job = writeJob(f, conn.configId, {
        pid: 100,
        processStart: 'g100',
        migration: {
          startedAt: '2026-11-10T08:01:00.000Z',
          core: { pid: 101, processStart: 'c101', extraEvil: 'drop-me', commandLine: 'spoofed' },
        },
      });

      await migrateLegacyDashboardGateways(makeDeps(f));

      const rewritten = JSON.parse(readFileSync(job, 'utf8'));
      expect(rewritten.migration.core).toEqual({ pid: 101, processStart: 'c101' });
      expect('extraEvil' in rewritten.migration.core).toBe(false);
      expect('commandLine' in rewritten.migration.core).toBe(false);
    }

    // Part B: empty pidNamespace on journaledCore is rejected and not signalled.
    // The unusable journal must also keep the job: the live core it names must
    // not be forgotten together with the recovery record.
    {
      const f = makeFixture();
      const conn = addConnection(f, 'empty-ns');
      f.world.spawn(101, { start: 'c101', ppid: 1 });
      const jobPath = writeJob(f, conn.configId, {
        pid: 100,
        processStart: 'g100',
        migration: {
          startedAt: '2026-11-10T08:01:00.000Z',
          core: { pid: 101, processStart: 'c101', pidNamespace: '' },
          orphan: true,
        },
      });

      let summary = await migrateLegacyDashboardGateways(makeDeps(f));

      expect(f.world.signals).toEqual([]);
      expect(f.world.procs.get(101)!.alive).toBe(true);
      expect(summary.orphansStopped).toEqual([]);
      expect(existsSync(jobPath)).toBe(true);
      expect(summary.remaining).toEqual([conn.configId]);
      expect(summary.forgotten).toEqual([]);

      // Once the journal carries a valid core identity, the next run completes recovery.
      writeJob(f, conn.configId, {
        pid: 100,
        processStart: 'g100',
        migration: {
          startedAt: '2026-11-10T08:01:00.000Z',
          core: { pid: 101, processStart: 'c101' },
          orphan: true,
        },
      });
      summary = await migrateLegacyDashboardGateways(makeDeps(f));
      expect(f.world.procs.get(101)!.alive).toBe(false);
      expect(existsSync(jobPath)).toBe(false);
      expect(summary.orphansStopped).toEqual([conn.configId]);
      expect(summary.remaining).toEqual([]);
    }
  });

  it('keeps the job when a valid core reference sits inside a malformed migration', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'malformed-core');
    f.world.spawn(101, { start: 'c101', ppid: 1 });
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      // No startedAt: the migration object itself is malformed, but it still
      // carries core evidence that must not be dropped into "no core".
      migration: { core: { pid: 101, processStart: 'c101' } },
    });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);
    expect(summary.forgotten).toEqual([]);
  });

  it('keeps the job when a force-killed live gateway has a blocked core descriptor', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'live-blocked-descriptor');
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore' });
    f.world.spawn(101, { start: 'c101', ppid: 100 });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_live-blocked-descriptor', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.signals.map(s => [s.pid, s.signal])).toEqual([
      [100, 'SIGTERM'],
      [100, 'SIGKILL'],
    ]);
    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);
    expect(summary.migrated).toEqual([]);
  });

  it('keeps the job when SIGTERM exits the gateway but the blocked-descriptor core survives', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'live-graceful-core-survives');
    // The gateway exits on SIGTERM without its own core cleanup succeeding.
    f.world.spawn(100, { start: 'g100', onTerm: 'exit' });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore' });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_live-graceful-core-survives', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);
    expect(summary.migrated).toEqual([]);
  });

  it('persists blocked descriptor evidence so a later missing descriptor is not treated as core-gone', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'blocked-persist');
    // Gateway exits on SIGTERM; the core is left alive.
    f.world.spawn(100, { start: 'g100', onTerm: 'exit' });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore' });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_blocked-persist', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);
    // The blocked state is persisted, not left only in memory.
    const journal = JSON.parse(readFileSync(jobPath, 'utf8'));
    expect(journal.migration.coreBlocked).toBe(true);

    // The anomalous descriptor is removed without stopping the core.
    rmSync(descriptor);
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
    expect(second.forgotten).toEqual([]);
    expect(second.migrated).toEqual([]);

    // Independent evidence (a valid descriptor naming the live core) resolves it.
    writeCoreDescriptor(conn.stateDir, 'local_blocked-persist', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const third = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(existsSync(jobPath)).toBe(false);
    // The journal carries journaledLive, so completing the live migration is
    // reported as migrated rather than orphansStopped.
    expect(third.migrated).toEqual([conn.configId]);
    expect(third.orphansStopped).toEqual([]);
  });

  it('inherits blocked evidence on live re-entry after the gateway survived the first run', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'blocked-live-reentry');
    // First run: the gateway survives even SIGKILL, so the job is retained.
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore', unkillable: true });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore' });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_blocked-live-reentry', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);
    expect(JSON.parse(readFileSync(jobPath, 'utf8')).migration.coreBlocked).toBe(true);

    // The blocked descriptor is removed; on re-entry the gateway now exits on SIGTERM.
    rmSync(descriptor);
    Object.assign(f.world.procs.get(100)!, { onTerm: 'exit', unkillable: false });
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
    expect(second.migrated).toEqual([]);
    expect(second.forgotten).toEqual([]);
    // The persisted evidence must survive the live re-entry journal rewrite.
    expect(JSON.parse(readFileSync(jobPath, 'utf8')).migration.coreBlocked).toBe(true);

    // A valid replacement descriptor provides independent evidence and resolves it.
    writeCoreDescriptor(conn.stateDir, 'local_blocked-live-reentry', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const third = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(existsSync(jobPath)).toBe(false);
    expect(third.migrated).toEqual([conn.configId]);
  });

  it('withholds signals when the blocked-state journal cannot be written and retains the job', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'journal-write-failure');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit' });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore' });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_journal-write-failure', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);

    // Required field alone makes even the bounded projection exceed the cap.
    const jobPath = join(f.root, 'dashboard-jobs', `${conn.configId}.json`);
    mkdirSync(dirname(jobPath), { recursive: true });
    const base = {
      version: 1, configId: conn.configId, botKey: 'k', launchId: '',
      createdAt: JOB_CREATED, pid: 100, processStart: 'g100',
    };
    const launchLength = MAX_STATE_FILE_BYTES - 16 - Buffer.byteLength(JSON.stringify(base), 'utf8');
    writeFileSync(jobPath, JSON.stringify({ ...base, launchId: 'l'.repeat(launchLength) }));

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    // No signal at all: the gateway must stay alive so a later run can retry.
    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);

    // Removing the descriptor does not help: the oversized required field still
    // makes the journal unwritable, so the candidate stays withheld.
    rmSync(descriptor);
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
  });

  it('does not replace an untrusted journal core X with a verified different core Y', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'swap-core');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit' });
    const yPid = 101;
    const xPid = 102;
    f.world.spawn(yPid, { start: 'c101', ppid: 100, onTerm: 'exit' });
    // X is a separate live process the invalid journal reference names.
    f.world.spawn(xPid, { start: 'c102', ppid: 1, onTerm: 'ignore' });
    writeCoreDescriptor(conn.stateDir, 'local_swap-core', {
      pid: yPid,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: xPid, processStart: 'c102', pidNamespace: '' },
      },
    });

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    // The verified gateway core Y is stopped, but X is never signaled.
    expect(f.world.procs.get(yPid)!.alive).toBe(false);
    expect(f.world.procs.get(xPid)!.alive).toBe(true);
    expect(f.world.signals.some(s => s.pid === xPid)).toBe(false);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);
    expect(first.migrated).toEqual([]);
    // The untrusted X reference is preserved, not overwritten with Y.
    const written = JSON.parse(readFileSync(jobPath, 'utf8'));
    expect(written.migration.core.pid).toBe(xPid);

    // A later gone run keeps treating X as unaccounted for.
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(xPid)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
  });

  it('does not let a journal-fallback core X discharge a blocked descriptor naming another live core Y', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'fallback-core-blocked');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit' });
    const xPid = 101; // valid identity from the old journal, stopped by fallback
    const yPid = 102; // the live child named by the blocked symlink descriptor
    f.world.spawn(xPid, { start: 'c101', ppid: 1, onTerm: 'exit' });
    f.world.spawn(yPid, { start: 'c102', ppid: 100, onTerm: 'ignore' });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_fallback-core-blocked', {
      pid: yPid,
      processStartIdentity: 'c102',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    // A valid old journal names X; the descriptor is blocked and names Y.
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: xPid, processStart: 'c101' },
      },
    });

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(xPid)!.alive).toBe(false);
    expect(f.world.procs.get(yPid)!.alive).toBe(true);
    expect(f.world.signals.some(s => s.pid === yPid)).toBe(false);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);
    // The blocked evidence must be persisted despite the fallback core X.
    expect(JSON.parse(readFileSync(jobPath, 'utf8')).migration.coreBlocked).toBe(true);

    // Run 2 (gateway gone): the blocked marker still keeps Y accounted for.
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(yPid)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
  });

  it('keeps the job after graceful SIGTERM even when the gateway took its core down but the descriptor is blocked', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'live-graceful-blocked-descriptor');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit-with-core', core: 101 });
    f.world.spawn(101, { start: 'c101', ppid: 100 });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_live-graceful-blocked-descriptor', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    // The gateway's own graceful shutdown took the core down and no force kill
    // was needed, but the blocked descriptor leaves no verifiable core-gone
    // evidence: the record is retained rather than forgotten.
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);
    expect(summary.migrated).toEqual([]);
  });

  it('keeps the job after force-killing a live gateway whose journaled core was unusable', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'live-invalid-journal');
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore' });
    f.world.spawn(101, { start: 'c101', ppid: 1 });
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: 'c101', pidNamespace: '' },
      },
    });

    const summary = await migrateLegacyDashboardGateways(makeDeps(f));

    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(summary.remaining).toEqual([conn.configId]);

    // The first run must not rewrite the untrusted core evidence into a
    // trusted-looking no-core journal. A second run (gateway already gone)
    // must keep the job again rather than forget the still-living core.
    const journalAfterFirst = JSON.parse(readFileSync(jobPath, 'utf8'));
    expect(journalAfterFirst.migration.core).toMatchObject({ pid: 101, processStart: 'c101' });
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
    expect(second.forgotten).toEqual([]);

    // Once the journal carries a valid core identity, recovery finishes.
    writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: 'c101' },
        orphan: true,
      },
    });
    const third = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(existsSync(jobPath)).toBe(false);
    expect(third.orphansStopped).toEqual([conn.configId]);
  });

  it('keeps an untrusted journal even when the live gateway exits on SIGTERM', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'live-invalid-journal-graceful');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit-with-core', core: 101 });
    f.world.spawn(101, { start: 'c101', ppid: 100 });
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: 'c101', pidNamespace: '' },
      },
    });

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.signals.filter(s => s.pid === 101)).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);

    // The evidence must survive the next run too (the file was not rewritten).
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
  });

  it('keeps a near-limit job readable after journaling so the next run can recover it', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'big-job');
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore' });
    // The core survives SIGKILL, so the job is retained after run 1.
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore', unkillable: true });
    writeCoreDescriptor(conn.stateDir, 'local_big-job', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });

    // Build a job just under the reader's byte cap with a large extra field.
    const jobPath = join(f.root, 'dashboard-jobs', `${conn.configId}.json`);
    mkdirSync(dirname(jobPath), { recursive: true });
    const base = {
      version: 1, configId: conn.configId, botKey: 'k', launchId: 'l',
      createdAt: JOB_CREATED, pid: 100, processStart: 'g100', pad: '',
    };
    const padLength = MAX_STATE_FILE_BYTES - Buffer.byteLength(JSON.stringify(base), 'utf8');
    const initial = JSON.stringify({ ...base, pad: 'x'.repeat(padLength) });
    expect(Buffer.byteLength(initial, 'utf8')).toBeLessThanOrEqual(MAX_STATE_FILE_BYTES);
    writeFileSync(jobPath, initial);

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    // The writer must not produce a file the reader rejects on the next run.
    expect(Buffer.byteLength(readFileSync(jobPath), 'utf8')).toBeLessThanOrEqual(MAX_STATE_FILE_BYTES);
    expect(first.remaining).toEqual([conn.configId]);

    // Round 2 must still parse the journal and keep retrying the living core.
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
    expect(second.forgotten).toEqual([]);
  });

  it('preserves the original readable job when even required fields make the journal too large', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'huge-fields');
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore' });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'ignore', unkillable: true });
    writeCoreDescriptor(conn.stateDir, 'local_huge-fields', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });

    // launchId is a required string with no length cap; build a job at MAX-16.
    const jobPath = join(f.root, 'dashboard-jobs', `${conn.configId}.json`);
    mkdirSync(dirname(jobPath), { recursive: true });
    const base = {
      version: 1, configId: conn.configId, botKey: 'k', launchId: '',
      createdAt: JOB_CREATED, pid: 100, processStart: 'g100',
    };
    const launchLength = MAX_STATE_FILE_BYTES - 16 - Buffer.byteLength(JSON.stringify(base), 'utf8');
    const initial = JSON.stringify({ ...base, launchId: 'l'.repeat(launchLength) });
    expect(Buffer.byteLength(initial, 'utf8')).toBeLessThanOrEqual(MAX_STATE_FILE_BYTES);
    writeFileSync(jobPath, initial);

    const first = await migrateLegacyDashboardGateways(makeDeps(f));
    // The journal write is refused before rename; the original readable file
    // is left untouched and the living core keeps the job pending.
    expect(Buffer.byteLength(readFileSync(jobPath), 'utf8')).toBeLessThanOrEqual(MAX_STATE_FILE_BYTES);
    expect(JSON.parse(readFileSync(jobPath, 'utf8')).launchId.length).toBe(launchLength);
    expect(existsSync(jobPath)).toBe(true);
    expect(first.remaining).toEqual([conn.configId]);

    // Round 2 still reads the original job, re-proves the orphan core and keeps it.
    const second = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(existsSync(jobPath)).toBe(true);
    expect(second.remaining).toEqual([conn.configId]);
    expect(second.forgotten).toEqual([]);
  });

  it('preserves journaledLive and keptStopped across a second interruption when core is discovered on resume', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'mono');
    // First run: live gateway with a newer human stop, but core descriptor is not readable yet.
    f.world.spawn(100, { start: 'g100', onTerm: 'ignore' });
    f.world.spawn(101, { start: 'c101', ppid: 100, onTerm: 'exit', exitDelayMs: 200 });
    const job = writeJob(f, conn.configId, { pid: 100, processStart: 'g100' });
    setWecomFleetDesiredState(conn.configId, 'stopped', { root: f.root, now: AFTER_JOB });

    // Run 1 stops the gateway (which leaves core 101 behind) and crashes right after gateways-stopped.
    await expect(migrateLegacyDashboardGateways(makeDeps(f, {
      afterStep: step => {
        if (step === 'gateways-stopped') throw new Error('crash-1');
      },
    }))).rejects.toThrow('crash-1');

    const afterRun1 = JSON.parse(readFileSync(job, 'utf8'));
    expect(afterRun1.migration.keptStopped).toBe(true);
    expect(afterRun1.migration.orphan).toBeUndefined();
    expect(afterRun1.migration.core).toBeUndefined();

    // Now the core descriptor is readable, and gateway 100 is already gone.
    writeCoreDescriptor(conn.stateDir, 'local_mono', {
      pid: 101,
      processStartIdentity: 'c101',
      ipcPort: 18080,
    });

    // Run 2 discovers the core on the gone branch, re-journals, and crashes before stopping the core.
    await expect(migrateLegacyDashboardGateways(makeDeps(f, {
      afterStep: step => {
        if (step === 'gateways-stopped') throw new Error('crash-2');
      },
    }))).rejects.toThrow('crash-2');

    const afterRun2 = JSON.parse(readFileSync(job, 'utf8'));
    expect(afterRun2.migration.core).toEqual({ pid: 101, processStart: 'c101' });
    expect(afterRun2.migration.keptStopped).toBe(true);
    expect(afterRun2.migration.orphan).toBeUndefined();

    // Run 3 finishes stopping the core and must still report keptStopped (never orphansStopped or migrated).
    const summary = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(existsSync(job)).toBe(false);
    expect(summary.keptStopped).toEqual([conn.configId]);
    expect(summary.orphansStopped).toEqual([]);
    expect(summary.migrated).toEqual([]);
    const desired = readWecomFleetDesiredState(f.root);
    expect(desired.status).toBe('ok');
    if (desired.status === 'ok') {
      expect(desired.connections.get(conn.configId)?.desired).toBe('stopped');
    }
  });

  it('preserves both old and fresh cores across repeated interruptions before core signals', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'dual-core-repeated-interruptions');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit', exitDelayMs: 100 });
    f.world.spawn(101, { start: 'c101', ppid: 1, onTerm: 'exit', exitDelayMs: 100 });
    f.world.spawn(102, { start: 'c102', ppid: 100, onTerm: 'ignore', unkillable: true });
    const descriptor = writeCoreDescriptor(conn.stateDir, 'local_dual-core-repeated-interruptions', {
      pid: 102,
      processStartIdentity: 'c102',
      ipcPort: 18080,
    });
    const external = join(f.root, 'external-descriptor.json');
    writeFileSync(external, readFileSync(descriptor, 'utf8'));
    rmSync(descriptor);
    symlinkSync(external, descriptor);
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: 'c101' },
      },
    });

    await expect(migrateLegacyDashboardGateways(makeDeps(f, {
      afterStep: step => { if (step === 'gateways-stopped') throw new Error('crash-live-before-cores'); },
    }))).rejects.toThrow('crash-live-before-cores');
    const first = JSON.parse(readFileSync(jobPath, 'utf8'));
    expect(first.migration.core).toEqual({ pid: 101, processStart: 'c101' });
    expect(first.migration.coreBlocked).toBe(true);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.procs.get(102)!.alive).toBe(true);

    rmSync(descriptor);
    writeCoreDescriptor(conn.stateDir, 'local_dual-core-repeated-interruptions', {
      pid: 102,
      processStartIdentity: 'c102',
      ipcPort: 18080,
    });
    await expect(migrateLegacyDashboardGateways(makeDeps(f, {
      afterStep: step => { if (step === 'gateways-stopped') throw new Error('crash-resume-before-cores'); },
    }))).rejects.toThrow('crash-resume-before-cores');
    const second = JSON.parse(readFileSync(jobPath, 'utf8'));
    expect(second.migration.core).toEqual({ pid: 101, processStart: 'c101' });
    expect(second.migration.cores).toEqual([
      { pid: 101, processStart: 'c101' },
      { pid: 102, processStart: 'c102' },
    ]);
    expect(second.migration.coreBlocked).toBeUndefined();
    expect(f.world.signals.filter(s => s.pid === 101 || s.pid === 102)).toEqual([]);

    const third = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(f.world.procs.get(102)!.alive).toBe(true);
    expect(f.world.signals.filter(s => s.pid === 101).map(s => s.signal)).toEqual(['SIGTERM']);
    expect(f.world.signals.filter(s => s.pid === 102).map(s => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(jobPath)).toBe(true);
    expect(third.migrated).toEqual([]);
    expect(third.remaining).toEqual([conn.configId]);

    Object.assign(f.world.procs.get(102)!, { onTerm: 'exit', unkillable: false, exitDelayMs: 100 });
    const fourth = await migrateLegacyDashboardGateways(makeDeps(f));
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(f.world.procs.get(102)!.alive).toBe(false);
    expect(existsSync(jobPath)).toBe(false);
    expect(fourth.migrated).toEqual([conn.configId]);
    expect(fourth.remaining).toEqual([]);
  });

  it('withholds every signal when a multi-core journal update fails transiently', async () => {
    const f = makeFixture();
    const conn = addConnection(f, 'multi-core-transient-journal-failure');
    f.world.spawn(100, { start: 'g100', onTerm: 'exit', exitDelayMs: 100 });
    f.world.spawn(101, { start: 'c101', ppid: 1, onTerm: 'exit', exitDelayMs: 100 });
    f.world.spawn(102, { start: 'c102', ppid: 100, onTerm: 'ignore', unkillable: true });
    writeCoreDescriptor(conn.stateDir, 'local_multi-core-transient-journal-failure', {
      pid: 102,
      processStartIdentity: 'c102',
      ipcPort: 18080,
    });
    const jobPath = writeJob(f, conn.configId, {
      pid: 100,
      processStart: 'g100',
      migration: {
        startedAt: '2026-11-10T08:01:00.000Z',
        core: { pid: 101, processStart: 'c101' },
      },
    });
    let now = () => Number.NaN;
    const run = () => migrateLegacyDashboardGateways(makeDeps(f, { now: () => now() }));

    expect((await run()).remaining).toEqual([conn.configId]);
    expect(f.world.signals).toEqual([]);
    expect(f.world.procs.get(100)!.alive).toBe(true);
    expect(f.world.procs.get(101)!.alive).toBe(true);
    expect(f.world.procs.get(102)!.alive).toBe(true);

    expect((await run()).remaining).toEqual([conn.configId]);
    expect(f.world.signals).toEqual([]);
    expect(existsSync(jobPath)).toBe(true);

    now = () => 0;
    Object.assign(f.world.procs.get(102)!, { onTerm: 'exit', unkillable: false, exitDelayMs: 100 });
    const recovered = await run();
    expect(f.world.procs.get(100)!.alive).toBe(false);
    expect(f.world.procs.get(101)!.alive).toBe(false);
    expect(f.world.procs.get(102)!.alive).toBe(false);
    expect(existsSync(jobPath)).toBe(false);
    expect(recovered.migrated).toEqual([conn.configId]);
  });

  it('readParentPid rejects non-decimal outputs for both Linux /proc and POSIX ps', () => {
    expect(readParentPid(42, { platform: 'darwin', readPsPpid: () => '  1234 \n' })).toBe(1234);
    expect(readParentPid(42, { platform: 'linux', readProcStat: () => '42 (node) S 567 42 42 0 -1' })).toBe(567);

    for (const bad of ['0x10', '1e2', '+12', '0012', '12abc', '-1', '0', 'NaN', 'Infinity']) {
      expect(readParentPid(42, { platform: 'darwin', readPsPpid: () => bad }), `ps:${bad}`).toBeUndefined();
      expect(readParentPid(42, { platform: 'linux', readProcStat: () => `42 (node) S ${bad} 42 42` }), `proc:${bad}`).toBeUndefined();
    }
    for (const badPs of ['', '   ', '12 34', '12\n34']) {
      expect(readParentPid(42, { platform: 'darwin', readPsPpid: () => badPs }), `ps:${badPs}`).toBeUndefined();
    }
    expect(readParentPid(42, { platform: 'linux', readProcStat: () => '42 (node) S' })).toBeUndefined();
  });
});
