import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { cursorBridgeSpec } from '../src/adapters/cli/cursor.js';
import { CodexBridgeQueue, wholeInputHash, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { prepareCursorHcLaunch } from '../src/services/cursor-hc-launch.js';
import { baselineCursorTranscript, confirmCursorAllocatedTranscript, recoverCursorAllocatedFollowUps, type CursorDrainResult } from '../src/services/cursor-transcript.js';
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

  const footerPrefix = '{"type":"turn_ended"';

  it.each(Array.from({ length: footerPrefix.length }, (_, index) => index + 1))('keeps the pinned recovery frontier before a %i-byte footer prefix', length => {
    const { path, input } = transcriptFixture();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Old reply 🧪');
    writeFileSync(path, history + footerPrefix.slice(0, length));
    const identity = confirmCursorAllocatedTranscript(input);
    expect(identity).toBeDefined();
    const cursor = baselineCursorTranscript(path, { skipTail: true, identity });
    const offset = Buffer.byteLength(history);
    expect(cursor?.newOffset).toBe(offset);
    writeFileSync(path, history + row('user', 'next request') + row('assistant', 'next reply'));
    const recovery = recoverCursorAllocatedFollowUps(identity!, [{
      offsetAtMark: offset, ambiguousTailOffset: cursor?.ambiguousTailOffset, matches: text => text === 'next request',
    }], () => false);
    expect(recovery?.offset).toBe(length < 3 ? undefined : offset);
  });

  it('does not give a pre-mark partial user record to a new identical input', () => {
    const { path, input } = transcriptFixture();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Old reply');
    const pending = row('user', 'same request');
    writeFileSync(path, history + pending.slice(0, 2));
    const identity = confirmCursorAllocatedTranscript(input)!;
    const cursor = baselineCursorTranscript(path, { skipTail: true, identity })!;
    writeFileSync(path, history + pending + row('assistant', 'old response'));
    expect(recoverCursorAllocatedFollowUps(identity, [{
      offsetAtMark: cursor.newOffset, ambiguousTailOffset: cursor.ambiguousTailOffset, matches: text => text === 'same request',
    }], () => false)).toBeUndefined();
  });

  it.each([false, true])('keeps the first owned reply with an extra text row (split read: %s)', split => {
    const { path, input } = transcriptFixture();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Old reply');
    const user = row('user', 'next request');
    const reply = row('assistant', 'next reply');
    const extra = row('assistant', 'additional text');
    writeFileSync(path, history + user + (split ? '' : reply + extra));
    const identity = confirmCursorAllocatedTranscript(input)!;
    const proof = [{ offsetAtMark: Buffer.byteLength(history), matches: (text: string) => text === 'next request' }];
    const first = recoverCursorAllocatedFollowUps(identity, proof, () => false);
    if (split) writeFileSync(path, history + user + reply + extra);
    const result = split && first
      ? recoverCursorAllocatedFollowUps(identity, [], () => false, { offset: first.snapshot.newOffset, collecting: true })
      : first;
    expect(result?.snapshot.events.filter(event => event.kind === 'assistant_final').map(event => event.text)).toEqual(['next reply']);
    expect(result?.snapshot.newOffset).toBe(Buffer.byteLength(history + user + reply + extra));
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
      confirmCursorAllocatedTranscript, recoverCursorAllocatedFollowUps, normaliseForFingerprint,
      persistCliSessionId: persist, codexBridgeQueue: queue,
      wholeInputHash, CURSOR_HC_RETIRED_INPUT_LIMIT: 128,
      currentBotmuxTurnId: launch.turnId, currentBotmuxDispatchAttempt: launch.dispatchAttempt,
      backendScreenEvidenceIsAuthoritativeForMutation: () => false,
      codexBridgeFallbackActive: () => true,
      structuredBridgeIs: (cli: string) => cli === 'cursor',
      structuredTurnsWithSubmitNotice: new Set<string>(),
      structuredBridgeRecoveryCursorAtMark: vi.fn(),
      lastInitConfig: { cliId: 'cursor' },
      bridgeSpecFor: vi.fn(() => cursorBridgeSpec),
      checkpointCodexAdoptRecovery: vi.fn(),
      checkpointStructuredBridgeRecovery: vi.fn(),
      findCursorTranscriptByPid: vi.fn(), findCursorTranscriptByChatId: vi.fn(),
      codexBridgePendingSessionId: 'older-id',
      codexBridgeAttach: vi.fn((bound: string, _mode: string, offset: number) => {
        scope.codexBridgeRolloutPath = bound;
        scope.codexBridgeOffset = offset;
      }),
    };
    recordDrop.mockImplementation(loadWorkerFunction('recordDroppedCursorHcTurn', scope));
    scope.recordDroppedCursorHcTurn = recordDrop;
    scope.readCursorHcRecovery = loadWorkerFunction('readCursorHcRecovery', scope);
    const stop = loadWorkerFunction<(target: object, lifetime: number) => void>('handleCursorStopDelivered', scope);
    const tick = loadWorkerFunction<() => CursorDrainResult | undefined>('cursorBridgeLateAttach', scope);
    const ingest = loadWorkerFunction<(path: string, offset: number) => CursorDrainResult>('structuredBridgeIngestPath', scope);
    return { scope, tick, persist, path, launch, queue, ingest, stop: () => stop(backend, 1) };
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

  it.each(['FIFO', 'expired head', 'waiting successor', 'incomplete successor', 'out of order', 'same text'])(
    'settles only attributable queued replies with %s', scenario => {
      const { tick, path, persist, queue, stop } = bindingFixture();
      stop();
      const history = row('user', 'First\n\nsecond') + row('assistant', 'Retired opening');
      const frontier = { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) };
      const firstPrompt = 'first queued request';
      const secondPrompt = scenario === 'same text' ? firstPrompt : 'second queued request';
      const firstTime = Date.now() - (scenario === 'expired head' ? 240_000 : 0);
      queue.mark('first', firstPrompt, firstTime, 3, frontier);
      queue.confirmPendingTurn('first', firstTime, 3);
      queue.mark('second', secondPrompt, Date.now(), 4, frontier);
      if (scenario !== 'waiting successor') queue.confirmPendingTurn('second', undefined, 4);
      if (scenario === 'expired head') expect(queue.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['first']);
      const first = row('user', firstPrompt) + row('assistant', 'first queued reply');
      const second = row('user', secondPrompt) + (scenario === 'incomplete successor' ? '' : row('assistant', 'second queued reply'));
      writeFileSync(path, history + (scenario === 'out of order' ? second + first
        : scenario === 'waiting successor' || scenario === 'same text' ? first : first + second));
      const recovery = tick();
      if (recovery) queue.ingest(recovery.events);
      const published = queue.drainEmittable();
      const expected = scenario === 'FIFO' ? ['first', 'second'] : scenario === 'expired head' ? ['second']
        : scenario === 'waiting successor' || scenario === 'incomplete successor' ? ['first'] : [];
      expect(published.map(turn => [turn.turnId, turn.finalText])).toEqual(expected.map(turnId => [turnId, `${turnId} queued reply`]));
      if (expected.length === 0) expect(persist).not.toHaveBeenCalled();
      else expect(persist).toHaveBeenCalledExactlyOnceWith(chatId, expect.objectContaining({ turnId: expected[0] }));
    },
  );

  it('continues requiring full-input proof after the first recovered reply', () => {
    const { tick, path, queue, scope, ingest, stop } = bindingFixture();
    stop();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Retired opening');
    const frontier = { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) };
    const first = row('user', 'first queued request') + row('assistant', 'first queued reply');
    const secondPrompt = 'the next request has a shared prefix but a distinct ending';
    queue.mark('first', 'first queued request', Date.now(), 3, frontier);
    queue.confirmPendingTurn('first', undefined, 3);
    queue.mark('second', secondPrompt, Date.now(), 4, frontier);
    writeFileSync(path, history + first);
    const recovery = tick()!;
    queue.ingest(recovery.events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'first', finalText: 'first queued reply' }]);
    scope.codexBridgeOffset = recovery.newOffset;
    queue.confirmPendingTurn('second', undefined, 4);
    writeFileSync(path, history + first + row('user', 'the next request has a shared prefix but an unrelated ending') + row('assistant', 'not the reply'));
    expect(ingest(path, recovery.newOffset).events).toEqual([]);
    writeFileSync(path, history + first + row('user', secondPrompt));
    const started = ingest(path, recovery.newOffset);
    queue.ingest(started.events);
    expect(queue.peek()).toMatchObject([{ turnId: 'second', started: true, exactUserInputMatch: true }]);
    expect(queue.pruneExpiredPreStartHeads(Date.now() + 180_000)).toEqual([]);
    scope.codexBridgeOffset = started.newOffset;
    writeFileSync(path, history + first + row('user', secondPrompt) + row('assistant', 'second queued reply').trimEnd());
    queue.ingest(ingest(path, started.newOffset).events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'second', finalText: 'second queued reply' }]);
  });

  it('can retire an already started recovered turn without collecting its late reply', () => {
    const { tick, path, queue, scope, ingest, stop } = bindingFixture();
    stop();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Retired opening');
    const first = row('user', 'first queued request');
    const frontier = { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) };
    queue.mark('first', 'first queued request', Date.now(), 3, frontier);
    queue.confirmPendingTurn('first', undefined, 3);
    writeFileSync(path, history + first);
    const started = tick()!;
    queue.ingest(started.events);
    scope.codexBridgeOffset = started.newOffset;
    scope.currentBotmuxTurnId = 'first';
    scope.currentBotmuxDispatchAttempt = 3;
    stop();
    expect(queue.peek()).toEqual([]);
    queue.mark('second', 'next queued request', Date.now(), 4, { jsonlPath: path, offsetAtMark: started.newOffset });
    queue.confirmPendingTurn('second', undefined, 4);
    writeFileSync(path, history + first + row('assistant', 'late stopped reply')
      + row('user', 'next queued request') + row('assistant', 'next queued reply'));
    queue.ingest(ingest(path, started.newOffset).events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'second', finalText: 'next queued reply' }]);
  });

  it.each([false, true])('delivers settled replies around a stopped queued turn (split: %s)', split => {
    const { tick, path, queue, scope, ingest, stop } = bindingFixture();
    stop();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'Retired opening');
    const activeUser = row('user', 'active prompt');
    queue.mark('active', 'active prompt', Date.now(), 3, { jsonlPath: path, offsetAtMark: Buffer.byteLength(history) });
    queue.confirmPendingTurn('active', undefined, 3);
    writeFileSync(path, history + activeUser);
    const started = tick()!;
    queue.ingest(started.events);
    expect(queue.peek()).toMatchObject([{ turnId: 'active', started: true, exactUserInputMatch: true }]);
    let offset = started.newOffset;
    const poll = () => {
      scope.codexBridgeOffset = offset;
      const result = ingest(path, offset);
      offset = result.newOffset;
      queue.ingest(result.events);
      return queue.drainEmittable().map(turn => [turn.turnId, turn.finalText]);
    };
    const frontier = { jsonlPath: path, offsetAtMark: offset };
    queue.mark('stopped', 'stopped prompt', Date.now(), 4, frontier);
    queue.confirmPendingTurn('stopped', undefined, 4);
    scope.currentBotmuxTurnId = 'stopped';
    scope.currentBotmuxDispatchAttempt = 4;
    stop();
    queue.mark('next', 'next prompt', Date.now(), 5, frontier);
    queue.confirmPendingTurn('next', undefined, 5);
    const complete = history + activeUser + row('assistant', 'active reply');
    const suffix = row('user', 'stopped prompt') + row('assistant', 'late stopped reply')
      + row('user', 'next prompt') + row('assistant', 'next reply');
    writeFileSync(path, complete + (split ? '' : suffix));
    const replies = poll();
    if (split) writeFileSync(path, complete + suffix);
    replies.push(...poll(), ...poll());
    expect(replies).toEqual([['active', 'active reply'], ['next', 'next reply']]);
    expect(queue.peek()).toEqual([]);
  });

  it('does not advance past an unverified suffix after an owned reply', () => {
    const { path, input } = transcriptFixture();
    const history = row('user', 'First\n\nsecond') + row('assistant', 'old reply');
    const activeUser = row('user', 'active prompt');
    const completed = history + activeUser + row('assistant', 'active reply');
    const next = row('user', 'next prompt');
    writeFileSync(path, completed + next + row('user', 'unrelated prompt'));
    const identity = confirmCursorAllocatedTranscript(input)!;
    const pending = [{ offsetAtMark: Buffer.byteLength(history), matches: (text: string) => text === 'next prompt' }];
    const result = recoverCursorAllocatedFollowUps(identity, pending, () => false, {
      offset: Buffer.byteLength(history + activeUser), collecting: true,
    });
    expect(result?.snapshot).toMatchObject({
      events: [expect.objectContaining({ kind: 'assistant_final', text: 'active reply' })],
      newOffset: Buffer.byteLength(completed),
    });
    expect(recoverCursorAllocatedFollowUps(identity, pending, () => false, {
      offset: Buffer.byteLength(completed), collecting: false,
    })).toBeUndefined();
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
