import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { parseAskBody } from '../src/core/ask-api.js';
import {
  _resetForTest,
  answerNativeGatewayAsk,
  listPendingAsks,
  registerAsk,
  resolveHookAskFromCli,
  setCanTalkChecker,
  setCardDispatcher,
  submitAsk,
} from '../src/core/ask-broker.js';
import { PERMISSION_ALLOW_ALWAYS_KEY, PERMISSION_ALLOW_KEY, PERMISSION_DENY_KEY } from '../src/core/ask-hook/types.js';
import type { AskResult, CreateAskInput } from '../src/core/ask-types.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import type { DaemonSession } from '../src/core/types.js';
import { Store } from '../src/dashboard/web/store.js';
import { t } from '../src/i18n/index.js';
import { bridgeAtomcodePermission } from '../src/services/atomcode-user-input.js';
import { bridgeCodexUserInput, codexUserInputAnswer, parseCodexUserInputQuestions } from '../src/services/codex-user-input.js';
import { QoderAcpSession } from '../src/services/qoder-acp.js';
import { bridgeQoderPermission } from '../src/services/qoder-user-input.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const tempDirs: string[] = [];
const spawnedChildren: ChildProcessWithoutNullStreams[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'botmux-native-perm-parity-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

async function waitFor(check: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

async function startMockAskServer(
  responder: (body: Record<string, any>) => Record<string, unknown>,
): Promise<{
  port: number;
  requests: Array<Record<string, any>>;
  close: () => Promise<void>;
}> {
  const requests: Array<Record<string, any>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Host health probes are bodyless GETs, not ask-broker business requests.
    // Keep them out of both JSON parsing and the authenticated /api/asks fixture.
    if (req.method === 'GET' && (req.url === '/' || req.url === '/__health' || req.url === '/healthz')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/api/asks') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>;
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      requests.push(parsed);
      const reply = responder(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock ask server failed to bind loopback port');
  }
  const close = () => new Promise<void>(resolveClose => server.close(() => resolveClose()));
  cleanups.push(close);
  return { port: address.port, requests, close };
}

function writeRelayCapability(dir: string, sessionId: string, turnId: string, ipcPort: number): string {
  writeFileSync(
    join(dir, RELAY_ORIGIN_CAPABILITY_BASENAME),
    JSON.stringify({
      sessionId,
      capability: 'a'.repeat(64),
      turnId,
      ipcPort,
    }),
    { mode: 0o600 },
  );
  return dir;
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolveClose => child.once('close', () => resolveClose()));
  child.kill('SIGTERM');
  await Promise.race([
    closed,
    new Promise<void>(resolveWait => setTimeout(resolveWait, 3_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

function parseNdjsonChunk(chunk: string): Array<Record<string, any>> {
  return chunk.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

const FAKE_ACP_CANCEL_AND_PERM_SCRIPT = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.ACP_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

const sessionId = 'acp-parity-session-1';
let activePromptId = null;
const pendingInteractions = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ event: 'rx', msg });

  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { close: {}, resume: {} },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'build',
            options: [
              { value: 'build', name: 'Build' },
              { value: 'bypass', name: 'Bypass' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/prompt') {
    activePromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text === 'ask-both') {
      pendingInteractions.set('form-1', 'elicitation/create');
      pendingInteractions.set('perm-1', 'session/request_permission');
      send({
        id: 'form-1',
        method: 'elicitation/create',
        params: {
          sessionId,
          mode: 'form',
          message: 'Need a choice',
          requestedSchema: {
            type: 'object',
            properties: {
              choice: { type: 'string', enum: ['A', 'B'] },
            },
            required: ['choice'],
          },
        },
      });
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute', rawInput: { command: 'echo hi' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (text === 'ask-perm-close-stdin') {
      pendingInteractions.set('perm-stdin-1', 'session/request_permission');
      send({
        id: 'perm-stdin-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-stdin', title: 'Run shell', kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      setTimeout(() => {
        setInterval(() => {}, 10_000);
        rl.close();
        process.stdin.destroy();
        log({ event: 'stdin_closed' });
      }, 30);
      return;
    }

    if (text === 'ask-permission-once') {
      pendingInteractions.set('perm-once', 'session/request_permission');
      send({
        id: 'perm-once',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-once', title: 'Write file', kind: 'edit', rawInput: { path: 'a.txt' } },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    send({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + text } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
    activePromptId = null;
    return;
  }

  if (msg.method === 'session/cancel') {
    log({ event: 'cancel_received', remainingPending: pendingInteractions.size });
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
      log({ event: 'prompt_cancel_reply' });
    }
    return;
  }

  if (msg.id !== undefined && pendingInteractions.has(msg.id)) {
    const kind = pendingInteractions.get(msg.id);
    pendingInteractions.delete(msg.id);
    log({ event: 'interaction_reply', id: msg.id, kind, result: msg.result });
    if (msg.id === 'perm-once' && activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'perm:' + JSON.stringify(msg.result) },
          },
        },
      });
      send({ id: pid, result: { stopReason: 'end_turn' } });
    }
  }
});
`;

function createFakeAcpExecutable(dir: string): { executable: string; logPath: string; readLog: () => Array<Record<string, any>> } {
  const scriptPath = join(dir, 'fake-acp.mjs');
  const executable = join(dir, 'fake-acp');
  const logPath = join(dir, 'acp.jsonl');
  writeFileSync(scriptPath, FAKE_ACP_CANCEL_AND_PERM_SCRIPT, 'utf8');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, scriptPath].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  chmodSync(executable, 0o700);
  return {
    executable,
    logPath,
    readLog: () => {
      try {
        return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    await terminateChild(child);
  }
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  _resetForTest();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('1. Native permission approval parity (Qoder + AtomCode + Codex bridge)', () => {
  it('forwards allowCustom: false in parseCodexUserInputQuestions without stripping it', () => {
    const parsed = parseCodexUserInputQuestions({
      questions: [
        {
          id: 'permission',
          question: 'Allow command?',
          allowCustom: false,
          options: [{ label: 'Allow once' }, { label: 'Reject' }],
        },
        {
          id: 'normal',
          question: 'Pick one',
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
    });
    expect(parsed[0]!.question.allowCustom).toBe(false);
    expect(parsed[1]!.question).not.toHaveProperty('allowCustom');
  });

  it.each([
    ['qoder', bridgeQoderPermission],
    ['atomcode', bridgeAtomcodePermission],
  ] as const)(
    '%s permission bridge posts native-permission, allowCustom=false, 10m timeout, originDispatchAttempt, and fails closed on notes/comments/customAnswers/missing-by',
    async (_label, bridgePermission) => {
      const dir = makeTempDir();
      let nextResponse: Record<string, unknown> = {
        kind: 'answered',
        by: 'ou_approver',
        answers: [['Allow once']],
        comment: null,
        timedOut: false,
      };
      const server = await startMockAskServer(() => nextResponse);
      const origin = `http://127.0.0.1:${server.port}`;
      const health = await fetch(`${origin}/`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      const notFound = await fetch(`${origin}/not-a-route`);
      expect(notFound.status).toBe(404);
      await notFound.text();
      const invalidJson = await fetch(`${origin}/api/asks`, { method: 'POST', body: '{' });
      expect(invalidJson.status).toBe(400);
      await invalidJson.text();
      expect(server.requests).toHaveLength(0);
      const relayDir = writeRelayCapability(dir, 'sess-perm-1', 'turn-perm-1', server.port);

      const context = {
        sessionId: 'sess-perm-1',
        larkAppId: 'cli_perm_test',
        chatId: 'oc_perm_chat',
        rootMessageId: 'om_perm_root',
        originTurnId: 'turn-perm-1',
        originDispatchAttempt: 4,
        env: {
          BOTMUX_DATA_DIR: dir,
          BOTMUX_SEND_RELAY: relayDir,
        },
      };

      const permissionParams = {
        sessionId: 'acp-sess-1',
        toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute', rawInput: { command: 'rm -rf dist' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      };

      // Clean single-button answer succeeds and emits exact native-permission wire payload.
      const allowed = await bridgePermission(
        context,
        permissionParams,
        new AbortController().signal,
        bridgeCodexUserInput,
      );
      expect(allowed).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
      expect(server.requests).toHaveLength(1);
      const posted = server.requests[0]!;
      expect(posted).toMatchObject({
        sessionId: 'sess-perm-1',
        larkAppId: 'cli_perm_test',
        chatId: 'oc_perm_chat',
        rootMessageId: 'om_perm_root',
        originKind: 'native-permission',
        originTurnId: 'turn-perm-1',
        originDispatchAttempt: 4,
        timeoutMs: 600_000,
        questions: [
          {
            multiSelect: false,
            allowCustom: false,
            options: [
              { key: 'Allow once', label: 'Allow once' },
              { key: 'Reject', label: 'Reject' },
            ],
          },
        ],
      });
      expect(parseAskBody(posted)).not.toHaveProperty('error');

      // Every answer carrying comment / customAnswers / notes / missing-by / empty selection MUST fail closed to cancelled.
      const failClosedResults: Array<[string, Record<string, unknown>]> = [
        ['thread comment matching option label', { kind: 'answered', by: 'ou_approver', answers: [[]], comment: 'Allow once', timedOut: false }],
        ['button click + comment', { kind: 'answered', by: 'ou_approver', answers: [['Allow once']], comment: 'wait stop', timedOut: false }],
        ['button click + note', { kind: 'answered', by: 'ou_approver', answers: [['Allow once']], notes: ['only in staging'], comment: null, timedOut: false }],
        ['customAnswers matching option label', { kind: 'answered', by: 'ou_approver', answers: [[]], customAnswers: ['Allow once'], comment: null, timedOut: false }],
        ['missing approver identity', { kind: 'answered', by: '', answers: [['Allow once']], comment: null, timedOut: false }],
        ['empty answers', { kind: 'answered', by: 'ou_approver', answers: [[]], comment: null, timedOut: false }],
      ];
      for (const [_caseName, reply] of failClosedResults) {
        nextResponse = reply;
        const res = await bridgePermission(
          context,
          permissionParams,
          new AbortController().signal,
          bridgeCodexUserInput,
        );
        expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
      }

      // Injected ask double returning extra user_note entries, empty answers, or unrecognized answer fails closed (never throws/crashes ACP).
      for (const fakeAnswers of [
        ['Allow once', 'user_note: only in staging'],
        ['user_note: do not run'],
        ['Unrecognized free text'],
        [],
      ]) {
        const res = await bridgePermission(
          context,
          permissionParams,
          new AbortController().signal,
          async () => ({ answers: { permission: { answers: fakeAnswers } } }),
        );
        expect(res).toEqual({ outcome: { outcome: 'cancelled' } });
      }

      // R2 P2-2: shapes that fail codexUserInputAnswer's EARLIER batch/option
      // validation through the REAL default bridge (HTTP -> parse -> convert)
      // must still resolve to cancelled instead of rejecting and tearing down
      // the resident ACP connection.
      const invalidShapeReplies: Array<[string, AskResult]> = [
        ['unknown option label', { kind: 'answered', by: 'ou_approver', answers: [['Unknown free text']], comment: null, timedOut: false }],
        ['duplicate selection', { kind: 'answered', by: 'ou_approver', answers: [['Allow once', 'Allow once']], comment: null, timedOut: false }],
        ['single-select multi-value', { kind: 'answered', by: 'ou_approver', answers: [['Allow once', 'Reject']], comment: null, timedOut: false }],
        ['empty batch', { kind: 'answered', by: 'ou_approver', answers: [], comment: null, timedOut: false }],
      ];
      for (const [caseName, reply] of invalidShapeReplies) {
        nextResponse = reply;
        const res = await bridgePermission(
          context,
          permissionParams,
          new AbortController().signal,
          bridgeCodexUserInput,
        );
        expect(res, caseName).toEqual({ outcome: { outcome: 'cancelled' } });
      }

      // Negative control: card delivery failure is not an answer-shape defect
      // and must keep propagating (delivery/broker path stays visible).
      nextResponse = { kind: 'invalidated', failureCode: 'card_delivery_failed', reason: 'recipient unavailable' } as AskResult;
      await expect(bridgePermission(
        context,
        permissionParams,
        new AbortController().signal,
        bridgeCodexUserInput,
      )).rejects.toThrow(/Confirmation card could not be delivered/);
    },
  );

  it('R2 P2-1: an allowCustom:false question only rejects its own custom/note; a sibling ordinary question keeps its custom answer', () => {
    const questions = parseCodexUserInputQuestions({
      questions: [
        {
          id: 'permission',
          question: 'Allow command?',
          allowCustom: false,
          options: [{ label: 'Allow once' }, { label: 'Reject' }],
        },
        {
          id: 'environment',
          question: 'Choose environment',
          options: [{ label: 'Staging' }, { label: 'Prod' }],
        },
      ],
    });

    // Exact broker result shape from the R2 real-broker probe: strict
    // question button-selected; sibling ordinary question has custom text.
    const mixed = codexUserInputAnswer(questions, {
      kind: 'answered',
      by: 'ou_owner',
      answers: [['Allow once'], []],
      customAnswers: [null, 'staging-only'],
      notes: [null, null],
      comment: null,
      timedOut: false,
    });
    expect(mixed.answers.permission).toEqual({ answers: ['Allow once'] });
    expect(mixed.answers.environment).toEqual({ answers: ['staging-only'] });

    // Custom text on the STRICT question itself is still rejected (per-index).
    expect(() => codexUserInputAnswer(questions, {
      kind: 'answered',
      by: 'ou_owner',
      answers: [['Allow once'], []],
      customAnswers: ['typed-note', 'staging-only'],
      comment: null,
      timedOut: false,
    })).toThrow(/custom input disallowed/);

    // A top-level topic comment on the card still rejects the strict question.
    expect(() => codexUserInputAnswer(questions, {
      kind: 'answered',
      by: 'ou_owner',
      answers: [['Allow once'], ['Staging']],
      comment: 'wait',
      timedOut: false,
    })).toThrow(/custom input disallowed/);
  });

  it('threads originDispatchAttempt through both qoder-runner and atomcode-runner on live permission requests', async () => {
    const dir = makeTempDir();
    const fakeAcp = createFakeAcpExecutable(dir);
    const server = await startMockAskServer(() => ({
      kind: 'answered',
      by: 'ou_approver',
      answers: [['Allow once']],
      comment: null,
      timedOut: false,
    }));

    // 1. qoder-runner
    const qoderRelay = writeRelayCapability(makeTempDir('botmux-qoder-relay-'), 'sess-qoder-runner', 'turn-qoder-7', server.port);
    const qoderConfig = makeTempDir('botmux-qoder-cfg-');
    const qoderChild = spawnTsScript(
      resolve('src/qoder-runner.ts'),
      ['--qoder-bin', fakeAcp.executable, '--cwd', dir, '--config-dir', qoderConfig, '--permission-mode', 'default'],
      {
        env: {
          ...process.env,
          ACP_TEST_LOG: fakeAcp.logPath,
          BOTMUX_DATA_DIR: dir,
          BOTMUX_SEND_RELAY: qoderRelay,
          BOTMUX_SESSION_ID: 'sess-qoder-runner',
          BOTMUX_LARK_APP_ID: 'cli_qoder_test',
          BOTMUX_CHAT_ID: 'oc_qoder_chat',
          BOTMUX_ROOT_MESSAGE_ID: 'om_qoder_root',
        },
      },
    ) as ChildProcessWithoutNullStreams;
    spawnedChildren.push(qoderChild);
    let qoderStdout = '';
    qoderChild.stdout.on('data', chunk => { qoderStdout += chunk.toString(); });
    await waitFor(() => /^›$/m.test(qoderStdout), 15_000, 'qoder-runner ready prompt');

    const qoderFrame = Buffer.from(JSON.stringify({
      type: 'message',
      content: 'ask-permission-once',
      turnId: 'turn-qoder-7',
      dispatchAttempt: 7,
    })).toString('base64');
    qoderChild.stdin.write(`::botmux-qodercli:${qoderFrame}\n`);
    await waitFor(() => server.requests.some(req => req.sessionId === 'sess-qoder-runner'), 15_000, 'qoder-runner ask POST');
    expect(server.requests.find(req => req.sessionId === 'sess-qoder-runner')).toMatchObject({
      originKind: 'native-permission',
      originTurnId: 'turn-qoder-7',
      originDispatchAttempt: 7,
      timeoutMs: 600_000,
      questions: [{ allowCustom: false, multiSelect: false }],
    });
    await terminateChild(qoderChild);

    // 2. atomcode-runner
    const atomRelay = writeRelayCapability(makeTempDir('botmux-atom-relay-'), 'sess-atom-runner', 'turn-atom-9', server.port);
    const atomData = makeTempDir('botmux-atom-data-');
    const atomChild = spawnTsScript(
      resolve('src/atomcode-runner.ts'),
      ['--atomcode-bin', fakeAcp.executable, '--cwd', dir, '--data-dir', atomData, '--permission', 'smart'],
      {
        env: {
          ...process.env,
          ACP_TEST_LOG: fakeAcp.logPath,
          BOTMUX_DATA_DIR: dir,
          BOTMUX_SEND_RELAY: atomRelay,
          BOTMUX_SESSION_ID: 'sess-atom-runner',
          BOTMUX_LARK_APP_ID: 'cli_atom_test',
          BOTMUX_CHAT_ID: 'oc_atom_chat',
          BOTMUX_ROOT_MESSAGE_ID: 'om_atom_root',
        },
      },
    ) as ChildProcessWithoutNullStreams;
    spawnedChildren.push(atomChild);
    let atomStdout = '';
    atomChild.stdout.on('data', chunk => { atomStdout += chunk.toString(); });
    await waitFor(() => /^›$/m.test(atomStdout), 15_000, 'atomcode-runner ready prompt');

    const atomFrame = Buffer.from(JSON.stringify({
      type: 'message',
      content: 'ask-permission-once',
      replyTurnId: 'turn-atom-9',
      replyDispatchAttempt: 9,
    })).toString('base64');
    atomChild.stdin.write(`::botmux-atomcode:${atomFrame}\n`);
    await waitFor(() => server.requests.some(req => req.sessionId === 'sess-atom-runner'), 15_000, 'atomcode-runner ask POST');
    expect(server.requests.find(req => req.sessionId === 'sess-atom-runner')).toMatchObject({
      originKind: 'native-permission',
      originTurnId: 'turn-atom-9',
      originDispatchAttempt: 9,
      timeoutMs: 600_000,
      questions: [{ allowCustom: false, multiSelect: false }],
    });
    await terminateChild(atomChild);
  }, 30_000);
});

describe('2. Dashboard "需要你" (permissionPromptActive) for native-permission asks', () => {
  const unsubscribers: Array<() => void> = [];

  beforeEach(() => {
    _resetForTest();
    setCanTalkChecker(() => true);
    setCardDispatcher({ send: async ask => ({ messageId: `om_card_${ask.askId}` }) });
  });

  afterEach(() => {
    while (unsubscribers.length) unsubscribers.pop()!();
  });

  function makeActiveSession(sessionId: string, cliId: 'codex-app' | 'qodercli' | 'atomcode'): DaemonSession {
    return {
      session: {
        sessionId,
        larkAppId: 'cli_native_perm_dash',
        cliId,
        status: 'active',
        createdAt: '2026-12-08T00:00:00.000Z',
        chatId: 'oc_native_perm',
        rootMessageId: 'om_native_root',
      },
      larkAppId: 'cli_native_perm_dash',
      chatId: 'oc_native_perm',
      chatType: 'group',
      worker: { pid: 4321 },
      lastScreenStatus: 'working',
      spawnedAt: 1,
      lastMessageAt: 2,
    } as unknown as DaemonSession;
  }

  function nativePermissionAsk(sessionId: string, requestId: string): CreateAskInput {
    return {
      larkAppId: 'cli_native_perm_dash',
      chatId: 'oc_native_perm',
      rootMessageId: 'om_native_root',
      sessionId,
      originKind: 'native-permission',
      requestId,
      timeoutMs: 600_000,
      questions: [
        {
          prompt: 'Allow operation?',
          allowCustom: false,
          multiSelect: false,
          options: [
            { key: 'Allow once', label: 'Allow once' },
            { key: 'Reject', label: 'Reject' },
          ],
        },
      ],
    };
  }

  it.each(['codex-app', 'qodercli', 'atomcode'] as const)(
    'flips permissionPromptActive false->true->false via SSE and composeRowFromActive for %s native-permission cards',
    async cliId => {
      const sessionId = `sess-${cliId}-perm`;
      const ds = makeActiveSession(sessionId, cliId);
      const store = new Store();
      store.replaceSessionsSnapshot([composeRowFromActive(ds)]);
      unsubscribers.push(dashboardEventBus.subscribe((event: DashboardEvent) => {
        if (event.type.startsWith('session.')) store.applySse(event.type, event.body);
      }));

      expect(store.sessions.get(sessionId)?.permissionPromptActive).toBe(false);
      expect(composeRowFromActive(ds).permissionPromptActive).toBe(false);

      const waiting = registerAsk(nativePermissionAsk(sessionId, `req-${cliId}-1`));
      const ask = listPendingAsks()[0]!;
      expect(store.sessions.get(sessionId)?.permissionPromptActive).toBe(true);
      expect(composeRowFromActive(ds).permissionPromptActive).toBe(true);
      expect(deriveSessionTaskStatus(store.sessions.get(sessionId))).toMatchObject({
        kind: 'needs_you',
        reason: 'tui_prompt',
      });

      // Settle -> flips back to false.
      expect(submitAsk({ askId: ask.askId, nonce: ask.nonce, selections: [['Allow once']], by: 'ou_approver' })).toBe('accepted');
      await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
      expect(store.sessions.get(sessionId)?.permissionPromptActive).toBe(false);
      expect(composeRowFromActive(ds).permissionPromptActive).toBe(false);
      expect(deriveSessionTaskStatus(store.sessions.get(sessionId)).kind).toBe('working');
    },
  );

  it('keeps permissionPromptActive false for ordinary native-user-input asks and preserves hook-only guards', async () => {
    const sessionId = 'sess-ordinary-and-hook';
    const ds = makeActiveSession(sessionId, 'qodercli');
    const store = new Store();
    store.replaceSessionsSnapshot([composeRowFromActive(ds)]);
    unsubscribers.push(dashboardEventBus.subscribe((event: DashboardEvent) => {
      if (event.type.startsWith('session.')) store.applySse(event.type, event.body);
    }));

    // Ordinary native-user-input MUST NOT flip permissionPromptActive.
    const ordinaryWaiting = registerAsk({
      larkAppId: 'cli_native_perm_dash',
      chatId: 'oc_native_perm',
      rootMessageId: 'om_native_root',
      sessionId,
      originKind: 'native-user-input',
      requestId: 'req-ordinary-1',
      timeoutMs: 60_000,
      questions: [
        {
          prompt: 'Choose environment',
          multiSelect: false,
          options: [
            { key: 'staging', label: 'Staging' },
            { key: 'prod', label: 'Prod' },
          ],
        },
      ],
    });
    const ordinaryAsk = listPendingAsks()[0]!;
    expect(store.sessions.get(sessionId)?.permissionPromptActive).toBe(false);
    expect(composeRowFromActive(ds).permissionPromptActive).toBe(false);
    expect(submitAsk({ askId: ordinaryAsk.askId, nonce: ordinaryAsk.nonce, selections: [['staging']], by: 'ou_user' })).toBe('accepted');
    await ordinaryWaiting;

    // Native-permission ask MUST NOT be resolvable via resolveHookAskFromCli (hook-only).
    const nativeWaiting = registerAsk(nativePermissionAsk(sessionId, 'req-native-cli-guard'));
    const nativeAsk = listPendingAsks()[0]!;
    expect(resolveHookAskFromCli({
      larkAppId: 'cli_native_perm_dash',
      sessionId,
      requestId: 'req-native-cli-guard',
      outcome: 'terminal_allowed',
    })).toBe('not_found');
    expect(submitAsk({ askId: nativeAsk.askId, nonce: nativeAsk.nonce, selections: [['Reject']], by: 'ou_user' })).toBe('accepted');
    await nativeWaiting;

    // Hook-only allow_always guard in answerNativeGatewayAsk stays intact.
    const hookWaiting = registerAsk({
      larkAppId: 'cli_native_perm_dash',
      chatId: 'oc_native_perm',
      rootMessageId: 'om_native_root',
      sessionId,
      originKind: 'hook',
      requestId: 'req-hook-allow-always',
      timeoutMs: 60_000,
      questions: [
        {
          prompt: 'Allow bash?',
          allowCustom: false,
          multiSelect: false,
          options: [
            { key: PERMISSION_ALLOW_KEY, label: 'Allow' },
            { key: PERMISSION_ALLOW_ALWAYS_KEY, label: 'Always allow' },
            { key: PERMISSION_DENY_KEY, label: 'Deny' },
          ],
        },
      ],
    });
    const hookAsk = listPendingAsks()[0]!;
    expect(answerNativeGatewayAsk({
      askId: hookAsk.askId,
      nonce: hookAsk.nonce,
      by: 'gateway-user-1',
      action: 'toggle',
      questionIndex: 0,
      key: PERMISSION_ALLOW_ALWAYS_KEY,
    })).toBe('unauthorized');
    expect(submitAsk({ askId: hookAsk.askId, nonce: hookAsk.nonce, selections: [[PERMISSION_DENY_KEY]], by: 'ou_user' })).toBe('accepted');
    await hookWaiting;
  });
});

describe('3. Qoder atomic coalesced cancel write (parity with AtomCode #4736)', () => {
  it('coalesces all pending interaction cancel replies and session/cancel into ONE stdin.write on session.cancel()', async () => {
    const dir = makeTempDir();
    const fakeAcp = createFakeAcpExecutable(dir);
    const stdinWrites: string[] = [];
    const session = new QoderAcpSession({
      executable: fakeAcp.executable,
      cwd: dir,
      env: { ...process.env, ACP_TEST_LOG: fakeAcp.logPath },
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });

    const receivedMethods: string[] = [];
    const turn = session.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        receivedMethods.push(method);
        await new Promise<void>(resolveWait => signal.addEventListener('abort', () => resolveWait(), { once: true }));
        return method === 'session/request_permission'
          ? { outcome: { outcome: 'cancelled' } }
          : { action: 'cancel' };
      },
    });

    try {
      await waitFor(() => receivedMethods.length === 2, 10_000, 'both reverse RPCs parked');
      const writesBeforeCancel = stdinWrites.length;
      expect(session.cancel()).toBe(true);
      const result = await turn;
      expect(result.stopReason).toBe('cancelled');

      const cancelWrites = stdinWrites.slice(writesBeforeCancel);
      expect(cancelWrites).toHaveLength(1);
      expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
        { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
        { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
        { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-parity-session-1' } },
      ]);
    } finally {
      await session.close(false);
    }
  });

  it('coalesces pending interaction cancel replies and session/cancel into ONE stdin.write on close(false)', async () => {
    const dir = makeTempDir();
    const fakeAcp = createFakeAcpExecutable(dir);
    const stdinWrites: string[] = [];
    const session = new QoderAcpSession({
      executable: fakeAcp.executable,
      cwd: dir,
      env: { ...process.env, ACP_TEST_LOG: fakeAcp.logPath },
      idleTimeoutMs: 30_000,
      onStdinWrite: chunk => stdinWrites.push(chunk),
    });

    const receivedMethods: string[] = [];
    const turn = session.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        receivedMethods.push(method);
        await new Promise<void>(resolveWait => signal.addEventListener('abort', () => resolveWait(), { once: true }));
        return method === 'session/request_permission'
          ? { outcome: { outcome: 'cancelled' } }
          : { action: 'cancel' };
      },
    });

    await waitFor(() => receivedMethods.length === 2, 10_000, 'both reverse RPCs parked before close(false)');
    const writesBeforeClose = stdinWrites.length;
    await session.close(false);
    await expect(turn).rejects.toThrow();

    const cancelWrites = stdinWrites.slice(writesBeforeClose);
    expect(cancelWrites).toHaveLength(1);
    expect(parseNdjsonChunk(cancelWrites[0]!)).toEqual([
      { jsonrpc: '2.0', id: 'form-1', result: { action: 'cancel' } },
      { jsonrpc: '2.0', id: 'perm-1', result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'acp-parity-session-1' } },
    ]);
  });

  it('handles destroyed/ended child stdin and throwing onStdinWrite safely without uncaught errors', async () => {
    const dir = makeTempDir();
    const fakeAcp = createFakeAcpExecutable(dir);
    const session = new QoderAcpSession({
      executable: fakeAcp.executable,
      cwd: dir,
      env: { ...process.env, ACP_TEST_LOG: fakeAcp.logPath },
      idleTimeoutMs: 30_000,
      cancelGraceTimeoutMs: 500,
      onStdinWrite: () => { throw new Error('observer_boom'); },
    });

    let waiting = false;
    const abortCtrl = new AbortController();
    const turn = session.runTurn({
      content: 'ask-perm-close-stdin',
      onInteractionPending: isWaiting => { waiting = isWaiting; },
      onUserInput: async (_method, _params, signal) => {
        await new Promise<void>(resolveWait => signal.addEventListener('abort', () => resolveWait(), { once: true }));
        return { outcome: { outcome: 'cancelled' } };
      },
    }, abortCtrl.signal);

    try {
      await waitFor(
        () => waiting && fakeAcp.readLog().some(entry => entry.event === 'stdin_closed'),
        10_000,
        'child stdin closed',
      );
      abortCtrl.abort();
      await expect(turn).rejects.toThrow(/aborted|transport_closed|closed/);
    } finally {
      await session.close(false);
    }

    // Also verify a throwing onStdinWrite observer stays strictly non-fatal during cooperative cancel.
    const throwingSession = new QoderAcpSession({
      executable: fakeAcp.executable,
      cwd: dir,
      env: { ...process.env, ACP_TEST_LOG: fakeAcp.logPath },
      idleTimeoutMs: 30_000,
      onStdinWrite: () => { throw new Error('observer_boom'); },
    });
    const methods: string[] = [];
    const coopTurn = throwingSession.runTurn({
      content: 'ask-both',
      onUserInput: async (method, _params, signal) => {
        methods.push(method);
        await new Promise<void>(resolveWait => signal.addEventListener('abort', () => resolveWait(), { once: true }));
        return method === 'session/request_permission'
          ? { outcome: { outcome: 'cancelled' } }
          : { action: 'cancel' };
      },
    });
    try {
      await waitFor(() => methods.length === 2, 10_000, 'throwing-observer reverse RPCs parked');
      expect(throwingSession.cancel()).toBe(true);
      const res = await coopTurn;
      expect(res.stopReason).toBe('cancelled');
    } finally {
      await throwingSession.close(false);
    }
  });
});

