import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, appendFileSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PtyHandle } from '../src/adapters/cli/types.js';

// history.jsonl and the native log root derive from os.homedir(); redirect
// HOME before importing the adapter. The time scale shrinks submit waits.
const home = mkdtempSync(join(tmpdir(), 'agy-abort-home-'));
const previousHome = process.env.HOME;
const previousScale = process.env.BOTMUX_TIME_SCALE;
process.env.HOME = home;
process.env.BOTMUX_TIME_SCALE = '0.02';

const { createAntigravityAdapter, isAntigravityEmptyComposerScreen } = await import('../src/adapters/cli/antigravity.js');

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE; else process.env.BOTMUX_TIME_SCALE = previousScale;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'history.jsonl'), '');
});

type Op = ['lines', string[], string] | ['text', string] | ['keys', string[]] | ['paste', string];

function tmuxLikePty(opts: { rejectAt?: (op: Op, index: number) => boolean; lines?: boolean; cliPid?: number } = {}) {
  const ops: Op[] = [];
  const record = (op: Op): boolean => {
    const index = ops.length;
    ops.push(op);
    return !opts.rejectAt?.(op, index);
  };
  const pty = {
    write: () => true,
    sendText: (text: string) => record(['text', text]),
    sendSpecialKeys: (...keys: string[]) => record(['keys', keys]),
    submitBracketedPaste: (text: string) => record(['paste', text]),
    ...(opts.lines === false ? {} : { sendLines: (lines: string[], key: string) => record(['lines', lines, key]) }),
    ...(opts.cliPid ? { cliPid: opts.cliPid } : {}),
  } as unknown as PtyHandle;
  return { pty, ops };
}

function legacyAdapter() {
  const adapter = createAntigravityAdapter('/usr/local/bin/agy');
  adapter.buildArgs({ sessionId: 'agy-abort-legacy', resume: false, reattach: false, cliVersion: '1.5.3' } as any);
  return adapter;
}

const longInput = Array.from({ length: 120 }, (_, i) => `line ${i} ${'群'.repeat(80)}`).join('\n');
const isEnter = (op: Op) => op[0] === 'keys' && op[1].includes('Enter');

const IDLE_EMPTY_COMPOSER = 'done\n────────\n>\n────────\n? for shortcuts\n';
const IDLE_WITH_FRAGMENT = 'done\n────────\n> line 0 群群群\n────────\n? for shortcuts\n';

