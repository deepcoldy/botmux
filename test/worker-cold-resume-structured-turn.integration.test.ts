import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killProcessTree } from './helpers/process-tree.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { drainGrokUpdates } from '../src/services/grok-transcript.js';
import { mtrSessionIdForBotmuxSession } from '../src/adapters/cli/mtr.js';
import { preferredManagedTmuxSocket } from '../src/adapters/backend/tmux-socket.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { killPrivateTmuxServerSettled } from '../scripts/test-process-reaper.mjs';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

let child: ChildProcess | undefined;
let root: string | undefined;
let workerTmuxEnv: NodeJS.ProcessEnv | undefined;

afterEach(async () => {
  if (child) await killProcessTree(child);
  child = undefined;
  if (root && workerTmuxEnv) {
    const errors = cleanupPrivateTmuxRoot(root, workerTmuxEnv, ['default', 'botmux'], {
      registryRoot: process.env.BOTMUX_TMUX_SERVER_LOG ? dirname(process.env.BOTMUX_TMUX_SERVER_LOG) : undefined,
    });
    if (errors.length) throw new Error(errors.join('\n'));
  }
  workerTmuxEnv = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function waitUntil(check: () => boolean, logs: string[], timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child?.exitCode !== null || child?.signalCode !== null) {
      throw new Error(`Worker exited\n${logs.join('')}`);
    }
    await new Promise(done => setTimeout(done, 20));
  }
  throw new Error(`Timed out\n${logs.join('')}`);
}

function grokUpdate(sessionId: string, update: object, timestamp: number): string {
  return JSON.stringify({
    method: 'session/update',
    params: { sessionId, update },
    timestamp,
  });
}

