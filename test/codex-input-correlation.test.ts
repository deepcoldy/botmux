import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { codexTerminalSessionIsBound } from '../src/services/codex-terminal-session.js';
import { CodexBridgeQueue, STRUCTURED_SUBMIT_START_GRACE_MS } from '../src/services/codex-bridge-queue.js';
import { strictInputHandle } from '../src/adapters/cli/strict-input-handle.js';
import { drainCodexRollout, findCodexRolloutBySessionId } from '../src/services/codex-transcript.js';
import {
  bindPromptContextToWrittenText, buildHookPromptKeyCandidates, claimPromptContextAmongTurnsCandidates, writePromptContext,
} from '../src/services/prompt-context-store.js';
import { WrittenInputLedger } from '../src/services/prompt-submission-match.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const { owned } = vi.hoisted(() => ({ owned: vi.fn() }));
vi.mock('../src/services/codex-transcript.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/codex-transcript.js')>(),
  findCodexRolloutSetByPid: owned,
}));

const SID = '019dd80d-d922-7a11-8339-0208d8c5b4ee';
const FOREIGN_SID = '019dd80d-d922-7a11-8339-0208d8c5b4ec';
const INPUT = '<session_id>botmux-owned-session</session_id>\n<user_message>继续检查</user_message>';
let home: string;
let previousHome: string | undefined;
let previousScale: string | undefined;