describe('Antigravity soft-newline input stops at the first rejected write', () => {
  it('writes nothing more until the composer holding the fragment is seen empty via fresh capture', async () => {
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    expect(await adapter.writeInput(failing.pty, longInput)).toMatchObject({ submitted: false });

    // The pieces that landed are still in agy's composer: the next message
    // must not be typed after them and submitted together. The fence only
    // trusts a fresh authoritative viewport capture (captureViewportAsync).
    let screen = IDLE_WITH_FRAGMENT;
    const next = tmuxLikePty();
    (next.pty as any).captureViewportAsync = async () => screen;
    expect(await adapter.writeInput(next.pty, 'SECOND message')).toMatchObject({
      submitted: false, failureReason: 'antigravity_composer_holds_partial_input',
    });
    expect(next.ops).toEqual([]);

    // Once the composer is empty again (cleared by hand), writing resumes.
    screen = IDLE_EMPTY_COMPOSER;
    await adapter.writeInput(next.pty, 'SECOND message');
    expect(next.ops[0]).toEqual(['lines', ['SECOND message'], 'M-Enter']);
  });

  it('does not lift the fragment fence from a sync-only cached snapshot (ZMX shape)', async () => {
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    expect(await adapter.writeInput(failing.pty, longInput)).toMatchObject({ submitted: false });

    // ZmxBackend.captureCurrentScreen is a display-only cached history
    // snapshot and ZMX handles have no captureViewportAsync: even an "empty"
    // cache must not clear the mutation fence; stay fail-closed.
    const stale = tmuxLikePty();
    (stale.pty as any).captureCurrentScreen = () => IDLE_EMPTY_COMPOSER;
    expect(await adapter.writeInput(stale.pty, 'SECOND message')).toMatchObject({
      submitted: false, failureReason: 'antigravity_composer_holds_partial_input',
    });
    expect(stale.ops).toEqual([]);
  });

  it('accepts a provably empty composer in the busy (esc to cancel) and native-error layouts but rejects drafts', () => {
    const busyEmpty = 'working\n────────\n>\n────────\nesc to cancel';
    const busyFragment = 'working\n────────\n> B-fragment\n────────\nesc to cancel';
    const errorEmpty = [
      '⚠ Request failed. Please try again.',
      'Error ID: native-error-fixture',
      '────────────────────────',
      '>',
      '────────────────────────',
      '',
    ].join('\n');
    const errorWithDraft = [
      '⚠ Request failed. Please try again.',
      'Error ID: native-error-fixture',
      '────────────────────────',
      '> old-prefix',
      '────────────────────────',
      '',
    ].join('\n');
    expect(isAntigravityEmptyComposerScreen(busyEmpty)).toBe(true);
    expect(isAntigravityEmptyComposerScreen(busyFragment)).toBe(false);
    expect(isAntigravityEmptyComposerScreen(errorEmpty)).toBe(true);
    expect(isAntigravityEmptyComposerScreen(errorWithDraft)).toBe(false);
    // The idle fixtures keep working through the same predicate.
    expect(isAntigravityEmptyComposerScreen(IDLE_EMPTY_COMPOSER)).toBe(true);
    expect(isAntigravityEmptyComposerScreen(IDLE_WITH_FRAGMENT)).toBe(false);
  });

  it('recovers the fence via a fresh native-error empty composer and refuses an error composer with a draft', async () => {
    const errorEmpty = [
      '⚠ Request failed. Please try again.',
      'Error ID: native-error-fixture',
      '────────────────────────',
      '>',
      '────────────────────────',
      '',
    ].join('\n');
    const errorWithDraft = [
      '⚠ Request failed. Please try again.',
      'Error ID: native-error-fixture',
      '────────────────────────',
      '> old-prefix',
      '────────────────────────',
      '',
    ].join('\n');

    // Recovery: partial failure sets the fence; the next fresh capture is the
    // native-error layout with an EMPTY composer -> fence releases and writes.
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    expect(await adapter.writeInput(failing.pty, longInput)).toMatchObject({ submitted: false });
    const recovered = tmuxLikePty();
    (recovered.pty as any).captureViewportAsync = async () => errorEmpty;
    await adapter.writeInput(recovered.pty, 'after error');
    expect(recovered.ops.some(op => op[0] === 'lines')).toBe(true);

    // Negative: a fresh native-error screen still holding a draft keeps the fence.
    const adapter2 = legacyAdapter();
    const failing2 = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    await adapter2.writeInput(failing2.pty, longInput);
    const blocked = tmuxLikePty();
    (blocked.pty as any).captureViewportAsync = async () => errorWithDraft;
    expect(await adapter2.writeInput(blocked.pty, 'another')).toMatchObject({
      submitted: false, failureReason: 'antigravity_composer_holds_partial_input',
    });
    expect(blocked.ops).toEqual([]);
  });

  it('releases the fence for a busy type-ahead successor when the fresh busy composer is empty', async () => {
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    expect(await adapter.writeInput(failing.pty, longInput)).toMatchObject({ submitted: false });

    // Fresh authoritative capture shows the busy layout with an EMPTY composer:
    // the failed batch's prefix is gone (e.g. cleared), so type-ahead proceeds.
    const next = tmuxLikePty();
    (next.pty as any).captureViewportAsync = async () => 'working\n────────\n>\n────────\nesc to cancel';
    await adapter.writeInput(next.pty, 'busy type-ahead');
    expect(next.ops.some(op => op[0] === 'lines')).toBe(true);
  });

  it('keeps the fence closed for a busy screen that still holds a draft fragment', async () => {
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    expect(await adapter.writeInput(failing.pty, longInput)).toMatchObject({ submitted: false });

    const blocked = tmuxLikePty();
    (blocked.pty as any).captureViewportAsync = async () => 'working\n────────\n> old-prefix\n────────\nesc to cancel';
    expect(await adapter.writeInput(blocked.pty, 'another')).toMatchObject({
      submitted: false, failureReason: 'antigravity_composer_holds_partial_input',
    });
    expect(blocked.ops).toEqual([]);
  });

  it('does not lift the fence on unattributed same-text history when the fresh screen still holds the fragment', async () => {
    // R3 P2-1: a shared history record of the same text (e.g. a foreign agy
    // window) confirms a submit in the weak receipt sense but does not prove
    // THIS pane's composer is empty. The fence must survive until owned proof
    // or a fresh authoritative empty-composer screen.
    const adapter = legacyAdapter();
    const content = 'typed but not submitted';
    const failing = tmuxLikePty({ rejectAt: op => isEnter(op) });
    const first = await adapter.writeInput(failing.pty, content);
    expect(first).toMatchObject({ submitted: false });
    const recheck = (first as { recheck?: () => Promise<unknown> | boolean }).recheck;
    expect(typeof recheck).toBe('function');

    // An unattributed same-text history line appears (no owned transcript claim
    // is possible with the mock pane).
    appendFileSync(
      join(home, '.gemini', 'antigravity-cli', 'history.jsonl'),
      `${JSON.stringify({ display: content, timestamp: Date.now(), workspace: '/x' })}\n`,
    );
    expect(await recheck!()).toMatchObject({ submitted: true });

    // The fresh authoritative viewport still shows the landed fragment: the next
    // write must be refused with zero ops instead of appending the new text.
    const next = tmuxLikePty();
    (next.pty as any).captureViewportAsync = async () => IDLE_WITH_FRAGMENT;
    const second = await adapter.writeInput(next.pty, 'next type-ahead');
    expect(second).toMatchObject({
      submitted: false, failureReason: 'antigravity_composer_holds_partial_input',
    });
    expect(next.ops).toEqual([]);
  });

  it('lifts the fence after the fresh authoritative screen shows an empty composer following a confirmed recheck', async () => {
    // Companion positive: the same late confirmation, but the live viewport is
    // now an empty composer (the ambiguous Enter did submit locally).
    const adapter = legacyAdapter();
    const content = 'typed but not submitted';
    const failing = tmuxLikePty({ rejectAt: op => isEnter(op) });
    const first = await adapter.writeInput(failing.pty, content);
    const recheck = (first as { recheck?: () => Promise<unknown> | boolean }).recheck;
    appendFileSync(
      join(home, '.gemini', 'antigravity-cli', 'history.jsonl'),
      `${JSON.stringify({ display: content, timestamp: Date.now(), workspace: '/x' })}\n`,
    );
    expect(await recheck!()).toMatchObject({ submitted: true });

    const next = tmuxLikePty();
    (next.pty as any).captureViewportAsync = async () => IDLE_EMPTY_COMPOSER;
    const second = await adapter.writeInput(next.pty, 'next type-ahead');
    expect((second as { failureReason?: string }).failureReason).toBeUndefined();
    expect(next.ops.some(op => op[0] === 'lines')).toBe(true);
  });

  it('also guards the composer after a write threw part-way', async () => {
    const adapter = legacyAdapter();
    let calls = 0;
    const failing = tmuxLikePty();
    (failing.pty as any).sendLines = () => { if (++calls === 2) throw new Error('tmux gone'); return true; };
    expect(await adapter.writeInput(failing.pty, longInput)).toEqual({ submitted: false });
    const next = tmuxLikePty();
    expect(await adapter.writeInput(next.pty, 'next')).toMatchObject({ failureReason: 'antigravity_composer_holds_partial_input' });
    expect(next.ops).toEqual([]);
  });

  it('also guards the composer after a rejected Enter left the typed input in it', async () => {
    const adapter = legacyAdapter();
    const failing = tmuxLikePty({ rejectAt: op => isEnter(op) });
    // An unconfirmed Enter keeps the receipt path (see the test above) …
    expect(await adapter.writeInput(failing.pty, 'typed but not submitted')).toMatchObject({ submitted: false });
    const next = tmuxLikePty();
    expect(await adapter.writeInput(next.pty, 'next')).toMatchObject({ failureReason: 'antigravity_composer_holds_partial_input' });
    expect(next.ops).toEqual([]);
  });

  it('does not send later line batches or Enter once a batch was rejected', async () => {
    const { pty, ops } = tmuxLikePty({ rejectAt: (op, index) => op[0] === 'lines' && index > 0 });
    const result = await legacyAdapter().writeInput(pty, longInput);
    expect(result).toMatchObject({ submitted: false });
    expect((result as { recheck?: unknown }).recheck).toBeUndefined();
    const rejected = ops.findIndex((op, index) => op[0] === 'lines' && index > 0);
    expect(rejected).toBeGreaterThan(0);
    expect(ops.slice(rejected + 1)).toEqual([]);
    expect(ops.some(isEnter)).toBe(false);
  });

  it('does not continue after a rejected soft newline between batches', async () => {
    const { pty, ops } = tmuxLikePty({ rejectAt: op => op[0] === 'keys' && op[1][0] === 'M-Enter' });
    expect(await legacyAdapter().writeInput(pty, longInput)).toMatchObject({ submitted: false });
    expect(ops.filter(op => op[0] === 'lines')).toHaveLength(1);
    expect(ops.some(isEnter)).toBe(false);
  });

  it('stops the per-line path too when a line is rejected', async () => {
    const { pty, ops } = tmuxLikePty({ lines: false, rejectAt: (op, index) => op[0] === 'text' && index > 2 });
    expect(await legacyAdapter().writeInput(pty, longInput)).toMatchObject({ submitted: false });
    expect(ops.at(-1)?.[0]).toBe('text');
    expect(ops.some(isEnter)).toBe(false);
  });

  it('keeps the read-only receipt path when the final Enter write is rejected and never replays Enter', async () => {
    const { pty, ops } = tmuxLikePty({ rejectAt: op => isEnter(op) });
    const result = await legacyAdapter().writeInput(pty, 'short');
    // A rejected Enter is ambiguous (the key may already have reached agy): the
    // adapter must still arm the history recheck instead of returning a bare
    // failure that skips the receipt/ledger path, and it must not send a second
    // Enter.
    expect(result).toMatchObject({ submitted: false });
    const recheck = (result as { recheck?: () => Promise<boolean> | boolean }).recheck;
    expect(typeof recheck).toBe('function');
    expect(ops.filter(isEnter)).toHaveLength(1);
    expect(await recheck!()).toBe(false);
  });
});

