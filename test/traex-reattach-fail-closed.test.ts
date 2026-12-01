import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireTraexRuntimeLease, acquireTraexRuntimeOccupancy, captureTraexRunningPidContentIdentity,
  type TraexRuntimeLease,
} from '../src/services/traex-runtime-gate.js';
import {
  markTraexRuntimeRunning, readTraexRuntimeOccupants, releaseTraexRuntime,
} from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const dirs: string[] = [];
const children: ChildProcess[] = [];
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'traex-reattach-fail-closed-')));
  dirs.push(dir);
  return dir;
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) await stop(child);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Real exec keeps the PID/birth but changes the mapped bytes. Keep independent
// A/B installs so subsequent assertions exercise the full snapshot/start gate,
// not just registry compatibility with invented keys.
async function nativeFixture() {
  const a = temp(), b = temp(), live = temp(), home = temp(), snapshotsRoot = temp();
  const compile = (dir: string, source: string) => {
    const path = join(dir, 'fixture.c');
    writeFileSync(path, source);
    execFileSync('cc', [path, '-o', join(dir, 'traex')]);
  };
  compile(a, '#include <unistd.h>\nint main(int n,char**v){write(1,"A\\n",2);char c;if(read(0,&c,1)==1){execv(v[0],v);return 24;}return 25;}\n');
  compile(b, '#include <unistd.h>\nint main(){write(1,"B\\n",2);for(;;)usleep(20000);}\n');
  const cli = join(live, 'traex');
  copyFileSync(join(a, 'traex'), cli);
  const child = spawn(cli, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  children.push(child);
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk.toString(); });
  await vi.waitFor(() => expect(output).toContain('A\n'));
  const pid = child.pid!, birth = readProcessStartIdentity(pid)!;
  expect(birth).toBeTruthy();
  const proof = await captureTraexRunningPidContentIdentity(pid, birth);
  expect(proof).toBeDefined();
  const occupancy = async (withPid = true) => {
    const result = await acquireTraexRuntimeOccupancy({
      traeHome: home, releaseDir: live, workerPid: process.pid, daemonPid: process.ppid,
      existingRuntime: true, ...(withPid ? { cliPid: pid, cliStart: birth } : {}),
    });
    if (result.kind !== 'granted') throw Error(`fixture occupancy: ${result.kind}`);
    return result.lease;
  };
  const start = (releaseDir: string) => acquireTraexRuntimeLease({
    traeHome: home, releaseDir, snapshotsRoot, workerPid: process.pid, daemonPid: process.ppid, waitMs: 0,
  });
  return {
    a, b, live, home, cli, child, pid, birth, proof: proof!, occupancy, start,
    async execB() {
      const replacement = join(live, 'replacement');
      copyFileSync(join(b, 'traex'), replacement);
      renameSync(replacement, cli);
      child.stdin!.write('e');
      await vi.waitFor(() => expect(output).toContain('B\n'));
      expect(readProcessStartIdentity(pid)).toBe(birth);
      expect(proof!.validateContent()).toBe(false);
    },
  };
}

