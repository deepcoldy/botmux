import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { antigravityTerminalStateDir, prepareAntigravityTerminalState } from '../src/services/antigravity-acp-state.js';
import { saveAntigravityAccount } from '../src/services/antigravity-accounts.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const children = new Set<ChildProcess>();
const pidFiles = new Set<string>();
const roots = new Set<string>();

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, logs: string[], timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error(`Timed out waiting for worker condition\n${logs.join('').slice(-6000)}`);
}

afterEach(async () => {
  await Promise.all([...children].map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(done => {
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 3_000);
      child.once('exit', () => { clearTimeout(killer); done(); });
      if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
      else child.kill('SIGTERM');
    });
  }));
  children.clear();
  for (const file of pidFiles) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
      const pid = Number(line);
      if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
      }
    }
  }
  pidFiles.clear();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function createFakeAgy(root: string, opts: {
  leakLog: string;
  launchLog: string;
  pidFile: string;
  nativeIdsBySession: Record<string, string>;
}): string {
  const script = join(root, 'fake-agy');
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(script, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.17'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(opts.pidFile)}, process.pid + '\\n');
const args = process.argv.slice(2);
const after = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const appDataDir = after('--app_data_dir');
const logFile = after('--log-file');
const resumedCid = after('--conversation');
const sessionId = process.env.BOTMUX_SESSION_ID || 'unknown';
const stateDir = path.join(${JSON.stringify(root)}, '.gemini', appDataDir || 'antigravity-cli');
const convDir = path.join(stateDir, 'conversations');
fs.mkdirSync(convDir, { recursive: true });
fs.appendFileSync(${JSON.stringify(opts.launchLog)}, JSON.stringify({
  sessionId,
  appDataDir: appDataDir || null,
  resumedCid: resumedCid || null,
  isolatedTokenVisible: fs.existsSync(path.join(stateDir, 'antigravity-oauth-token')),
  isolatedToken: fs.existsSync(path.join(stateDir, 'antigravity-oauth-token'))
    ? fs.readFileSync(path.join(stateDir, 'antigravity-oauth-token'), 'utf8')
    : null,
}) + '\\n');

// Mimic agy server.go:5311 startup restart-resumption: any *.running marker in
// THIS process's appDataDir/conversations/ gets resumed under THIS process's BOTMUX_SESSION_ID.
for (const entry of fs.readdirSync(convDir)) {
  if (!entry.endsWith('.running')) continue;
  const owner = fs.readFileSync(path.join(convDir, entry), 'utf8').trim();
  if (owner !== sessionId) {
    fs.appendFileSync(${JSON.stringify(opts.leakLog)}, JSON.stringify({
      foreignOwner: owner,
      hijackedBySessionId: sessionId,
      marker: entry,
      stateDir,
    }) + '\\n');
  }
}

const idMap = ${JSON.stringify(opts.nativeIdsBySession)};
const nativeId = resumedCid || idMap[sessionId] || '99999999-9999-4999-8999-999999999999';
const logsDir = path.join(stateDir, 'brain', nativeId, '.system_generated', 'logs');
const historyPath = path.join(stateDir, 'history.jsonl');
fs.mkdirSync(logsDir, { recursive: true });
const drawReady = () => process.stdout.write('\\x1b[2J\\x1b[H────────\\r\\n>\\r\\n────────\\r\\n? for shortcuts\\r\\n');
process.stdin.setRawMode?.(true);
setTimeout(drawReady, 100);
let buf = '';
let step = 10;
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let at;
  while ((at = buf.indexOf('\\r')) >= 0) {
    const payload = buf.slice(0, at).replace(/\\x1b\\[20[01]~/g, '').trim();
    buf = buf.slice(at + 1);
    if (!payload) continue;
    // Mark this conversation active/running (like a pending schedule timer).
    fs.writeFileSync(path.join(convDir, nativeId + '.running'), sessionId + '\\n');
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, 'I1204 12:00:00.000001 100 conversation_manager.go:1282] Streaming conversation ' + nativeId + '\\n');
    }
    fs.appendFileSync(historyPath, JSON.stringify({ display: payload, workspace: process.cwd(), timestamp: Date.now() }) + '\\n');
    const records = [
      { step_index: step++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' },
      { step_index: step++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'reply-from-' + sessionId + ':' + payload },
    ].map(r => JSON.stringify(r) + '\\n').join('');
    fs.appendFileSync(path.join(logsDir, 'transcript.jsonl'), records);
    fs.appendFileSync(path.join(logsDir, 'transcript_full.jsonl'), records);
    setTimeout(drawReady, 150);
  }
});
setInterval(() => {}, 1_000);
`);
  chmodSync(script, 0o755);
  return script;
}

function spawnWorker(root: string, fakeCli: string, opts: {
  sessionId: string;
  prompt: string;
  turnId: string;
  resume?: boolean;
  cliSessionId?: string;
  allowSharedResumeImport?: boolean;
  extraEnv?: Record<string, string>;
}) {
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: opts.sessionId,
      BOTMUX_TIME_SCALE: '0.05',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
      ...opts.extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init',
    sessionId: opts.sessionId,
    chatId: 'oc_test',
    rootMessageId: `om_${opts.sessionId}`,
    workingDir: dataDir,
    cliId: 'antigravity',
    cliPathOverride: fakeCli,
    backendType: 'tmux',
    promptInjection: 'none',
    resume: opts.resume ?? false,
    ...(opts.cliSessionId ? { cliSessionId: opts.cliSessionId } : {}),
    ...(opts.allowSharedResumeImport ? { allowSharedResumeImport: true } : {}),
    prompt: opts.prompt,
    turnId: opts.turnId,
    larkAppId: 'app_test',
    larkAppSecret: 'secret',
  } satisfies DaemonToWorker);
  return { child, messages, logs };
}

describe('worker Antigravity default terminal state isolation', () => {
  it('prevents a newly spawned terminal topic from resuming a sibling topic running task under its own BOTMUX_SESSION_ID', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-term-iso-'));
    roots.add(root);
    const shared = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(join(shared, 'cache'), { recursive: true });
    writeFileSync(join(shared, 'settings.json'), '{"trustedWorkspaces":[]}\n');
    writeFileSync(join(shared, 'cache', 'onboarding.json'), '{"onboardingComplete":true}\n');

    const topicA = `topic-a-${randomUUID()}`;
    const topicB = `topic-b-${randomUUID()}`;
    const cidA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const cidB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const leakLog = join(root, 'leaks.jsonl');
    const launchLog = join(root, 'launches.jsonl');
    const pidFile = join(root, 'cli.pids');
    pidFiles.add(pidFile);
    const fakeCli = createFakeAgy(root, {
      leakLog,
      launchLog,
      pidFile,
      nativeIdsBySession: { [topicA]: cidA, [topicB]: cidB },
    });

    const workerA = spawnWorker(root, fakeCli, { sessionId: topicA, prompt: 'TURN_A', turnId: 'om_turn_a' });
    await waitFor(
      () => workerA.messages.some(m => m.type === 'final_output' && m.content.includes(`reply-from-${topicA}:TURN_A`)),
      workerA.logs,
    );
    expect(existsSync(join(antigravityTerminalStateDir(topicA, root), 'conversations', `${cidA}.running`))).toBe(true);

    // Launch sibling Topic B in the exact same HOME while Topic A's running marker is active.
    const workerB = spawnWorker(root, fakeCli, { sessionId: topicB, prompt: 'TURN_B', turnId: 'om_turn_b' });
    await waitFor(
      () => workerB.messages.some(m => m.type === 'final_output' && m.content.includes(`reply-from-${topicB}:TURN_B`)),
      workerB.logs,
    );

    // Zero cross-topic resumption!
    expect(existsSync(leakLog)).toBe(false);
    const launches = readFileSync(launchLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(launches.map(({ sessionId, appDataDir, resumedCid }: Record<string, unknown>) => ({
      sessionId, appDataDir, resumedCid,
    }))).toEqual([
      { sessionId: topicA, appDataDir: `antigravity-cli/botmux-terminal/${topicA}`, resumedCid: null },
      { sessionId: topicB, appDataDir: `antigravity-cli/botmux-terminal/${topicB}`, resumedCid: null },
    ]);
    // Shared store remains completely clean (no cross-topic history or running tasks leaked into shared root).
    expect(existsSync(join(shared, 'history.jsonl'))).toBe(false);
    expect(existsSync(join(shared, 'conversations'))).toBe(false);
  }, 60_000);

  it('migrates only the exact legacy conversation on cold resume, never imports foreign running tasks, and fails closed if isolated DB is lost', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-term-migrate-'));
    roots.add(root);
    const shared = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(join(shared, 'conversations'), { recursive: true });
    const legacyCid = 'cccccccc-3333-4333-8333-333333333333';
    const foreignCid = 'dddddddd-4444-4444-8444-444444444444';
    const legacyDbPath = join(shared, 'conversations', `${legacyCid}.db`);
    const db = openDatabaseSyncOrThrow(legacyDbPath);
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('legacy-wal')");
    } finally { db.close(); }
    const legacyBrain = join(shared, 'brain', legacyCid, '.system_generated', 'logs');
    mkdirSync(legacyBrain, { recursive: true });
    writeFileSync(join(legacyBrain, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nOLD_PROMPT\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'OLD_ANSWER' }),
    ].join('\n') + '\n');
    // Foreign sibling topic running task sitting in shared store.
    writeFileSync(join(shared, 'conversations', `${foreignCid}.running`), 'foreign-topic\n');

    const topicId = `legacy-resume-${randomUUID()}`;
    const leakLog = join(root, 'leaks.jsonl');
    const launchLog = join(root, 'launches.jsonl');
    const pidFile = join(root, 'cli.pids');
    pidFiles.add(pidFile);
    const fakeCli = createFakeAgy(root, { leakLog, launchLog, pidFile, nativeIdsBySession: {} });

    const w1 = spawnWorker(root, fakeCli, {
      sessionId: topicId,
      resume: true,
      cliSessionId: legacyCid,
      prompt: 'FOLLOWUP_AFTER_MIGRATE',
      turnId: 'om_migrate_1',
    });
    await waitFor(
      () => w1.messages.some(m => m.type === 'final_output' && m.content.includes(`reply-from-${topicId}:FOLLOWUP_AFTER_MIGRATE`)),
      w1.logs,
    );
    expect(existsSync(leakLog)).toBe(false);
    const isolatedDir = antigravityTerminalStateDir(topicId, root);
    expect(readdirSync(join(isolatedDir, 'conversations')).filter(f => f.endsWith('.db'))).toEqual([`${legacyCid}.db`]);
    const migratedDb = openDatabaseSyncOrThrow(join(isolatedDir, 'conversations', `${legacyCid}.db`), { readOnly: true });
    try {
      expect(migratedDb.prepare('SELECT text FROM steps').all()).toEqual([{ text: 'legacy-wal' }]);
    } finally { migratedDb.close(); }

    // Stop worker, delete the authoritative isolated DB while shared DB still exists,
    // and verify a subsequent cold resume fails closed instead of resurrecting stale global state.
    w1.child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
    await new Promise<void>(done => w1.child.once('exit', () => done()));
    rmSync(join(isolatedDir, 'conversations', `${legacyCid}.db`));

    const w2 = spawnWorker(root, fakeCli, {
      sessionId: topicId,
      resume: true,
      cliSessionId: legacyCid,
      prompt: 'SHOULD_FAIL_CLOSED',
      turnId: 'om_migrate_2',
    });
    await waitFor(
      () => w2.messages.some(m => m.type === 'error' && /stale global history/.test(m.message)),
      w2.logs,
    );
    expect(existsSync(join(isolatedDir, 'conversations', `${legacyCid}.db`))).toBe(false);
  }, 60_000);

  it('re-links restored live oauth token from managed account vault and honors one-shot /adopt shared import', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-term-p2-'));
    roots.add(root);
    // worker.ts resolves configuredBotmuxHome = dirname(SESSION_DATA_DIR) = root.
    const shared = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(join(shared, 'conversations'), { recursive: true });

    // Seed a managed account vault, then remove the live shared token before spawn
    // so only reconcileAntigravitySpawnAccount can restore it.
    const liveTokenPath = join(shared, 'antigravity-oauth-token');
    const tokenPayload = JSON.stringify({
      token: {
        access_token: 'restored-vault-access',
        token_type: 'Bearer',
        refresh_token: 'restored-vault-refresh',
        expiry: '2099-01-01T00:00:00Z',
        expires_in: 3599,
      },
      auth_method: 'consumer',
      id_token_email: 'pool@example.com',
    });
    writeFileSync(liveTokenPath, tokenPayload, { mode: 0o600 });
    saveAntigravityAccount('pool-primary', { homeDir: root, botmuxConfigDir: root, activate: true });
    rmSync(liveTokenPath);
    expect(existsSync(liveTokenPath)).toBe(false);

    // Pre-initialize topic store (.store-ready exists) and seed an external shared conversation for /adopt.
    const topicId = `adopt-pool-${randomUUID()}`;
    const isolatedDir = prepareAntigravityTerminalState({ home: root, sessionId: topicId });
    expect(existsSync(join(isolatedDir, '.store-ready'))).toBe(true);
    expect(existsSync(join(isolatedDir, 'antigravity-oauth-token'))).toBe(false);

    const adoptCid = 'eeeeeeee-5555-4555-8555-555555555555';
    const adoptDb = openDatabaseSyncOrThrow(join(shared, 'conversations', `${adoptCid}.db`));
    try {
      adoptDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps (text TEXT); INSERT INTO steps VALUES ('adopted-step')");
    } finally { adoptDb.close(); }

    const leakLog = join(root, 'leaks.jsonl');
    const launchLog = join(root, 'launches.jsonl');
    const pidFile = join(root, 'cli.pids');
    pidFiles.add(pidFile);
    const fakeCli = createFakeAgy(root, { leakLog, launchLog, pidFile, nativeIdsBySession: {} });

    const worker = spawnWorker(root, fakeCli, {
      sessionId: topicId,
      resume: true,
      cliSessionId: adoptCid,
      allowSharedResumeImport: true,
      prompt: 'TURN_AFTER_ADOPT',
      turnId: 'om_adopt_1',
    });
    await waitFor(
      () => worker.messages.some(m => m.type === 'final_output' && m.content.includes(`reply-from-${topicId}:TURN_AFTER_ADOPT`)),
      worker.logs,
    );

    // P2-2: live token restored by reconcileAntigravitySpawnAccount is visible inside the isolated dir before launch.
    const launches = readFileSync(launchLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(launches[0].isolatedTokenVisible).toBe(true);
    expect(launches[0].isolatedToken).toContain('restored-vault-access');

    // P2-1: one-shot allowSharedResumeImport was consumed; deleting the isolated DB and doing an in-worker restart fails closed.
    rmSync(join(isolatedDir, 'conversations', `${adoptCid}.db`));
    worker.child.send({ type: 'restart', attemptId: 'post-adopt-restart' } satisfies DaemonToWorker);
    await waitFor(
      () => worker.messages.some(m =>
        (m.type === 'restart_result' && m.attemptId === 'post-adopt-restart' && m.status === 'failed' && /stale global history/.test(m.error ?? ''))
        || (m.type === 'error' && /stale global history/.test(m.message))),
      worker.logs,
    );
    expect(existsSync(join(isolatedDir, 'conversations', `${adoptCid}.db`))).toBe(false);
  }, 60_000);
});