// The live-process proof reads Linux procfs (/proc/<pid>/exe); a real child
// running a copy of a standalone system binary named `agy` stands in for the
// pane's CLI. The copy must stay alive under the foreign argv[0] name:
// Ubuntu 26.04's /bin/sleep is the uutils rust-coreutils MULTI-CALL binary,
// which dispatches the utility from its own basename and exits 1 ("unknown
// program 'agy'") when copied to any other name. The stand-in then dies
// before the exe proof, the adapter fails closed onto the line path (the
// positive paste assertion goes red), and a negative assertion can false-pass
// for the wrong reason. Dash/bash are ordinary single-purpose ELFs that do
// not dispatch on argv[0]; the test runtime itself is the universal fallback.
const onLinux = process.platform === 'linux';
const sleeperDir = mkdtempSync(join(tmpdir(), 'agy-live-'));
const fakeAgy = join(sleeperDir, 'agy');
let sleeper: ChildProcess | undefined;
let sleeperStdin: NonNullable<ChildProcess['stdin']> | undefined;
let sleeperStderr = '';
let fakeAgyLaunch: { args: string[] } | undefined;
let fakeAgySetupError: string | undefined;

interface FakeAgyCandidate {
  source: string;
  kind: 'shell' | 'runtime';
}

/**
 * Resolve a real executable that runs when copied to the foreign name `agy`.
 * Every candidate is copied to fakeAgy and probed with a renamed-copy
 * invocation before it is accepted, so an argv[0]-dispatched multi-call binary
 * (uutils coreutils, busybox) is rejected instead of becoming a flaky fixture.
 * The chosen process is later parked with the shell builtin `read _` on a
 * parent-held stdin pipe (same pid, no child process) or, for the runtime
 * fallback, an event-loop interval — both block until afterEach kills it.
 */
