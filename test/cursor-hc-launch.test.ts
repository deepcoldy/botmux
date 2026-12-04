import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { cursorBridgeSpec } from '../src/adapters/cli/cursor.js';
import { CodexBridgeQueue, wholeInputHash, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { prepareCursorHcLaunch } from '../src/services/cursor-hc-launch.js';
import { baselineCursorTranscript, confirmCursorAllocatedTranscript, cursorAllocatedFollowUpOffset } from '../src/services/cursor-transcript.js';
import { normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const chatId = 'ab45cd67-0123-4567-89ab-abcdef012345';
const openingInput = 'First\n\n\nsecond';
const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'cursor-hc-launch-'));
  roots.push(root);
  return root;
}

function row(role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({ role, message: { content: [{ type: 'text', text }] } }) + '\n';
}

function transcriptFixture() {
  const root = temporaryRoot();
  const workingDir = join(root, 'Mixed.Case_2');
  mkdirSync(workingDir);
  const projectsRoot = join(root, 'projects');
  const expectedSlug = `${root.replace(/[^a-zA-Z0-9]+/g, '-').slice(1)}-Mixed-Case-2`;
  const pathFor = (slug: string) => {
    const dir = join(projectsRoot, slug, 'agent-transcripts', chatId);
    mkdirSync(dir, { recursive: true });
    return join(dir, `${chatId}.jsonl`);
  };
  const path = pathFor(expectedSlug);
  const otherPath = pathFor('other-project');
  return { path, otherPath, input: { projectsRoot, workingDir, openingInput, chatId } };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('prepareCursorHcLaunch', () => {
  it('probes the configured entry in the launch directory without inheriting worker credentials', async () => {
    const root = temporaryRoot();
    const binary = join(root, 'cursor-agent');
    const entry = join(root, 'agent-link');
    writeFileSync(join(root, 'fixture-workspace'), '');
    writeFileSync(binary, `#!/bin/sh
[ "$1" = --version ] && [ "${'${0##*/}'}" = agent-link ] && [ -f fixture-workspace ] || exit 2
[ -z "$LARK_APP_SECRET" ] && [ -z "$FIXTURE_CHILD_SECRET" ] || exit 3
printf '2026.12.02-8b70b6c\\n'
`, { mode: 0o700 });
    symlinkSync(binary, entry);
    vi.stubEnv('LARK_APP_SECRET', randomUUID());
    const input = { bin: entry, cwd: root, env: { HOME: homedir(), FIXTURE_CHILD_SECRET: randomUUID() } };
    const first = await prepareCursorHcLaunch(input);
    const second = await prepareCursorHcLaunch(input);
    expect(first?.chatId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.chatId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.chatId).not.toBe(first?.chatId);
  });

  it.each([['2026.12.02-unknown', 0], ['2026.12.02-8b70b6c', 1]])('does not allocate for version=%s exit=%s', async (version, code) => {
    const cwd = temporaryRoot();
    const executable = join(cwd, 'cursor-agent');
    writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${version}'\nexit ${code}\n`, { mode: 0o700 });
    await expect(prepareCursorHcLaunch({ bin: executable, cwd, env: {} })).resolves.toBeUndefined();
  });

  it('leaves launches with a custom storage location or unresolved entry on legacy discovery', async () => {
    const cwd = temporaryRoot();
    const bin = join(cwd, 'cursor-agent');
    writeFileSync(bin, '#!/bin/sh\nprintf "2026.12.02-8b70b6c\\n"\n', { mode: 0o700 });
    expect(await prepareCursorHcLaunch({ bin: './cursor-agent', cwd, env: {} })).toBeUndefined();
    expect(await prepareCursorHcLaunch({ bin, cwd, env: { HOME: cwd } })).toBeUndefined();
    expect(await prepareCursorHcLaunch({ bin, cwd, env: { CURSOR_DATA_DIR: cwd } })).toBeUndefined();
    expect(await prepareCursorHcLaunch({ bin, cwd, env: { XDG_DATA_HOME: cwd } })).toBeUndefined();
    expect(await prepareCursorHcLaunch({ bin, cwd, env: {}, unsetEnv: ['HOME'] })).toBeUndefined();
  });
});

describe('confirmCursorAllocatedTranscript', () => {
  it('checks only the allocated path in the exact workspace', () => {
    const { path, otherPath, input } = transcriptFixture();
    writeFileSync(otherPath, row('user', 'First\n\nsecond'));
    expect(confirmCursorAllocatedTranscript(input)).toBeUndefined();
    writeFileSync(path, row('user', 'First\n\nsecond'));
    expect(confirmCursorAllocatedTranscript(input)).toMatchObject({ path });
  });

  it('waits for a complete first user record rather than matching a later turn', () => {
    const { path, input } = transcriptFixture();
    const expected = row('user', 'First\n\nsecond');
    writeFileSync(path, expected.trimEnd());
    expect(confirmCursorAllocatedTranscript(input)).toBeUndefined();
    writeFileSync(path, row('user', 'earlier unrelated input') + expected);
    expect(confirmCursorAllocatedTranscript(input)).toBeUndefined();
    writeFileSync(path, row('assistant', 'First\n\nsecond') + expected);
    expect(confirmCursorAllocatedTranscript(input)).toBeUndefined();
    writeFileSync(path, expected);
    expect(confirmCursorAllocatedTranscript(input)).toMatchObject({ path });
  });

  it('rejects a symlink rather than accepting another workspace file', () => {
    const { path, otherPath, input } = transcriptFixture();
    writeFileSync(otherPath, row('user', 'First\n\nsecond'));
    symlinkSync(otherPath, path);
    expect(confirmCursorAllocatedTranscript(input)).toBeUndefined();
  });

  it('the adapter reads the verified file, not a later replacement', () => {
    const { path, input } = transcriptFixture();
    const initial = row('user', 'First\n\nsecond');
    writeFileSync(path, initial);
    const identity = confirmCursorAllocatedTranscript(input);
    expect(identity).toBeDefined();
    const ctx = { backendType: 'hc' as const, cursorTranscriptIdentity: identity, state: undefined };
    const first = cursorBridgeSpec.drain(path, 0, ctx);
    expect(first.events).toEqual([expect.objectContaining({ kind: 'user' })]);
    renameSync(path, `${path}.previous`);
    writeFileSync(path, initial + row('assistant', 'another file'));
    expect(cursorBridgeSpec.drain(path, first.newOffset, ctx)).toMatchObject({ events: [], newOffset: first.newOffset });
  });

  it('keeps a pinned recovery baseline before an incomplete footer that the next turn overwrites', () => {
    const { path, input } = transcriptFixture();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Old reply 🧪');
    writeFileSync(path, history + '{"type":"tu');
    const identity = confirmCursorAllocatedTranscript(input);
    expect(identity).toBeDefined();
    const offset = baselineCursorTranscript(path, { skipTail: true, identity })?.newOffset;
    expect(offset).toBe(Buffer.byteLength(history));
    writeFileSync(path, history + row('user', 'next request'));
    expect(cursorAllocatedFollowUpOffset(identity!, offset!, text => text === 'next request')).toBe(offset);
  });
});

describe('Cursor allocated hc launch binding', () => {
  function bindingFixture() {
    const { path, input } = transcriptFixture();
    const backend = {};
    const launch = { ...input, phase: 'pending', generation: 4, backend, turnId: 'opening', dispatchAttempt: 2 };
    const recordDrop = vi.fn<(turn: CodexPendingTurn, hashes: readonly string[]) => void>();
    const queue = new CodexBridgeQueue(Date.now, undefined, (turn, hashes) => recordDrop(turn, hashes));
    queue.mark(launch.turnId, openingInput, Date.now(), launch.dispatchAttempt);
    const persist = vi.fn();
    const scope: Record<string, unknown> = {
      backend, cursorHcLaunch: launch, cliSpawnGeneration: 4, closeRequested: false,
      confirmCursorAllocatedTranscript, cursorAllocatedFollowUpOffset, normaliseForFingerprint,
      persistCliSessionId: persist, codexBridgeQueue: queue,
      wholeInputHash, CURSOR_HC_RETIRED_INPUT_LIMIT: 128,
      currentBotmuxTurnId: launch.turnId, currentBotmuxDispatchAttempt: launch.dispatchAttempt,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      codexBridgeFallbackActive: () => true,
      structuredBridgeIs: (cli: string) => cli === 'cursor',
      structuredTurnsWithSubmitNotice: new Set<string>(),
      structuredBridgeRecoveryCursorAtMark: vi.fn(),
      lastInitConfig: { cliId: 'cursor' },
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      findCursorTranscriptByPid: vi.fn(), findCursorTranscriptByChatId: vi.fn(),
      codexBridgePendingSessionId: 'older-id',
      codexBridgeAttach: vi.fn((bound: string) => { scope.codexBridgeRolloutPath = bound; }),
    };
    recordDrop.mockImplementation(loadWorkerFunction('recordDroppedCursorHcTurn', scope));
    const stop = loadWorkerFunction<(target: object, lifetime: number) => void>('handleCursorStopDelivered', scope);
    const tick = loadWorkerFunction<() => void>('cursorBridgeLateAttach', scope);
    return { scope, tick, persist, path, launch, queue, stop: () => stop(backend, 1) };
  }

  it('binds once to the confirmed file and preserves the opening turn owner', () => {
    const { scope, tick, path, persist, launch } = bindingFixture();
    tick();
    expect(persist).not.toHaveBeenCalled();
    writeFileSync(path, row('user', 'First\n\nsecond'));
    tick();
    tick();
    expect(scope.findCursorTranscriptByPid).not.toHaveBeenCalled();
    expect(scope.findCursorTranscriptByChatId).not.toHaveBeenCalled();
    expect(scope.codexBridgeAttach).toHaveBeenCalledExactlyOnceWith(path, 'fresh-empty', 0);
    expect(persist).toHaveBeenCalledExactlyOnceWith(chatId, { turnId: launch.turnId, dispatchAttempt: launch.dispatchAttempt });
  });

  it.each(['close', 'backend', 'generation'])('does not bind a delayed transcript after %s changes', change => {
    const { scope, tick, path, persist } = bindingFixture();
    tick();
    if (change === 'close') scope.closeRequested = true;
    if (change === 'backend') scope.backend = {};
    if (change === 'generation') scope.cliSpawnGeneration = 5;
    writeFileSync(path, row('user', 'First\n\nsecond'));
    tick();
    expect(scope.codexBridgeAttach).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not publish before the bridge accepts the exact same file', () => {
    const { scope, tick, path, persist, launch } = bindingFixture();
    const attach = scope.codexBridgeAttach;
    writeFileSync(path, row('user', 'First\n\nsecond'));
    scope.codexBridgeAttach = vi.fn();
    tick();
    expect(persist).not.toHaveBeenCalled();
    scope.codexBridgeAttach = attach;
    tick();
    expect(persist).toHaveBeenCalledExactlyOnceWith(chatId, { turnId: launch.turnId, dispatchAttempt: launch.dispatchAttempt });
  });

  it('does not bind a retired opening reply to a later attempt with the same input', () => {
    const { scope, tick, path, persist, queue, launch } = bindingFixture();
    queue.clearPending();
    queue.mark(launch.turnId, openingInput, Date.now(), launch.dispatchAttempt + 1);
    writeFileSync(path, row('user', 'First\n\nsecond') + row('assistant', 'retired reply'));
    tick();
    expect(scope.codexBridgeAttach).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('keeps an exact opening stopped before its pending mark can be registered', () => {
    const { scope, tick, path, persist, queue, launch, stop } = bindingFixture();
    const mark = loadWorkerFunction<(text: string, turnId: string, attempt: number) => string | undefined>(
      'codexBridgeMarkPendingTurn', scope,
    );
    queue.clearPending();
    stop();
    expect(mark(openingInput, launch.turnId, launch.dispatchAttempt)).toBeUndefined();
    expect(queue.hasPendingTurn(launch.turnId, launch.dispatchAttempt)).toBe(false);
    writeFileSync(path, row('user', 'First\n\nsecond') + row('assistant', 'Stopped reply'));
    tick();
    expect(persist).not.toHaveBeenCalled();
    expect(mark(openingInput, 'successor', 3)).toBe('successor');
    expect(scope.structuredBridgeRecoveryCursorAtMark).toHaveBeenCalledTimes(1);
  });

  it.each(['stopped', 'expired'])('recovers a later exact input after the opening was %s', disposition => {
    const { scope, tick, path, persist, queue, launch, stop } = bindingFixture();
    if (disposition === 'stopped') stop();
    else queue.dropPendingTurn(launch.turnId, launch.dispatchAttempt);
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Stopped reply 🧪');
    writeFileSync(path, history);
    queue.mark('successor', openingInput, Date.now(), 3, { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) });
    queue.beginSubmitVerification('successor', undefined, 3);
    queue.finishSubmitVerification('successor', undefined, 3);
    tick();
    expect(persist).not.toHaveBeenCalled();
    const later = row('user', 'First\n\nsecond');
    writeFileSync(path, history + later.trimEnd());
    tick();
    expect(persist).not.toHaveBeenCalled();
    writeFileSync(path, history + later + row('assistant', 'Fresh reply'));
    tick();
    expect(scope.codexBridgeAttach).toHaveBeenCalledExactlyOnceWith(path, 'fresh-empty', Buffer.byteLength(history));
    expect(persist).toHaveBeenCalledExactlyOnceWith(chatId, expect.objectContaining({ turnId: 'successor', dispatchAttempt: 3 }));
  });

  it.each(['stop', 'drop'])('does not attribute a late successor to an identical retry after %s', action => {
    const { tick, path, persist, queue, scope, stop } = bindingFixture();
    stop();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Stopped reply');
    writeFileSync(path, history);
    const frontier = { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) };
    queue.mark('successor', 'identical request', Date.now(), 3, frontier);
    queue.confirmPendingTurn('successor', undefined, 3);
    scope.currentBotmuxTurnId = 'successor';
    scope.currentBotmuxDispatchAttempt = 3;
    if (action === 'stop') stop();
    else queue.dropPendingTurn('successor', 3);
    queue.mark('successor', 'identical request', Date.now(), 4, frontier);
    queue.confirmPendingTurn('successor', undefined, 4);
    writeFileSync(path, history + row('user', 'identical request') + row('assistant', 'Old successor reply'));
    tick();
    expect(scope.codexBridgeAttach).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not rebind without a pinned pre-write frontier', () => {
    const { tick, path, persist, queue, stop } = bindingFixture();
    stop();
    queue.mark('successor', 'later request', Date.now(), 3);
    queue.confirmPendingTurn('successor', undefined, 3);
    writeFileSync(path, row('user', 'First\n\nsecond') + row('user', 'later request'));
    tick();
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not guess which post-write user record owns the follow-up', () => {
    const { tick, path, persist, queue, stop } = bindingFixture();
    stop();
    const history = row('user', 'First\n\nsecond');
    const frontier = { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) };
    queue.mark('successor', 'later request', Date.now(), 3, frontier);
    queue.confirmPendingTurn('successor', undefined, 3);
    writeFileSync(path, history + row('user', 'later request') + row('user', 'later request'));
    tick();
    expect(persist).not.toHaveBeenCalled();
  });
});
