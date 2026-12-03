import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setForceNodeBunBridgeForTest, collectDarwinExecutableImage, darwinReadExecutableImage,
  type DarwinLibprocProvider,
} from '../src/utils/darwin-libproc.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { captureTraexRunningPidContentIdentity } from '../src/services/traex-runtime-gate.js';
import { resolveTraexRuntimeDomain } from '../src/services/traex-runtime-domain.js';
import {
  acquireTraexRuntimeStart, describeTraexRuntimeBlockers, markTraexRuntimeRunning,
  readTraexRuntimeOccupants, type TraexRuntimeOccupant,
} from '../src/services/traex-runtime-registry.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];
const uid = process.geteuid?.() ?? 501;
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'traex-reattach-content-')));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  __setForceNodeBunBridgeForTest(false);
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function provider(): DarwinLibprocProvider {
  return {
    listAllPids: () => { throw Error('single-PID proof must not scan the host'); },
    readProcessBsdInfo: pid => ({
      pid, ppid: 1, uid, status: 2, comm: 'fixture', name: 'fixture', startTvsec: 100n, startTvusec: 123n,
    }),
    readProcessPath: () => '/fixture/traex',
    readExecutableVnode: () => ({ path: '/fixture/traex', dev: '1', ino: '9007199254740993' }),
    listProcessSocketFds: () => [],
    readProcessSocketFdInfo: () => undefined,
    readProcessArgsAndEnv: () => { throw Error('proof must not read secrets'); },
  };
}

describe('one-PID Darwin mapped-image proof', () => {
  it('uses vnode identity and microsecond birth without inventory/argv/env', () => {
    expect(collectDarwinExecutableImage(provider(), 101, uid)).toEqual({
      pid: 101, path: '/fixture/traex', dev: '1', ino: '9007199254740993', procStart: '100.000123',
    });
  });
  it.each(['missing', 'zombie', 'wrong-user', 'birth-changed', 'same-path-exec', 'path-changed', 'mapping-mismatch'] as const)(
    'leaves %s unproven', scenario => {
      const p = provider();
      const original = p.readProcessBsdInfo;
      if (scenario === 'missing') p.readExecutableVnode = () => undefined;
      if (scenario === 'zombie') p.readProcessBsdInfo = pid => ({ ...original(pid)!, status: 5 });
      if (scenario === 'wrong-user') p.readProcessBsdInfo = pid => ({ ...original(pid)!, uid: uid + 1 });
      if (scenario === 'birth-changed') {
        let n = 0;
        p.readProcessBsdInfo = pid => ({ ...original(pid)!, startTvusec: BigInt(++n) });
      }
      if (scenario === 'same-path-exec') {
        let n = 0;
        p.readExecutableVnode = () => ({ path: '/fixture/traex', dev: '1', ino: String(++n) });
      }
      if (scenario === 'path-changed') {
        let n = 0;
        p.readProcessPath = () => ++n === 1 ? '/fixture/traex' : '/other/traex';
      }
      if (scenario === 'mapping-mismatch') p.readExecutableVnode = () => ({ path: '/other/traex', dev: '1', ino: '2' });
      expect(collectDarwinExecutableImage(p, 101, uid)).toBeUndefined();
    },
  );
});

function fixtureRegistry() {
  const resolution = resolveTraexRuntimeDomain(temp());
  expect(resolution.kind).toBe('ready');
  if (resolution.kind !== 'ready') throw Error('private fixture domain unavailable');
  const domain = resolution.domain;
  const birth = readProcessStartIdentity(process.pid)!;
  const row = (id: string, overrides: Partial<TraexRuntimeOccupant> = {}): TraexRuntimeOccupant => ({
    occupantId: id, comboKey: '', phase: 'running', workerPid: process.pid, daemonPid: process.ppid,
    cliPid: process.pid, cliStart: birth, occupancyOnly: true,
    createdAt: Date.now(), heartbeatAt: Date.now(), leaseUntil: Date.now() + 60_000, ...overrides,
  });
  return { domain, birth, row };
}