function prepareFakeAgy(): { args: string[] } {
  if (fakeAgyLaunch) return fakeAgyLaunch;
  if (fakeAgySetupError) throw new Error(fakeAgySetupError);
  const candidates: FakeAgyCandidate[] = [
    { source: '/bin/dash', kind: 'shell' },
    { source: '/usr/bin/dash', kind: 'shell' },
    { source: '/bin/bash', kind: 'shell' },
    { source: '/usr/bin/bash', kind: 'shell' },
    // /bin/sh is dash on Debian/Ubuntu and bash on macOS; on busybox-only
    // hosts it is a multi-call binary and the renamed probe rejects it.
    { source: '/bin/sh', kind: 'shell' },
    { source: process.execPath, kind: 'runtime' },
  ];
  const tried: string[] = [];
  for (const candidate of candidates) {
    const { source, kind } = candidate;
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(source);
    } catch (error) {
      tried.push(`${source}: ${(error as NodeJS.ErrnoException | null)?.code ?? 'stat failed'}`);
      continue;
    }
    if (!stats.isFile() || (stats.mode & 0o111) === 0) {
      tried.push(`${source}: not an executable regular file`);
      continue;
    }
    try {
      copyFileSync(source, fakeAgy);
      chmodSync(fakeAgy, 0o755);
    } catch (error) {
      tried.push(`${source}: copy failed: ${(error as Error).message}`);
      continue;
    }
    // Probe the RENAMED copy: a multi-call binary that only recognizes its own
    // basename exits non-zero here regardless of the arguments.
    const probeArgs = kind === 'shell' ? ['-c', 'exit 0'] : ['-e', 'process.exit(0)'];
    let probe: ReturnType<typeof spawnSync>;
    try {
      probe = spawnSync(fakeAgy, probeArgs, { encoding: 'utf8', timeout: 5_000 });
    } catch (error) {
      tried.push(`${source}: probe threw: ${(error as Error).message}`);
      continue;
    }
    if (probe.error) {
      tried.push(`${source}: probe error ${probe.error.message}`);
      continue;
    }
    if (probe.status === 0) {
      fakeAgyLaunch = {
        args: kind === 'shell'
          ? ['-c', 'read _']
          : ['-e', 'setInterval(() => {}, 600_000)'],
      };
      return fakeAgyLaunch;
    }
    const detail = String(probe.stderr ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
    tried.push(`${source}: renamed copy exited ${probe.status ?? probe.signal}${detail ? ` (${detail})` : ''}`);
  }
  fakeAgySetupError = `no standalone executable could stand in for fake agy — ${tried.join('; ')}`;
  throw new Error(fakeAgySetupError);
}