describe('structured bridge cold-resume ownership', () => {
  it('drops only the journal-restored turn when Grok accepts a new argv prompt during recovery', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-cold-resume-grok-'));
    const sessionDataDir = join(root, 'session');
    const workDir = join(root, 'work');
    const grokHome = join(root, '.grok');
    const botmuxSessionId = randomUUID();
    const nativeSessionId = randomUUID();
    const oldPrompt = 'interrupted prompt from the previous process';
    const newPrompt = 'new cold-resume prompt';
    const oldAt = Date.now() - 5_000;
    const nativeDir = join(grokHome, 'sessions', encodeURIComponent(workDir), nativeSessionId);
    const updatesPath = join(nativeDir, 'updates.jsonl');
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(nativeDir, 'summary.json'), `${JSON.stringify({ session_id: nativeSessionId })}\n`);
    writeFileSync(updatesPath, `${grokUpdate(nativeSessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: oldPrompt },
    }, oldAt)}\n`);
    const marksDir = join(sessionDataDir, 'turn-marks');
    mkdirSync(marksDir, { recursive: true });
    writeFileSync(join(marksDir, `${botmuxSessionId}.json.structured`), `${JSON.stringify({
      version: 1,
      pending: [{
        turnId: 'om_old',
        markTimeMs: oldAt,
        fingerprint: oldPrompt,
        jsonlPath: updatesPath,
        offsetAtMark: 0,
      }],
    })}\n`);

    const fakeGrok = join(root, 'fake-grok');
    const capturedPromptPath = join(root, 'captured-prompt.txt');
    // The worker attaches its PTY reader after spawn. A single timed redraw
    // can be lost on a slow startup, before the test reaches recovery.
    const workerReadyPath = join(root, 'worker-ready');
    writeFileSync(fakeGrok, `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(capturedPromptPath)}, process.argv.at(-1) || '');
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(workerReadyPath)})) return;
  clearInterval(timer);
  process.stdout.write('❯ ready\\n');
}, 20);
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeGrok, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: workerTmuxEnv = privateTmuxEnv(root!, {
        ...process.env,
        HOME: root,
        GROK_HOME: grokHome,
        SESSION_DATA_DIR: sessionDataDir,
        BOTMUX_SESSION_ID: botmuxSessionId,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'test-only',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'ready') writeFileSync(workerReadyPath, '');
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.send({
      type: 'init',
      sessionId: botmuxSessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'grok',
      cliPathOverride: fakeGrok,
      cliSessionId: nativeSessionId,
      resume: true,
      backendType: 'tmux', launchShell: '/bin/sh',
      prompt: newPrompt,
      larkAppId: 'app_test',
      larkAppSecret: 'test-only',
      turnId: 'om_new',
    } satisfies DaemonToWorker);

    await waitUntil(() => logs.join('').includes('Cleared 1 stale structured turn(s)'), logs);
    expect(logs.join('')).not.toContain('Cleared 2 stale structured turn(s)');
    await new Promise(done => setTimeout(done, 500));
    const attachedUpdatesPath = logs.join('').match(
      /Structured bridge baseline-existing recovered: (.+?) \(history=/,
    )?.[1];
    expect(attachedUpdatesPath).toBeTruthy();
    const priorOffset = statSync(attachedUpdatesPath!).size;
    const nativePrompt = readFileSync(capturedPromptPath, 'utf8');
    expect(nativePrompt).toContain(newPrompt);
    const newAt = Date.now();
    appendFileSync(attachedUpdatesPath!, [
      grokUpdate(nativeSessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: nativePrompt },
      }, newAt),
      grokUpdate(nativeSessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'new answer' },
      }, newAt + 1),
      grokUpdate(nativeSessionId, {
        sessionUpdate: 'turn_completed',
        stop_reason: 'end_turn',
      }, newAt + 2),
    ].join('\n') + '\n');
    expect(drainGrokUpdates(attachedUpdatesPath!, priorOffset).events.map(event => event.kind))
      .toEqual(['user', 'assistant_final']);
    await waitUntil(() => messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_new'), logs);
    expect(messages.filter(message => message.type === 'turn_terminal'
      && message.turnId === 'om_new')).toMatchObject([
      { status: 'completed' },
    ]);
    expect(messages.filter(message => message.type === 'final_output'
      && message.turnId === 'om_new')).toMatchObject([
      { content: 'new answer' },
    ]);
  }, 30_000);

  it('releases the restored stale turn when its boundary is outside the 16MB restart-scan tail', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-cold-resume-grok-tail-'));
    const sessionDataDir = join(root, 'session');
    const workDir = join(root, 'work');
    const grokHome = join(root, '.grok');
    const botmuxSessionId = randomUUID();
    const nativeSessionId = randomUUID();
    const oldPrompt = 'interrupted prompt beyond the scan tail';
    const newPrompt = 'new cold-resume prompt';
    const followUp = 'follow-up after cold recovery';
    const oldAt = Date.now() - 5_000;
    const nativeDir = join(grokHome, 'sessions', encodeURIComponent(workDir), nativeSessionId);
    const updatesPath = join(nativeDir, 'updates.jsonl');
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(nativeDir, 'summary.json'), `${JSON.stringify({ session_id: nativeSessionId })}\n`);
    // ~19MB of records the Grok drainer maps to NO events: the dead turn's
    // user record stays outside scanRestartInterruption's 16MB tail window,
    // while journal recovery (offsetAtMark=0) still restores it as started.
    const pad = 'x'.repeat(900);
    const records = [grokUpdate(nativeSessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: oldPrompt },
    }, oldAt)];
    for (let index = 0; index < 19_000; index++) {
      records.push(grokUpdate(nativeSessionId, {
        sessionUpdate: 'probe_filler_ignored', index, pad,
      }, oldAt + 1 + index));
    }
    writeFileSync(updatesPath, records.join('\n') + '\n');
    expect(statSync(updatesPath).size).toBeGreaterThan(17 * 1024 * 1024);
    const marksDir = join(sessionDataDir, 'turn-marks');
    mkdirSync(marksDir, { recursive: true });
    writeFileSync(join(marksDir, `${botmuxSessionId}.json.structured`), `${JSON.stringify({
      version: 1,
      pending: [{
        turnId: 'om_old',
        markTimeMs: oldAt,
        fingerprint: oldPrompt,
        jsonlPath: updatesPath,
        offsetAtMark: 0,
      }],
    })}\n`);

    const fakeGrok = join(root, 'fake-grok');
    const capturedInputPath = join(root, 'captured-input.txt');
    writeFileSync(fakeGrok, `#!/usr/bin/env node
const { writeFileSync, appendFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(capturedInputPath)}, '');
process.stdin.on('data', chunk => appendFileSync(${JSON.stringify(capturedInputPath)}, chunk.toString()));
setTimeout(() => process.stdout.write('❯ ready\\n'), 300);
[700, 1100, 1500].forEach(ms => setTimeout(() => process.stdout.write('❯ ready\\n'), ms));
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeGrok, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: workerTmuxEnv = privateTmuxEnv(root!, {
        ...process.env,
        HOME: root,
        GROK_HOME: grokHome,
        SESSION_DATA_DIR: sessionDataDir,
        BOTMUX_SESSION_ID: botmuxSessionId,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'test-only',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.send({
      type: 'init',
      sessionId: botmuxSessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'grok',
      cliPathOverride: fakeGrok,
      cliSessionId: nativeSessionId,
      resume: true,
      backendType: 'tmux', launchShell: '/bin/sh',
      prompt: newPrompt,
      larkAppId: 'app_test',
      larkAppSecret: 'test-only',
      turnId: 'om_new',
    } satisfies DaemonToWorker);

    // The tail scan cannot see the dead turn boundary; journal evidence must
    // synthesise the interruption so the first prompt releases the stale turn.
    await waitUntil(() => messages.some(message => message.type === 'prompt_ready'), logs, 20_000);
    const text = logs.join('');
    expect(text).toContain('Cleared 1 stale structured turn(s)');
    expect(text).not.toContain('Cleared 2 stale structured turn(s)');
    expect(messages.some(message => message.type === 'user_notify')).toBe(true);

    child.send({ type: 'message', content: followUp, turnId: 'om_followup' } satisfies DaemonToWorker);
    await waitUntil(() => {
      try { return readFileSync(capturedInputPath, 'utf8').includes(followUp); }
      catch { return false; }
    }, logs, 20_000);
  }, 45_000);

  it('binds a fresh Grok argv catalog at its exact user record and suppresses it on the next cold resume', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-grok-argv-catalog-'));
    const sessionDataDir = join(root, 'session');
    const workDir = join(root, 'work');
    const grokHome = join(root, '.grok');
    const botmuxSessionId = randomUUID();
    const nativeSessionId = botmuxSessionId;
    const skillSource = join(root, 'skill-source');
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(skillSource, { recursive: true });
    writeFileSync(join(skillSource, 'SKILL.md'),
      '---\nname: argv-catalog-demo\ndescription: Exact opening delivery\n---\n# Demo\n');
    // Write the real on-disk registry fixture without changing the test process's
    // HOME. Both worker generations read this same registry through their HOME.
    const skill = {
      id: 'argv-catalog-demo', name: 'argv-catalog-demo', description: 'Exact opening delivery',
      tags: [], rootDir: skillSource, entrypoint: 'SKILL.md',
      source: { type: 'local-link', path: skillSource },
      installedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const registry = join(root, '.botmux', 'skills', 'registry.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, `${JSON.stringify({ schemaVersion: 1, skills: { [skill.name]: skill } })}\n`);

    const capturedPromptPath = join(root, 'captured-prompt.txt');
    const fakeGrok = join(root, 'fake-grok.cjs');
    writeFileSync(fakeGrok, `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const prompt = process.argv.at(-1) || '';
writeFileSync(${JSON.stringify(capturedPromptPath)}, prompt);
const sidIndex = process.argv.indexOf('--session-id');
const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : ${JSON.stringify(nativeSessionId)};
const dir = join(${JSON.stringify(grokHome)}, 'sessions', encodeURIComponent(${JSON.stringify(workDir)}), sid);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'summary.json'), JSON.stringify({ session_id: sid }) + '\\n');
const records = [
  { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'opening completed' } },
  { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' },
];
writeFileSync(join(dir, 'updates.jsonl'), records.map((update, index) => JSON.stringify({
  method: 'session/update', params: { sessionId: sid, update }, timestamp: Date.now() + index,
})).join('\\n') + '\\n');
process.stdout.write('❯ ready\\n');
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeGrok, 0o755);

    const start = (init: DaemonToWorker) => {
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: workerTmuxEnv = privateTmuxEnv(root!, {
          ...process.env, HOME: root, GROK_HOME: grokHome, SESSION_DATA_DIR: sessionDataDir,
          BOTMUX_SESSION_ID: botmuxSessionId, LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.on('message', raw => messages.push(raw as WorkerToDaemon));
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      child.send(init);
      return { messages, logs };
    };
    const baseInit = {
      sessionId: botmuxSessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: workDir,
      cliId: 'grok', cliPathOverride: fakeGrok, backendType: 'tmux', launchShell: '/bin/sh', larkAppId: 'app_test',
      larkAppSecret: 'test-only', skillPolicy: { include: ['skill:argv-catalog-demo'] },
    } as const;

    const first = start({
      ...baseInit, type: 'init', prompt: 'opening catalog probe', turnId: 'om_opening',
    });
    await waitUntil(() => first.messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_opening'), first.logs);
    expect(readFileSync(capturedPromptPath, 'utf8')).toContain('<botmux_skills');
    const nativeIndex = first.messages.findIndex(message => message.type === 'cli_session_id');
    const catalogIndex = first.messages.findIndex(message => message.type === 'delivered_prompt_catalog');
    expect(nativeIndex).toBeGreaterThanOrEqual(0);
    expect(catalogIndex).toBeGreaterThan(nativeIndex);
    const native = first.messages[nativeIndex]!;
    const catalog = first.messages[catalogIndex]!;
    expect(native).toMatchObject({ cliSessionId: nativeSessionId, turnId: 'om_opening' });
    expect(catalog).toMatchObject({ cliId: 'grok', cliSessionId: nativeSessionId });
    expect(typeof (catalog as Extract<WorkerToDaemon, { type: 'delivered_prompt_catalog' }>).skillCatalogFingerprint)
      .toBe('string');
    expect(first.messages.filter(message => message.type === 'delivered_prompt_catalog')).toHaveLength(1);

    await killProcessTree(child!);
    // Killing the worker does not kill its persistent pane. Prove the old
    // private server is gone so the second generation really cold-resumes
    // instead of reattaching to the opening CLI that only captures argv.
    const stopped = killPrivateTmuxServerSettled('tmux', join(root!, `tmux-${process.getuid?.() ?? 0}`,
      preferredManagedTmuxSocket(workerTmuxEnv!) ?? 'default'), {
      env: workerTmuxEnv!,
      ...(process.env.BOTMUX_TMUX_SERVER_LOG ? { registryRoot: dirname(process.env.BOTMUX_TMUX_SERVER_LOG) } : {}),
    });
    expect(stopped.tmuxFailed, JSON.stringify(stopped)).toEqual([]);
    expect(stopped.ok, JSON.stringify(stopped)).toBe(true);
    child = undefined;
    const second = start({
      ...baseInit, type: 'init', prompt: 'cold resume continuation', turnId: 'om_resume', resume: true,
      cliSessionId: nativeSessionId,
      deliveredPromptCatalog: {
        cliId: 'grok', cliSessionId: nativeSessionId,
        skillCatalogFingerprint: (catalog as Extract<WorkerToDaemon, { type: 'delivered_prompt_catalog' }>).skillCatalogFingerprint,
      },
    });
    await waitUntil(() => {
      try { return readFileSync(capturedPromptPath, 'utf8').includes('cold resume continuation'); }
      catch { return false; }
    }, second.logs);
    const resumedPrompt = readFileSync(capturedPromptPath, 'utf8');
    expect(resumedPrompt).toContain('cold resume continuation');
    expect(resumedPrompt).not.toContain('<botmux_skills_refresh>');
  }, 60_000);

  it('binds an MTR argv catalog only after its real SQLite opening user record arrives', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-mtr-argv-catalog-'));
    const sessionDataDir = join(root, 'session');
    const workDir = join(root, 'work');
    const botmuxSessionId = randomUUID();
    const nativeSessionId = mtrSessionIdForBotmuxSession(botmuxSessionId);
    const skillSource = join(root, 'skill-source');
    mkdirSync(sessionDataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(skillSource, { recursive: true });
    writeFileSync(join(skillSource, 'SKILL.md'),
      '---\nname: mtr-argv-catalog-demo\ndescription: SQLite opening delivery\n---\n# Demo\n');
    const skill = {
      id: 'mtr-argv-catalog-demo', name: 'mtr-argv-catalog-demo', description: 'SQLite opening delivery',
      tags: [], rootDir: skillSource, entrypoint: 'SKILL.md',
      source: { type: 'local-link', path: skillSource },
      installedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const registry = join(root, '.botmux', 'skills', 'registry.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, `${JSON.stringify({ schemaVersion: 1, skills: { [skill.name]: skill } })}\n`);

    const dbPath = join(root, '.local', 'share', 'opencode', 'mtr.db');
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = openDatabaseSyncNow(dbPath)!;
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session (id, directory, time_updated) VALUES (?, ?, 0)').run(nativeSessionId, workDir);
    db.close();

    const capturedPromptPath = join(root, 'captured-prompt.txt');
    const fakeMtr = join(root, 'fake-mtr.cjs');
    writeFileSync(fakeMtr, `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const index = process.argv.indexOf('--prompt');
writeFileSync(${JSON.stringify(capturedPromptPath)}, index >= 0 ? process.argv[index + 1] || '' : '');
process.stdout.write('ready\\n');
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeMtr, 0o755);
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: workerTmuxEnv = privateTmuxEnv(root!, {
        ...process.env, HOME: root, SESSION_DATA_DIR: sessionDataDir, BOTMUX_SESSION_ID: botmuxSessionId,
        LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.send({
      type: 'init', sessionId: botmuxSessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir: workDir, cliId: 'mtr', cliPathOverride: fakeMtr, backendType: 'tmux', launchShell: '/bin/sh',
      prompt: 'MTR opening catalog probe', larkAppId: 'app_test', larkAppSecret: 'test-only',
      turnId: 'om_mtr_opening', skillPolicy: { include: ['skill:mtr-argv-catalog-demo'] },
    } satisfies DaemonToWorker);
    await waitUntil(() => {
      try { return readFileSync(capturedPromptPath, 'utf8').includes('<botmux_skills'); }
      catch { return false; }
    }, logs);
    // The store has a session but no opening row yet: attach alone is not proof.
    await waitUntil(() => logs.join('').includes('MTR bridge fresh-empty:'), logs);
    expect(messages.some(message => message.type === 'delivered_prompt_catalog')).toBe(false);

    const prompt = readFileSync(capturedPromptPath, 'utf8');
    const now = Date.now();
    const write = openDatabaseSyncNow(dbPath)!;
    const insertMessage = write.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    );
    const insertPart = write.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertMessage.run('msg_user', nativeSessionId, now, now, JSON.stringify({ role: 'user', time: { created: now } }));
    insertPart.run('part_user', 'msg_user', nativeSessionId, now, now,
      JSON.stringify({ type: 'text', text: prompt }));
    insertMessage.run('msg_assistant', nativeSessionId, now + 1, now + 2, JSON.stringify({
      role: 'assistant', finish: 'stop', time: { created: now + 1, completed: now + 2 },
    }));
    insertPart.run('part_assistant', 'msg_assistant', nativeSessionId, now + 1, now + 2,
      JSON.stringify({ type: 'text', text: 'MTR opening completed' }));
    write.close();

    await waitUntil(() => messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_mtr_opening'), logs);
    const nativeIndex = messages.findIndex(message => message.type === 'cli_session_id');
    const catalogIndex = messages.findIndex(message => message.type === 'delivered_prompt_catalog');
    expect(nativeIndex).toBeGreaterThanOrEqual(0);
    expect(catalogIndex).toBeGreaterThan(nativeIndex);
    expect(messages[nativeIndex]).toMatchObject({ cliSessionId: nativeSessionId, turnId: 'om_mtr_opening' });
    expect(messages[catalogIndex]).toMatchObject({ cliId: 'mtr', cliSessionId: nativeSessionId });
    expect(typeof (messages[catalogIndex] as Extract<WorkerToDaemon, {
      type: 'delivered_prompt_catalog'
    }>).skillCatalogFingerprint).toBe('string');
  }, 45_000);
});
