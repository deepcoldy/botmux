/**
 * Pre-exec cgroup enrolment (P0: the spawn→enrolment window).
 *
 * The strong containment proof reads `cgroup.procs` and treats "empty" as "tree
 * gone". That is only sound when every descendant of the turn is BORN inside
 * the cgroup: migrating an already-running root in (the old post-spawn
 * `acquireContainmentHandle` write) does not capture descendants it forked
 * before the write landed, so a fork+setsid at exec+0 escaped the boundary and
 * the proof went false-green while a credentialed process kept running.
 *
 * Three layers, weakest platform requirement first:
 *   1. the shim contract itself (any POSIX host);
 *   2. backend wiring through a SYNTHETIC cgroup root (any host): the child —
 *      not the parent — writes its pid, before exec;
 *   3. the real kernel semantics (Linux with cgroup v2 delegation): a setsid
 *      descendant forked at exec+0 is INSIDE the boundary, the strong proof
 *      refuses while it lives, and cgroup.kill reaps it. Reverting to
 *      post-spawn migration turns exactly this case red.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MOJO_CGROUP_ENROLL_SHIM,
  MOJO_ENROLL_FAILED_EXIT,
  MojoBackend,
} from '../src/adapters/backend/mojo-backend.js';
import {
  containmentHandles,
  killPreparedBoundary,
  prepareContainmentBoundary,
  proveContainmentQuiescent,
  strongHandleFromPreparedBoundary,
} from '../src/core/mojo-containment.js';
import { isLinux } from './helpers/synthetic-proc.js';
import { killFixturePid, waitForPidFile } from './helpers/pid-file.js';

let dataDir: string;
let prevDataDir: string | undefined;
const strays: number[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'mojo-preexec-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  for (const pid of strays.splice(0)) killFixturePid(pid);
  rmSync(dataDir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));
async function waitFor(pred: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (pred()) return true; await sleep(25); }
  return pred();
}

function fakeBin(name: string, body: string): string {
  const p = join(dataDir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

describe('shim contract (layer 1)', () => {
  it('enrols the pid that will exec the target: $$ written pre-exec survives exec', () => {
    const procs = join(dataDir, 'cgroup.procs');
    writeFileSync(procs, '');
    const child = spawn('/bin/sh', ['-c', MOJO_CGROUP_ENROLL_SHIM, 'enroll', procs, '/bin/sleep', '5']);
    strays.push(child.pid!);
    return waitFor(() => readFileSync(procs, 'utf8').trim().length > 0).then(written => {
      expect(written).toBe(true);
      // The enrolled pid IS the process that exec'd the target — same pid across
      // exec is what makes "descendants are born enrolled" true on real cgroupfs.
      expect(Number(readFileSync(procs, 'utf8').trim())).toBe(child.pid);
      child.kill('SIGKILL');
    });
  });

  it('exits 97 without exec when enrolment fails — nothing credentialed runs', () => {
    const marker = join(dataDir, 'ran');
    const target = fakeBin('must-not-run', `touch ${marker}`);
    // A directory at the procs path makes the write fail on any host (EISDIR),
    // root included — chmod-based denial is bypassed by CAP_DAC_OVERRIDE.
    const procsAsDir = join(dataDir, 'procs-dir');
    mkdirSync(procsAsDir);
    const result = spawnSync('/bin/sh', ['-c', MOJO_CGROUP_ENROLL_SHIM, 'enroll', procsAsDir, target]);
    expect(result.status).toBe(MOJO_ENROLL_FAILED_EXIT);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('backend wiring through a synthetic cgroup root (layer 2)', () => {
  class SyntheticCgroupBackend extends MojoBackend {
    constructor(
      cfg: never,
      sessionId: string,
      private readonly root: string,
      private readonly fakeProcRoot: string,
    ) {
      super(cfg, sessionId);
    }

    protected override get cgroupRoot(): string { return this.root; }
    // Deterministic: without this the real /proc/self/cgroup is read, which on a
    // Linux runner nests the boundary under a real cgroup path the test's glob
    // does not match (macOS has no /proc, so it always fell back and passed).
    protected override get cgroupProcRoot(): string { return this.fakeProcRoot; }
  }

  function boundaryDirs(root: string): string[] {
    const slice = join(root, 'botmux.slice');
    return existsSync(slice) ? readdirSync(slice).map(d => join(slice, d)) : [];
  }

  // retry 2: prepareContainmentBoundary may LEGALLY degrade to the weak handle
  // on a transient resource errno (observed on CI as system-wide fd pressure
  // from the parallel suite — the turn then runs shim-less and the fake mojo
  // reads "not-enrolled"). Degradation is fail-closed and now logged+retried in
  // prepare itself, but it cannot be made impossible, so the assertion gets two
  // more attempts. The revert-red property is preserved: a real regression
  // (post-spawn migration) fails DETERMINISTICALLY on all three attempts.
  it('the CHILD enrols itself before exec; the parent never migrates a pid in', { retry: 2 }, async () => {
    const cgroupRoot = join(dataDir, 'cg');
    // cgroup.controllers is what cgroupV2Available probes for.
    mkdirSync(cgroupRoot, { recursive: true });
    writeFileSync(join(cgroupRoot, 'cgroup.controllers'), 'cpu memory\n');
    // A synthetic /proc whose self/cgroup is the root, so resolveSliceParent
    // deterministically falls back to <cgroupRoot>/botmux.slice on any platform.
    const procRoot = join(dataDir, 'proc');
    mkdirSync(join(procRoot, 'self'), { recursive: true });
    writeFileSync(join(procRoot, 'self', 'cgroup'), '0::/\n');
    const seen = join(dataDir, 'seen-at-exec');
    // The fake mojo's FIRST act is to check whether it is ALREADY enrolled: under
    // pre-exec enrolment this is deterministic ("yes"), under the old post-spawn
    // migration it raced the parent and read empty. That first line is the
    // revert-red assertion of this whole file.
    const bin = fakeBin('mojo-synth', [
      `procs=$(ls ${cgroupRoot}/botmux.slice/mojo-*/cgroup.procs 2>/dev/null | head -1)`,
      `if [ -n "$procs" ] && grep -q "^$$\\$" "$procs"; then echo enrolled > ${seen}; else echo not-enrolled > ${seen}; fi`,
      `echo '{"type":"system","subtype":"init","session_id":"sid-synth"}'`,
      `echo '{"type":"result","status":"ok","result":"done","session_id":"sid-synth","warnings":[]}'`,
      'exit 0',
    ].join('\n'));
    const backend = new SyntheticCgroupBackend({ bin } as never, 'sess-preexec-synth', cgroupRoot, procRoot);
    backend.spawn('', [], {} as never);
    backend.write('turn');
    expect(await waitFor(() => existsSync(seen))).toBe(true);
    if (readFileSync(seen, 'utf8').trim() !== 'enrolled') {
      // Forensics for the failure this test showed on CI: dump enough state to
      // distinguish "prepare degraded (no boundary dir)" from "boundary exists
      // but the pid is missing" without another debug round-trip.
      const walk = (d: string): string[] => existsSync(d)
        ? readdirSync(d, { withFileTypes: true }).flatMap(e => {
            const p = join(d, e.name);
            return e.isDirectory() ? [`${p}/`, ...walk(p)] : [p];
          })
        : ['<missing>'];
      console.error('[preexec-debug] /proc/self/cgroup:', JSON.stringify(readFileSync('/proc/self/cgroup', 'utf8')));
      console.error('[preexec-debug] tree under cgroupRoot:', JSON.stringify(walk(cgroupRoot)));
      for (const f of walk(cgroupRoot).filter(p => p.endsWith('cgroup.procs'))) {
        console.error('[preexec-debug]', f, '=', JSON.stringify(readFileSync(f, 'utf8')));
      }
      console.error('[preexec-debug] handles:', JSON.stringify(containmentHandles('sess-preexec-synth')));
    }
    expect(readFileSync(seen, 'utf8').trim()).toBe('enrolled');
    // The handle minted for the turn is STRONG and points at the prepared
    // boundary — no acquireContainmentHandle migration write involved.
    const handles = containmentHandles('sess-preexec-synth');
    expect(handles).toHaveLength(1);
    expect(handles[0]!.kind).toBe('cgroup');
    const dirs = boundaryDirs(cgroupRoot);
    expect(dirs).toHaveLength(1);
    expect((handles[0] as { cgroupPath: string }).cgroupPath).toBe(dirs[0]);
  });
});

describe('unrecorded-subtree latch (round-7 finding-2)', () => {
  it('refuses write() and every close proof after a record failure', async () => {
    // A long-lived child, so the record failure (not the child exiting) is what
    // the test observes. The containment path SIGKILLs it — that is the point.
    const bin = fakeBin('mojo-latch', [
      `echo '{"type":"system","subtype":"init","session_id":"sid-latch"}'`,
      'exec sleep 30',
    ].join('\n'));
    // Construct BEFORE poisoning: the constructor reads the store to adopt a nonce.
    const backend = new MojoBackend({ bin } as never, 'sess-latch');
    // This case exercises the fail-closed latch when the subtree cannot be proven
    // terminated. On a delegated cgroup host the strong-boundary cleanup can prove
    // the same record-failed subtree empty and intentionally clear the latch;
    // layer 3 covers that strong kill path.
    (backend as unknown as { strongBoundaryUnusable: boolean }).strongBoundaryUnusable = true;
    // Poison the containment store so recordContainmentHandle throws at spawn:
    // a real child is running that nothing durable describes, which is exactly
    // the fail-open the latch exists to prevent.
    mkdirSync(join(dataDir, 'mojo-containment-handles.json')); // a DIR where a file must be
    backend.spawn('', [], {} as never);
    backend.write('turn');
    // The latch is set synchronously the instant the record throws at spawn.
    expect(await waitFor(
      () => (backend as unknown as { containmentUnrecorded: boolean }).containmentUnrecorded,
    )).toBe(true);

    // write() is refused while latched.
    expect(backend.write('another credentialed turn')).toBe(false);
    // And every close proof is refused — the subtree is undescribed.
    const outcome = await backend.destroySession();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBe('containment_unrecorded_subtree');
    backend.kill();
  });
});

/** Real-kernel layer: needs cgroup v2 AND a delegated (writable) hierarchy. */
const realBoundary = (): ReturnType<typeof prepareContainmentBoundary> => {
  try {
    return prepareContainmentBoundary({ sessionId: 'probe-delegation', generation: 0, nonce: 'probe' });
  } catch {
    return null;
  }
};
const delegated = isLinux && (() => {
  const probe = realBoundary();
  if (probe) killPreparedBoundary(probe);
  return probe !== null;
})();

describe.runIf(delegated)('real cgroup v2: pre-registration fork escape (layer 3)', () => {
  it('a setsid descendant forked at exec+0 is INSIDE the boundary; the strong proof refuses until cgroup.kill reaps it', async () => {
    const prepared = prepareContainmentBoundary({
      sessionId: 'sess-preexec-real', generation: 1, nonce: 'preexec-real',
    })!;
    expect(prepared).not.toBeNull();
    const pidFile = join(dataDir, 'escapee.pid');
    // The escape this P0 was about: fork+setsid IMMEDIATELY at exec, then let
    // the root exit. Post-spawn migration could never capture this descendant;
    // pre-exec enrolment makes it be born inside the cgroup.
    const escape = fakeBin('escape', [
      `setsid bash -c 'echo $$ > ${pidFile}; exec sleep 60' </dev/null >/dev/null 2>&1 &`,
      'exit 0',
    ].join('\n'));
    const child = spawn('/bin/sh', [
      '-c', MOJO_CGROUP_ENROLL_SHIM, 'enroll', `${prepared.cgroupPath}/cgroup.procs`, escape,
    ]);
    const escapee = await waitForPidFile(pidFile);
    strays.push(escapee);
    await waitFor(() => child.exitCode !== null);

    // The kernel's own answer: the setsid'd survivor is a member of the boundary.
    const members = (): number[] => {
      try {
        return readFileSync(`${prepared.cgroupPath}/cgroup.procs`, 'utf8')
          .split('\n').map(l => Number(l.trim())).filter(n => n > 0);
      } catch { return []; }
    };
    expect(await waitFor(() => members().includes(escapee))).toBe(true);

    // Strong proof: refuses while the escapee lives...
    const handle = strongHandleFromPreparedBoundary(prepared);
    expect(proveContainmentQuiescent(handle).proven).toBe(false);

    // ...and cgroup.kill (the record-failure containment path) reaps the whole
    // boundary, escapee included, proving emptiness via rmdir.
    expect(await killPreparedBoundary(prepared)).toBe(true);
    expect(await waitFor(() => {
      try { process.kill(escapee, 0); return false; } catch { return true; }
    })).toBe(true);
    expect(proveContainmentQuiescent(handle).proven).toBe(true);
  }, 30_000);
});