function history(sid: string, text: string) {
  appendFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ session_id: sid, text })}\n`);
}

function pane(onEnter: (text: string) => void) {
  let text = '';
  return {
    cliPid: 1234,
    write(data: string) { if (data === '\r') onEnter(text); else text = data.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, ''); },
    submitBracketedPaste(data: string) { text = data; onEnter(text); },
    pasteText(data: string) { text = data; },
    sendSpecialKeys() { onEnter(text); },
    text: () => text,
  } satisfies PtyHandle & { text(): string };
}

beforeEach(() => {
  previousHome = process.env.CODEX_HOME;
  previousScale = process.env.BOTMUX_TIME_SCALE;
  home = mkdtempSync(join(tmpdir(), 'bmx-codex-correlation-'));
  process.env.CODEX_HOME = home;
  process.env.BOTMUX_TIME_SCALE = '0.01';
  writeFileSync(join(home, 'history.jsonl'), '');
  // Linux sandbox denies readlink(/proc/<pid>/fd/*).
  owned.mockReset().mockReturnValue(undefined);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
  else process.env.BOTMUX_TIME_SCALE = previousScale;
});

describe('owned Codex input when rollout fds are unavailable', () => {
  it.each(['paste', 'raw', 'strict'] as const)('%s: binds the exact submitted history and keeps collecting past the lease', async mode => {
    const target = pane(text => {
      history(FOREIGN_SID, INPUT); // Concurrent same-text submit must not win.
      history(SID, text);
    });
    if (mode === 'raw') delete (target as Partial<PtyHandle>).submitBracketedPaste;
    const handle = mode === 'strict' ? strictInputHandle(target) : target;
    const result = await createCodexAdapter().writeInput(handle, INPUT, { correlateTranscript: true });
    expect(result).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
    expect(codexTerminalSessionIsBound(handle, SID)).toBe(true);
    expect(codexTerminalSessionIsBound(handle, FOREIGN_SID)).toBe(false);

    // The transport suffix must preserve the bridge's original logical-input
    // fingerprint. A genuinely started turn cannot expire and raise a false
    // "no transcript start" notice while the model is still working.
    const now = Date.now();
    const dir = join(home, 'sessions', '2026', '10', '26');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-10-26T11-56-33-${SID}.jsonl`);
    writeFileSync(path, `${JSON.stringify({
      timestamp: new Date(now).toISOString(), type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: target.text() }] },
    })}\n`);
    const resolved = findCodexRolloutBySessionId(result!.cliSessionId!);
    expect(resolved).toBe(path);
    const start = drainCodexRollout(resolved!, 0);
    const queue = new CodexBridgeQueue();
    queue.mark('om_input', INPUT, now);
    queue.ingest(start.events);
    expect(queue.pruneExpiredPreStartHeads(now + STRUCTURED_SUBMIT_START_GRACE_MS * 2)).toEqual([]);
    expect(queue.hasBlockingTurn(now + STRUCTURED_SUBMIT_START_GRACE_MS * 2)).toBe(true);
    appendFileSync(path, `${JSON.stringify({
      timestamp: new Date(now + 60_000).toISOString(), type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'native-turn', last_agent_message: '检查完成' },
    })}\n`);
    queue.ingest(drainCodexRollout(resolved!, start.newOffset).events);
    expect(queue.drainEmittable()).toMatchObject([{ turnId: 'om_input', finalText: '检查完成' }]);
  });

  it('does not bind a plain sibling history line without this write\'s marker', async () => {
    const target = pane(() => history(FOREIGN_SID, INPUT));
    const result = await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true });
    expect(result).toMatchObject({ submitted: false });
    expect(codexTerminalSessionIsBound(target, FOREIGN_SID)).toBe(false);
  });

  it('also correlates a readable process with no open rollout yet', async () => {
    owned.mockReturnValue(new Set());
    const target = pane(text => history(SID, text));
    expect(await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true }))
      .toMatchObject({ cliSessionId: SID, ownershipProven: true });
  });

  it('accepts the exact late receipt through the deferred recheck', async () => {
    const target = pane(() => {});
    const result = await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true });
    expect(result).toMatchObject({ submitted: false });
    history(SID, target.text());
    expect(await result?.recheck?.()).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
    expect(codexTerminalSessionIsBound(target, SID)).toBe(true);
  });

  it('does not bind a delayed receipt to a replacement process', async () => {
    const target = pane(() => {});
    const result = await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true });
    target.cliPid += 1;
    history(SID, target.text());
    // The replacement pid cannot own the rollout: the line comes back only as
    // the non-binding candidate (#2401), and the terminal session stays unbound.
    expect(await result?.recheck?.()).toEqual({ submitted: true, unprovenCliSessionId: SID });
    expect(codexTerminalSessionIsBound(target, SID)).toBe(false);
  });

  it('uses a different marker for repeated identical writes', async () => {
    const target = pane(text => history(SID, text));
    const adapter = createCodexAdapter();
    await adapter.writeInput(target, INPUT, { correlateTranscript: true });
    const first = target.text();
    await adapter.writeInput(target, INPUT, { correlateTranscript: true });
    expect(target.text()).not.toBe(first);
  });

  it('keeps bare adopt/zero-prompt input unproven and byte-for-byte unchanged', async () => {
    const target = pane(text => history(SID, text));
    // No correlation context: input is untouched, and the matched history line
    // comes back only as the non-binding candidate (#2401), never proven.
    expect(await createCodexAdapter().writeInput(target, INPUT))
      .toEqual({ submitted: true, unprovenCliSessionId: SID });
    expect(target.text()).toBe(INPUT);
    expect(codexTerminalSessionIsBound(target, SID)).toBe(false);
  });

  it('keeps the explicit remote thread gate and input unchanged', async () => {
    const target = Object.assign(pane(text => {
      history(FOREIGN_SID, text);
      history(SID, text);
    }), { expectedCodexSessionId: SID });
    const result = await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true });
    expect(result).toMatchObject({ cliSessionId: SID, ownershipProven: true });
    expect(target.text()).toBe(INPUT);
  });

  it('retains the available owned-fd filter without changing the input', async () => {
    owned.mockReturnValue(new Set([SID]));
    const target = pane(text => {
      history(FOREIGN_SID, text);
      history(SID, text);
    });
    const result = await createCodexAdapter().writeInput(target, INPUT, { correlateTranscript: true });
    expect(result).toMatchObject({ cliSessionId: SID, ownershipProven: true });
    expect(target.text()).toBe(INPUT);
    expect(readFileSync(join(home, 'history.jsonl'), 'utf8')).not.toContain('botmux_input_id');
  });
});