afterEach(() => {
  sleeper?.kill('SIGKILL');
  try { sleeperStdin?.destroy(); } catch { /* stdin already closed */ }
  sleeper = undefined;
  sleeperStdin = undefined;
  sleeperStderr = '';
});
afterAll(() => rmSync(sleeperDir, { recursive: true, force: true }));

/**
 * The pid exists right after fork, but /proc/<pid>/exe still points at the
 * test runner until the child finishes execve(fakeAgy). The adapter's live
 * binary proof reads that symlink (inode identity), so returning the pid
 * immediately raced the first proof read on a loaded CI host: the proof saw
 * the runner executable, answered false, and the adapter fell back to the
 * line-by-line path (the positive paste assertion below). Wait for the spawn
 * event and for the exe inode to actually switch to fakeAgy before handing
 * the pid to the adapter. Fail loudly instead of silently reintroducing the
 * race.
 *
 * The deadline is deliberately a generous bound rather than a tight 5s: the
 * hosted bun shard oversubscribes a 4-vCPU runner with several concurrent batch
 * processes, and a fork/exec plus the first procfs snapshot can be stalled for
 * several seconds (observed 5s polls ending with an unreadable exe link). It is
 * still a bounded wait for a concrete kernel condition (never a blind sleep),
 * and a child that dies first rejects immediately with its exit status.
 */
