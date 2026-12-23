import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteRunnerBackend } from '../src/adapters/backend/remote-runner-backend.js';
import {
  REMOTE_RUNNER_HOST_OPTIONAL_CAPABILITIES,
  REMOTE_RUNNER_PROTOCOL,
  REMOTE_RUNNER_PROTOCOL_VERSION,
  normalizeRemoteRunnerBackendState,
  parseRemoteRunnerEventLine,
  remoteRunnerLineageKey,
} from '../src/adapters/backend/remote-runner-protocol.js';
import {
  REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS,
  normalizeRemoteRunnerConfig,
} from '../src/adapters/backend/remote-runner-config.js';
import {
  REMOTE_RUNNER_OUTBOUND_HOST_FILE_DIR,
  copyRemoteRunnerOutboundHostFile,
} from '../src/services/remote-runner-outbound-send.js';
import { runRemoteRunnerSessionTool } from '../src/services/remote-runner-session-tool.js';
import { shouldSuppressRemoteRunnerFailureNotice } from '../src/services/bridge-fallback-gate.js';
import {
  prepareRemoteSessionForShutdown,
} from '../src/core/remote-shutdown-detach.js';
import { DAEMON_SHUTDOWN_MAX_MS } from '../src/core/shutdown-budgets.js';
import type { DaemonSession } from '../src/core/types.js';

const dirs: string[] = [];
const backends: RemoteRunnerBackend[] = [];