describe('a Codex opening whose declarations travel through the hook', () => {
  const SESSION = 'test-session';
  const rules = (session: string) => `<botmux_routing>规则</botmux_routing>\n\n<session_id>${session}</session_id>`;
  /** `at`: when the declarations were recorded; a hook that runs for this input records them now. */
  function rollout(sid: string, declared?: string, at: number | undefined = Date.now()) {
    const dir = join(home, 'sessions', '2026', '12', '24');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-12-24T10-00-00-${sid}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n');
    if (declared) appendFileSync(path, JSON.stringify({ type: 'response_item',
      ...(at === undefined ? {} : { timestamp: new Date(at).toISOString() }),
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: rules(declared) }] } }) + '\n');
    return path;
  }
  const submit = (target: PtyHandle) =>
    createCodexAdapter().writeInput(target, '继续', { correlateTranscript: true, hookedSessionId: SESSION });

  it('types the user text alone and binds the conversation that received this session\'s declarations', async () => {
    const undeclaredYet = FOREIGN_SID.replace(/.$/, '9');
    const target = pane(text => {
      history(FOREIGN_SID, text); rollout(FOREIGN_SID, 'another-session');
      history(undeclaredYet, text); rollout(undeclaredYet);
      history(SID, text); rollout(SID, SESSION);
    });
    expect(await submit(target)).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
    expect(target.text()).toBe('继续');
    expect(codexTerminalSessionIsBound(target, SID)).toBe(true);
    expect(codexTerminalSessionIsBound(target, FOREIGN_SID)).toBe(false);
  });

  it('waits for the hook, which finishes after the history line is written', async () => {
    process.env.BOTMUX_TIME_SCALE = '1';
    const target = pane(text => {
      history(SID, text); rollout(SID);
      setTimeout(() => rollout(SID, SESSION), 300);
    });
    expect(await submit(target)).toMatchObject({ cliSessionId: SID, ownershipProven: true });
  });

  describe('while the CLI still holds only the rollout it was forked from', () => {
    const SOURCE = '019dd80d-d922-7a11-8339-0208d8c5b4e0';
    beforeEach(() => { owned.mockReturnValue(new Set([SOURCE])); });

    it('waits for the fork\'s own declarations, past a sibling\'s identical message', async () => {
      const target = pane(text => {
        history(FOREIGN_SID, text); rollout(FOREIGN_SID, 'another-session');
        history(SID, text); rollout(SID, SESSION);
      });
      expect(await submit(target)).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
      expect(codexTerminalSessionIsBound(target, SID)).toBe(true);
      expect(codexTerminalSessionIsBound(target, FOREIGN_SID)).toBe(false);
    });

    it.each([
      ['another session', 'another-session', 0],
      ['no session', undefined, 0],
    ])('does not take a conversation declared by %s for the fork', async (_label, declared, age) => {
      const target = pane(text => { history(FOREIGN_SID, text); rollout(FOREIGN_SID, declared, Date.now() + age); });
      const result = await submit(target);
      expect(result).toMatchObject({ submitted: false });
      expect(codexTerminalSessionIsBound(target, FOREIGN_SID)).toBe(false);
      history(SID, '继续'); rollout(SID, SESSION);
      expect(await result?.recheck?.()).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
    });

    it('accepts this session\'s declaration even when it was recorded before this message', async () => {
      const target = pane(text => { history(FOREIGN_SID, text); rollout(FOREIGN_SID, SESSION, Date.now() - 60_000); });
      expect(await submit(target)).toMatchObject({ submitted: true, cliSessionId: FOREIGN_SID, ownershipProven: true });
      expect(codexTerminalSessionIsBound(target, FOREIGN_SID)).toBe(true);
    });

    it('does not take its source, sent the same message at that moment, for the fork', async () => {
      const type = launched({ resume: true, resumeSessionId: SOURCE.toUpperCase(), forkSession: true });
      const target = pane(text => { history(SOURCE, text); rollout(SOURCE, 'source-session'); });
      const result = await type(target);
      expect(result).toMatchObject({ submitted: false });
      expect(codexTerminalSessionIsBound(target, SOURCE)).toBe(false);
      history(SID, '继续'); rollout(SID, SESSION);
      expect(await result?.recheck?.()).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
      // Resumed itself, that conversation is this session's.
      const resumed = launched({ resume: true, resumeSessionId: SOURCE });
      expect(await resumed(target)).toMatchObject({ submitted: true, cliSessionId: SOURCE, ownershipProven: true });
    });

    it('leaves a message without hidden declarations to the rollouts it holds', async () => {
      const type = launched({ resume: false });
      const own = threadCreated(Date.now() + 10);
      const target = pane(text => { history(own, text); rollout(own, SESSION); });
      expect(await type(target, '')).toMatchObject({ submitted: false });
      expect(codexTerminalSessionIsBound(target, own)).toBe(false);
    });
  });

  it('does not take another session\'s identical opening for its own lost submit', async () => {
    const target = pane(text => { history(FOREIGN_SID, text); rollout(FOREIGN_SID, 'another-session'); });
    const result = await submit(target);
    expect(result).toMatchObject({ submitted: false });
    history(SID, '继续'); rollout(SID, SESSION);
    expect(await result?.recheck?.()).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
  });

  it.each([
    ['an earlier hour', Date.now() - 3_600_000],
    ['no recorded time', undefined],
  ])('a resumed conversation still holding another session\'s declarations (%s) counts as submitted', async (_label, at) => {
    const target = pane(text => history(SID, text));
    const path = rollout(SID, 'source-session', at);
    if (at === undefined) writeFileSync(path, readFileSync(path, 'utf8').replace(/"timestamp":"[^"]*",/, ''));
    const result = await submit(target);
    // Its hook never ran: executed, but nothing says whose conversation this is.
    expect(result).toEqual({ submitted: true, unprovenCliSessionId: SID });
    expect(codexTerminalSessionIsBound(target, SID)).toBe(false);
  });

  /** Codex's thread ids are UUIDv7: the time first. */
  const threadCreated = (at: number) => at.toString(16).padStart(12, '0').replace(/(.{8})(.{4})/, '$1-$2-7a11-8339-0208d8c5b4ee');
  const launched = (...launches: Array<{ resume: boolean; resumeSessionId?: string; forkSession?: boolean }>) => {
    const adapter = createCodexAdapter('/opt/codex');
    for (const launch of launches) adapter.buildArgs({ sessionId: SESSION, ...launch } as Parameters<typeof adapter.buildArgs>[0]);
    return (target: PtyHandle, hookedSessionId: string | undefined = SESSION) =>
      adapter.writeInput(target, '继续', { correlateTranscript: true, hookedSessionId });
  };

  it.each([
    ['created before the launch', -3_600_000, undefined],
    ['declared by another session before this input', 5, 'another-session'],
  ])('a CLI with a conversation of its own leaves one %s alone', async (_label, created, declared) => {
    const type = launched({ resume: false });
    const [other, own] = [threadCreated(Date.now() + created), threadCreated(Date.now() + 10)];
    const later = pane(text => { history(own, text); rollout(own); });
    expect(await type(pane(text => { history(other, text); rollout(other, declared, Date.now() - 1_000); })))
      .toMatchObject({ submitted: false });
    expect(await type(later)).toEqual({ submitted: true, unprovenCliSessionId: own });
  });

  it('reads no time out of a thread id that carries none', async () => {
    const own = threadCreated(Date.now() - 3_600_000).replace('-7a11-', '-4a11-');
    expect(await launched({ resume: false })(pane(text => { history(own, text); rollout(own); })))
      .toEqual({ submitted: true, unprovenCliSessionId: own });
  });

  it('a resumed CLI takes the same line in that old conversation for its own', async () => {
    const old = threadCreated(Date.now() - 3_600_000);
    const type = launched({ resume: false }, { resume: true, resumeSessionId: old });
    expect(await type(pane(text => { history(old, text); rollout(old, 'another-session', Date.now() - 1_000); })))
      .toEqual({ submitted: true, unprovenCliSessionId: old });
  });

  it('binds a resumed conversation once this session\'s own declarations are in', async () => {
    rollout(SID, 'source-session', Date.now() - 3_600_000);
    const target = pane(text => {
      history(SID, text);
      const path = join(home, 'sessions', '2026', '12', '24', `rollout-2026-12-24T10-00-00-${SID}.jsonl`);
      appendFileSync(path, JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(),
        payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: rules(SESSION) }] } }) + '\n');
    });
    expect(await submit(target)).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
  });

  it('reports the submit without binding when its hook never left the declarations', async () => {
    const target = pane(text => { history(SID, text); rollout(SID); });
    expect(await submit(target)).toEqual({ submitted: true, unprovenCliSessionId: SID });
    expect(codexTerminalSessionIsBound(target, SID)).toBe(false);
  });

  it('confirms the following turn, typed with the marker, in the conversation it declared', async () => {
    rollout(SID, SESSION);
    const type = launched({ resume: false });
    expect(await type(pane(text => history(SID, text)), '')).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
  });

  /** The worker's own later check, for a hook slower than writeInput's wait. */
  it.each([
    ['this session', SESSION, true],
    ['another session', 'another-session', false],
    ['no session yet', undefined, false],
  ] as const)('late: a candidate whose rollout declares %s', (_label, declared, binds) => {
    const path = rollout(SID, declared);
    const persistCliSessionId = vi.fn();
    const codexBridgeAttach = vi.fn();
    const settled = loadWorkerFunction<() => boolean>('maybeBindUnprovenCodexSession', {
      sessionId: SESSION, log: vi.fn(), persistCliSessionId, codexBridgeAttach,
      codexBridgeUnprovenSession: { sessionId: SID, turnId: 'om_opening', bridgeTurnId: 'om_opening' },
      codexBridgeRolloutPath: undefined, codexBridgeQueue: { hasPendingTurn: () => true },
      currentCodexObservedPid: () => 1234, findCodexRolloutSetByPid: owned,
      codexHistorySidIsOwned: () => false, // sandboxed /proc: the fd table proves nothing
      resolveFileBridgePath: () => path, codexHistoryMatchProvesConsumption: () => false,
      syncFreshCodexNativeSessionTitle: async () => {}, codexRpcEngine: undefined,
      codexBridgeUsesSplitLiveAttach: () => false,
    })();
    expect(settled).toBe(binds);
    expect(persistCliSessionId.mock.calls).toEqual(binds ? [[SID]] : []);
    expect(codexBridgeAttach.mock.calls).toEqual(binds ? [[path, 'fresh-empty']] : []);
  });
});

