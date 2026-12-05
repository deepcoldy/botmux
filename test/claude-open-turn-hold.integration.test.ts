import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { SOURCE_WORKER_LOAD_TIMEOUT_MS, spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';

type Row = Record<string, unknown>;
type ScheduledRow = { delayMs: number; row?: Row; rows?: Row[]; stdout?: string };

let child: ChildProcess | undefined;
let root: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function waitUntil(check: () => boolean, logs: string[], timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child?.exitCode !== null || child?.signalCode !== null) {
      throw new Error(`Worker exited unexpectedly\n${logs.join('')}`);
    }
    await new Promise(done => setTimeout(done, 40));
  }
  throw new Error(`Timed out waiting for condition\n${logs.join('')}`);
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const zeroUsage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

async function startScriptedWorker(opts: {
  script: ScheduledRow[];
  workerEnv?: Record<string, string>;
  delayedSubmissionSignal?: 'screen' | 'previous-turn-summary';
}) {
  root = mkdtempSync(join(tmpdir(), 'botmux-claude-open-turn-'));
  const workDir = join(root, 'work');
  const dataDir = join(root, 'data');
  const delayedSubmission = opts.delayedSubmissionSignal
    ? { showPrompt: join(root, 'show-prompt'), acceptInput: join(root, 'accept-input') }
    : undefined;
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const cliSessionId = `deadbeef-1234-4678-9abc-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const projectDir = join(root, '.claude', 'projects', realpathSync(workDir).replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  const transcript = join(projectDir, `${cliSessionId}.jsonl`);
  // Seed one historical closed turn so durationMarkerSeen is proven true (real Claude 2.1.x).
  writeFileSync(transcript, [
    { type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: cliSessionId },
    { type: 'user', uuid: 'u0', parentUuid: null, timestamp: minutesAgo(30), message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a0', parentUuid: 'u0', timestamp: minutesAgo(30), message: { id: 'm0', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 5 }, content: [{ type: 'text', text: 'hello' }] } },
    { type: 'system', subtype: 'turn_duration', uuid: 'd0', parentUuid: 'a0', timestamp: minutesAgo(30), durationMs: 1_000 },
  ].map(row => `${JSON.stringify(row)}\n`).join(''));

  const fakeClaude = join(root, 'fake-claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import('node:fs').then(fs => {
const T = ${JSON.stringify(transcript)};
const SCRIPT = ${JSON.stringify(opts.script)};
const DELAYED_SUBMISSION = ${JSON.stringify(delayedSubmission)};
const REPORT_PREVIOUS_SUMMARY = ${opts.delayedSubmissionSignal === 'previous-turn-summary'};
const report = (state, summary) => {
  const msg = summary ? ':msg=' + Buffer.from(summary).toString('base64') : '';
  process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code' + msg + '\\x07');
};
const put = row => fs.appendFileSync(T, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\\n');
const showPrompt = () => process.stdout.write('\\r\\n❯ \\r\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\r\\n');
const afterGate = (gate, action) => {
  const timer = setInterval(() => {
    if (!fs.existsSync(gate)) return;
    clearInterval(timer);
    action();
  }, 25);
};
if (DELAYED_SUBMISSION) process.stdin.setRawMode(true);
// Render composer without "esc to interrupt" (matches custom statusLine suppression).
process.stdout.write('❯ \\r\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\r\\n');
if (REPORT_PREVIOUS_SUMMARY) report('done');
let typed = '';
process.stdin.on('data', chunk => {
  typed += chunk.toString();
  if (!/[\\r\\n]$/.test(typed)) return;
  if (typed.includes('\\x1b[200~') && !typed.includes('\\x1b[201~')) return;
  const prompt = typed.replace(/\\x1b\\[20[01]~/g, '').trim();
  typed = '';
  const acceptInput = () => {
    if (REPORT_PREVIOUS_SUMMARY) report('working');
    put({ type: 'user', uuid: 'u1', parentUuid: 'd0', message: { role: 'user', content: prompt } });
    for (const step of SCRIPT) {
      setTimeout(() => {
        if (step.row) put(step.row);
        if (step.rows) for (const row of step.rows) put(row);
        if (step.stdout) process.stdout.write(step.stdout);
        if (REPORT_PREVIOUS_SUMMARY && step.row?.subtype === 'turn_duration') report('done');
      }, step.delayMs);
    }
  };
  if (DELAYED_SUBMISSION) {
    if (!prompt) return; // Retries send bare Enter while the original input is pending.
    afterGate(DELAYED_SUBMISSION.showPrompt, () => {
      // Claude can update the previous root done frame with its completed summary.
      if (REPORT_PREVIOUS_SUMMARY) {
        report('done', 'Finished the previous review');
        // The worker handles frames in order. Reaching this probe proves it
        // consumed the preceding summary while acceptInput was still gated.
        process.stdout.write('\\x1b]7501;?\\x07');
      } else showPrompt();
    });
    afterGate(DELAYED_SUBMISSION.acceptInput, acceptInput);
  } else {
    acceptInput();
    // Redraw the idle-looking composer immediately so screen quiescence fires at +2s.
    showPrompt();
  }
});
});
`);
  chmodSync(fakeClaude, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const sid = `sid-open-turn-${randomUUID()}`;
  const booted = spawnLoadedSourceWorker({
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: sid,
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'test-only',
      ...opts.workerEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child = booted.child;
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  await booted.loaded;

  child.send({
    type: 'init',
    sessionId: sid,
    chatId: 'oc_test',
    rootMessageId: 'om_root',
    workingDir: workDir,
    cliId: 'claude-code',
    cliPathOverride: fakeClaude,
    cliSessionId,
    backendType: 'pty',
    prompt: '',
    resume: true,
    larkAppId: 'app_test',
    larkAppSecret: 'test-only',
    locale: 'zh',
  } satisfies DaemonToWorker);

  await waitUntil(() => messages.some(m => m.type === 'prompt_ready'), logs);
  return { sid, dataDir, transcript, messages, logs, delayedSubmission };
}

describe('Claude Code open-turn hold, authority retention, and Scenario 3 recovery (#3702)', () => {
  it('retains the request origin and final reply across a peer queued-command report', async () => {
    const finalAnswer = 'Final answer after the internal report.';
    const w = await startScriptedWorker({
      script: [
        { delayMs: 100, row: { type: 'api-request', id: 'req_peer', querySource: 'repl_main_thread' } },
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'peer_tool', parentUuid: 'u1',
            message: {
              role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: zeroUsage,
              content: [{ type: 'tool_use', id: 'peer_read', name: 'Read', input: {} }],
            },
          },
        },
        {
          delayMs: 400,
          row: {
            type: 'user', uuid: 'peer_result', parentUuid: 'peer_tool',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'peer_read', content: 'Read complete' }] },
          },
        },
        {
          delayMs: 600,
          row: {
            type: 'attachment', uuid: 'peer_report', parentUuid: 'peer_result',
            attachment: {
              type: 'queued_command', commandMode: 'prompt', isMeta: true,
              origin: { kind: 'peer', from: 'worker', senderTaskId: 'agent-1' },
              prompt: '<agent-message from="worker">Partial result</agent-message>',
            },
          },
        },
        {
          delayMs: 6_000,
          row: {
            type: 'assistant', uuid: 'peer_final', parentUuid: 'peer_report',
            message: {
              role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: zeroUsage,
              content: [{ type: 'text', text: finalAnswer }],
            },
          },
        },
        { delayMs: 6_200, row: { type: 'system', subtype: 'turn_duration', uuid: 'peer_duration', parentUuid: 'peer_final', durationMs: 6_200 } },
      ],
    });
    const turnId = 'om_peer_request';
    const trustedCaller = { requestUserOpenId: 'ou_tester', requestLarkAppId: 'app_test', senderType: 'user' } as const;
    const from = w.messages.length;
    child!.send({
      type: 'message', turnId, content: 'Inspect peer progress',
      trustedCaller,
    } satisfies DaemonToWorker);

    await new Promise(done => setTimeout(done, 4_000));
    const mid = w.messages.slice(from);
    expect(mid.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toEqual([]);
    expect(mid.filter(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId)).toEqual([]);
    await waitUntil(() => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === turnId)
      && w.messages.slice(from).some(m => m.type === 'prompt_ready'), w.logs);
    const events = w.messages.slice(from);
    const origin = events.find((m): m is Extract<WorkerToDaemon, { type: 'managed_turn_origin' }> =>
      m.type === 'managed_turn_origin' && m.turnId === turnId);
    const capability = origin?.capability;
    expect(origin).toMatchObject({ trustedCaller, capability: expect.any(String) });
    const finalIndex = events.findIndex(m => m.type === 'final_output' && m.turnId === turnId && m.content === finalAnswer);
    const terminalIndex = events.findIndex(m => m.type === 'turn_terminal' && m.turnId === turnId && m.status === 'completed');
    const revokeIndex = events.findIndex(m => m.type === 'managed_turn_origin_revoked'
      && m.turnId === turnId && m.capability === capability);
    expect(finalIndex).toBeGreaterThan(-1);
    expect(terminalIndex).toBeGreaterThan(finalIndex);
    expect(revokeIndex).toBeGreaterThan(terminalIndex);
    expect(events.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toHaveLength(1);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it.each(['screen', 'previous-turn-summary'] as const)('retains the managed origin on pre-submit %s', async signal => {
    const finalAnswer = 'Late submission final answer.';
    const w = await startScriptedWorker({
      delayedSubmissionSignal: signal,
      script: [
        { delayMs: 100, row: { type: 'api-request', id: 'req_slow_submit', querySource: 'repl_main_thread' } },
        {
          delayMs: 300,
          row: {
            type: 'assistant', uuid: 'a_slow_submit', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: zeroUsage, content: [{ type: 'text', text: finalAnswer }] },
          },
        },
        { delayMs: 500, row: { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a_slow_submit', durationMs: 500 } },
      ],
    });
    const turnId = 'om_slow_pty_submit';
    const trustedCaller = { requestUserOpenId: 'ou_tester', requestLarkAppId: 'app_test', senderType: 'user' } as const;
    const from = w.messages.length;
    const logFrom = w.logs.length;
    child!.send({
      type: 'message', turnId, trustedCaller,
      content: 'Check delayed PTY submission ' + 'z'.repeat(14_000),
    } satisfies DaemonToWorker);

    // Exercise the idle detector after the adapter's write fence has settled,
    // while the fake CLI still withholds both its submit hook and user row.
    await waitUntil(() => w.logs.slice(logFrom).join('').includes('submit not confirmed after retries'), w.logs);
    const signalLogFrom = w.logs.length;
    writeFileSync(w.delayedSubmission!.showPrompt, '');
    if (signal === 'previous-turn-summary') {
      await waitUntil(
        () => w.logs.slice(signalLogFrom).join('').includes('probe received; replying with OSC 7501 handshake'),
        w.logs,
      );
    }
    await waitUntil(() => w.logs.slice(logFrom).join('').includes('Deferring prompt-ready while Claude PTY submission is unconfirmed')
      || w.messages.slice(from).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId), w.logs);
    writeFileSync(w.delayedSubmission!.acceptInput, '');

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === turnId)
        && w.messages.slice(from).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId)
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const events = w.messages.slice(from);
    const origin = events.find((m): m is Extract<WorkerToDaemon, { type: 'managed_turn_origin' }> =>
      m.type === 'managed_turn_origin' && m.turnId === turnId);
    expect(origin).toMatchObject({ trustedCaller, capability: expect.any(String) });
    const final = events.findIndex(m => m.type === 'final_output' && m.turnId === turnId && m.content === finalAnswer);
    const terminal = events.findIndex(m => m.type === 'turn_terminal' && m.turnId === turnId && m.status === 'completed');
    const revoke = events.findIndex(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId);
    expect(final).toBeGreaterThan(-1);
    expect(terminal).toBeGreaterThan(final);
    expect(revoke, 'the exact origin must survive until the terminal is emitted').toBeGreaterThan(terminal);
    expect(events[revoke]).toMatchObject({ capability: origin?.capability });
    expect(events.findIndex(m => m.type === 'prompt_ready')).toBeGreaterThan(terminal);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Scenario 1: holds open IM turn & active turn authority across false screen-idle while waiting for API TTFT', async () => {
    const w = await startScriptedWorker({
      script: [
        { delayMs: 100, row: { type: 'api-request', id: 'req_ttft', querySource: 'repl_main_thread' } },
        // Silence for 6.5s (well past 2s quiescence + 2s ptyIdleSettle), then real final arrives with NO stdout write.
        {
          delayMs: 6_500,
          row: {
            type: 'assistant', uuid: 'a_ttft', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 30 }, content: [{ type: 'text', text: 'TTFT final answer.' }] },
          },
        },
        { delayMs: 6_700, row: { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a_ttft', durationMs: 6_700 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'analyze slow api', turnId: 'om_ttft' } satisfies DaemonToWorker);

    // Wait past the old 4s false-idle truncation point; turn must STILL be open with authority intact!
    await new Promise(done => setTimeout(done, 5_000));
    const mid = w.messages.slice(from);
    expect(mid.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_ttft')).toEqual([]);
    expect(mid.filter(m => m.type === 'managed_turn_origin_revoked')).toEqual([]);
    expect(mid.filter(m => m.type === 'prompt_ready')).toEqual([]);

    // Once real final + turn_duration land, worker emits final_output, completed turn_terminal, and prompt_ready.
    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_ttft')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_ttft', content: 'TTFT final answer.' }),
    ]);
    const terminals = after.filter((m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> =>
      m.type === 'turn_terminal' && m.turnId === 'om_ttft');
    expect(terminals).toHaveLength(1);
    expect(terminals[0].status).toBe('completed');
    expect(terminals[0].outputDisposition).toBeUndefined();
    expect(w.logs.join('')).not.toContain('local-typed');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Scenario 2: holds open IM turn across tool-use gap and mid-turn attachment reminder, delivering only final reply', async () => {
    const w = await startScriptedWorker({
      script: [
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_nar', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: null, usage: { ...zeroUsage, output_tokens: 10 }, content: [{ type: 'text', text: 'Let me run a check.' }] },
          },
        },
        {
          delayMs: 300,
          row: {
            type: 'assistant', uuid: 'a_tool', parentUuid: 'a_nar',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: { ...zeroUsage, output_tokens: 15 }, content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] },
          },
        },
        // 5.5s silent tool gap (past 2s quiescence + 2s settle)
        {
          delayMs: 5_800,
          row: {
            type: 'user', uuid: 'u_tr', parentUuid: 'a_tool',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'file.ts' }] },
          },
        },
        {
          delayMs: 5_900,
          row: {
            type: 'attachment', uuid: 'att_1', parentUuid: 'u_tr',
            attachment: { type: 'inactivity_reminder', text: "The user hasn't heard from you in a while" },
          },
        },
        // Another 5s silent API wait after attachment reminder
        {
          delayMs: 10_900,
          row: {
            type: 'assistant', uuid: 'a_final', parentUuid: 'att_1',
            message: { id: 'm2', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 25 }, content: [{ type: 'text', text: 'Tool loop finished cleanly.' }] },
          },
        },
        { delayMs: 11_100, row: { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a_final', durationMs: 11_100 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'inspect repo files', turnId: 'om_tool_gap' } satisfies DaemonToWorker);

    await new Promise(done => setTimeout(done, 8_000));
    const mid = w.messages.slice(from);
    expect(mid.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_tool_gap')).toEqual([]);
    expect(mid.filter(m => m.type === 'managed_turn_origin_revoked')).toEqual([]);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_tool_gap')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_tool_gap', content: 'Tool loop finished cleanly.' }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_tool_gap')).toHaveLength(1);
    expect(w.logs.join('')).not.toContain('local-typed');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 60_000);

  it('keeps the same managed origin while a split assistant response runs a tool with a terminal stop reason', async () => {
    const finalAnswer = 'The check finished.';
    const toolMessage = { id: 'm1', role: 'assistant', model: 'proxy-model', stop_reason: 'prohibited_content' };
    const w = await startScriptedWorker({
      script: [
        { delayMs: 50, row: { type: 'api-request', id: 'req_tool', querySource: 'repl_main_thread' } },
        {
          delayMs: 100,
          row: {
            type: 'assistant', uuid: 'a_think', parentUuid: 'u1',
            message: { ...toolMessage, content: [{ type: 'thinking', thinking: 'Run a foreground check.' }] },
          },
        },
        {
          delayMs: 700,
          row: {
            type: 'assistant', uuid: 'a_tool', parentUuid: 'a_think',
            message: { ...toolMessage, content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'pwd' } }] },
          },
        },
        // Leave the foreground tool running past the marker safety window.
        {
          delayMs: 8_000,
          row: {
            type: 'user', uuid: 'u_result', parentUuid: 'a_tool',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
          },
        },
        {
          delayMs: 8_200,
          rows: [
            {
              type: 'assistant', uuid: 'a_final', parentUuid: 'u_result',
              message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: finalAnswer }] },
            },
            { type: 'system', subtype: 'turn_duration', uuid: 'd1', parentUuid: 'a_final', durationMs: 8_200 },
          ],
        },
      ],
    });
    const turnId = 'om_proxy_tool';
    const from = w.messages.length;
    child!.send({
      type: 'message', turnId, content: 'Run a foreground check',
      trustedCaller: { requestUserOpenId: 'ou_tester', requestLarkAppId: 'app_test', senderType: 'user' },
    } satisfies DaemonToWorker);

    await waitUntil(() => w.messages.slice(from).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId), w.logs);
    const events = w.messages.slice(from);
    const origin = events.find((m): m is Extract<WorkerToDaemon, { type: 'managed_turn_origin' }> =>
      m.type === 'managed_turn_origin' && m.turnId === turnId);
    expect(origin?.capability).toEqual(expect.any(String));
    expect(events.filter(m => m.type === 'final_output' || m.type === 'turn_terminal' || m.type === 'managed_turn_origin_revoked'))
      .toEqual([
        expect.objectContaining({ type: 'final_output', turnId, content: finalAnswer }),
        expect.objectContaining({ type: 'turn_terminal', turnId, status: 'completed' }),
        expect.objectContaining({ type: 'managed_turn_origin_revoked', turnId, capability: origin?.capability }),
      ]);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Scenario 3A: late final after bounded unobserved close re-attaches to om_xxx and PATCHes Unified reply card in-place', async () => {
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_INFLIGHT_MS: '1000' },
      script: [
        { delayMs: 100, row: { type: 'api-request', id: 'req_late', querySource: 'repl_main_thread' } },
        // Bounded watchdog expires around ~5-6s; late tool + final reply arrives at 8.5s.
        {
          delayMs: 8_500,
          row: {
            type: 'assistant', uuid: 'a_late_tool', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: { ...zeroUsage, output_tokens: 10 }, content: [{ type: 'tool_use', id: 'tu_late', name: 'Read', input: {} }] },
          },
        },
        {
          delayMs: 8_600,
          row: {
            type: 'user', uuid: 'tr_late', parentUuid: 'a_late_tool',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_late', content: 'ok' }] },
          },
        },
        {
          delayMs: 8_700,
          row: {
            type: 'assistant', uuid: 'a_late_final', parentUuid: 'tr_late',
            message: { id: 'm2', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Late recovered answer!' }] },
          },
        },
        { delayMs: 8_800, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_late', parentUuid: 'a_late_final', durationMs: 8_800 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'very slow task', turnId: 'om_late_3a' } satisfies DaemonToWorker);

    // First, bounded unobserved fallback closes om_late_3a.
    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_late_3a'),
      w.logs,
    );
    const firstTerm = w.messages.slice(from).find(
      (m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => m.type === 'turn_terminal' && m.turnId === 'om_late_3a',
    )!;
    expect(firstTerm.outputDisposition).toBe('boundary_unobserved');

    // Then late final_output arrives under original om_late_3a — NOT suppressed as local-headless!
    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'final_output' && m.turnId === 'om_late_3a'),
      w.logs,
    );
    await new Promise(done => setTimeout(done, 1_000));
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_late_3a', content: 'Late recovered answer!' }),
    ]);
    // Still only ONE turn_terminal emitted for om_late_3a.
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_late_3a')).toHaveLength(1);
    expect(w.logs.join('')).not.toContain('local-typed');

    // Verify real TurnReplyCardStore PATCHes the existing card in-place (replaces empty-reply placeholder).
    const cardStore = new TurnReplyCardStore(w.dataDir);
    const posted: string[] = [];
    const patched: Array<{ id: string; body: string }> = [];
    const identity = { larkAppId: 'app_test', sessionId: w.sid, turnId: 'om_late_3a' };
    await cardStore.prepare(identity, { mode: 'unified', chatId: 'oc_test', rootId: 'om_root', nativeCot: false });
    const transport = {
      render: (record: Parameters<typeof buildTurnReplyCard>[0]) =>
        buildTurnReplyCard(record, { locale: 'zh', showProcess: true, cliDisplayName: 'Claude Code' }),
      send: async (body: string) => { posted.push(body); return 'om_card_1'; },
      patch: async (id: string, body: string) => { patched.push({ id, body }); },
      beforeEffect: () => {},
      isWithdrawn: () => false,
    };
    await cardStore.update(identity, { kind: 'terminal', phase: 'completed' }, transport);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('本轮没有提供最终答复');
    await cardStore.update(identity, {
      kind: 'final',
      text: 'Late recovered answer!',
      card: JSON.stringify({ schema: '2.0', config: { wide_screen_mode: true }, body: { elements: [{ tag: 'markdown', content: 'Late recovered answer!' }] } }),
      source: 'bridge',
    }, transport);
    expect(posted).toHaveLength(1);
    expect(patched).toHaveLength(1);
    expect(patched[0].id).toBe('om_card_1');
    expect(patched[0].body).toContain('Late recovered answer!');
    expect(patched[0].body).not.toContain('本轮没有提供最终答复');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Scenario 3B: when partial text already emitted at unobserved close, late final uses late-recovery-* anchored to om_xxx', async () => {
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_QUIET_MS: '1000' },
      script: [
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_part', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: null, usage: { ...zeroUsage, output_tokens: 10 }, content: [{ type: 'text', text: 'Interim partial.' }] },
          },
        },
        // Unmarked partial watchdog pops around ~5-6s and emits Interim partial.
        // Late tool + final answer lands at 8.5s.
        {
          delayMs: 8_500,
          row: {
            type: 'assistant', uuid: 'a_t', parentUuid: 'a_part',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: { ...zeroUsage, output_tokens: 12 }, content: [{ type: 'tool_use', id: 'tu_3b', name: 'Read', input: {} }] },
          },
        },
        {
          delayMs: 8_600,
          row: {
            type: 'user', uuid: 'tr_3b', parentUuid: 'a_t',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_3b', content: 'ok' }] },
          },
        },
        {
          delayMs: 8_700,
          row: {
            type: 'assistant', uuid: 'a_3b_final', parentUuid: 'tr_3b',
            message: { id: 'm2', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'True final 3B.' }] },
          },
        },
        { delayMs: 8_800, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_3b', parentUuid: 'a_3b_final', durationMs: 8_800 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'partial then real final', turnId: 'om_late_3b' } satisfies DaemonToWorker);

    await waitUntil(
      () => w.messages.slice(from).filter(m => m.type === 'final_output').length >= 2,
      w.logs,
    );
    await new Promise(done => setTimeout(done, 1_000));
    const after = w.messages.slice(from);
    const finals = after.filter((m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output');
    expect(finals).toEqual([
      expect.objectContaining({ turnId: 'om_late_3b', content: 'Interim partial.' }),
      expect.objectContaining({ turnId: 'late-recovery-a_3b_final', replyTurnId: 'om_late_3b', content: 'True final 3B.' }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal')).toHaveLength(1);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Control: true local terminal turn after unobserved close remains suppressed as local-typed', async () => {
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_QUIET_MS: '1000' },
      script: [
        // Bare user turn pops unobserved around ~5-6s, then human types a true local prompt at 8.5s.
        { delayMs: 8_500, row: { type: 'user', uuid: 'u_local', parentUuid: 'u1', message: { role: 'user', content: 'local shell check' } } },
        {
          delayMs: 8_600,
          row: {
            type: 'assistant', uuid: 'a_local', parentUuid: 'u_local',
            message: { id: 'm_loc', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 15 }, content: [{ type: 'text', text: 'Secret local output.' }] },
          },
        },
        { delayMs: 8_700, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_local', parentUuid: 'a_local', durationMs: 200 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'im unobserved control', turnId: 'om_ctrl' } satisfies DaemonToWorker);

    await waitUntil(
      () => w.logs.join('').includes('Bridge fallback suppressed for turn local-u_'),
      w.logs,
    );
    await new Promise(done => setTimeout(done, 1_000));
    expect(w.messages.slice(from).filter(m => m.type === 'final_output')).toEqual([]);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Control: user interrupt marker immediately settles a held tool-use turn as cancelled without waiting for tool cap', async () => {
    const w = await startScriptedWorker({
      script: [
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_t_int', parentUuid: 'u1',
            message: { id: 'm1', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: { ...zeroUsage, output_tokens: 10 }, content: [{ type: 'tool_use', id: 'tu_int', name: 'Bash', input: {} }] },
          },
        },
        // Held across 5s quiet screen, then user hits Esc -> interrupt marker written.
        {
          delayMs: 5_500,
          row: {
            type: 'user', uuid: 'u_int', parentUuid: 'a_t_int',
            message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
          },
        },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'long command to cancel', turnId: 'om_cancel' } satisfies DaemonToWorker);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_cancel')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const terminals = w.messages.slice(from).filter(
      (m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => m.type === 'turn_terminal' && m.turnId === 'om_cancel',
    );
    expect(terminals).toEqual([expect.objectContaining({
      turnId: 'om_cancel',
      status: 'cancelled',
      errorCode: 'user_interrupted',
    })]);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Durable pre-terminal stall closes exact attempt ambiguous and restores prompt_ready', async () => {
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_QUIET_MS: '1000' },
      script: [],
    });
    const from = w.messages.length;
    child!.send({
      type: 'message', content: 'durable stuck before terminal', turnId: 'om_durable_open', dispatchAttempt: 2,
    } satisfies DaemonToWorker);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_durable_open')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output' && m.turnId === 'om_durable_open')).toEqual([]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_durable_open')).toEqual([
      expect.objectContaining({
        turnId: 'om_durable_open', dispatchAttempt: 2,
        status: 'ambiguous', errorCode: 'claude_open_turn_timeout',
      }),
    ]);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Durable end_turn without turn_duration closes ambiguous instead of emitting a normal final', async () => {
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_QUIET_MS: '1000' },
      script: [
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_durable', parentUuid: 'u1',
            message: { id: 'm_durable', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Durable answer missing duration.' }] },
          },
        },
      ],
    });
    const from = w.messages.length;
    child!.send({
      type: 'message', content: 'durable missing duration', turnId: 'om_durable_duration', dispatchAttempt: 3,
    } satisfies DaemonToWorker);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'om_durable_duration')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output' && m.turnId === 'om_durable_duration')).toEqual([]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_durable_duration')).toEqual([
      expect.objectContaining({
        turnId: 'om_durable_duration', dispatchAttempt: 3,
        status: 'ambiguous', errorCode: 'duration_marker_missing',
      }),
    ]);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Stop hook block (#4034): holds turn past 6s marker safety and forwards only the rewritten final answer', async () => {
    const w = await startScriptedWorker({
      script: [
        { delayMs: 50, row: { type: 'api-request', id: 'req_4034_1', querySource: 'repl_main_thread' } },
        // Draft violates user's Stop hook rule
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_draft_4034', parentUuid: 'u1',
            message: { id: 'm_draft', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Rejected draft violating user rule.' }] },
          },
        },
        // Stop hook blocks with decision: "block" -> Stop hook feedback lands 200ms later
        {
          delayMs: 400,
          row: {
            type: 'user', isMeta: true, uuid: 'fb_4034', parentUuid: 'a_draft_4034',
            message: { role: 'user', content: 'Stop hook feedback:\nPlease rewrite without violating the rule.' },
          },
        },
        // Slow sibling Stop hook finishes past the 6s marker safety window, then new api-request fires
        {
          delayMs: 6_400,
          row: {
            type: 'system', subtype: 'stop_hook_summary', uuid: 's1_4034', parentUuid: 'fb_4034',
            hookErrors: ['Please rewrite without violating the rule.'],
            preventedContinuation: false,
          },
        },
        { delayMs: 6_450, row: { type: 'api-request', id: 'req_4034_2', querySource: 'repl_main_thread' } },
        // Rewritten final answer lands well past 6s safety + 2s quiescence
        {
          delayMs: 9_800,
          row: {
            type: 'assistant', uuid: 'a_rewrite_4034', parentUuid: 's1_4034',
            message: { id: 'm_rewrite', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 25 }, content: [{ type: 'text', text: 'Compliant rewritten final answer.' }] },
          },
        },
        {
          delayMs: 9_900,
          row: {
            type: 'system', subtype: 'stop_hook_summary', uuid: 's2_4034', parentUuid: 'a_rewrite_4034',
            hookErrors: [],
            preventedContinuation: false,
          },
        },
        { delayMs: 10_000, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_4034', parentUuid: 's2_4034', durationMs: 10_000 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'write compliant summary', turnId: 'trg_4034_e2e' } satisfies DaemonToWorker);

    // At ~7.5s (past 6s marker safety + 2s screen quiescence), turn must still be held open!
    await new Promise(done => setTimeout(done, 7_500));
    const mid = w.messages.slice(from);
    expect(mid.filter(m => m.type === 'final_output')).toEqual([]);
    expect(mid.filter(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_e2e')).toEqual([]);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_e2e')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({
        turnId: 'trg_4034_e2e',
        content: 'Compliant rewritten final answer.',
        lastUuid: 'a_rewrite_4034',
      }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_e2e')).toEqual([
      expect.objectContaining({ turnId: 'trg_4034_e2e', status: 'completed' }),
    ]);
    expect(w.logs.join('')).not.toContain('local-typed');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Slow Stop hook (#4034): withholds premature prompt_ready when idle settle finishes before Stop hook feedback lands', async () => {
    const w = await startScriptedWorker({
      script: [
        { delayMs: 50, row: { type: 'api-request', id: 'req_slow_1', querySource: 'repl_main_thread' } },
        // Draft arrives at +200ms -> screen quiescence (2s) + ptyIdleSettle (2s) finish around +4.2s BEFORE fb1 lands at +4.8s
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_slow_draft', parentUuid: 'u1',
            message: { id: 'm_slow_draft', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Slow hook rejected draft.' }] },
          },
        },
        {
          delayMs: 4_800,
          row: {
            type: 'user', isMeta: true, uuid: 'fb_slow', parentUuid: 'a_slow_draft',
            message: { role: 'user', content: 'Stop hook feedback:\nSlow hook rejected this draft.' },
          },
        },
        {
          delayMs: 4_900,
          row: {
            type: 'system', subtype: 'stop_hook_summary', uuid: 's1_slow', parentUuid: 'fb_slow',
            hookErrors: ['Slow hook rejected this draft.'],
            failedHookErrorIndexes: [],
            preventedContinuation: false,
          },
        },
        { delayMs: 4_950, row: { type: 'api-request', id: 'req_slow_2', querySource: 'repl_main_thread' } },
        {
          delayMs: 8_200,
          row: {
            type: 'assistant', uuid: 'a_slow_final', parentUuid: 's1_slow',
            message: { id: 'm_slow_final', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 25 }, content: [{ type: 'text', text: 'Slow hook rewritten final.' }] },
          },
        },
        { delayMs: 8_300, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_slow', parentUuid: 'a_slow_final', durationMs: 8_300 } },
      ],
    });

    const from = w.messages.length;
    child!.send({ type: 'message', content: 'slow stop hook check', turnId: 'trg_4034_slow' } satisfies DaemonToWorker);

    // At +6.2s (after 2s quiescence + 2s settle AND after fb_slow at 4.8s), neither prompt_ready nor final_output may have fired!
    await new Promise(done => setTimeout(done, 6_200));
    const mid = w.messages.slice(from);
    expect(mid.filter(m => m.type === 'prompt_ready')).toEqual([]);
    expect(mid.filter(m => m.type === 'final_output')).toEqual([]);
    expect(mid.filter(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_slow')).toEqual([]);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_slow')
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({
        turnId: 'trg_4034_slow',
        content: 'Slow hook rewritten final.',
        lastUuid: 'a_slow_final',
      }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === 'trg_4034_slow')).toEqual([
      expect.objectContaining({ turnId: 'trg_4034_slow', status: 'completed' }),
    ]);
    expect(w.logs.join('')).not.toContain('local-typed');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Stop hook reopen x OSC idle: never emits a visible null chunk before the rewritten terminal', async () => {
    const osc = (state: string) => `\x1b]7501;state=${state}:app=claude-code\x1b\\`;
    const w = await startScriptedWorker({
      script: [
        { delayMs: 50, row: { type: 'api-request', id: 'req_osc_1', querySource: 'repl_main_thread' } },
        { delayMs: 100, stdout: osc('working') },
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_osc_draft', parentUuid: 'u1',
            message: { id: 'm_osc_draft', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Rejected OSC draft.' }] },
          },
        },
        {
          // One atomic reader batch: reopen, then a visible streaming block
          // clears transient in-flight proof before the continuation request.
          delayMs: 500,
          rows: [
            { type: 'user', isMeta: true, uuid: 'fb_osc', parentUuid: 'a_osc_draft', message: { role: 'user', content: 'Stop hook feedback:\nRewrite for OSC race.' } },
            { type: 'system', subtype: 'stop_hook_summary', uuid: 's_osc', parentUuid: 'fb_osc', hookErrors: ['Rewrite for OSC race.'], failedHookErrorIndexes: [], preventedContinuation: false },
            {
              type: 'assistant', uuid: 'a_osc_stream', parentUuid: 's_osc',
              message: { id: 'm_osc_rewrite', role: 'assistant', model: 'claude-test', stop_reason: null, usage: { ...zeroUsage, output_tokens: 5 }, content: [{ type: 'text', text: 'Unfinished OSC rewrite chunk.' }] },
            },
          ],
        },
        { delayMs: 550, stdout: osc('done') },
        { delayMs: 5_000, row: { type: 'api-request', id: 'req_osc_2', querySource: 'repl_main_thread' } },
        {
          delayMs: 6_000,
          row: {
            type: 'assistant', uuid: 'a_osc_tool', parentUuid: 'a_osc_stream',
            message: { id: 'm_osc_tool', role: 'assistant', model: 'claude-test', stop_reason: 'tool_use', usage: { ...zeroUsage, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'tu_osc', name: 'Bash', input: { command: 'true' } }] },
          },
        },
        {
          delayMs: 6_100,
          row: {
            type: 'user', uuid: 'tr_osc', parentUuid: 'a_osc_tool',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_osc', content: 'ok' }] },
          },
        },
        { delayMs: 6_200, row: { type: 'api-request', id: 'req_osc_3', querySource: 'repl_main_thread' } },
        {
          delayMs: 8_000,
          row: {
            type: 'assistant', uuid: 'a_osc_final', parentUuid: 'tr_osc',
            message: { id: 'm_osc_final', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Final OSC rewritten answer.' }] },
          },
        },
        { delayMs: 8_100, row: { type: 'system', subtype: 'turn_duration', uuid: 'd_osc', parentUuid: 'a_osc_final', durationMs: 8_100 } },
      ],
    });
    const turnId = 'om_stop_osc_reopened';
    const from = w.messages.length;
    child!.send({ type: 'message', content: 'stop hook osc regression', turnId } satisfies DaemonToWorker);

    // OSC done settles after ~2s. At +4s the old code has already emitted the
    // visible null chunk, completed the original turn, and released ready.
    await new Promise(done => setTimeout(done, 4_000));
    const early = w.messages.slice(from);
    expect(early.filter(m => m.type === 'final_output'
      || (m.type === 'turn_terminal' && m.turnId === turnId)
      || m.type === 'prompt_ready')).toEqual([]);

    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'final_output' && m.turnId === turnId)
        && w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === turnId)
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({
        turnId,
        content: 'Final OSC rewritten answer.',
        lastUuid: 'a_osc_final',
      }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toEqual([
      expect.objectContaining({ turnId, status: 'completed' }),
    ]);
    expect(after.some(m => m.type === 'final_output' && m.turnId?.startsWith('late-recovery-'))).toBe(false);
    expect(w.logs.join('')).not.toContain('local-typed');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);

  it('Stop hook reopen x OSC idle: a stalled rewrite retains the bounded-release exit', async () => {
    const osc = (state: string) => `\x1b]7501;state=${state}:app=claude-code\x1b\\`;
    const w = await startScriptedWorker({
      workerEnv: { BOTMUX_TEST_CLAUDE_OPEN_TURN_QUIET_MS: '1000' },
      script: [
        { delayMs: 50, row: { type: 'api-request', id: 'req_stall_1', querySource: 'repl_main_thread' } },
        { delayMs: 100, stdout: osc('working') },
        {
          delayMs: 200,
          row: {
            type: 'assistant', uuid: 'a_stall_draft', parentUuid: 'u1',
            message: { id: 'm_stall_draft', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { ...zeroUsage, output_tokens: 20 }, content: [{ type: 'text', text: 'Rejected stalled draft.' }] },
          },
        },
        {
          delayMs: 500,
          rows: [
            { type: 'user', isMeta: true, uuid: 'fb_stall', parentUuid: 'a_stall_draft', message: { role: 'user', content: 'Stop hook feedback:\nRewrite before stalling.' } },
            { type: 'system', subtype: 'stop_hook_summary', uuid: 's_stall', parentUuid: 'fb_stall', hookErrors: ['Rewrite before stalling.'], failedHookErrorIndexes: [], preventedContinuation: false },
            {
              type: 'assistant', uuid: 'a_stall_stream', parentUuid: 's_stall',
              message: { id: 'm_stall_rewrite', role: 'assistant', model: 'claude-test', stop_reason: null, usage: { ...zeroUsage, output_tokens: 5 }, content: [{ type: 'text', text: 'Bounded partial rewrite.' }] },
            },
          ],
        },
        { delayMs: 550, stdout: osc('done') },
      ],
    });
    const turnId = 'om_stop_osc_stalled';
    const from = w.messages.length;
    child!.send({ type: 'message', content: 'stop hook osc bounded stall', turnId } satisfies DaemonToWorker);

    // No further transcript/OSC/screen edge arrives. The sticky worker hold must
    // still expire its injected 1s quiet bound; onlyTurn then bypasses the sticky
    // drain gate and settles this exact otherwise-unbounded turn.
    await waitUntil(
      () => w.messages.slice(from).some(m => m.type === 'turn_terminal' && m.turnId === turnId)
        && w.messages.slice(from).some(m => m.type === 'prompt_ready'),
      w.logs,
      12_000,
    );
    const after = w.messages.slice(from);
    expect(after.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId, content: 'Bounded partial rewrite.', lastUuid: 'a_stall_stream' }),
    ]);
    expect(after.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toEqual([
      expect.objectContaining({ turnId, status: 'completed' }),
    ]);
    expect(w.logs.join('')).toContain('Claude open-turn bounded fallback releasing turn');
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);
});