afterEach(() => {
  for (const b of backends.splice(0)) b.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeProvider(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\nimport readline from 'node:readline';\nconst protocol = '${REMOTE_RUNNER_PROTOCOL}';\nconst version = ${REMOTE_RUNNER_PROTOCOL_VERSION};\nfunction emit(event) { process.stdout.write(JSON.stringify({ protocol, version, ...event }) + '\\n'); }\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe('remote-runner protocol & backend enhancements', () => {
  it('accepts bounded public snapshots and rejects markup, raw arguments and oversized entries', () => {
    const call = { kind: 'tool_call', id: 'lookup', name: 'Lookup' };
    const parse = (entries: unknown[]) => parseRemoteRunnerEventLine(JSON.stringify({
      protocol: REMOTE_RUNNER_PROTOCOL, version: 1, type: 'turn_cot', turnId: 'turn-1', entries,
    }));
    const entries = [{ kind: 'thinking', id: 'step', text: 'Checking totals' }, call,
      { kind: 'tool_result', id: 'lookup', result: '12 records' }];
    expect(parse(entries)).toMatchObject({ entries });
    for (const invalid of [
      [{ ...call, args: 'private input' }], [{ ...call, subject: '<at id=all>all</at>' }],
      [{ ...call, name: 'a'.repeat(121) }], [{ ...call, subject: 'a'.repeat(301) }],
      [{ kind: 'tool_result', id: 'lookup', result: 'a'.repeat(2001) }],
      [call, call], [{ kind: 'tool_result', id: call.id }, call],
      [call, { kind: 'tool_result', id: call.id }, { kind: 'tool_result', id: call.id }],
      [{ ...call, subject: 'Authorization: Bearer example' }],
      [{ kind: 'thinking', id: 'step', text: 'password=example' }],
      [call, { kind: 'tool_result', id: call.id, result: '--api-key example' }],
      Array.from({ length: 129 }, (_, i) => ({ ...call, id: String(i) })), Array(12).fill({ kind: 'thinking', id: 'step', text: '文'.repeat(2000) }),
    ]) expect(parse(invalid)).toBeUndefined();
  });

  it('validates extended config bounds and capability dependencies', () => {
    expect(normalizeRemoteRunnerConfig({ operationTimeoutMs: REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS }).operationTimeoutMs)
      .toBe(REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS);
    expect(() => normalizeRemoteRunnerConfig({ operationTimeoutMs: REMOTE_RUNNER_MAX_OPERATION_TIMEOUT_MS + 1 })).toThrow();
    expect(() => normalizeRemoteRunnerConfig({
      requiredCapabilities: ['outbound_message_schedule_self_cleanup'],
    })).toThrow(/outbound_message_final/);
  });

  it('parses turn_todos, turn_notice, turn_activity, startup_progress, terminal_history, pendingFinals, orphanReconciliation, and webTerminal', () => {
    const base = { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION };
    const todos = {
      total: 2,
      done: 1,
      remaining: 1,
      hasInProgress: true,
      items: [
        { status: 'completed', text: 'Inspect logs' },
        { status: 'in_progress', text: 'Run fix' },
      ],
    };
    expect(parseRemoteRunnerEventLine(JSON.stringify({
      ...base,
      type: 'turn_todos',
      turnId: 'turn-1',
      todos,
    }))).toMatchObject({ type: 'turn_todos', turnId: 'turn-1', todos });

    expect(parseRemoteRunnerEventLine(JSON.stringify({
      ...base,
      type: 'turn_notice',
      turnId: 'turn-1',
      notice: 'model_slow',
    }))).toMatchObject({ type: 'turn_notice', notice: 'model_slow' });

    expect(parseRemoteRunnerEventLine(JSON.stringify({
      ...base,
      type: 'turn_activity',
      turnId: 'turn-1',
      kind: 'git',
    }))).toMatchObject({ type: 'turn_activity', kind: 'git' });

    expect(parseRemoteRunnerEventLine(JSON.stringify({
      ...base,
      type: 'startup_progress',
      stage: 'sandbox_create_retry',
      turnId: 'turn-1',
    }))).toMatchObject({ type: 'startup_progress', stage: 'sandbox_create_retry', turnId: 'turn-1' });

    const gzipBase64 = gzipSync(Buffer.from('hello terminal\n', 'utf8')).toString('base64');
    expect(parseRemoteRunnerEventLine(JSON.stringify({
      ...base,
      type: 'terminal_history',
      generation: 2,
      cols: 120,
      rows: 40,
      capturedAtMs: 1_700_000_000_000,
      gzipBase64,
    }))).toMatchObject({ type: 'terminal_history', generation: 2, cols: 120, rows: 40 });

    const state = normalizeRemoteRunnerBackendState({
      version: 1,
      provider: 'demo',
      generation: 2,
      remoteSessionId: 'rs-2',
      webTerminal: {
        kind: 'ttyd',
        writeUrl: 'https://write.terminal.example.com/',
        readUrl: 'https://read.terminal.example.com/',
      },
    });
    expect(state?.webTerminal?.kind).toBe('ttyd');
    expect(remoteRunnerLineageKey(state)).toBe(remoteRunnerLineageKey({
      version: 1,
      provider: 'demo',
      generation: 2,
      remoteSessionId: 'rs-2',
    }));
  });

  it.each([1, 128])('restores the latest of %i snapshots before the queued final', async count => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cot-recovery-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'provider.mjs', `
readline.createInterface({ input: process.stdin }).on('line', line => {
  const cmd = JSON.parse(line);
  const turnId = 'om_resume';
  if (cmd.type === 'hello') {
    emit({ type: 'hello', requestId: cmd.requestId, provider: 'recovery',
      capabilities: ['start','resume','turn','cancel','detach','reattach','status','turn_recovery','turn_cot'] });
  } else if (cmd.type === 'resume') {
    emit({ type: 'ready', requestId: cmd.requestId, state: cmd.state,
      recoveredTurn: { turnId, generation: 1, dispatchAttempt: 3, startedAtMs: 1000 } });
    const entries = [];
    for (let i = 0; i < ${count}; i++) {
      entries.push({ kind: 'tool_call', id: String(i), name: 'Lookup' });
      emit({ type: 'turn_cot', turnId, dispatchAttempt: 3, entries });
    }
    emit({ type: 'final', turnId, content: 'done' });
    emit({ type: 'access_url', url: 'https://example.com/' });
  }
});
`);
    const backend = new RemoteRunnerBackend({ expectedProvider: 'recovery' }, 'sid', {
      version: 1, provider: 'recovery', generation: 1, remoteSessionId: 'remote',
    });
    backends.push(backend);
    const observed: string[] = [];
    const drained = new Promise<string>(resolve => backend.onAccessUrl(resolve));
    backend.onTurnCot((turnId, entries, attempt) => observed.push([turnId, entries.length, attempt].join('/')));
    const final = new Promise<void>(resolve => backend.onTurnFinal(text => { observed.push(text); resolve(); }));
    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();
    await drained;
    expect(observed).toEqual([]);
    expect(backend.setRecoveredTurnHostContext('om_resume', {})).toBe(true);
    await final;
    expect(observed).toEqual([`om_resume/${count}/3`, 'done']);
  });

  it('ignores missing and stale attempt snapshots before checking the new prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cot-retry-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'provider.mjs', `
readline.createInterface({ input: process.stdin }).on('line', line => {
  const cmd = JSON.parse(line);
  const { requestId, turnId, dispatchAttempt } = cmd;
  if (cmd.type === 'hello') {
    emit({ type: 'hello', requestId, provider: 'retry',
      capabilities: ['start','resume','turn','cancel','detach','reattach','status','turn_cot'] });
  } else if (cmd.type === 'start') {
    emit({ type: 'ready', requestId, state: { version, provider: 'retry', generation: 1, remoteSessionId: 'r' } });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId, status: 'busy' });
    const old = { type: 'turn_cot', turnId, entries: [{ kind: 'tool_call', id: 'old', name: 'Old' }] };
    if (dispatchAttempt === 1) {
      emit({ ...old, dispatchAttempt });
      emit({ type: 'failure', turnId, code: 'retry', message: 'retry', status: 'failed', retryable: true });
    } else {
      emit(old);
      emit({ ...old, dispatchAttempt: 1 });
      emit({ ...old, dispatchAttempt, entries: [{ kind: 'tool_call', id: 'new', name: 'New' }] });
      emit({ type: 'final', turnId, content: 'done' });
    }
  }
});
`);
    const backend = new RemoteRunnerBackend({ expectedProvider: 'retry' }, 'sid');
    backends.push(backend);
    const seen: unknown[] = [];
    backend.onTurnCot((_, entries, attempt) => seen.push([attempt, entries[0].id]));
    const failed = new Promise(resolve => backend.onTurnFailure(resolve));
    const final = new Promise<string>(resolve => backend.onTurnFinal(resolve));
    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();
    const input = { turnId: 'om_retry', content: 'work' };
    await backend.submitTurn({ ...input, dispatchAttempt: 1 });
    await failed;
    await backend.submitTurn({ ...input, dispatchAttempt: 2 });
    await expect(final).resolves.toBe('done');
    expect(seen).toEqual([[1, 'old'], [2, 'new']]);
  });

  it.each([true, false])('negotiates optional capabilities and preserves turn settlement (turn_cot=%s)', async (supportsCot) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-enh-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'provider.mjs', `
const state = { version, provider: 'enh-test', generation: 1, remoteSessionId: 'rs-1' };
let seenOptional = [];
let seenSteerSender = null;
let ackedTurns = [];
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    seenOptional = cmd.optionalCapabilities ?? [];
    emit({
      type: 'hello', requestId: cmd.requestId, provider: 'enh-test',
      capabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
        'turn_steer', 'turn_steer_sender', 'turn_steer_unknown_survivable',
        'terminal_input', 'final_ack', 'startup_progress', 'turn_notice', 'turn_activity', 'turn_todos',
        ...(${supportsCot} && seenOptional.includes('turn_cot') ? ['turn_cot'] : []),
        ...(seenOptional.includes('external_actor_authorization') ? ['external_actor_authorization'] : []),
      ],
    });
    return;
  }
  if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state,
      pendingFinals: [{ turnId: 'prev-turn', content: 'recovered unconfirmed answer' }],
    });
    return;
  }
  if (cmd.type === 'final_ack') {
    ackedTurns.push(cmd.turnId);
    emit({ type: 'status', requestId: cmd.requestId, status: 'ready' });
    return;
  }
  if (cmd.type === 'turn') {
    const snapshot = { type: 'turn_cot', turnId: cmd.turnId };
    const call = { kind: 'tool_call', id: 'lookup', name: 'Lookup' };
    emit({ ...snapshot, entries: [{ ...call, name: 'Before acknowledgement' }] });
    emit({ type: 'startup_progress', stage: 'sandbox_init', turnId: cmd.turnId });
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (cmd.content === 'work') emit({ type: 'external_actor_authorization_requested', turnId: cmd.turnId });
    emit({ type: 'turn_notice', turnId: cmd.turnId, notice: 'model_slow' });
    emit({ type: 'turn_activity', turnId: cmd.turnId, kind: 'test' });
    emit({ ...snapshot, turnId: 'old-turn', entries: [call] });
    emit({ ...snapshot, entries: [{ ...call, args: 'invalid field' }] });
    emit({ ...snapshot, entries: [call] });
    emit({ ...snapshot, entries: [call] });
    emit({ ...snapshot, entries: [{ ...call, name: 'Rewrite' }, call] });
    emit({ ...snapshot, entries: [call, { kind: 'tool_result', id: call.id }] });
    emit({
      type: 'turn_todos',
      turnId: cmd.turnId,
      todos: { total: 1, done: 0, remaining: 1, hasInProgress: true, items: [{ status: 'in_progress', text: 'Working' }] },
    });
    if (cmd.content === 'final-then-fail') {
      emit({
        type: 'outbound_message',
        operationId: 'op-final',
        turnId: cmd.turnId,
        generation: 1,
        content: 'Final conclusion',
        responseKind: 'final',
        mention: 'none',
      });
    }
    return;
  }
  if (cmd.type === 'outbound_message_result') {
    emit({
      type: 'failure',
      turnId: cmd.turnId,
      code: 'post_final_teardown_error',
      message: 'Sandbox closed after final answer',
      status: 'failed',
      retryable: false,
    });
    return;
  }
  if (cmd.type === 'turn_steer') {
    if (cmd.steerSenderOpenId) seenSteerSender = cmd.steerSenderOpenId;
    if (cmd.content === 'ambiguous-survivable') {
      emit({
        type: 'failure',
        requestId: cmd.requestId,
        turnId: cmd.turnId,
        code: 'steer_unconfirmed',
        message: 'Could not prove steer landed',
        status: 'ambiguous',
        retryable: true,
      });
      return;
    }
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    return;
  }
  if (cmd.type === 'terminal_input') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    emit({ type: 'final', turnId: 'turn-steer-host', content: JSON.stringify({ seenOptional, seenSteerSender, ackedTurns }) });
  }
});
`);

    const backend = new RemoteRunnerBackend({
      expectedProvider: 'enh-test',
      requiredCapabilities: [
        'start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status',
        'outbound_message', 'outbound_message_final',
      ],
    }, 'sess-enh');
    backends.push(backend);

    const pendingFinals: Array<{ turnId: string; content: string }> = [];
    const stages: string[] = [];
    const notices: string[] = [];
    const activities: string[] = [];
    const processSnapshots = vi.fn();
    backend.onTurnCot(processSnapshots);
    const todoCounts: number[] = [];
    const authorizationTurns: string[] = [];
    backend.onPendingFinal(f => pendingFinals.push(f));
    backend.onStartupProgress(s => stages.push(s));
    backend.onTurnNotice(n => notices.push(n));
    backend.onTurnActivity(a => activities.push(a));
    backend.onTurnTodos(t => todoCounts.push(t.total));
    backend.onExternalAuthorizationRequested(turnId => authorizationTurns.push(turnId));
    backend.onOutboundMessage(async () => ({ outcome: 'delivered', messageId: 'om_final_ok' }));

    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();

    expect(backend.activeTurnControls()).toEqual({ steer: true, interrupt: true });
    expect(backend.reportsStartupProgress()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(pendingFinals).toEqual([{ turnId: 'prev-turn', content: 'recovered unconfirmed answer' }]);
    expect(await backend.acknowledgeFinal('prev-turn')).toBe(true);

    // Submit turn, steer into it (including survivable ambiguous steer), then interrupt it.
    const finalPromise = new Promise<string>(resolve => backend.onTurnFinal(text => resolve(text)));
    const submitted = await backend.submitTurn({ turnId: 'turn-steer-host', content: 'work' });
    expect(submitted.submitted).toBe(true);
    expect(stages).toEqual(['sandbox_init']);

    const steerOk = await backend.submitTurn({
      turnId: 'steer-1',
      content: 'add detail',
      activeTurnSteer: true,
      steerSenderOpenId: 'ou_steerer',
    });
    expect(steerOk.submitted).toBe(true);

    const survivable = await backend.submitTurn({
      turnId: 'steer-2',
      content: 'ambiguous-survivable',
      activeTurnSteer: true,
    });
    expect(survivable).toMatchObject({ submitted: false, submissionDisposition: 'untouched' });

    const interrupted = await backend.interruptActiveTurn(Date.now() + 2_000, { expectedTurnId: 'turn-steer-host' });
    expect(interrupted).toEqual({ outcome: 'sent', turnId: 'turn-steer-host' });

    const summary = JSON.parse(await finalPromise);
    expect(summary.seenSteerSender).toBe('ou_steerer');
    expect(summary.ackedTurns).toEqual(['prev-turn']);
    for (const cap of REMOTE_RUNNER_HOST_OPTIONAL_CAPABILITIES) {
      expect(summary.seenOptional).toContain(cap);
    }
    expect(notices).toEqual(['model_slow']);
    expect(activities).toEqual(['test']);
    const call = { kind: 'tool_call', id: 'lookup', name: 'Lookup' };
    expect(processSnapshots.mock.calls).toEqual(supportsCot ? [
      ['turn-steer-host', [call], undefined], ['turn-steer-host', [call, { kind: 'tool_result', id: 'lookup' }], undefined],
    ] : []);
    expect(todoCounts).toEqual([1]);
    expect(authorizationTurns).toEqual(['turn-steer-host']);

    // Post-final failure keeps factual failure status while flagging finalOutboundDelivered.
    const failurePromise = new Promise<any>(resolve => backend.onTurnFailure(resolve));
    await backend.submitTurn({ turnId: 'turn-final-fail', content: 'final-then-fail' });
    const failure = await failurePromise;
    expect(failure).toMatchObject({
      turnId: 'turn-final-fail',
      status: 'failed',
      finalOutboundDelivered: true,
      finalOutboundMessageId: 'om_final_ok',
    });
    expect(shouldSuppressRemoteRunnerFailureNotice(failure)).toBe(true);
    expect(shouldSuppressRemoteRunnerFailureNotice({
      ...failure,
      code: 'outbound_delivery_unknown',
    })).toBe(false);
  });

  it('verifies outbound host-file SHA-256 copy and session-tool host_file attachment transfer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-host-files-'));
    dirs.push(dir);
    const outRoot = join(dir, REMOTE_RUNNER_OUTBOUND_HOST_FILE_DIR);
    mkdirSync(join(outRoot, 'nested'), { recursive: true });
    const bytes = Buffer.from('report payload', 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(outRoot, 'nested', 'report.txt'), bytes);

    const copiedPath = join(dir, 'copied.txt');
    copyRemoteRunnerOutboundHostFile(outRoot, {
      path: 'nested/report.txt',
      sizeBytes: bytes.length,
      sha256,
    }, copiedPath);

    expect(() => copyRemoteRunnerOutboundHostFile(outRoot, {
      path: '../escape.txt',
      sizeBytes: bytes.length,
      sha256,
    }, join(dir, 'bad.txt'))).toThrow(/outbound_host_file_rejected/);

    // Session tool host_file mode returns path/size/sha256 instead of base64.
    const attachDir = join(dir, 'attachments', 'cli_app', 'om_msg');
    mkdirSync(attachDir, { recursive: true });
    const samplePath = join(attachDir, 'chart.png');
    writeFileSync(samplePath, bytes);
    const fixture = join(dir, 'tool-fixture.mjs');
    writeFileSync(fixture, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  attachments: [{ type: 'image', name: 'chart.png', path: ${JSON.stringify(samplePath)}, mimeType: 'image/png' }],
}) + '\\n');
`);
    chmodSync(fixture, 0o755);
    const res = await runRemoteRunnerSessionTool({ tool: 'quoted', messageId: 'om_msg' }, {
      sessionId: 'sess-1',
      turnId: 'turn-1',
      chatId: 'oc_chat',
      cliPath: fixture,
      attachmentTransfer: 'host_file',
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: dir },
    });
    expect(res).toMatchObject({
      outcome: 'completed',
      attachments: [{
        placeholder: 'botmux-session-tool://attachment/0',
        name: 'chart.png',
        hostFile: { path: 'cli_app/om_msg/chart.png', sizeBytes: bytes.length, sha256 },
      }],
    });
  });

  it('reports orphan_reconciliation_verdict on orphan-reconcile resume without altering lineage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-orphan-verdict-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'orphan-provider.mjs', `
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello', requestId: cmd.requestId, provider: 'orphan-demo',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'orphan_reconciliation', 'orphan_reconciliation_verdict'],
    });
  } else if (cmd.type === 'resume') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state: cmd.state,
      orphanReconciliation: { verdict: 'not_orphan', reason: 'remote_resumable' },
    });
  }
});
`);
    const initialState = { version: 1 as const, provider: 'orphan-demo', generation: 2, remoteSessionId: 'rs-2' };
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'orphan-demo',
      requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'orphan_reconciliation'],
    }, 'sess-orphan', initialState);
    backends.push(backend);
    const verdict = vi.fn();
    backend.onOrphanReconciliationVerdict(verdict);
    backend.spawn(bin, [], {
      cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string>,
      remoteResumeMode: 'orphan-reconcile',
    });
    await backend.waitUntilReady();
    expect(verdict).toHaveBeenCalledWith({ verdict: 'not_orphan', reason: 'remote_resumable' });
  });

  it('keeps the provider alive and marks steer untouched when turn_steer failure races turn completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-steer-race-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'steer-race.mjs', `
