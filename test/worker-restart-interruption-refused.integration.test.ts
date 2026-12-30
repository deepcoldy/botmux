import { FAKE_PI_SUBMIT_READY_EMIT } from './helpers/fake-pi-submit-ready.js';
import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/im/lark/client.js')>()),
  updateMessage: vi.fn(async () => {}),
  addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
}));

import { config } from '../src/config.js';
import * as bots from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { restartInterruptionNote } from '../src/services/restart-interruption.js';
import { armSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import { setDefaultLocale } from '../src/i18n/index.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';

setDefaultLocale('zh');
const APP = 'app_test';
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
let child: ChildProcess | undefined;
let root = '';
let tmuxSession = '';

afterEach(async () => {
  if (child && child.exitCode === null) { child.kill('SIGKILL'); await sleep(500); }
  if (tmuxSession) killWorkerTmuxSession(tmuxSession);
  if (root) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const RUN = 'schedule:abcd1234:11111111-1111-4111-8111-111111111111';
interface Case { turn?: string; next?: string; run?: object; inbound?: { durablePrimaryInbox: true }; diesOnNote?: true; exits?: number; nextInterrupted?: true }

it.each<[number, string, Case]>([
  // The note names a turn already submitted once.
  [1, 'the resumed CLI is refused the note', {}],
  // Its turn is redelivered by the durable inbox instead, so no note is even queued.
  [1, 'the resumed CLI cannot be given the note', { inbound: { durablePrimaryInbox: true } }],
  // The next message carried the note. Queued again after that CLI, it counts as submitted once too.
  [1, 'the resumed CLI dies after the note was typed, before it took the turn', { diesOnNote: true }],
  [1, 'the CLI keeps dying on the same turn', { exits: 3 }],
  // Queued, the next message only passes on the first notice. It was not interrupted itself yet.
  [2, 'the next message cannot carry the note and is then interrupted too', { nextInterrupted: true }],
  // Turns that stay out of the topic. The refused notice cannot be sent as them, and must not show up as someone else's.
  [0, 'a silent scheduled task is interrupted', { turn: RUN, run: { silent: true } }],
  [0, 'a scheduled task reporting only to chosen people is interrupted', { turn: RUN, run: { resultDelivery: { users: ['ou_requester'], chats: [] } } }],
  [0, 'a private background turn is interrupted', { turn: 'trg_duty_11111111-1111-4111-8111-111111111111' }],
  [0, 'a silent scheduled task carried the note', { next: RUN, run: { silent: true }, diesOnNote: true }],
])('posts %i interruption notice(s) when %s (real worker and daemon handler)', async (notices, _name, { turn: TURN = 'om_turn1', next: NEXT = 'om_turn2', run, inbound, diesOnNote, exits = 1, nextInterrupted }) => {
  root = mkdtempSync(join(tmpdir(), 'botmux-restart-refused-'));
  mkdirSync(join(root, '.botmux'), { mode: 0o700 });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const cliSessionId = 'deadbeef-1234-4678-9abc-def012345680';
  const sessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
  mkdirSync(sessionsDir, { recursive: true });
  const transcript = join(sessionsDir, `20261020_${cliSessionId}.jsonl`);
  writeFileSync(transcript, '');
  const inputLog = join(root, 'input.log');
  const crashFlag = join(root, 'crash');
  const dieOnNoteFlag = join(root, 'die-on-note');
  const fakePi = join(root, 'fake-pi');
  writeFileSync(fakePi, `#!/usr/bin/env node
import('node:fs').then(fs => {
fs.appendFileSync(${JSON.stringify(inputLog)}, '--- start\\n');
process.stdout.write('pi> ');
const submitReadyTimer = setTimeout(() => {
${FAKE_PI_SUBMIT_READY_EMIT}
}, 250);
let typed = '';
process.stdin.on('data', chunk => {
  const text = chunk.toString();
  fs.appendFileSync(${JSON.stringify(inputLog)}, text);
  typed += text;
  if (!/[\\r\\n]$/.test(typed)) return;
  if (typed.includes('\\x1b[200~') && !typed.includes('\\x1b[201~')) return;
  const prompt = typed.replace(/\\x1b\\[20[01]~/g, '').trim();
  typed = '';
  const now = new Date().toISOString();
  const row = message => JSON.stringify({ type: 'message', timestamp: now, message });
  if (prompt.includes('botmux 提示') && fs.existsSync(${JSON.stringify(dieOnNoteFlag)})) {
    // It closes the turn it restored, so nothing in the transcript tells the next CLI about that work.
    fs.appendFileSync(${JSON.stringify(transcript)}, row({ role: 'assistant', stopReason: 'aborted', content: [] }) + '\\n');
    fs.unlinkSync(${JSON.stringify(dieOnNoteFlag)});
    process.exit(1);
  }
  fs.appendFileSync(${JSON.stringify(transcript)}, [
    row({ role: 'user', content: [{ type: 'text', text: prompt }] }),
    row({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-' + Date.now(), name: 'read', arguments: { path: 'src/a.ts' } }] }),
  ].join('\\n') + '\\n');
});
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(crashFlag)})) { fs.unlinkSync(${JSON.stringify(crashFlag)}); process.exit(1); }
}, 20);
});
`);
  chmodSync(fakePi, 0o755);
  const processInput = (n: number): string | undefined =>
    (existsSync(inputLog) ? readFileSync(inputLog, 'utf8').split('--- start\n').slice(1) : [])[n];
  const sid = `${randomBytes(4).toString('hex')}-refused`;
  tmuxSession = `bmx-${sid.slice(0, 8)}`;

  config.session.dataDir = dataDir;
  vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined);
  vi.spyOn(bots, 'getBot').mockReturnValue({
    config: { larkAppId: APP, larkAppSecret: 'secret', cliId: 'pi' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
  } as any);
  const ds = {
    session: {
      currentReplyTarget: { rootMessageId: 'om_human', turnId: 'om_human', updatedAt: new Date().toISOString() },
      ...(run ? { scheduledRuns: { [RUN]: { turnId: RUN, taskId: 'abcd1234', runId: 'run1', trigger: 'timer', ...run } } } : {}),
      sessionId: sid, chatId: 'oc_test', chatType: 'group', status: 'active', cliId: 'pi',
      createdAt: new Date().toISOString(), workerGeneration: 1, cliSessionId,
      replyTargets: Object.fromEntries([TURN, NEXT].map(turn =>
        [turn, { rootMessageId: turn, senderOpenId: 'ou_requester', updatedAt: new Date().toISOString() }])),
    },
    larkAppId: APP, chatId: 'oc_test', chatType: 'group', scope: 'chat',
    workerGeneration: 1, workerPort: 0, workerToken: 'token',
    spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(),
  } as unknown as DaemonSession;
  const active = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
  const topic: string[] = [];
  const sessionReply = vi.fn(async (...args: unknown[]) => { topic.push(String(args[1])); return `om_reply_${topic.length}`; });
  workerPool.initWorkerPool({
    sessionReply, getSessionWorkingDir: () => dataDir, getActiveCount: () => active.size, closeSession: vi.fn(),
  } as any);
  workerPool.setActiveSessionsRegistry(active);
  const controller = controllerForSession(ds, true)!;
  const init = {
    type: 'init' as const, sessionId: sid, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: dataDir,
    cliId: 'pi', cliPathOverride: fakePi, cliSessionId, backendType: 'tmux' as const, prompt: '',
    larkAppId: APP, larkAppSecret: 'test-only', locale: 'zh',
    restartAttemptId: controller.prepareWorkerStart(), sessionContract: controller.bindWorker(1),
  };
  ds.initConfig = init as any;
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sid, LARK_APP_ID: APP, LARK_APP_SECRET: 'test-only',
      BOTMUX_TEST_LIFECYCLE_SETBACK_BASE_MS: '100' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', raw => {
    const message = raw as WorkerToDaemon;
    messages.push(message);
    if (message.type === 'admit_scheduled_input') child!.send({ type: 'scheduled_input_admitted', requestId: message.requestId, decision: 'allow' });
  });
  child.stdout?.on('data', c => logs.push(c.toString()));
  child.stderr?.on('data', c => logs.push(c.toString()));
  child.send(init as any);
  (ds as any).worker = child;
  workerPool.__testOnly_setupWorkerHandlers(ds, child as any, undefined, 1);
  const until = async (cond: () => boolean, what: string, ms = 60_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out: ${what}\n${logs.join('')}`);
      await sleep(50);
    }
  };
  await until(() => messages.some(m => m.type === 'prompt_ready'), 'first prompt');
  const say = (text: string, turnId: string, opts: object | undefined = inbound) => workerPool.sendWorkerInput(ds, text, turnId, {
    trustedCaller: { requestUserOpenId: 'ou_requester', requestLarkAppId: APP, senderType: 'user' } as any, ...opts,
  });
  if (run && 'silent' in run) armSilentScheduledTurn(ds, RUN);
  say('review PR 1650', TURN);
  await until(() => readFileSync(transcript, 'utf8').includes('review PR 1650'), 'CLI recorded the turn');
  await sleep(1_500);
  if (diesOnNote) writeFileSync(dieOnNoteFlag, '1');
  const exited = () => messages.filter(m => m.type === 'claude_exit').length;
  const scanned = () => logs.join('').split('Restart interruption note ').length - 1;
  for (let exit = 1; exit <= exits; exit++) {
    writeFileSync(crashFlag, '1');
    await until(() => exited() >= exit, 'claude_exit');
    if (exits > 1) {
      await until(() => scanned() >= exit, 'the resumed CLI looked for interrupted work');
      await sleep(6_000); // longer than the wait for a refused note
    }
  }
  if (diesOnNote) {
    say('any news?', NEXT);
    await until(() => processInput(2) !== undefined, 'the CLI after the one that died on the note');
    expect(processInput(1)).toContain(restartInterruptionNote({ turnOpen: true, tasks: [] }));
  }
  if (nextInterrupted) {
    say('any news?', NEXT, { durablePrimaryInbox: true, dispatchAttempt: 1 });
    await until(() => readFileSync(transcript, 'utf8').includes('any news?'), 'CLI recorded the next turn');
    await sleep(1_500);
    writeFileSync(crashFlag, '1');
    await until(() => scanned() >= 2, 'the CLI after that looked for interrupted work');
  }
  // The people in the topic are the only ones left who can continue the work.
  const asked = () => messages.filter(m => m.type === 'user_notify' && m.kind === 'restart_interruption' && !m.noteDelivered);
  await until(() => asked().length > 0, 'the worker asks for someone to continue');
  const last = diesOnNote || nextInterrupted ? 2 : exits;
  expect(processInput(last)).toBeDefined();
  expect(processInput(last)).not.toContain(restartInterruptionNote({ turnOpen: true, tasks: [] }));
  // One notice, also when the note had counted as delivered before.
  await sleep(6_000);
  const posted = topic.filter(text => text.includes('会话刚刚重启'));
  expect(posted).toHaveLength(notices);
  for (const text of posted) expect(text).toContain('如需继续');
}, 200_000);
