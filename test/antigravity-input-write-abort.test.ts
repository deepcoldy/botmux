import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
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
// running a copy of a system binary named `agy` stands in for the pane's CLI.
const onLinux = process.platform === 'linux';
const sleeperDir = mkdtempSync(join(tmpdir(), 'agy-live-'));
const fakeAgy = join(sleeperDir, 'agy');
let sleeper: ChildProcess | undefined;
if (onLinux) {
  copyFileSync('/bin/sleep', fakeAgy);
  chmodSync(fakeAgy, 0o755);
}
afterEach(() => { sleeper?.kill('SIGKILL'); sleeper = undefined; });
afterAll(() => rmSync(sleeperDir, { recursive: true, force: true }));

/**
 * The pid exists right after fork, but /proc/<pid>/exe still points at the
 * test runner until the child finishes execve(fakeAgy). The adapter's live
 * binary proof reads that symlink (inode identity), so returning the pid
 * immediately raced the first proof read on a loaded CI host: the proof saw
 * the runner executable, answered false, and the adapter fell back to the
 * line-by-line path (test at the :377 assertion). Wait for the spawn event
 * and for the exe inode to actually switch to fakeAgy before handing the pid
 * to the adapter. Fail loudly instead of silently reintroducing the race.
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

async function liveAgyPid(): Promise<number> {
  // 120s lifetime: comfortably longer than the readiness bound and the write,
  // so a stalled/starved host never lets the stand-in exit mid-test.
  const child = spawn(fakeAgy, ['120'], { stdio: 'ignore' });
  sleeper = child;
  const pid = child.pid!;
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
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
        + `(code=${exited.code}, signal=${exited.signal}, state=${procState(pid)})`,
      );
    }
    if (Date.now() >= deadline) {
      let link = '<unreadable>';
      try { link = readlinkSync(`/proc/${pid}/exe`); }
      catch (error) { readError = (error as NodeJS.ErrnoException | null)?.code ?? String(error); }
      throw new Error(
        `timed out waiting ${LIVE_EXE_READY_TIMEOUT_MS}ms for /proc/${pid}/exe to become ${fakeAgy} `
        + `(last link: ${link}, readError: ${readError || 'none'}, state: ${procState(pid)})`,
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
    expect(ops.some(op => op[0] === 'paste')).toBe(false);
  }, 60_000);

  it.skipIf(!onLinux)('waits for the pane pid before deciding', async () => {
    const adapter = reattached('1.5.12');
    const first = tmuxLikePty();
    await adapter.writeInput(first.pty, 'a\nb');
    expect(first.ops.some(op => op[0] === 'paste')).toBe(false);
    const second = tmuxLikePty({ cliPid: await liveAgyPid() });
    await adapter.writeInput(second.pty, 'c\nd');
    expect(second.ops[0]).toEqual(['paste', 'c\nd']);
  }, 60_000);

  it('uses the persisted launch version without needing a process proof', async () => {
    const { pty, ops } = tmuxLikePty();
    await reattached('1.5.12', '1.5.12', '/usr/local/bin/agy').writeInput(pty, 'a\nb');
    expect(ops[0]).toEqual(['paste', 'a\nb']);
  });
});