const LIVE_EXE_READY_TIMEOUT_MS = 20_000;

function liveExeMatchesFakeAgy(pid: number): boolean {
  try {
    const live = statSync(`/proc/${pid}/exe`, { bigint: true });
    const disk = statSync(fakeAgy, { bigint: true });
    return live.dev === disk.dev && live.ino === disk.ino;
  } catch {
    return false; // ENOENT/ESRCH while exec is still in flight: keep polling
  }
}

function procState(pid: number): string {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return /^State:\s+(\S+)/m.exec(status)?.[1] ?? '?';
  } catch (error) {
    return `status-unreadable:${(error as NodeJS.ErrnoException | null)?.code ?? '?'}`;
  }
}

function fakeAgyStderrSuffix(): string {
  const stderr = sleeperStderr.trim().slice(0, 800);
  return stderr ? `, stderr=${stderr}` : ', stderr=<empty>';
}

/**
 * Anti-false-green guard. A live-proof assertion only proves the intended
 * behavior while the stand-in is still alive: if the fixture exited at once
 * (e.g. a multi-call binary refusing its foreign name), the adapter falls
 * back to the line path and a NEGATIVE assertion such as "never pastes into
 * a pre-1.5.4 binary" passes for the wrong reason. Call this right after the
 * exercised write in every test that depends on the live process.
 */
function assertFakeAgyAlive(label: string): void {
  const child = sleeper;
  if (!child || child.pid === undefined) {
    throw new Error(`${label}: fake agy handle is missing`);
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(
      `${label}: fake agy (pid ${child.pid}) already exited after the write `
      + `(code=${child.exitCode}, signal=${child.signalCode})${fakeAgyStderrSuffix()}`,
    );
  }
}