describe('4. Qoder adapter attentionSendSupported parity (#4750)', () => {
  function extractSystemPrompt(args: string[]): string {
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    return args[idx + 1] ?? '';
  }

  it.each(['zh', 'en'] as const)(
    'omits human_blocker guidance when attentionSendSupported=false and includes it when true (%s)',
    locale => {
      const dir = makeTempDir();
      const adapter = createQodercliAdapter('/bin/true');
      const base = {
        workingDir: dir,
        botName: 'TestBot',
        botOpenId: 'ou_bot',
        larkAppId: 'cli_qoder_attn',
        locale,
        env: { QODER_CONFIG_DIR: join(dir, 'qoder-cfg') },
      };

      for (const replyDelivery of ['send', 'transcript'] as const) {
        const disabledPrompt = extractSystemPrompt(adapter.buildArgs({
          ...base,
          replyDelivery,
          attentionSendSupported: false,
        }));
        expect(disabledPrompt).not.toContain('botmux send --attention');
        for (const key of [
          'ai.routing.human_blocker',
          'ai.routing.human_blocker_transcript',
          'ai.routing.human_blocker_transcript_finish',
        ]) {
          expect(disabledPrompt).not.toContain(t(key, undefined, locale));
        }

        const enabledPrompt = extractSystemPrompt(adapter.buildArgs({
          ...base,
          replyDelivery,
          attentionSendSupported: true,
        }));
        const expectedKey = replyDelivery === 'send'
          ? 'ai.routing.human_blocker'
          : 'ai.routing.human_blocker_transcript';
        expect(enabledPrompt).toContain(t(expectedKey, undefined, locale));
      }
    },
  );
});