const state = { version, provider: 'steer-race', generation: 1, remoteSessionId: 'rs-1' };
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello', requestId: cmd.requestId, provider: 'steer-race',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'turn_steer'],
    });
  } else if (cmd.type === 'start') {
    emit({ type: 'ready', requestId: cmd.requestId, state });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
  } else if (cmd.type === 'turn_steer') {
    // Active turn finishes first, then the steer receives a non-ambiguous failure.
    emit({ type: 'final', turnId: cmd.turnId, content: 'finished' });
    emit({
      type: 'failure',
      requestId: cmd.requestId,
      turnId: cmd.turnId,
      code: 'no_active_turn',
      message: 'Turn already completed',
      status: 'failed',
      retryable: false,
    });
  }
});
`);
    const backend = new RemoteRunnerBackend({ expectedProvider: 'steer-race' }, 'sess-steer-race');
    backends.push(backend);
    let exited = false;
    backend.onExit(() => { exited = true; });
    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();

    const finalDone = new Promise<string>(resolve => backend.onTurnFinal(text => resolve(text)));
    expect((await backend.submitTurn({ turnId: 'om_1', content: 'start' })).submitted).toBe(true);
    const steerResult = await backend.submitTurn({ turnId: 'om_2', content: 'late steer', activeTurnSteer: true });
    expect(await finalDone).toBe('finished');
    expect(steerResult).toMatchObject({ submitted: false, submissionDisposition: 'untouched' });
    expect(exited).toBe(false);
    expect(backend.getChildPid()).not.toBeNull();
  });

  it('delivers ready.pendingFinals only after ready validation sets ready=true so sync final_ack succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-pending-ack-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'pending-ack.mjs', `
