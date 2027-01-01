import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { codexAppControlStatePath } from '../src/utils/codex-app-control.js';
import {
  managedTmuxArgs,
  tempDirs,
  tmuxSessions,
  stopChild,
  hardKillWorkerOnly,
  waitForChildExit,
  replacementSessionId,
  spawnWorker,
  replacementInit,
  STARTUP_TIMEOUT_MS,
  CASE_TIMEOUT_MS,
  waitFor,
  readRequests,
  installCodexAppWorkerCleanup,
} from './helpers/codex-app-worker-fixture.js';

installCodexAppWorkerCleanup();

describe('Codex App worker replacement durable handoff', () => {
  it('turns a real tmux runner exit with prepared durable ownership into a Node worker exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-cli-exit-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('cli-exit');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const entry = {
      dispatchId: 'dispatch-cli-exit-1',
      turnId: 'turn-cli-exit-1',
      dispatchAttempt: 17,
      content: '<user_message>crash runner after prepared</user_message>',
      codexAppInput: { text: 'crash runner after prepared', clientUserMessageId: 'turn-cli-exit-1' },
    };

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const prematureAdmissionSignals: WorkerToDaemon[] = [];
    const worker = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs, messages,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // Withhold settlement durability so the exact dispatch remains
        // prepared when the runner process exits.
        if (message.type === 'claude_exit'
            || (message.type === 'turn_terminal' && message.status === 'ambiguous')) {
          // Either edge would let a durable receiver consider N complete and
          // admit N+1 before the worker-exit recovery fence is armed.
          prematureAdmissionSignals.push(message);
        }
      },
    );
    worker.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: entry.turnId,
      dispatchAttempt: entry.dispatchAttempt,
      codexAppDispatchId: entry.dispatchId,
      promptCodexAppInput: entry.codexAppInput,
    }));

    await waitFor(worker, logs, () => messages.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === entry.dispatchId));

    const workerExit = waitForChildExit(worker, logs);
    // Kill the actual runner pane while leaving the Node worker alive. This
    // exercises backend.onExit's direct prepared-generation fail-close path,
    // unlike SIGKILLing the worker process as the replacement tests below do.
    execFileSync('tmux', [...managedTmuxArgs, 'send-keys', '-t', tmuxSession, 'C-c'], { stdio: 'ignore' });
    const exited = await workerExit;

    expect(prematureAdmissionSignals).toEqual([]);
    expect(exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('prepared dispatch'),
      turnId: entry.turnId,
      dispatchAttempt: entry.dispatchAttempt,
    }));
    expect(logs.join('')).toContain('worker replacement requires exact recovery');
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start'))
      .toHaveLength(1);
  }, CASE_TIMEOUT_MS);

  it.each([
    [false, false],
    [false, true],
    [true, false],
  ])('checks the recovered caller across a build mismatch (foreign backlog %s, receive-only root %s)', async (backlog, receiveOnly) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-upgrade-follow-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const log = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('follow');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const env = { FAKE_CODEX_LOG: log, FAKE_CODEX_BEHAVIOR: 'steer-started-first', FAKE_CODEX_VERSION: '0.144.6' };
    const trustedCaller = { requestLarkAppId: 'app_worker_replacement', requestUserOpenId: 'ou_owner', senderType: 'user' as const };
    const steerPolicy = receiveOnly ? { codexAppReceiveSteer: true as const } : { codexAppSteerable: true as const };
    const entry = {
      dispatchId: 'dispatch-root', turnId: 'om_root', state: 'prepared' as const, content: 'root',
      codexAppInput: { text: 'root', clientUserMessageId: 'om_root' }, ...steerPolicy,
      requesterOpenId: trustedCaller.requestUserOpenId, requesterIsBot: false,
      replyTargetSenderOpenId: 'ou_quoted', replyTargetSenderIsBot: false,
    };
    const launch = (logs: string[], messages: WorkerToDaemon[]) =>
      spawnWorker(root, sessionId, fakeCodex, log, env.FAKE_CODEX_BEHAVIOR, logs, messages, (msg, worker) => {
        const requestId = msg.type === 'codex_app_dispatch_transition' ? msg.requestId
          : msg.type === 'final_output' ? msg.codexAppSettlement?.requestId : undefined;
        if (requestId) worker.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true });
      }, env);
    const firstLogs: string[] = [];
    const firstMessages: WorkerToDaemon[] = [];
    const first = launch(firstLogs, firstMessages);
    first.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env, turnId: entry.turnId, runnerBuildId: 'old', codexAppDispatchId: entry.dispatchId,
      ...steerPolicy, promptCodexAppInput: entry.codexAppInput,
    }));
    const live = (msgs: WorkerToDaemon[]) => msgs.some(m => m.type === 'codex_app_interrupt_target'
      && m.target?.replyTurnId === entry.turnId);
    await waitFor(first, firstLogs, () => live(firstMessages), STARTUP_TIMEOUT_MS);
    await hardKillWorkerOnly(first);

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const second = launch(logs, messages);
    const foreign = { ...entry, dispatchId: 'dispatch-foreign', turnId: 'om_foreign', state: 'accepted' as const,
      content: 'foreign', codexAppInput: { text: 'foreign', clientUserMessageId: 'om_foreign' }, requesterOpenId: 'ou_foreign' };
    second.send(replacementInit(sessionId, fakeCodex, backlog ? 'init' : '', {
      ...(backlog ? { trustedCaller, turnId: 'om_init', codexAppDispatchId: 'dispatch-init', codexAppSteerable: true as const,
        promptCodexAppInput: { text: 'init', clientUserMessageId: 'om_init' } } : {}),
      env, resume: true, cliSessionId: 'thread-fake', codexAppRecoveredDispatches: backlog ? [entry, foreign] : [entry],
      runnerBuildId: 'new', persistedRunnerBuildId: 'old',
    }));
    await waitFor(second, logs, () => live(messages), STARTUP_TIMEOUT_MS);
    second.send({ type: 'message', turnId: 'om_follow', content: 'follow', trustedCaller,
      codexAppDispatchId: 'dispatch-follow', codexAppSteerable: true,
      codexAppInput: { text: 'follow', clientUserMessageId: 'om_follow' } } satisfies DaemonToWorker);
    if (backlog) {
      await waitFor(second, logs, () => messages.some(m => m.type === 'user_notify' && m.turnId === 'om_follow'));
      expect(messages.some(m => m.type === 'codex_app_dispatch_transition')).toBe(false);
      expect(readRequests(log).filter(r => r.method === 'turn/steer')).toHaveLength(0);
      return;
    }
    await waitFor(second, logs, () => messages.some(m => m.type === 'final_output' && m.turnId === 'om_follow'));
    expect(logs.join('')).toContain('freshness=stale_waiting_idle');
    expect(messages.filter(m => m.type === 'final_output').map(m => m.codexAppSettlement?.dispatchId))
      .toEqual(['dispatch-root', 'dispatch-follow']);
    expect(readRequests(log).map(r => r.method).filter(m => m === 'turn/start' || m === 'turn/steer'))
      .toEqual(['turn/start', 'turn/steer']);
  }, CASE_TIMEOUT_MS);

  it('reattaches a surviving tmux runner and settles its unacked final with an empty replacement prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-replace-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('replay');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const entry = {
      dispatchId: 'dispatch-replay-1',
      turnId: 'turn-replay-1',
      state: 'prepared' as const,
      content: '<user_message>survive worker kill</user_message>',
      codexAppInput: { text: 'survive worker kill', clientUserMessageId: 'turn-replay-1' },
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs1, messages1,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // Intentionally withhold the final settlement ACK. The runner keeps
        // final-end unacked while this worker is SIGKILLed.
      },
    );
    worker1.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: entry.turnId,
      codexAppDispatchId: entry.dispatchId,
      promptCodexAppInput: entry.codexAppInput,
    }));

    await waitFor(worker1, logs1, () => messages1.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === entry.dispatchId));
    await hardKillWorkerOnly(worker1);

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    const worker2 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs2, messages2,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'final_output' && message.codexAppSettlement) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.codexAppSettlement.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
      },
    );
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      resume: true,
      cliSessionId: 'thread-fake',
      codexAppRecoveredDispatches: [entry],
    }));

    await waitFor(worker2, logs2, () => messages2.some(message =>
      message.type === 'turn_terminal'
      && message.turnId === entry.turnId
      && message.status === 'completed'));

    const replayed = messages2.find((message): message is Extract<WorkerToDaemon, { type: 'final_output' }> =>
      message.type === 'final_output' && message.codexAppSettlement?.dispatchId === entry.dispatchId);
    expect(replayed).toMatchObject({
      sessionId,
      turnId: entry.turnId,
      content: 'fake answer 1',
    });
    expect(logs2.join('')).toContain('warm reattach');
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start')).toHaveLength(1);
  }, CASE_TIMEOUT_MS);

  it('replaces a surviving runner it cannot authenticate on the server that pane lives on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-unauth-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('unauth');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const panePid = (): string => {
      try {
        // `=name:` — exact session match in a pane target (a bare `=name` is
        // read as a window name and resolves to nothing).
        return execFileSync('tmux', [...managedTmuxArgs, 'display-message', '-p', '-t', `=${tmuxSession}:`, '#{pane_pid}'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch { return ''; }
    };
    const ackDurability = (message: WorkerToDaemon, child: ChildProcess) => {
      if (message.type === 'codex_app_dispatch_transition') {
        child.send({ type: 'codex_app_dispatch_persisted', requestId: message.requestId, ok: true } satisfies DaemonToWorker);
      }
      if (message.type === 'final_output' && message.codexAppSettlement) {
        child.send({ type: 'codex_app_dispatch_persisted', requestId: message.codexAppSettlement.requestId, ok: true } satisfies DaemonToWorker);
      }
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs1, messages1, ackDurability);
    worker1.send(replacementInit(sessionId, fakeCodex, 'first turn', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: 'turn-unauth-1',
    }));
    await waitFor(worker1, logs1, () => messages1.some(message => message.type === 'final_output'));
    await hardKillWorkerOnly(worker1);
    const survivingRunner = panePid();
    expect(survivingRunner).not.toBe('');

    // Without its persisted control identity the surviving runner can never be
    // authenticated: the next worker must remove THAT pane (on the managed
    // server) and cold-spawn, not leave it running behind a fresh generation.
    rmSync(codexAppControlStatePath(root, sessionId), { force: true });

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    const worker2 = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs2, messages2, ackDurability);
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      resume: true,
      cliSessionId: 'thread-fake',
    }));
    await waitFor(worker2, logs2, () => logs2.join('').includes('has no valid public control identity'));
    await waitFor(worker2, logs2, () => {
      const current = panePid();
      return current !== '' && current !== survivingRunner;
    });
    let survivorAlive = true;
    try { process.kill(Number(survivingRunner), 0); } catch { survivorAlive = false; }
    expect(survivorAlive).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('kills a rejected fresh generation on the server its pane lives on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-reject-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('reject');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const paneAlive = () => spawnSync('tmux', [...managedTmuxArgs, 'has-session', '-t', `=${tmuxSession}`]).status === 0;
    let paneSeen = false;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages);
    const watchPane = setInterval(() => { paneSeen ||= paneAlive(); }, 20);
    // A fresh runner cannot prove whether an earlier generation buffered this
    // prepared frame: once it authenticates the worker rejects the generation,
    // and the runner (which outlives a worker by design) must go with it.
    worker.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      codexAppRecoveredDispatches: [{
        dispatchId: 'dispatch-reject-1',
        turnId: 'turn-reject-1',
        state: 'prepared',
        content: '<user_message>rejected</user_message>',
        codexAppInput: { text: 'rejected', clientUserMessageId: 'turn-reject-1' },
      }],
    }));
    try {
      await waitForChildExit(worker, logs);
    } finally {
      clearInterval(watchPane);
    }
    expect(logs.join('')).toContain('cannot adopt a recovered prepared dispatch');
    expect(paneSeen).toBe(true);
    expect(paneAlive()).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('holds N+1 behind replayed empty N until daemon durability ACKs final-end', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-empty-replace-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('empty');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const first = {
      dispatchId: 'dispatch-empty-1',
      turnId: 'turn-empty-1',
      state: 'prepared' as const,
      content: '<user_message>empty first</user_message>',
      codexAppInput: { text: 'empty first', clientUserMessageId: 'turn-empty-1' },
    };
    const second = {
      dispatchId: 'dispatch-empty-2',
      turnId: 'turn-empty-2',
      content: '<user_message>second after empty</user_message>',
      codexAppInput: { text: 'second after empty', clientUserMessageId: 'turn-empty-2' },
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'empty-first', logs1, messages1,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
      },
    );
    worker1.send(replacementInit(sessionId, fakeCodex, first.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'empty-first' },
      turnId: first.turnId,
      codexAppDispatchId: first.dispatchId,
      promptCodexAppInput: first.codexAppInput,
    }));
    await waitFor(worker1, logs1, () => messages1.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === first.dispatchId
      && message.content === ''));
    await hardKillWorkerOnly(worker1);

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    let secondSent = false;
    let firstAcked = false;
    let secondSubmittedBeforeFirstAck = false;
    const order: string[] = [];
    const worker2 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'empty-first', logs2, messages2,
      (message, child) => {
        if (message.type === 'ready' && !secondSent) {
          secondSent = true;
          child.send({
            type: 'message',
            content: second.content,
            codexAppInput: second.codexAppInput,
            turnId: second.turnId,
            codexAppDispatchId: second.dispatchId,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'codex_app_dispatch_transition') {
          if (message.entries[0]?.dispatchId === second.dispatchId) {
            secondSubmittedBeforeFirstAck = !firstAcked;
            order.push('submit-second');
          }
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'final_output' && message.codexAppSettlement) {
          if (message.codexAppSettlement.dispatchId === first.dispatchId) {
            order.push('final-first');
            setTimeout(() => {
              firstAcked = true;
              order.push('ack-first');
              if (child.connected) child.send({
                type: 'codex_app_dispatch_persisted',
                requestId: message.codexAppSettlement!.requestId,
                ok: true,
              } satisfies DaemonToWorker);
            }, 250);
          } else if (message.codexAppSettlement.dispatchId === second.dispatchId) {
            order.push('final-second');
            child.send({
              type: 'codex_app_dispatch_persisted',
              requestId: message.codexAppSettlement.requestId,
              ok: true,
            } satisfies DaemonToWorker);
          }
        }
      },
    );
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'empty-first' },
      resume: true,
      cliSessionId: 'thread-fake',
      codexAppRecoveredDispatches: [first],
    }));

    await waitFor(worker2, logs2, () => messages2.filter(message =>
      message.type === 'turn_terminal'
      && (message.turnId === first.turnId || message.turnId === second.turnId)
      && message.status === 'completed').length === 2, 30_000);

    const finals = messages2.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> =>
        message.type === 'final_output' && !!message.codexAppSettlement,
    );
    expect(finals.map(final => ({ turnId: final.turnId, content: final.content }))).toEqual([
      { turnId: first.turnId, content: '' },
      { turnId: second.turnId, content: 'fake answer 2' },
    ]);
    expect(secondSubmittedBeforeFirstAck).toBe(false);
    expect(order).toEqual(['final-first', 'ack-first', 'submit-second', 'final-second']);
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start'))
      .toHaveLength(2);
  }, CASE_TIMEOUT_MS);

  it('R7-B2: worker durable superseded expansion — each member persists (codexAppSettlement), commits only after ACK, clears awaiting on the real final, and a genuine second cycle runs (no wedge)', async () => {
    // WORKER-SIDE of the round-trip (the daemon-side ledger preview/store/ACK is
    // proven separately in bridge-final-output-retry via setupWorkerHandlers).
    // Here the ACK is a deterministic stand-in so we can assert the WORKER's real
    // behaviour: each member carries a codexAppDispatchId → the worker calls
    // waitForCodexAppDaemonPersistence and commits ONLY after the ACK; the group
    // expands to N final_output (first N−1 superseded); the REAL final clears
    // codexAppCompletionAwaitingFinal (proven by a fresh prompt_ready AND a genuine
    // second start→steer→final cycle afterwards — a stuck awaiting would have
    // fenced the signed idle instead). The `steer` fixture holds each turn open
    // until steered (global steerCount ≥2 completes a held turn on one steer).
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-sup-rt-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = `codex-sup-rt-${process.pid}-${Date.now()}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    let followsSent = false;
    let secondCycleSent = false;
    const worker = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'steer', logs, messages,
      (message, child) => {
        // ACK every durable persistence so the worker can commit each settlement.
        if (message.type === 'final_output' && message.codexAppSettlement && child.connected) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.codexAppSettlement.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'codex_app_dispatch_transition' && child.connected) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // After the runner is ready, queue two steerable follow-ups (each durable).
        if (message.type === 'ready' && !followsSent) {
          followsSent = true;
          child.send({
            type: 'message',
            content: '<user_message>follow one</user_message>',
            codexAppInput: { text: 'follow one', clientUserMessageId: 'om_rt_2' },
            turnId: 'om_rt_2',
            codexAppDispatchId: 'dispatch-rt-2',
            codexAppSteerable: true,
          } as DaemonToWorker);
          child.send({
            type: 'message',
            content: '<user_message>follow two</user_message>',
            codexAppInput: { text: 'follow two', clientUserMessageId: 'om_rt_3' },
            turnId: 'om_rt_3',
            codexAppDispatchId: 'dispatch-rt-3',
            codexAppSteerable: true,
          } as DaemonToWorker);
        }
        // codex R7 delta (BEST proof): once the group's REAL final settled and the
        // runner republished prompt_ready, drive a genuine SECOND cycle — a fresh
        // native turn/start plus one steer to close it (global steerCount is
        // already ≥2, so a single steer completes the fixture's held turn). This
        // proves the runner did not merely emit ready but actually STARTS and
        // SETTLES a new native turn after the group — impossible if awaiting stayed
        // true (the signed idle would have fenced before this prompt_ready).
        if (message.type === 'prompt_ready'
          && !secondCycleSent
          && messages.some(m => m.type === 'final_output' && (m as any).disposition === undefined)
          && child.connected) {
          secondCycleSent = true;
          child.send({
            type: 'message',
            content: '<user_message>cycle two open</user_message>',
            codexAppInput: { text: 'cycle two open', clientUserMessageId: 'om_rt_4' },
            turnId: 'om_rt_4',
            codexAppDispatchId: 'dispatch-rt-4',
            codexAppSteerable: true,
          } as DaemonToWorker);
          child.send({
            type: 'message',
            content: '<user_message>cycle two close</user_message>',
            codexAppInput: { text: 'cycle two close', clientUserMessageId: 'om_rt_5' },
            turnId: 'om_rt_5',
            codexAppDispatchId: 'dispatch-rt-5',
            codexAppSteerable: true,
          } as DaemonToWorker);
        }
      },
    );
    worker.send(replacementInit(sessionId, fakeCodex, '<user_message>root</user_message>', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'steer' },
      turnId: 'om_rt_1',
      codexAppDispatchId: 'dispatch-rt-1',
      codexAppSteerable: true,
      promptCodexAppInput: { text: 'root', clientUserMessageId: 'om_rt_1' },
    }));

    try {
      await waitFor(worker, logs, () => messages.filter(m => m.type === 'final_output').length >= 3, 30_000);
      const finals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output',
      );
      // All three went through the durable settlement path (codexAppSettlement).
      expect(finals.every(f => f.codexAppSettlement !== undefined)).toBe(true);
      for (const n of [2, 3]) {
        const id = { turnId: `om_rt_${n}`, dispatchId: `dispatch-rt-${n}` };
        const receipts = messages.filter(m => (m.type === 'steer_progress' || m.type === 'steer_accepted')
          && m.turnId === id.turnId);
        expect(receipts).toMatchObject([
          { type: 'steer_progress', phase: 'attempt', ...id }, { type: 'steer_accepted', ...id },
        ]);
      }
      expect(finals.slice(0, 3).map(f => ({
        turnId: f.turnId,
        disposition: (f as any).disposition,
        suppress: (f as any).suppressDelivery === true,
      }))).toEqual([
        { turnId: 'om_rt_1', disposition: 'steer_superseded', suppress: true },
        { turnId: 'om_rt_2', disposition: 'steer_superseded', suppress: true },
        { turnId: 'om_rt_3', disposition: undefined, suppress: false },
      ]);
      // The group's ordered steer is deterministically the FIRST three request
      // log entries (root turn/start → steer om_rt_2 → steer om_rt_3), appended
      // before anything else. Assert it as a PREFIX, not an exact-equals: the
      // post-group prompt_ready triggers a second cycle whose turn/start+turn/steer
      // race into this same log, so an exact-equals here could observe 4–5 entries
      // and flake. The COMPLETE method sequence is asserted at the end of the test,
      // once the second cycle has fully settled (deterministic total, no race).
      const groupTurnMethods = readRequests(requestLog)
        .filter(r => r.method === 'turn/start' || r.method === 'turn/steer').map(r => r.method);
      expect(groupTurnMethods.slice(0, 3)).toEqual(['turn/start', 'turn/steer', 'turn/steer']);
      // Each member reached a completed terminal — i.e. the worker ran
      // commitExactHead after each ACK and retired the member's liveness slot.
      // This (3 completed terminals for the 3 durable settlements, in order) is
      // the worker-side proof the group settled cleanly: a wrongly-committed
      // superseded head or an uncleared awaiting-final would strand a member and
      // this count would never reach 3.
      await waitFor(worker, logs, () =>
        messages.filter(m => m.type === 'turn_terminal'
          && (m as any).status === 'completed'
          && ['om_rt_1', 'om_rt_2', 'om_rt_3'].includes((m as any).turnId)).length >= 3, 15_000);
      const terminals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> =>
          m.type === 'turn_terminal' && ['om_rt_1', 'om_rt_2', 'om_rt_3'].includes((m as any).turnId));
      expect(terminals.map(t => ({ turnId: (t as any).turnId, status: (t as any).status }))).toEqual([
        { turnId: 'om_rt_1', status: 'completed' },
        { turnId: 'om_rt_2', status: 'completed' },
        { turnId: 'om_rt_3', status: 'completed' },
      ]);
      // No wedge / mis-commit: no rejected final and no FIFO-empty error.
      expect(logs.join('')).not.toContain('rejected final marker');
      expect(logs.join('')).not.toContain('no_pending_turn');
      // BLOCKING (codex R7 delta): the 3 terminals above fire unconditionally at
      // the post-commit block, so they do NOT prove the LAST final cleared
      // codexAppCompletionAwaitingFinal. The real proof of "awaiting cleared and
      // the runner can start again" is a NEW prompt_ready AFTER the group's real
      // final: only the real final clears awaiting (worker.ts:6895), which lets the
      // runner sequence signed state{busy:false} → markPromptReady. If awaiting
      // stayed true, that signed idle would instead FENCE
      // ("published idle before the required final transaction", worker.ts:6588)
      // and NO further prompt_ready would ever be emitted — the session wedges.
      await waitFor(worker, logs, () => {
        const lastRealFinalIdx = messages.findLastIndex(
          m => m.type === 'final_output' && (m as any).disposition === undefined
            && (m as any).turnId === 'om_rt_3');
        const readyAfter = messages.findIndex(
          (m, i) => i > lastRealFinalIdx && m.type === 'prompt_ready');
        return lastRealFinalIdx >= 0 && readyAfter > lastRealFinalIdx;
      }, 15_000);
      const groupRealFinalIdx = messages.findLastIndex(
        m => m.type === 'final_output' && (m as any).disposition === undefined
          && (m as any).turnId === 'om_rt_3');
      const readyIdxs = messages
        .map((m, i) => (m.type === 'prompt_ready' ? i : -1))
        .filter(i => i >= 0);
      expect(readyIdxs.some(i => i > groupRealFinalIdx)).toBe(true);
      // BEST proof (codex R7 delta): the post-group prompt_ready actually lets a
      // genuine SECOND cycle run — a fresh native turn/start (om_rt_4) that is then
      // steered closed (om_rt_5), producing a real final + completed terminal for
      // om_rt_5. This is the "real independent turn afterwards" codex asked for:
      // it can only happen if awaiting was cleared and the FIFO/liveness reset.
      await waitFor(worker, logs, () =>
        messages.some(m => m.type === 'final_output'
          && (m as any).disposition === undefined
          && (m as any).turnId === 'om_rt_5')
        && messages.some(m => m.type === 'turn_terminal'
          && (m as any).status === 'completed'
          && (m as any).turnId === 'om_rt_5'), 20_000);
      // A genuinely NEW native turn/start ran for the second cycle (not just more
      // steers into the first). Assert the COMPLETE, deterministic request-method
      // sequence once the second cycle has fully settled (no race now — the second
      // cycle's final already arrived above): the group is start+steer+steer, then
      // the second cycle opens a fresh start and needs only ONE steer to close it
      // (the fixture's global steerCount is already ≥2, so a held turn completes on
      // the first steer). Total: [start, steer, steer, start, steer].
      await waitFor(worker, logs, () =>
        readRequests(requestLog)
          .filter(r => r.method === 'turn/start' || r.method === 'turn/steer')
          .length >= 5, 15_000);
      const allTurnMethods = readRequests(requestLog)
        .filter(r => r.method === 'turn/start' || r.method === 'turn/steer').map(r => r.method);
      expect(allTurnMethods).toEqual([
        'turn/start', 'turn/steer', 'turn/steer', // the ordered-steer group
        'turn/start', 'turn/steer',               // the genuine second cycle
      ]);
    } finally {
      await stopChild(worker);
    }
  }, CASE_TIMEOUT_MS);
});

it('correlates Codex App side answers to the exact Feishu message while the business turn stays live', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-worker-btw-'));
  tempDirs.add(root);
  const fakeCodex = join(root, 'fake-codex');
  const requestLog = join(root, 'requests.jsonl');
  copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
  chmodSync(fakeCodex, 0o755);
  const sessionId = replacementSessionId('side');
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'side-question', logs, messages,
    (message, child) => {
      const requestId = message.type === 'codex_app_dispatch_transition' ? message.requestId
        : message.type === 'final_output' ? message.codexAppSettlement?.requestId : undefined;
      if (requestId) child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts') });
  try {
    worker.send(replacementInit(sessionId, fakeCodex, 'business task', {
      backendType: 'tmux', env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'side-question' },
      turnId: 'om_business', codexAppDispatchId: 'dispatch-business',
      promptCodexAppInput: { text: 'business task', clientUserMessageId: 'om_business' },
    }));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'turn/start'));
    const input = { type: 'codex_app_btw', question: 'What is the side context?', messageId: 'om_side_command',
      nativeSessionId: 'thread-fake' } satisfies DaemonToWorker;
    worker.send(input);
    worker.send({ ...input, messageId: 'om_parallel_side' } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => messages.some(m => m.type === 'final_output' && m.turnId === 'om_business')
      && messages.filter(m => m.type === 'codex_app_btw_result').length === 2);

    expect(messages.filter(m => m.type === 'codex_app_btw_result')).toEqual([
      { ...input, type: 'codex_app_btw_result', messageId: 'om_parallel_side', reason: 'busy' },
      { ...input, type: 'codex_app_btw_result', answer: 'Side answer using inherited context' },
    ]);
    expect(messages.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_business', content: 'fake answer 0' }),
    ]);
  } finally {
    await stopChild(worker);
  }
}, CASE_TIMEOUT_MS);

describe('Codex App worker native stop', () => {
  it('settles the exact interrupted dispatch and accepts another turn on the same thread', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-interrupt-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('interrupt');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'operator-interrupt', logs, messages,
      (message, child) => {
        const requestId = message.type === 'codex_app_dispatch_transition' ? message.requestId
          : message.type === 'final_output' ? message.codexAppSettlement?.requestId : undefined;
        if (requestId) child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
      }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts') });
    const target = (turnId: string) => messages.find(
      message => message.type === 'codex_app_interrupt_target' && message.target?.replyTurnId === turnId,
    ) as Extract<WorkerToDaemon, { type: 'codex_app_interrupt_target' }> | undefined;
    const stop = (requestId: string, turnId: string) => {
      const { generation, turnEpoch } = target(turnId)!.target!;
      worker.send({ type: 'codex_app_interrupt', requestId, generation, turnEpoch } satisfies DaemonToWorker);
    };
    worker.send(replacementInit(sessionId, fakeCodex, 'first task', {
      backendType: 'tmux',
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'operator-interrupt' },
      turnId: 'om_first', codexAppDispatchId: 'dispatch-first',
      promptCodexAppInput: { text: 'first task', clientUserMessageId: 'om_first' },
    }));
    await waitFor(worker, logs, () => !!target('om_first'));
    stop('first', 'om_first');
    // The interrupt reply and the terminal event arrive independently over IPC.
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'turn_terminal' && message.turnId === 'om_first' && message.status === 'cancelled',
    ) && messages.some(
      message => message.type === 'codex_app_interrupt_result' && message.requestId === 'first',
    ));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'codex_app_interrupt_result', requestId: 'first', status: 'delivered',
    }));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'final_output', turnId: 'om_first', content: '', codexAppCancelled: true, suppressDelivery: true,
      codexAppSettlement: expect.objectContaining({ dispatchId: 'dispatch-first' }),
    }));
    worker.send({
      type: 'message', content: 'next task', turnId: 'om_next', codexAppDispatchId: 'dispatch-next',
      codexAppInput: { text: 'next task', clientUserMessageId: 'om_next' },
    } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => !!target('om_next'));
    stop('old-card', 'om_first');
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'codex_app_interrupt_result' && message.requestId === 'old-card',
    ));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'codex_app_interrupt_result', requestId: 'old-card', status: 'stale_turn',
    }));
    stop('next', 'om_next');
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'turn_terminal' && message.turnId === 'om_next' && message.status === 'cancelled',
    ));
    expect(readRequests(requestLog).filter(request => request.method === 'turn/interrupt').map(request => request.params)).toEqual([
      { threadId: 'thread-fake', turnId: 'turn-fake-1' },
      { threadId: 'thread-fake', turnId: 'turn-fake-2' },
    ]);
    expect(worker.exitCode).toBeNull();
  }, CASE_TIMEOUT_MS);
});

describe('Codex App worker live effort', () => {
  it.each([
    ['effort-complete', 'applied', undefined],
    ['effort-feature-disabled-complete', 'future_only', 'step_model_switching_disabled'],
  ] as const)('%s delivers the control frame through tmux and preserves the business final', async (behavior, status, reason) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-effort-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('effort');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, behavior, logs, messages,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({ type: 'codex_app_dispatch_persisted', requestId: message.requestId, ok: true } satisfies DaemonToWorker);
        }
      });
    worker.send(replacementInit(sessionId, fakeCodex, 'business task', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: behavior },
      turnId: 'om_effort_business',
      codexAppDispatchId: 'dispatch-effort-business',
      promptCodexAppInput: { text: 'business task', clientUserMessageId: 'om_effort_business' },
    }));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'turn/start'));
    worker.send({ type: 'codex_app_effort', requestId: 'request-effort-worker', effort: 'high' } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => messages.some(m => m.type === 'codex_app_effort_result'));
    expect(messages).toContainEqual(expect.objectContaining({ type: 'codex_app_effort_result', requestId: 'request-effort-worker', status }));
    expect(messages.find(m => m.type === 'codex_app_effort_result')).toMatchObject(reason ? { reason } : { status });
    await waitFor(worker, logs, () => messages.some(m => m.type === 'final_output'));
    expect(messages.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_effort_business', content: expect.stringContaining('fake answer 1'),
        codexAppSettlement: expect.objectContaining({ dispatchId: 'dispatch-effort-business' }) }),
    ]);
    const requests = readRequests(requestLog);
    expect(requests.filter(r => r.method === 'turn/start')).toHaveLength(1);
    expect(requests.some(r => r.method === 'turn/steer' || r.method === 'turn/interrupt')).toBe(false);
    expect(requests.filter(r => r.method === 'turn/settings/update').map(r => r.params)).toEqual([
      { threadId: 'thread-fake', turnId: 'turn-fake-1', effort: 'high' },
    ]);
  }, CASE_TIMEOUT_MS);
});

describe('Codex App resume reasoning gate', () => {
  function prepareUnavailableCatalog(root: string) {
    const fixture = join(root, 'fake-codex-fixture.mjs');
    const fakeCodex = join(root, 'fake-codex.mjs');
    const requestLog = join(root, 'requests.jsonl');
    const probeLog = join(root, 'debug-models.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fixture);
    writeFileSync(fakeCodex, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ pid: process.pid }) + '\\n');
  process.exit(1);
}
const child = spawn(process.execPath, [${JSON.stringify(fixture)}, ...process.argv.slice(2)], {
  stdio: 'inherit', env: process.env,
});
child.on('error', error => { console.error(error); process.exit(1); });
child.on('exit', code => process.exit(code ?? 1));
`);
    chmodSync(fakeCodex, 0o755);
    return { fakeCodex, requestLog, probeLog };
  }

  function resumeInit(sessionId: string, fakeCodex: string, requestLog: string, behavior: string) {
    return replacementInit(sessionId, fakeCodex, '', {
      backendType: 'tmux',
      model: 'gpt-6.3-sol',
      reasoningEffort: 'max',
      resume: true,
      cliSessionId: 'thread-existing-1',
      turnId: 'om_resume_gate',
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: behavior },
    });
  }

  it('successful thread resume neither probes nor claims a default-effort launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-resume-gate-'));
    tempDirs.add(root);
    const { fakeCodex, requestLog, probeLog } = prepareUnavailableCatalog(root);
    const sessionId = replacementSessionId('resume-gate-success');
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages);
    worker.send(resumeInit(sessionId, fakeCodex, requestLog, 'success'));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'thread/resume')
      && messages.some(message => message.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);

    const resume = readRequests(requestLog).find(r => r.method === 'thread/resume');
    expect(resume.params.config?.model_reasoning_effort).toBeUndefined();
    expect(resume.params.model).toBeUndefined();
    expect(existsSync(probeLog)).toBe(false);
    expect(messages.filter(message => message.type === 'user_notify'
      && message.message.includes('本次启动未使用思考强度'))).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('missing-thread fallback still gates the real fresh thread/start and notifies once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-resume-fallback-gate-'));
    tempDirs.add(root);
    const { fakeCodex, requestLog, probeLog } = prepareUnavailableCatalog(root);
    const sessionId = replacementSessionId('resume-gate-fallback');
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'resume-not-found', logs, messages);
    worker.send(resumeInit(sessionId, fakeCodex, requestLog, 'resume-not-found'));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'thread/start')
      && messages.some(message => message.type === 'user_notify'
        && message.message.includes('本次启动未使用思考强度 max')));

    const requests = readRequests(requestLog);
    expect(requests.filter(r => r.method === 'thread/resume')).toHaveLength(1);
    const start = requests.find(r => r.method === 'thread/start');
    expect(start.params.model).toBe('gpt-6.3-sol');
    expect(start.params.config?.model_reasoning_effort).toBeUndefined();
    expect(readFileSync(probeLog, 'utf8').trim().split('\n')).toHaveLength(1);
    const notices = messages.filter(message => message.type === 'user_notify'
      && message.message.includes('本次启动未使用思考强度'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      turnId: 'om_resume_gate',
      message: expect.stringContaining('已按 CLI 默认强度启动；设置未改动'),
    });
  }, CASE_TIMEOUT_MS);
});
