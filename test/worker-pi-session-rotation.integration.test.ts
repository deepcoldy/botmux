/**
 * Real worker + fake Pi loading the real `pi-turn-boundary-extension.mjs`:
 * verifies in-process session rotation across `/new` (lazy JSONL flush),
 * back-to-back `/new`, `/resume` into an existing transcript with history,
 * `cli_session_id` persistence, and cold resume passing `--session-id <newId>`.
 */
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const SID_1 = '11111111-1111-4111-8111-111111111111';
const SID_2 = '22222222-2222-4222-8222-222222222222';
const SID_3 = '33333333-3333-4333-8333-333333333333';
const SID_EXISTING = '44444444-4444-4444-8444-444444444444';

let child: ChildProcess | undefined;
let root: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
  killWorkerTmuxSession(TmuxBackend.sessionName(SID_1));
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function waitUntil(check: () => boolean, logs: string[], label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child?.exitCode !== null || child?.signalCode !== null) {
      throw new Error(`Worker exited while waiting for ${label}\n${logs.join('')}`);
    }
    await new Promise(done => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for ${label}\n${logs.join('')}`);
}

/** Raw final_output content for a turn. Read through a type guard instead of an
 *  asymmetric `toMatchObject({ content: expect.stringContaining() })`: under
 *  `bun test` that matcher is written back into the received message object, so
 *  later reads of `content` see the matcher rather than the string. */
function finalOutputContent(messages: WorkerToDaemon[], turnId: string): string | undefined {
  return messages.find((m): m is Extract<WorkerToDaemon, { type: 'final_output' }> =>
    m.type === 'final_output' && m.turnId === turnId)?.content;
}

function createFakePi(rootDir: string, sessionsBucket: string, argvLogPath: string, queueIds: string[], existingFile: string): string {
  const fakePi = join(rootDir, 'fake-pi.mjs');
  writeFileSync(fakePi, `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args));

let extPath;
let currentSid;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--extension') extPath = args[i + 1];
  if (args[i] === '--session-id') currentSid = args[i + 1];
}

const bucket = ${JSON.stringify(sessionsBucket)};
mkdirSync(bucket, { recursive: true });
const nextIds = ${JSON.stringify(queueIds)};
const existingFile = ${JSON.stringify(existingFile)};