const state = { version, provider: 'pending-ack', generation: 1, remoteSessionId: 'rs-1' };
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    emit({
      type: 'hello', requestId: cmd.requestId, provider: 'pending-ack',
      capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'final_ack'],
    });
  } else if (cmd.type === 'start') {
    emit({
      type: 'ready',
      requestId: cmd.requestId,
      state,
      pendingFinals: [{ turnId: 'old-turn', content: '' }],
    });
  } else if (cmd.type === 'final_ack') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'ready' });
  }
});
`);
    const backend = new RemoteRunnerBackend({ expectedProvider: 'pending-ack' }, 'sess-pending-ack');
    backends.push(backend);
    const ackPromise = new Promise<boolean>(resolve => {
      backend.onPendingFinal(final => {
        void backend.acknowledgeFinal(final.turnId).then(resolve);
      });
    });
    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();
    expect(await ackPromise).toBe(true);
  });

  it.each([
    { receiptDelayMs: 50, stopBudgetMs: 2_000, expectedStop: 'sent', operationTimeoutMs: 500, expectedBSubmitted: true },
    { receiptDelayMs: 150, stopBudgetMs: 50, expectedStop: 'unknown', operationTimeoutMs: 500, expectedBSubmitted: true },
    { receiptDelayMs: 200, stopBudgetMs: 50, expectedStop: 'unknown', operationTimeoutMs: 100, expectedBSubmitted: false },
  ])('fences successor turns until the stop wire settles (%o)', async ({ receiptDelayMs, stopBudgetMs, expectedStop, operationTimeoutMs, expectedBSubmitted }) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rr-stop-successor-'));
    dirs.push(dir);
    const bin = writeProvider(dir, 'stop-successor.mjs', `