describe('late native proof repairs unknown reattach aliases without dropping holds', () => {
  it('unblocks the same content after repeated PID-late reattachment', async () => {
    const { domain, birth, row } = fixtureRegistry();
    writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: [
      row('old-1', { phase: 'draining' }), row('old-2'), row('new', { cliPid: undefined, cliStart: undefined }),
    ] }));
    const request = { occupantId: 'next', comboKey: 'content-a', workerPid: process.pid, daemonPid: process.ppid };
    expect((await acquireTraexRuntimeStart(domain, request)).decision).toBe('blocked');
    expect(await markTraexRuntimeRunning(domain, 'new', {
      cliPid: process.pid, cliStart: birth, comboKey: 'content-a', installSignature: 'install-a',
      validateContent: () => true,
    })).toBe(true);
    const rows = readTraexRuntimeOccupants(domain)!;
    expect(rows.map(r => r.comboKey)).toEqual(['content-a', 'content-a', 'content-a']);
    expect(rows[0].phase).toBe('draining');
    expect(rows.map(r => r.occupantId)).toEqual(['old-1', 'old-2', 'new']);
    expect((await acquireTraexRuntimeStart(domain, request)).decision).toBe('start');
    expect((await acquireTraexRuntimeStart(domain, { ...request, occupantId: 'different', comboKey: 'content-b' })).decision).toBe('blocked');
  });

  it('does not inherit from pid/birth alone or accept proof invalidated before the write lock', async () => {
    const { domain, birth, row } = fixtureRegistry();
    writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: [row('old'), row('new')] }));
    await markTraexRuntimeRunning(domain, 'new', { cliPid: process.pid, cliStart: birth, comboKey: 'a' });
    expect(readTraexRuntimeOccupants(domain)![0].comboKey).toBe('');
    expect(await markTraexRuntimeRunning(domain, 'old', {
      cliPid: process.pid, cliStart: birth, comboKey: 'a', validateContent: () => false,
    })).toBe(false);
    expect(readTraexRuntimeOccupants(domain)![0].comboKey).toBe('');
  });

  it('keeps different births, native unknowns, snapshot helpers, group holds and conflicting proven content', async () => {
    const { domain, birth, row } = fixtureRegistry();
    const protectedRows = [
      row('other-birth', { cliStart: 'another-process' }),
      row('unknown-native', { occupancyOnly: false }),
      row('helper', { snapshotDir: '/synthetic/snapshot' }),
      row('group', { deathUnproven: true }),
      row('conflict', { comboKey: 'different-content' }),
      row('no-birth', { cliStart: undefined }),
    ];
    writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: [...protectedRows, row('current')] }));
    const before = readTraexRuntimeOccupants(domain)!.slice(0, protectedRows.length);
    await markTraexRuntimeRunning(domain, 'current', {
      cliPid: process.pid, cliStart: birth, comboKey: 'a', validateContent: () => true,
    });
    expect(readTraexRuntimeOccupants(domain)!.slice(0, protectedRows.length)).toEqual(before);
  });

  it('blocks the inherited old key when fresh mapped-image proof contradicts it', async () => {
    const { domain, birth, row } = fixtureRegistry();
    writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: [
      row('old', { comboKey: 'before-exec', installSignature: 'old-signature' }),
      row('reattached', { comboKey: 'before-exec', installSignature: 'old-signature' }),
    ] }));
    expect(await markTraexRuntimeRunning(domain, 'reattached', {
      cliPid: process.pid, cliStart: birth, comboKey: 'after-exec', validateContent: () => true,
    })).toBe(false);
    expect(readTraexRuntimeOccupants(domain)!.find(r => r.occupantId === 'reattached'))
      .toMatchObject({ comboKey: '' });
    expect((await acquireTraexRuntimeStart(domain, {
      occupantId: 'unsafe-old-start', comboKey: 'before-exec', workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('blocked');
  });

  it('groups repeated PID diagnostics without hiding conflicting content or changing registry input', () => {
    const blockers = [
      { occupantId: 'a', comboKey: '', phase: 'draining' as const, fixedPath: false, pid: 101 },
      { occupantId: 'b', comboKey: '', phase: 'running' as const, fixedPath: false, pid: 101 },
      { occupantId: 'c', comboKey: 'other', phase: 'running' as const, fixedPath: false, pid: 101 },
      { occupantId: 'd', comboKey: '', phase: 'running' as const, fixedPath: false, pid: 102 },
    ];
    const before = structuredClone(blockers);
    expect(describeTraexRuntimeBlockers(blockers).split('; ')).toHaveLength(3);
    expect(blockers).toEqual(before);
  });
});