let currentFile = join(bucket, \`2026-12-16T00-00-00-000Z_\${currentSid}.jsonl\`);
let flushed = existsSync(currentFile);
const buffered = [];
const handlers = new Map();

function flushIfNeeded(entry) {
  buffered.push(entry);
  if (!flushed) {
    if (entry.type !== 'message') return;
    mkdirSync(dirname(currentFile), { recursive: true });
    const header = { type: 'session', version: 3, id: currentSid, timestamp: new Date().toISOString(), cwd: process.cwd() };
    writeFileSync(currentFile, [header, ...buffered].map(e => JSON.stringify(e)).join('\\n') + '\\n');
    flushed = true;
  } else {
    appendFileSync(currentFile, JSON.stringify(entry) + '\\n');
  }
}

const api = {
  on(event, fn) {
    const list = handlers.get(event) ?? [];
    list.push(fn);
    handlers.set(event, list);
  },
  appendEntry(customType, data) {
    flushIfNeeded({ type: 'custom', customType, data, timestamp: new Date().toISOString() });
  },
};

function makeCtx() {
  return {
    sessionManager: {
      getSessionId: () => currentSid,
      getSessionFile: () => currentFile,
      getEntries: () => buffered,
    },
  };
}

function emit(eventName, event) {
  for (const fn of handlers.get(eventName) ?? []) fn(event, makeCtx());
}

if (extPath) {
  const mod = await import(pathToFileURL(extPath).href);
  mod.default(api);
}

emit('session_start', { type: 'session_start', reason: 'startup' });
process.stdout.write('> ');

let inMidTurn = false;
let lineBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const clean = chunk.replace(/\\x1b\\[200~|\\x1b\\[201~/g, '');
  for (const ch of clean) {
    if (ch === '\\r' || ch === '\\n') {
      const line = lineBuf.trim();
      lineBuf = '';
      if (!line) continue;
      if (line === '/new') {
        if (inMidTurn) {
          emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'toolUse' }] });
          emit('agent_settled', {});
          inMidTurn = false;
        }
        const prevFile = currentFile;
        currentSid = nextIds.shift() ?? currentSid;
        currentFile = join(bucket, \`2026-12-16T00-01-0\${nextIds.length}Z_\${currentSid}.jsonl\`);
        // Emulate Pi's lazy flush: do NOT create currentFile until the first message!
        flushed = false;
        buffered.length = 0;
        emit('session_start', { type: 'session_start', reason: 'new', previousSessionFile: prevFile });
        process.stdout.write('\\x1b[2J\\x1b[HStarted new session\\n> ');
        continue;
      }
      if (line === 'midturn-hang') {
        const now = new Date().toISOString();
        inMidTurn = true;
        flushIfNeeded({ type: 'message', timestamp: now, message: { role: 'user', content: [{ type: 'text', text: line }] } });
        flushIfNeeded({
          type: 'message',
          timestamp: now,
          message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'sleep 30' } }] },
        });
        flushIfNeeded({
          type: 'message',
          timestamp: now,
          message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'bash', content: [{ type: 'text', text: 'running...' }] },
        });
        process.stdout.write('\\nWorking...\\n');
        continue;
      }
      if (line === 'queued-repeat' && inMidTurn) {
        // Steering accepts the text but defers its user record. Replacing the
        // session now strands that queued input in the outgoing conversation.
        emit('input', { streamingBehavior: 'steer' });
        process.stdout.write('\\nSteering: queued-repeat\\n');
        continue;
      }
      if (line === '/resume-existing') {
        const prevFile = currentFile;
        currentSid = ${JSON.stringify(SID_EXISTING)};
        currentFile = existingFile;
        flushed = true;
        buffered.length = 0;
        emit('session_start', { type: 'session_start', reason: 'resume', previousSessionFile: prevFile });
        process.stdout.write('\\nResumed existing session\\n> ');
        continue;
      }
      // Normal user message: flush lazily and write reply.
      const now = new Date().toISOString();
      flushIfNeeded({ type: 'message', timestamp: now, message: { role: 'user', content: [{ type: 'text', text: line }] } });
      flushIfNeeded({
        type: 'message',
        timestamp: now,
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: \`reply[\${currentSid.slice(0, 8)}]: \${line}\` }] },
      });
      emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'stop' }] });
      emit('agent_settled', {});
      process.stdout.write(\`\\nreply[\${currentSid.slice(0, 8)}]: \${line}\\n> \`);
    } else {
      lineBuf += ch;
    }
  }
});
`);
  chmodSync(fakePi, 0o755);
  return fakePi;
}