const state = { version, provider: 'stop-successor', generation: 1, remoteSessionId: 'rs-1' };
let stopRequestId;
let stopAnswered = false;
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'hello') {
    emit({ type: 'hello', requestId: cmd.requestId, provider: 'stop-successor', capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'terminal_input'] });
  } else if (cmd.type === 'start') {
    emit({ type: 'ready', requestId: cmd.requestId, state });
  } else if (cmd.type === 'turn') {
    emit({ type: 'status', requestId: cmd.requestId, status: 'busy' });
    if (cmd.turnId === 'turn-b') {
      if (!stopAnswered) {
        emit({ type: 'failure', turnId: 'turn-b', code: 'cancelled', message: 'Ctrl-C applied to successor B', status: 'cancelled', retryable: false });
      } else {
        emit({ type: 'final', turnId: 'turn-b', content: 'B survived' });
      }
    }
  } else if (cmd.type === 'terminal_input') {
    stopRequestId = cmd.requestId;
    emit({ type: 'final', turnId: 'turn-a', content: 'A finished before the stop receipt' });
    setTimeout(() => {
      stopAnswered = true;
      emit({ type: 'status', requestId: stopRequestId, status: 'ready' });
    }, ${receiptDelayMs});
  }
});
`);
    const backend = new RemoteRunnerBackend({
      expectedProvider: 'stop-successor', operationTimeoutMs,
    }, 'sess-stop-successor');
    backends.push(backend);
    backend.spawn(bin, [], { cwd: dir, cols: 80, rows: 24, env: process.env as Record<string, string> });
    await backend.waitUntilReady();
    const finalA = new Promise<void>(resolve => backend.onTurnFinal(() => resolve()));
    const failureB = new Promise<any>(resolve => backend.onTurnFailure(resolve));
    expect((await backend.submitTurn({ turnId: 'turn-a', content: 'A' })).submitted).toBe(true);
    const stopping = backend.interruptActiveTurn(Date.now() + stopBudgetMs, { expectedTurnId: 'turn-a' });
    await finalA;
    const submittingB = backend.submitTurn({ turnId: 'turn-b', content: 'B' });
    const stopResult = await stopping;
    expect(stopResult).toEqual({ outcome: expectedStop, turnId: 'turn-a' });
    expect((await submittingB).submitted).toBe(expectedBSubmitted);
    const failure = await Promise.race([
      failureB,
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 30)),
    ]);
    expect(failure).toBeUndefined();
  });

  it('fits default unconfigured remote-runner graceful shutdown inside the 48s DAEMON_SHUTDOWN_MAX_MS budget', async () => {
    const now = 1_700_000_000_000;
    const ds = {
      session: {
        sessionId: 'sess-shutdown-default',
        larkAppId: 'cli_app',
        backendType: 'remote-runner',
        status: 'active',
        pid: null,
      },
      initConfig: { backendType: 'remote-runner', backendConfig: { operationTimeoutMs: 30_000 } },
      worker: null,
    } as unknown as DaemonSession;
    const prepared = await prepareRemoteSessionForShutdown(ds, {
      deadlineMs: now + DAEMON_SHUTDOWN_MAX_MS,
      now: () => now,
      durableSnapshot: {
        sessionId: 'sess-shutdown-default',
        taskId: null,
        owner: { pid: null, larkAppId: 'cli_app', backendType: 'remote-runner' },
      },
    });
    expect(prepared.ok).toBe(true);
  });
});