async function liveAgyPid(): Promise<number> {
  const launch = prepareFakeAgy();
  // stdin is a pipe held open by the parent (child.stdin); the shell shape's
  // `read _` blocks on it. stderr is captured so an immediate multi-call exit
  // is diagnosed with the binary's own message instead of a generic ENOENT.
  const child = spawn(fakeAgy, launch.args, { stdio: ['pipe', 'ignore', 'pipe'] });
  sleeper = child;
  sleeperStdin = child.stdin ?? undefined;
  sleeperStderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { sleeperStderr += chunk; });
  const pid = child.pid;
  if (!pid) throw new Error(`failed to spawn fake agy from ${fakeAgy}`);
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  child.on('error', (error) => { spawnError = error; });
  if (!onLinux) return pid;
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  const deadline = Date.now() + LIVE_EXE_READY_TIMEOUT_MS;
  let readError = '';
  while (!liveExeMatchesFakeAgy(pid)) {
    if (exited) {
      throw new Error(
        `fake agy (pid ${pid}) exited before /proc/${pid}/exe proved the binary `
        + `(code=${exited.code}, signal=${exited.signal}, state=${procState(pid)}`
        + `${fakeAgyStderrSuffix()})`,
      );
    }
    if (spawnError) {
      throw new Error(`fake agy (pid ${pid}) spawn error: ${spawnError.message}`);
    }
    if (Date.now() >= deadline) {
      let link = '<unreadable>';
      try { link = readlinkSync(`/proc/${pid}/exe`); }
      catch (error) { readError = (error as NodeJS.ErrnoException | null)?.code ?? String(error); }
      throw new Error(
        `timed out waiting ${LIVE_EXE_READY_TIMEOUT_MS}ms for /proc/${pid}/exe to become ${fakeAgy} `
        + `(last link: ${link}, readError: ${readError || 'none'}, state: ${procState(pid)}`
        + `${fakeAgyStderrSuffix()})`,
      );
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return pid;
}

describe('bracketed paste on a reattached pane without a persisted launch version', () => {
  function reattached(cliVersion: string, reattachCliVersion?: string, bin = fakeAgy) {
    const adapter = createAntigravityAdapter(bin);
    adapter.buildArgs({
      sessionId: 'agy-abort-reattach', resume: true, resumeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      reattach: true, cliVersion, ...(reattachCliVersion ? { reattachCliVersion } : {}),
    } as any);
    return adapter;
  }

  it.skipIf(!onLinux)('pastes when the live executable is proven to be the on-disk binary', async () => {
    const { pty, ops } = tmuxLikePty({ cliPid: await liveAgyPid() });
    await reattached('1.5.12').writeInput(pty, longInput);
    assertFakeAgyAlive('pastes when the live executable is proven to be the on-disk binary');
    expect(ops[0]).toEqual(['paste', longInput]);
  }, 60_000);

  it('keeps the soft-newline path when the live process is not that binary', async () => {
    // This test runner is not an `agy` executable: no positive proof.
    const { pty, ops } = tmuxLikePty({ cliPid: process.pid });
    await reattached('1.5.12', undefined, '/usr/local/bin/agy').writeInput(pty, 'a\nb');
    expect(ops.some(op => op[0] === 'paste')).toBe(false);
    expect(ops[0]).toEqual(['lines', ['a', 'b'], 'M-Enter']);
  });

  it.skipIf(!onLinux)('never pastes into a pre-1.5.4 binary, even a proven one', async () => {
    const { pty, ops } = tmuxLikePty({ cliPid: await liveAgyPid() });
    await reattached('1.5.3').writeInput(pty, 'a\nb');
    // The negative assertion below only means something while the stand-in is
    // alive: a dead fixture makes the adapter fall back to the line path, which
    // also satisfies "no paste" and would false-pass (the Ubuntu 26.04 bug).
    assertFakeAgyAlive('never pastes into a pre-1.5.4 binary, even a proven one');
    expect(ops.some(op => op[0] === 'paste')).toBe(false);
  }, 60_000);

  it.skipIf(!onLinux)('waits for the pane pid before deciding', async () => {
    const adapter = reattached('1.5.12');
    const first = tmuxLikePty();
    await adapter.writeInput(first.pty, 'a\nb');
    expect(first.ops.some(op => op[0] === 'paste')).toBe(false);
    const second = tmuxLikePty({ cliPid: await liveAgyPid() });
    await adapter.writeInput(second.pty, 'c\nd');
    assertFakeAgyAlive('waits for the pane pid before deciding');
    expect(second.ops[0]).toEqual(['paste', 'c\nd']);
  }, 60_000);

  it('uses the persisted launch version without needing a process proof', async () => {
    const { pty, ops } = tmuxLikePty();
    await reattached('1.5.12', '1.5.12', '/usr/local/bin/agy').writeInput(pty, 'a\nb');
    expect(ops[0]).toEqual(['paste', 'a\nb']);
  });
});
