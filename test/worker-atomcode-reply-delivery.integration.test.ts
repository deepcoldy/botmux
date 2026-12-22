import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { envWithPrivateLegacyTmuxProbe } from './helpers/tmux-fence.js';
import { killProcessTree } from './helpers/process-tree.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

interface FakeRunnerRecord {
  argv: string[];
  replyDeliveryEnv: string | null;
  appendSystemPromptEnv: string | null;
  receivedFrames: Array<{ content?: string; replyTurnId?: string; replyDispatchAttempt?: number }>;
}

function writeFakeAtomcodeRunner(runnerPath: string, recordPath: string, replyText: string): void {
  writeFileSync(runnerPath, `
import { renameSync, writeFileSync } from 'node:fs';
const recordPath = ${JSON.stringify(recordPath)};
let persistSeq = 0;
const record = {
  argv: process.argv.slice(2),
  replyDeliveryEnv: process.env.BOTMUX_REPLY_DELIVERY ?? null,
  appendSystemPromptEnv: process.env.BOTMUX_APPEND_SYSTEM_PROMPT ?? null,
  receivedFrames: [],
};
const persist = () => {
  const tmpPath = \`\${recordPath}.\${process.pid}.\${++persistSeq}.tmp\`;
  writeFileSync(tmpPath, JSON.stringify(record));
  renameSync(tmpPath, recordPath);
};
const emitMarker = (kind, payload) => {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  process.stdout.write('\\x1b]777;botmux:' + kind + ':' + b64 + '\\x07');
};
persist();
process.stdout.write('AtomCode runner ready\\n›\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line.startsWith('::botmux-atomcode:')) continue;
    const frame = JSON.parse(Buffer.from(line.slice('::botmux-atomcode:'.length), 'base64').toString('utf8'));
    record.receivedFrames.push(frame);
    persist();
    const startedAtMs = Date.now();
    process.stdout.write('[AtomCode] running…\\n');
    emitMarker('thread', { threadId: 'acp-test-thread' });
    emitMarker('final', {
      content: ${JSON.stringify(replyText)},
      turnId: frame.replyTurnId,
      dispatchAttempt: frame.replyDispatchAttempt,
      startedAtMs,
      completedAtMs: Date.now(),
    });
    process.stdout.write('›\\n');
  }
});
setInterval(() => {}, 1000);
`);
}