describe.skipIf(process.platform !== 'darwin')('real native Darwin reattach content proof', () => {
  async function native(reexec = false) {
    const root = temp(), cli = join(root, 'traex'), source = join(root, 'fixture.c');
    const trigger = join(root, 'exec-trigger');
    writeFileSync(source, '#include <unistd.h>\nint main(int n,char**v){for(;;){if(n>1&&access(v[1],F_OK)==0){unlink(v[1]);execv(v[0],v);return 24;}usleep(10000);}}\n');
    execFileSync('cc', [source, '-o', cli]);
    const child = spawn(cli, reexec ? [trigger] : [], { stdio: 'ignore' });
    children.push(child);
    await once(child, 'spawn');
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      if (darwinReadExecutableImage(child.pid!)?.path === cli) return { root, cli, child, trigger };
      await new Promise(r => setTimeout(r, 20));
    }
    throw Error('native fixture did not exec');
  }

  it.each([false, true])('recovers content from the actual image (Node bridge: %s)', async bridge => {
    const { cli, child } = await native();
    __setForceNodeBunBridgeForTest(bridge);
    const image = darwinReadExecutableImage(child.pid!)!;
    expect(image.ino).toBe(statSync(cli, { bigint: true }).ino.toString());
    const proof = await captureTraexRunningPidContentIdentity(child.pid!, readProcessStartIdentity(child.pid!));
    expect(proof?.comboKey).toBeTruthy();
    expect(proof?.validateContent()).toBe(true);
    expect(await captureTraexRunningPidContentIdentity(child.pid!, 'different-birth')).toBeUndefined();
  });

  it('refuses to hash a replacement at the old path and invalidates captured proof', async () => {
    const { root, cli, child } = await native();
    const birth = readProcessStartIdentity(child.pid!)!;
    const proof = await captureTraexRunningPidContentIdentity(child.pid!, birth);
    expect(proof).toBeDefined();
    copyFileSync(cli, join(root, 'replacement'));
    renameSync(join(root, 'replacement'), cli);
    expect(proof!.validateContent()).toBe(false);
    expect(await captureTraexRunningPidContentIdentity(child.pid!, birth)).toBeUndefined();
  });

  it('does not transfer cached content through real same-PID same-path exec', async () => {
    const { root, cli, child, trigger } = await native(true);
    const birth = readProcessStartIdentity(child.pid!)!;
    const proof = (await captureTraexRunningPidContentIdentity(child.pid!, birth))!;
    const before = darwinReadExecutableImage(child.pid!)!;
    const source = join(root, 'next.c'), replacement = join(root, 'next');
    writeFileSync(source, '#include <unistd.h>\nint main(){for(;;)usleep(20000);}\n');
    execFileSync('cc', [source, '-o', replacement]);
    renameSync(replacement, cli);
    writeFileSync(trigger, '');
    const deadline = Date.now() + 5_000;
    while (darwinReadExecutableImage(child.pid!)?.ino !== statSync(cli, { bigint: true }).ino.toString()) {
      if (Date.now() >= deadline) throw Error('fixture did not re-exec');
      await new Promise(r => setTimeout(r, 20));
    }
    expect(readProcessStartIdentity(child.pid!)).toBe(birth);
    expect(darwinReadExecutableImage(child.pid!)!.procStart).toBe(before.procStart);
    expect(proof.validateContent()).toBe(false);
    const fresh = await captureTraexRunningPidContentIdentity(child.pid!, birth);
    expect(fresh?.comboKey).toBeTruthy();
    expect(fresh?.comboKey).not.toBe(proof.comboKey);
  });

  it('keeps shared-writable executable metadata unknown', async () => {
    const { cli, child } = await native();
    const birth = readProcessStartIdentity(child.pid!)!;
    const proof = (await captureTraexRunningPidContentIdentity(child.pid!, birth))!;
    chmodSync(cli, 0o777);
    expect(proof.validateContent()).toBe(false);
    expect(await captureTraexRunningPidContentIdentity(child.pid!, birth)).toBeUndefined();
  });
});