describe('Pi worker session rotation (/new, double /new, /resume, cold resume)', () => {
  it('follows /new with lazy JSONL creation, persists cliSessionId, and resumes with --session-id <newId>', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-rot-'));
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const bucket = join(root, '.pi', 'agent', 'sessions', `--${workDir.replace(/^\//, '').replace(/\//g, '-')}--`);
    const existingFile = join(bucket, `2026-12-15T00-00-00-000Z_${SID_EXISTING}.jsonl`);
    mkdirSync(bucket, { recursive: true });
    writeFileSync(existingFile, [
      { type: 'session', version: 3, id: SID_EXISTING, timestamp: '2026-12-15T00:00:00.000Z', cwd: workDir },
      { type: 'message', timestamp: '2026-12-15T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'old history question' }] } },
      { type: 'message', timestamp: '2026-12-15T00:00:02.000Z', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'old history answer' }] } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const argvLogPath = join(root, 'argv.json');
    const fakePi = createFakePi(root, bucket, argvLogPath, [SID_2, SID_3], existingFile);

    const startWorker = (initOverrides: Partial<Extract<DaemonToWorker, { type: 'init' }>> = {}) => {
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const proc = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          HOME: root!,
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: SID_1,
          LARK_APP_ID: 'app_test',
          LARK_APP_SECRET: 'test-only',
          BOTMUX_TIME_SCALE: '0.1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      proc.on('message', (raw) => messages.push(raw as WorkerToDaemon));
      proc.stdout?.on('data', chunk => logs.push(chunk.toString()));
      proc.stderr?.on('data', chunk => logs.push(chunk.toString()));
      proc.send({
        type: 'init',
        sessionId: SID_1,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'pi',
        cliPathOverride: fakePi,
        backendType: 'tmux',
        prompt: '',
        larkAppId: 'app_test',
        larkAppSecret: 'test-only',
        ...initOverrides,
      } satisfies DaemonToWorker);
      return { proc, messages, logs };
    };

    const run1 = startWorker();
    child = run1.proc;
    await waitUntil(() => run1.messages.some(m => m.type === 'prompt_ready'), run1.logs, 'initial prompt_ready', 45_000);

    // Turn 1 in original session SID_1.
    child.send({ type: 'message', content: 'hello one', turnId: 'turn-1' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'final_output' && m.turnId === 'turn-1'),
      run1.logs,
      'turn-1 final_output',
    );
    expect(finalOutputContent(run1.messages, 'turn-1')).toContain(
      `reply[${SID_1.slice(0, 8)}]:`,
    );

    // Passthrough `/new`: fake Pi switches to SID_2 WITHOUT creating SID_2's JSONL yet.
    child.send({ type: 'raw_input', content: '/new', turnId: 'turn-new-1' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'cli_session_id' && m.cliSessionId === SID_2),
      run1.logs,
      'cli_session_id SID_2 after /new',
    );

    // Turn 2 after `/new`: fake Pi creates SID_2's JSONL lazily on this message.
    child.send({ type: 'message', content: 'hello two', turnId: 'turn-2' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'final_output' && m.turnId === 'turn-2'),
      run1.logs,
      'turn-2 final_output after /new',
    );
    expect(finalOutputContent(run1.messages, 'turn-2')).toContain(
      `reply[${SID_2.slice(0, 8)}]:`,
    );

    // Second `/new` (`SID_2 -> SID_3`) followed immediately by `/resume-existing` (`SID_3 -> SID_EXISTING`).
    child.send({ type: 'raw_input', content: '/new', turnId: 'turn-new-2' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'cli_session_id' && m.cliSessionId === SID_3),
      run1.logs,
      'cli_session_id SID_3 after second /new',
    );

    child.send({ type: 'raw_input', content: '/resume-existing', turnId: 'turn-resume-existing' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'cli_session_id' && m.cliSessionId === SID_EXISTING),
      run1.logs,
      'cli_session_id SID_EXISTING after /resume',
    );

    // Turn 3 in resumed existing session: must deliver ONLY turn-3 and NOT replay old history.
    child.send({ type: 'message', content: 'hello three', turnId: 'turn-3' } satisfies DaemonToWorker);
    await waitUntil(
      () => run1.messages.some(m => m.type === 'final_output' && m.turnId === 'turn-3'),
      run1.logs,
      'turn-3 final_output after /resume',
    );
    expect(finalOutputContent(run1.messages, 'turn-3')).toContain(
      `reply[${SID_EXISTING.slice(0, 8)}]:`,
    );
    expect(run1.messages.some(m => m.type === 'final_output' && typeof m.content === 'string' && m.content.includes('old history answer'))).toBe(false);
    expect(run1.messages.some(m => m.type === 'turn_terminal' && m.errorCode === 'no_transcript_start')).toBe(false);

    // Tear down worker 1 and verify cold resume uses the final persisted cliSessionId
    // (SID_EXISTING) without replaying prior history.
    const persistedIds = run1.messages
      .filter((m): m is Extract<WorkerToDaemon, { type: 'cli_session_id' }> => m.type === 'cli_session_id')
      .map(m => m.cliSessionId);
    const finalPersistedId = persistedIds.at(-1);
    expect(finalPersistedId).toBe(SID_EXISTING);

    const stopped = new Promise<void>(done => run1.proc.once('exit', () => done()));
    run1.proc.kill('SIGKILL');
    await stopped;
    // A cold resume needs a cold CLI as well as a new worker. Leaving the
    // persistent pane alive would correctly reattach and never emit resume argv.
    killWorkerTmuxSession(TmuxBackend.sessionName(SID_1));

    const run2 = startWorker({ resume: true, cliSessionId: finalPersistedId });
    child = run2.proc;
    await waitUntil(() => run2.messages.some(m => m.type === 'prompt_ready'), run2.logs, 'resumed prompt_ready', 45_000);
    const resumedArgv = JSON.parse(readFileSync(argvLogPath, 'utf8')) as string[];
    expect(resumedArgv[resumedArgv.indexOf('--session-id') + 1]).toBe(finalPersistedId);

    child.send({ type: 'message', content: 'hello after restart', turnId: 'turn-4' } satisfies DaemonToWorker);
    await waitUntil(
      () => run2.messages.some(m => m.type === 'final_output' && m.turnId === 'turn-4'),
      run2.logs,
      'turn-4 final_output after cold resume',
    );
    expect(finalOutputContent(run2.messages, 'turn-4')).toContain(
      `reply[${SID_EXISTING.slice(0, 8)}]:`,
    );
    expect(run2.messages.some(m => m.type === 'final_output' && typeof m.content === 'string' && m.content.includes('old history answer'))).toBe(false);
  }, 90_000);

  it('retires an in-flight mid-turn owner on /new so turn_terminal and prompt_ready never wedge', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-midturn-'));
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const bucket = join(root, '.pi', 'agent', 'sessions', `--${workDir.replace(/^\//, '').replace(/\//g, '-')}--`);
    const existingFile = join(bucket, `2026-12-15T00-00-00-000Z_${SID_EXISTING}.jsonl`);
    mkdirSync(bucket, { recursive: true });

    const argvLogPath = join(root, 'argv.json');
    const fakePi = createFakePi(root, bucket, argvLogPath, [SID_2], existingFile);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const proc = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: SID_1,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'test-only',
        BOTMUX_TIME_SCALE: '0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child = proc;
    proc.on('message', (raw) => messages.push(raw as WorkerToDaemon));
    proc.stdout?.on('data', chunk => logs.push(chunk.toString()));
    proc.stderr?.on('data', chunk => logs.push(chunk.toString()));
    proc.send({
      type: 'init',
      sessionId: SID_1,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'test-only',
    } satisfies DaemonToWorker);

    await waitUntil(() => messages.some(m => m.type === 'prompt_ready'), logs, 'initial prompt_ready', 45_000);

    // Turn 1 starts a toolUse loop and never writes an assistant_final.
    proc.send({ type: 'message', content: 'midturn-hang', turnId: 'turn-1' } satisfies DaemonToWorker);
    await waitUntil(
      () => logs.some(l => l.includes('Codex bridge fresh-empty:')),
      logs,
      'turn-1 transcript bound',
    );
    // Let one bridge tick ingest turn-1's user + toolUse + toolResult records.
    await new Promise(done => setTimeout(done, 250));

    const readyCountBeforeNew = messages.filter(m => m.type === 'prompt_ready').length;

    // Send `/new` mid-turn: Pi aborts Turn 1 without assistant_final and lazily switches to SID_2.
    proc.send({ type: 'raw_input', content: '/new', turnId: 'turn-new-mid' } satisfies DaemonToWorker);

    await waitUntil(
      () => messages.some(m => m.type === 'cli_session_id' && m.cliSessionId === SID_2),
      logs,
      'cli_session_id SID_2 after mid-turn /new',
    );
    await waitUntil(
      () => messages.some(m => m.type === 'turn_terminal' && m.turnId === 'turn-1'),
      logs,
      'turn-1 retired turn_terminal',
    );
    await waitUntil(
      () => messages.some(m => m.type === 'turn_terminal' && m.turnId === 'turn-new-mid'),
      logs,
      'turn-new-mid passthrough turn_terminal',
    );
    await waitUntil(
      () => messages.filter(m => m.type === 'prompt_ready').length > readyCountBeforeNew,
      logs,
      'prompt_ready after mid-turn /new',
    );

    expect(messages.find(m => m.type === 'turn_terminal' && m.turnId === 'turn-1')).toMatchObject({
      status: 'ambiguous',
      errorCode: 'pi_session_rotated',
    });

    // Follow-up Turn 2 in SID_2 must deliver cleanly.
    proc.send({ type: 'message', content: 'hello after midturn new', turnId: 'turn-2' } satisfies DaemonToWorker);
    await waitUntil(
      () => messages.some(m => m.type === 'final_output' && m.turnId === 'turn-2'),
      logs,
      'turn-2 final_output after mid-turn /new',
    );
    expect(finalOutputContent(messages, 'turn-2')).toContain(
      `reply[${SID_2.slice(0, 8)}]:`,
    );
  }, 90_000);

  it('retires queued unstarted owners on /new instead of letting them claim a same-text turn in the new session', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-queued-rotation-'));
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const bucket = join(root, '.pi', 'agent', 'sessions', `--${workDir.replace(/^\//, '').replace(/\//g, '-')}--`);
    const existingFile = join(bucket, `2026-12-15T00-00-00-000Z_${SID_EXISTING}.jsonl`);
    mkdirSync(bucket, { recursive: true });
    const originalFile = join(bucket, `2026-12-16T00-00-00-000Z_${SID_1}.jsonl`);
    const fakePi = createFakePi(root, bucket, join(root, 'argv.json'), [SID_2], existingFile);
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const proc = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: SID_1,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'test-only',
        BOTMUX_TIME_SCALE: '0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child = proc;
    proc.on('message', raw => messages.push(raw as WorkerToDaemon));
    proc.stdout?.on('data', chunk => logs.push(chunk.toString()));
    proc.stderr?.on('data', chunk => logs.push(chunk.toString()));
    proc.send({
      type: 'init', sessionId: SID_1, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir: workDir, cliId: 'pi', cliPathOverride: fakePi, backendType: 'tmux',
      prompt: '', larkAppId: 'app_test', larkAppSecret: 'test-only',
    } satisfies DaemonToWorker);
    await waitUntil(() => messages.some(m => m.type === 'prompt_ready'), logs, 'initial prompt_ready', 45_000);

    proc.send({ type: 'message', content: 'midturn-hang', turnId: 'turn-1' } satisfies DaemonToWorker);
    await waitUntil(() => logs.some(l => l.includes('Codex bridge fresh-empty:')), logs, 'turn-1 transcript bound');
    proc.send({ type: 'message', content: 'queued-repeat', turnId: 'turn-2' } satisfies DaemonToWorker);
    await waitUntil(
      () => existsSync(originalFile) && readFileSync(originalFile, 'utf8').includes('botmux-input-queued'),
      logs,
      'turn-2 native steering marker',
    );
    await new Promise(done => setTimeout(done, 300));

    proc.send({ type: 'raw_input', content: '/new', turnId: 'turn-new' } satisfies DaemonToWorker);
    await waitUntil(() => messages.some(m => m.type === 'cli_session_id' && m.cliSessionId === SID_2), logs, 'SID_2 rotation');
    for (const turnId of ['turn-1', 'turn-2', 'turn-new']) {
      await waitUntil(() => messages.some(m => m.type === 'turn_terminal' && m.turnId === turnId), logs, `${turnId} terminal`);
    }
    for (const turnId of ['turn-1', 'turn-2']) {
      expect(messages.find(m => m.type === 'turn_terminal' && m.turnId === turnId)).toMatchObject({
        status: 'ambiguous', errorCode: 'pi_session_rotated',
      });
    }

    // The same text is a NEW native turn in SID_2. It must not revive turn-2,
    // which was accepted only as steering input in the retired conversation.
    proc.send({ type: 'message', content: 'queued-repeat', turnId: 'turn-3' } satisfies DaemonToWorker);
    await waitUntil(() => messages.some(m => m.type === 'final_output' && m.turnId === 'turn-3'), logs, 'turn-3 final');
    expect(finalOutputContent(messages, 'turn-3')).toContain(`reply[${SID_2.slice(0, 8)}]: queued-repeat`);
    expect(messages.some(m => m.type === 'final_output' && m.turnId === 'turn-2')).toBe(false);
  }, 90_000);
});