describe('AtomCode worker replyDelivery and zero-prompt integration', () => {
  it('freezes BOTMUX_REPLY_DELIVERY=transcript and forwards final_output without botmux send', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-transcript-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-record.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFakeAtomcodeRunner(runnerPath, recordPath, 'ATOMCODE_TRANSCRIPT_OK');

    const sessionId = 'atomcode-transcript-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          BOTMUX_REPLY_DELIVERY: 'stale-inherited',
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          BOTMUX_NO_CLAIM: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let closed = false;
      worker.once('close', () => { closed = true; });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });
      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        prompt: 'hello transcript',
        turnId: 'om_turn_1',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        replyDelivery: 'transcript',
      });

      const deadline = Date.now() + 25_000;
      while (!messages.some(m => m.type === 'final_output')) {
        if ((closed && !messages.some(m => m.type === 'final_output')) || Date.now() >= deadline) {
          throw new Error(`Did not receive final_output. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      const record = await waitForJsonFile<FakeRunnerRecord>(recordPath, { timeoutMs: 5_000 });
      expect(record.replyDeliveryEnv).toBe('transcript');
      const finalMsg = messages.find(m => m.type === 'final_output');
      expect(finalMsg).toMatchObject({
        type: 'final_output',
        content: 'ATOMCODE_TRANSCRIPT_OK',
        turnId: 'om_turn_1',
      });
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('allows zero-prompt with isolated ATOMCODE_HOME when daemon default home has global botmux skills', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-zero-isolated-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const isolatedHome = join(root, 'isolated-atomcode');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-record.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(home, '.atomcode', 'skills', 'botmux-send'), { recursive: true });
    writeFileSync(join(home, '.atomcode', 'skills', 'botmux-send', 'SKILL.md'), '# dirty daemon skill\n');
    writeFakeAtomcodeRunner(runnerPath, recordPath, 'ATOMCODE_ZERO_ISOLATED_OK');

    const sessionId = 'atomcode-zero-isolated-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          BOTMUX_APPEND_SYSTEM_PROMPT: 'must-be-cleared',
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          BOTMUX_NO_CLAIM: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let closed = false;
      worker.once('close', () => { closed = true; });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });
      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        prompt: 'RAW_ZERO_PROMPT_BODY',
        turnId: 'om_turn_zero',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        replyDelivery: 'transcript',
        promptInjection: 'none',
        env: { ATOMCODE_HOME: isolatedHome },
      });

      const deadline = Date.now() + 25_000;
      while (!messages.some(m => m.type === 'final_output')) {
        if ((closed && !messages.some(m => m.type === 'final_output')) || Date.now() >= deadline) {
          throw new Error(`Did not receive final_output. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      const record = await waitForJsonFile<FakeRunnerRecord>(recordPath, { timeoutMs: 5_000 });
      expect(record.argv[record.argv.indexOf('--data-dir') + 1]).toBe(realpathSync(isolatedHome));
      expect(record.replyDeliveryEnv).toBe('transcript');
      expect(record.appendSystemPromptEnv).toBe('');
      expect(record.receivedFrames[0]?.content).toBe('RAW_ZERO_PROMPT_BODY');
      expect(messages.find(m => m.type === 'final_output')).toMatchObject({
        type: 'final_output',
        content: 'ATOMCODE_ZERO_ISOLATED_OK',
        turnId: 'om_turn_zero',
      });
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('fails closed in zero-prompt mode when the effective ATOMCODE_HOME contains global botmux skills', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-zero-dirty-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const dirtyHome = join(root, 'dirty-atomcode');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-record.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(dirtyHome, 'skills', 'botmux-send'), { recursive: true });
    writeFileSync(join(dirtyHome, 'skills', 'botmux-send', 'SKILL.md'), '# dirty explicit skill\n');
    writeFakeAtomcodeRunner(runnerPath, recordPath, 'SHOULD_NEVER_RUN');

    const sessionId = 'atomcode-zero-dirty-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          BOTMUX_NO_CLAIM: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let closed = false;
      worker.once('close', () => { closed = true; });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });
      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        prompt: 'RAW_ZERO_PROMPT_BODY',
        turnId: 'om_turn_dirty',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        replyDelivery: 'transcript',
        promptInjection: 'none',
        env: { ATOMCODE_HOME: dirtyHome },
      });

      const deadline = Date.now() + 20_000;
      while (!messages.some(m => m.type === 'error')) {
        if (closed && !messages.some(m => m.type === 'error')) {
          throw new Error(`Worker exited without error IPC. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for error IPC. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      const errMsg = messages.find(m => m.type === 'error');
      expect(String(errMsg?.message ?? '')).toMatch(/零注入无法使用全局 botmux 技能目录/);
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('honors strict envPolicy by stripping ambient ATOMCODE_HOME before zero-prompt check and --data-dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-zero-strict-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const dirtyAmbient = join(root, 'dirty-ambient');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-record.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(dirtyAmbient, 'skills', 'botmux-send'), { recursive: true });
    writeFileSync(join(dirtyAmbient, 'skills', 'botmux-send', 'SKILL.md'), '# dirty ambient skill\n');
    writeFakeAtomcodeRunner(runnerPath, recordPath, 'ATOMCODE_STRICT_OK');

    const sessionId = 'atomcode-zero-strict-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: envWithPrivateLegacyTmuxProbe(root, {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          ATOMCODE_HOME: dirtyAmbient,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          BOTMUX_NO_CLAIM: '1',
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let closed = false;
      worker.once('close', () => { closed = true; });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });
      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        prompt: 'RAW_STRICT_PROMPT',
        turnId: 'om_turn_strict',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        replyDelivery: 'transcript',
        promptInjection: 'none',
        envPolicy: { mode: 'strict' },
      });

      const deadline = Date.now() + 25_000;
      while (!messages.some(m => m.type === 'final_output')) {
        if ((closed && !messages.some(m => m.type === 'final_output')) || Date.now() >= deadline) {
          throw new Error(`Did not receive final_output. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      const record = await waitForJsonFile<FakeRunnerRecord>(recordPath, { timeoutMs: 5_000 });
      expect(record.argv[record.argv.indexOf('--data-dir') + 1]).toBe(realpathSync(join(home, '.atomcode')));
      expect(messages.find(m => m.type === 'final_output')).toMatchObject({
        type: 'final_output',
        content: 'ATOMCODE_STRICT_OK',
        turnId: 'om_turn_strict',
      });
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('stamps outputDisposition=nothing_to_send and suppresses final_output on BOTMUX_NOTHING_TO_SEND sentinel', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-silence-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-record.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFakeAtomcodeRunner(runnerPath, recordPath, 'BOTMUX_NOTHING_TO_SEND');

    const sessionId = 'atomcode-silence-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          BOTMUX_NO_CLAIM: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let closed = false;
      worker.once('close', () => { closed = true; });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });
      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'tmux',
        prompt: 'silent turn',
        turnId: 'om_turn_silent',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        replyDelivery: 'transcript',
      });

      const deadline = Date.now() + 25_000;
      while (!messages.some(m => m.type === 'turn_terminal')) {
        if ((closed && !messages.some(m => m.type === 'turn_terminal')) || Date.now() >= deadline) {
          throw new Error(`Did not receive turn_terminal. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      expect(messages.some(m => m.type === 'final_output')).toBe(false);
      expect(messages.find(m => m.type === 'turn_terminal')).toMatchObject({
        type: 'turn_terminal',
        turnId: 'om_turn_silent',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
      });
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
});
