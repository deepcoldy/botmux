import { existsSync, readSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnTsScript } from '../helpers/ts-runner.js';
import {
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  clearPendingPlatformMachineId,
  clearPlatformBinding,
  ensurePendingPlatformMachineId,
  readPlatformBindingRevision,
  readPlatformBindingSnapshot,
  removePlatformBinding,
  resolvePendingPlatformMachineId,
  unbindPlatformAtomic,
  upsertPlatformBinding,
} from '../../src/platform/binding.js';
import { readSecureHostFileSync, withSecureHostParentSync } from '../../src/platform/secure-host-file.js';
import { PLATFORM_PENDING_MACHINE_ID_PATH } from '../../src/platform/binding.js';

const SELF = fileURLToPath(import.meta.url);
const URL = 'http://127.0.0.1:18997';
const mode = process.argv[2];

if (mode === 'gate') {
  withSecureHostParentSync(PLATFORM_PENDING_MACHINE_ID_PATH, parent => parent.withLeafLock(() => {
    process.stdout.write('LOCKED\n');
    const chunk = Buffer.alloc(1);
    while (readSync(0, chunk, 0, 1, null) > 0) { /* hold the real pending lock */ }
  }));
  process.exit(0);
}
if (mode === 'old-remove') {
  removePlatformBinding(URL, { machineId: 'server-old', machineToken: 'old-token' });
  process.exit(0);
}
if (mode === 'unbind') {
  unbindPlatformAtomic({ mode: 'url', url: URL });
  process.exit(0);
}
if (mode === 'new-resolve') {
  process.stdout.write(`${resolvePendingPlatformMachineId(URL, () => 'new-id')}\n`);
  process.exit(0);
}
if (mode) throw new Error(`unknown mode ${mode}`);

type Child = ReturnType<typeof spawnTsScript>;
interface Handle {
  child: Child;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
}

export async function runRemovedUrlCleanupRace(): Promise<{
  beforeOldResume: string | null;
  afterOldResume: string | null;
  finalBindings: number;
}> {
  const handles = new Set<Handle>();
  let old: Handle | undefined;
  const launch = (childMode: string): Handle => {
    const child = spawnTsScript(SELF, [childMode], {
      cwd: process.cwd(), env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += String(chunk); });
    child.stderr.on('data', chunk => { err += String(chunk); });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code));
    });
    const handle = { child, stdout: () => out, stderr: () => err, exited };
    handles.add(handle);
    return handle;
  };
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const waitFor = async (label: string, predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { if (predicate()) return; } catch { /* state is mid-write */ }
      await sleep(5);
    }
    throw new Error(`timeout: ${label}`);
  };
  const waitExit = async (handle: Handle, label: string): Promise<void> => {
    const code = await Promise.race([handle.exited, sleep(10_000).then(() => 'timeout' as const)]);
    if (code !== 0) throw new Error(`${label}: code=${String(code)} stdout=${handle.stdout()} stderr=${handle.stderr()}`);
  };
  const pendingId = (): string | null => {
    const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, 256 * 1024);
    if (raw === null) return null;
    return (JSON.parse(raw) as { entries?: Record<string, string> }).entries?.[URL] ?? null;
  };

  try {
    clearPlatformBinding();
    clearPendingPlatformMachineId();
    upsertPlatformBinding({
      platformUrl: URL, machineId: 'server-old', requestMachineId: 'old-id', machineToken: 'old-token',
    });
    ensurePendingPlatformMachineId(URL, () => 'old-id');
    const revision = readPlatformBindingSnapshot().revision;

    const gate1 = launch('gate');
    await waitFor('gate1 pending lock', () => gate1.stdout().includes('LOCKED'));
    old = launch('old-remove');
    await waitFor('old remove deletes binding and leaves binding lock', () =>
      !existsSync(PLATFORM_BINDING_PATH) && !existsSync(`${PLATFORM_BINDING_PATH}.lock`));
    old.child.kill('SIGSTOP');

    const unbind = launch('unbind');
    await waitFor('atomic unbind advances revision', () => readPlatformBindingRevision() > revision);
    unbind.child.stdin.end();
    gate1.child.stdin.end();
    await waitExit(unbind, 'unbind');
    await waitExit(gate1, 'gate1 release');

    const gate2 = launch('gate');
    await waitFor('gate2 pending lock', () => gate2.stdout().includes('LOCKED'));
    const fresh = launch('new-resolve');
    await sleep(100);
    gate2.child.stdin.end();
    await waitExit(fresh, 'new resolver');
    await waitExit(gate2, 'gate2 release');
    const beforeOldResume = pendingId();

    const gate3 = launch('gate');
    await waitFor('gate3 pending lock', () => gate3.stdout().includes('LOCKED'));
    old.child.kill('SIGCONT');
    gate3.child.stdin.end();
    await waitExit(old, 'old remove cleanup');
    await waitExit(gate3, 'gate3 release');
    const afterOldResume = pendingId();
    return { beforeOldResume, afterOldResume, finalBindings: readPlatformBindingSnapshot().bindings.length };
  } finally {
    if (old && old.child.exitCode === null) {
      old.child.kill('SIGCONT');
      old.child.kill('SIGKILL');
    }
    for (const handle of handles) {
      if (handle.child.exitCode === null && !handle.child.killed) handle.child.kill('SIGKILL');
    }
    rmSync(PLATFORM_BINDING_REVISION_PATH, { force: true });
    clearPendingPlatformMachineId();
  }
}