describe('explicit Codex homes on the same host', () => {
  it('confirms each bot only from its own directory without changing the parent env', async () => {
    const otherHome = join(home, 'bot-b'); mkdirSync(otherHome);
    const first = createCodexAdapter(undefined, home);
    const second = createCodexAdapter(undefined, otherHome);
    // Both panes submit identical logical text. Only their own receipt counts.
    const a = pane(text => history(SID, text));
    const b = pane(text => appendFileSync(join(otherHome, 'history.jsonl'),
      `${JSON.stringify({ session_id: FOREIGN_SID, text })}\n`));
    const results = await Promise.all([
      first.writeInput(a, INPUT, { correlateTranscript: true }),
      second.writeInput(b, INPUT, { correlateTranscript: true }),
    ]);
    expect(results[0]).toMatchObject({ submitted: true, cliSessionId: SID, ownershipProven: true });
    expect(results[1]).toMatchObject({ submitted: true, cliSessionId: FOREIGN_SID, ownershipProven: true });
    expect(process.env.CODEX_HOME).toBe(home);
    expect(first.spawnEnv?.CODEX_HOME).toBe(home);
    expect(second.spawnEnv?.CODEX_HOME).toBe(otherHome);
  });

  it('does not accept a receipt written only in the other bot home', async () => {
    const targetHome = join(home, 'target'); mkdirSync(targetHome);
    const target = pane(text => history(FOREIGN_SID, text));
    const result = await createCodexAdapter(undefined, targetHome).writeInput(target, INPUT, { correlateTranscript: true });
    expect(result.submitted).toBe(false);
  });
});