function trackWrite(lease: TraexRuntimeLease) {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  for (const method of ['markRunning', 'markUnknown'] as const) {
    const original = lease[method].bind(lease);
    vi.spyOn(lease, method).mockImplementation(async (...args: Parameters<typeof original>) => {
      try { await original(...args); resolve(); }
      catch (error) { reject(error); throw error; }
    });
  }
  return done;
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('reattach fail-closed lifecycle with real native exec', () => {
  it.each([
    ['adopt', 'unavailable'], ['reattach', 'unavailable'],
    ['adopt', 'rejected'], ['reattach', 'rejected'],
  ] as const)('%s drops inherited content when fresh proof is %s', async (entry, failure) => {
    const f = await nativeFixture();
    const old = await f.occupancy();
    await old.markRunning(f.pid, f.birth, f.proof);
    let current!: TraexRuntimeLease;
    let done!: Promise<void>;
    let captureFinished = false;
    const acquire = async () => {
      current = await f.occupancy();
      expect(readTraexRuntimeOccupants(current.domain)!.find(r => r.occupantId === current.occupantId)?.comboKey)
        .toBe(f.proof.comboKey);
      done = trackWrite(current);
      return { kind: 'granted' as const, lease: current };
    };
    const scope: Record<string, any> = {
      traexLaunchUsesSharedRuntimeGate: () => true,
      resolveCommandEntry: (path: string) => path, resolveCommandReal: (path: string) => path,
      releaseDirForExecutable: () => f.live, resolveTraexChildHome: () => f.home,
      botInjectedEnv: () => ({}), isTraexProcess: (pid: number) => pid === f.pid,
      readProcessStartIdentity, daemonBirthIdentity: () => ({ daemonPid: process.ppid }),
      acquireTraexRuntimeOccupancy: acquire,
      captureTraexRunningPidContentIdentity: async () => {
        await f.execB();
        unlinkSync(f.cli);
        const proof = await captureTraexRunningPidContentIdentity(f.pid, f.birth);
        expect(proof).toBeUndefined();
        captureFinished = true;
        if (failure === 'rejected') throw Error('injected identity read failure');
        return proof;
      },
      startTraexSpawnLeaseHeartbeat: vi.fn(), traexContentKeyInFlight: new Set<number>(),
      traexRuntimeLeaseContext: undefined, pendingTraexSpawnAbandon: undefined, log: vi.fn(),
    };
    scope.createTraexSpawnLeaseContext = loadWorkerFunction('createTraexSpawnLeaseContext', scope);
    if (entry === 'adopt') {
      const register = loadWorkerFunction<(cfg: unknown) => Promise<unknown>>('registerAdoptedTraexRuntime', scope);
      await register({ adoptMode: true, cliId: 'traex', cliPathOverride: f.cli, adoptCliPid: f.pid });
    } else {
      await acquire();
      scope.traexSpawnLeaseContext = scope.createTraexSpawnLeaseContext(current);
      scope.captureRunningContentKey = loadWorkerFunction('captureRunningContentKey', scope);
      loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope)(f.pid);
    }
    await vi.waitFor(() => expect(captureFinished).toBe(true));
    // Bounded await also exposes an exception path that merely logs and never
    // persists unknown. No fabricated registry write is used by this harness.
    let written = false;
    void done.then(() => { written = true; });
    await vi.waitFor(() => expect(written).toBe(true));
    await done;
    const attempts = [];
    for (const releaseDir of [f.a, f.b]) {
      const result = await f.start(releaseDir);
      attempts.push(result.kind);
      if (result.kind === 'granted') await result.lease.abandon();
    }
    expect(attempts).toEqual(['blocked', 'blocked']);
    const row = readTraexRuntimeOccupants(current.domain)!.find(r => r.occupantId === current.occupantId)!;
    expect(row).toMatchObject({ comboKey: '', cliPid: f.pid, cliStart: f.birth });
    expect(row.installSignature).toBeUndefined();
    expect(readTraexRuntimeOccupants(old.domain)!.find(r => r.occupantId === old.occupantId)?.comboKey)
      .toBe(f.proof.comboKey);
    expect(await releaseTraexRuntime(current.domain, current.occupantId, { requireCliGone: true })).toBe(false);
  });

  it.each([false, true])('attaches birth and settles invalid lock-time proof (PID already known: %s)', async withPid => {
    const f = await nativeFixture();
    const alias = await f.occupancy();
    if (withPid) await alias.markRunning(f.pid, f.birth, f.proof);
    const current = await f.occupancy(withPid);
    const aliasBefore = readTraexRuntimeOccupants(alias.domain)!.find(r => r.occupantId === alias.occupantId);
    if (!withPid) {
      const before = readTraexRuntimeOccupants(current.domain)!.find(r => r.occupantId === current.occupantId)!;
      expect(before.phase).toBe('starting');
      expect(before.cliPid).toBeUndefined();
    }
    await f.execB();
    expect(await markTraexRuntimeRunning(current.domain, current.occupantId, {
      cliPid: f.pid, cliStart: f.birth, ...f.proof,
    })).toBe(false);
    const row = readTraexRuntimeOccupants(current.domain)!.find(r => r.occupantId === current.occupantId)!;
    expect(row).toMatchObject({ phase: 'running', comboKey: '', cliPid: f.pid, cliStart: f.birth });
    expect(row.installSignature).toBeUndefined();
    expect(readTraexRuntimeOccupants(alias.domain)!.find(r => r.occupantId === alias.occupantId)).toEqual(aliasBefore);
    for (const releaseDir of [f.a, f.b]) expect((await f.start(releaseDir)).kind).toBe('blocked');
    expect(await releaseTraexRuntime(current.domain, current.occupantId, { requireCliGone: true })).toBe(false);
    await stop(f.child);
    // The worker is still alive, but the attached kernel birth lets the normal
    // release path settle the dead CLI rather than strand a PID-less reserve.
    expect(await releaseTraexRuntime(current.domain, current.occupantId, { requireCliGone: true })).toBe(true);
    expect(readTraexRuntimeOccupants(current.domain)!.some(r => r.occupantId === current.occupantId)).toBe(false);
    const next = await f.start(f.b);
    expect(next.kind).toBe('granted');
    if (next.kind === 'granted') await next.lease.abandon();
  });
});