describe('hidden prompt context of a Codex turn typed with the marker', () => {
  const ENVELOPE = '<botmux_reminder>提醒</botmux_reminder>';
  const SESSION = 'test-session';

  beforeEach(() => { vi.stubEnv('SESSION_DATA_DIR', join(home, 'data')); });
  afterEach(() => { vi.unstubAllEnvs(); });

  /** The worker's own flush with the real Codex adapter, ledger and sidecar store. */
  function codexWorker() {
    const typed: string[] = [];
    const target = pane(text => { typed.push(text); history(SID, text); });
    const { scope, flush } = workerSubmitHarness();
    const ledger = new WrittenInputLedger();
    Object.assign(scope, {
      sessionId: SESSION, backend: target, cliAdapter: createCodexAdapter(), lastInitConfig: { cliId: 'codex' },
      bindPromptContextToWrittenText, writtenInputs: ledger, restoredUnsentInputs: new Set(),
      webTerminalSubmitGeneration: 0, rawInputWriteGeneration: 0,
      sampleAntigravityNativeLogInputSequence: () => undefined,
      currentCodexObservedPid: () => target.cliPid, inputBoxJudgeable: () => false,
      codexBridgeNotifyCliSessionId: vi.fn(), codexBridgeNoteUnprovenCliSessionId: vi.fn(),
      inflightInputs: { ...scope.inflightInputs, onTurnStarted: vi.fn() },
    });
    scope.noteCliInputWritten = loadWorkerFunction('noteCliInputWritten', scope);
    return {
      ledger,
      async type(turnId: string, content: string, dispatchAttempt = 1, item = { turnId, content, dispatchAttempt }) {
        scope.pendingMessages.splice(0, scope.pendingMessages.length, item);
        scope.isPromptReady = true;
        await flush();
        return typed.at(-1)!;
      },
    };
  }

  /** What the submit hook does with the text Codex hands it. */
  function submit(ledger: WrittenInputLedger, text: string, turnIds: string[]) {
    const keys = buildHookPromptKeyCandidates(text);
    return {
      context: claimPromptContextAmongTurnsCandidates(SESSION, turnIds, keys),
      turn: ledger.takeSubmittedIdentity({ ...keys[0]!, keyCandidates: keys }),
    };
  }

  it.each(['继续', '请把刚才那份报告再完整检查一遍，尤其是最后三节的数据口径和引用来源是否一致。'])(
    '%j still gets its context and is credited to its own turn', async userText => {
      writePromptContext(SESSION, 'om_turn', userText, ENVELOPE);
      const worker = codexWorker();
      const text = await worker.type('om_turn', userText);
      expect(text).not.toBe(userText);
      expect(submit(worker.ledger, text, ['om_turn'])).toEqual({
        context: { turnId: 'om_turn', envelope: ENVELOPE },
        turn: { turnId: 'om_turn', dispatchAttempt: 1 },
      });
    });

  it('an opening that carries the declarations is typed without a marker; the next turn has one again', async () => {
    const opening = `<botmux_routing>规则</botmux_routing>\n\n<session_id>${SESSION}</session_id>\n\n${ENVELOPE}`;
    writePromptContext(SESSION, 'om_opening', '帮我修个 bug', opening);
    writePromptContext(SESSION, 'om_next', '继续', ENVELOPE);
    const worker = codexWorker();
    const typed = await worker.type('om_opening', '帮我修个 bug');
    expect(typed).toBe('帮我修个 bug');
    expect(submit(worker.ledger, typed, ['om_opening'])).toEqual({
      context: { turnId: 'om_opening', envelope: opening }, turn: { turnId: 'om_opening', dispatchAttempt: 1 },
    });
    expect(await worker.type('om_next', '继续')).toContain('botmux_input_id');
  });

  it('an opening typed again after the CLI that claimed its declarations died brings them along', async () => {
    const opening = `<botmux_routing>规则</botmux_routing>\n\n<session_id>${SESSION}</session_id>`;
    writePromptContext(SESSION, 'om_opening', '帮我修个 bug', opening);
    const worker = codexWorker();
    const item = { turnId: 'om_opening', content: '帮我修个 bug', dispatchAttempt: 1 };
    for (const _generation of ['first CLI', 'its replacement']) {
      const typed = await worker.type(item.turnId, item.content, 1, item);
      expect(submit(worker.ledger, typed, ['om_opening']).context).toEqual({ turnId: 'om_opening', envelope: opening });
    }
  });

  it('a turn typed again under a new marker is claimed by its latest text, as its latest attempt', async () => {
    writePromptContext(SESSION, 'om_turn', '继续', ENVELOPE);
    const worker = codexWorker();
    await worker.type('om_turn', '继续', 1);
    const text = await worker.type('om_turn', '继续', 2);
    expect(submit(worker.ledger, text, ['om_turn'])).toEqual({
      context: { turnId: 'om_turn', envelope: ENVELOPE },
      turn: { turnId: 'om_turn', dispatchAttempt: 2 },
    });
  });

  it('a submit of a superseded attempt arriving late leaves the context to the latest one', async () => {
    writePromptContext(SESSION, 'om_turn', '继续', ENVELOPE);
    const worker = codexWorker();
    const superseded = await worker.type('om_turn', '继续', 1);
    const latest = await worker.type('om_turn', '继续', 2);
    expect(submit(worker.ledger, superseded, ['om_turn']).context).toBeUndefined();
    expect(submit(worker.ledger, latest, ['om_turn'])).toEqual({
      context: { turnId: 'om_turn', envelope: ENVELOPE },
      turn: { turnId: 'om_turn', dispatchAttempt: 2 },
    });
  });

  it.each([
    ['as it was', '<botmux_reminder>第一条</botmux_reminder>', ''],
    ['with words added', '<botmux_reminder>第一条</botmux_reminder>', '\n人工补充'],
    ['that never had any context', undefined, ''],
  ])('recalling an earlier message %s does not take the context of a later one with the same words', async (_label, context, added) => {
    const worker = codexWorker();
    if (context) writePromptContext(SESSION, 'om_first', '继续', context);
    const first = await worker.type('om_first', '继续');
    expect(submit(worker.ledger, first, ['om_first']).turn).toMatchObject({ turnId: 'om_first' });

    writePromptContext(SESSION, 'om_second', '继续', ENVELOPE);
    const second = await worker.type('om_second', '继续');
    expect(submit(worker.ledger, first + added, ['om_first', 'om_second'])).toEqual({ context: undefined, turn: undefined });
    expect(submit(worker.ledger, second, ['om_first', 'om_second'])).toMatchObject({
      context: { turnId: 'om_second', envelope: ENVELOPE }, turn: { turnId: 'om_second' },
    });
  });
});
