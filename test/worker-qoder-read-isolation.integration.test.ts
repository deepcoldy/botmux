import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { killProcessTree } from './helpers/process-tree.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { lastJsonLine, privateMountNsAvailable, runInPrivateMountNs } from './helpers/private-mount-ns.js';

const sandboxRuntime = (() => {
  if (process.platform !== 'linux') return false;
  const probe = probeHostCredentialIsolationMechanism();
  return probe.supported && probe.mechanism === 'bwrap';
})();
const privateNsRuntime = privateMountNsAvailable();
const activeWorkers: Array<ReturnType<typeof spawnNodeTsScript>> = [];
const temps: string[] = [];
const scratchBases: string[] = [];

afterEach(async () => {
  while (activeWorkers.length) await killProcessTree(activeWorkers.pop()!);
  while (temps.length) rmSandboxScratch(temps.pop()!);
  while (scratchBases.length) rmSync(scratchBases.pop()!, { recursive: true, force: true });
});

interface RunnerCapture {
  argv: string[];
  configDirEnv: string | null;
  customAuth: string | null;
  defaultAuth: string | null;
  isolatedAuth: string | null;
  customFlag: string | null;
}

function makeTemp(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(root);
  return root;
}

function seedHost(root: string, marker: string): void {
  mkdirSync(join(root, '.auth'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'projects'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, '.auth', 'user'), marker, { mode: 0o600 });
  writeFileSync(join(root, '.auth', 'machine_id'), '11111111-2222-4333-8444-555555555555', { mode: 0o600 });
  writeFileSync(join(root, 'settings.json'), '{}');
}

function writeProbeRunner(path: string): void {
  writeFileSync(path, `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const configDir = arg('--config-dir');
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
const capture = {
  argv,
  configDirEnv: process.env.QODER_CONFIG_DIR ?? null,
  customAuth: process.env.REVIEW_CUSTOM_QODER ? read(join(process.env.REVIEW_CUSTOM_QODER, '.auth', 'user')) : null,
  defaultAuth: read(join(process.env.HOME, '.qoder', '.auth', 'user')),
  isolatedAuth: configDir ? read(join(configDir, '.auth', 'user')) : null,
  customFlag: process.env.CUSTOM_FLAG ?? null,
};
const dir = process.cwd();
const stamp = String(process.hrtime.bigint()).padStart(20, '0');
const capturePath = join(dir, \`capture-\${stamp}-\${process.pid}.json\`);
const tmpPath = join(dir, \`.capture-\${process.pid}-\${stamp}.tmp\`);
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, capturePath);
process.stdout.write('Qoder integration runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);
}

function startWorker(input: {
  sessionId: string;
  dataDir: string;
  home: string;
  runnerPath: string;
  customQoder?: string;
  ambientQoder?: string;
}) {
  let logs = '';
  let closed = false;
  const messages: unknown[] = [];
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SESSION_DATA_DIR: input.dataDir,
    BOTMUX_SESSION_ID: input.sessionId,
    HOME: input.home,
    BOTMUX_TEST_QODER_RUNNER_PATH: input.runnerPath,
    ...(input.customQoder ? { REVIEW_CUSTOM_QODER: input.customQoder } : {}),
  };
  delete env.QODER_CONFIG_DIR;
  if (input.ambientQoder) env.QODER_CONFIG_DIR = input.ambientQoder;
  const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  activeWorkers.push(worker);
  worker.once('close', () => { closed = true; });
  worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
  worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
  worker.on('message', msg => messages.push(msg));
  return { worker, logs: () => logs, isClosed: () => closed, messages };
}

function captureFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.startsWith('capture-') && name.endsWith('.json'))
    .sort()
    .map(name => join(dir, name));
}

function readCaptures(dir: string): { rows: RunnerCapture[]; lastParseError?: string } {
  const rows: RunnerCapture[] = [];
  let lastParseError: string | undefined;
  for (const filePath of captureFiles(dir)) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim().length > 0) {
        rows.push(JSON.parse(raw) as RunnerCapture);
      } else {
        lastParseError = 'empty file';
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        // File vanished or not yet visible; retry on next poll.
      } else if (err instanceof SyntaxError) {
        lastParseError = err.message;
      } else {
        throw err;
      }
    }
  }
  return { rows, lastParseError };
}

async function waitForCaptures(
  dir: string,
  count: number,
  worker: ReturnType<typeof spawnNodeTsScript>,
  logs: () => string,
  timeoutMs = 30_000,
): Promise<RunnerCapture[]> {
  const deadline = Date.now() + timeoutMs;
  let lastParseError: string | undefined;
  while (true) {
    const { rows, lastParseError: parseError } = readCaptures(dir);
    if (parseError) lastParseError = parseError;
    if (rows.length >= count) return rows;
    if (worker.exitCode !== null || worker.signalCode !== null) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const out = logs();
      throw new Error(
        `worker exited (code=${worker.exitCode}, signal=${worker.signalCode}) before producing ${count} captures in ${dir}${detail}${out ? `\n${out}` : ''}`,
      );
    }
    if (Date.now() >= deadline) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const out = logs();
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${count} captures in ${dir}${detail}${out ? `\n${out}` : ''}`,
      );
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

async function waitForWorkerClose(
  isClosed: () => boolean,
  hasUnexpectedCapture: () => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isClosed() && !hasUnexpectedCapture() && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
}

async function waitForLogSubstring(
  getLogs: () => string,
  needle: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!getLogs().includes(needle) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
}

describe('Qoder worker read-isolation production integration', () => {
  it.skipIf(!sandboxRuntime)('uses and masks an ambient custom root across same-worker respawn', async () => {
    const root = makeTemp('botmux-qoder-worker-custom-');
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const custom = join(root, 'qoder-custom');
    const defaultHost = join(home, '.qoder');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    seedHost(custom, 'CUSTOM_AUTH');
    seedHost(defaultHost, 'DEFAULT_AUTH');
    const runnerPath = join(home, 'fake-qoder-runner.mjs');
    writeProbeRunner(runnerPath);
    const sessionId = 'qoder-custom-respawn';
    const { worker, logs } = startWorker({ sessionId, dataDir, home, runnerPath, customQoder: custom, ambientQoder: custom });
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: home,
      cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', turnId: 'om_test',
      larkAppId: 'cli_qoder_custom', larkAppSecret: 'test-secret', sandbox: true, env: { CUSTOM_FLAG: 'kept' },
      model: 'byok/custom-fast', reasoningEffort: 'high', reasoningEffortOptional: true,
    });
    await waitForCaptures(home, 1, worker, logs);
    worker.send({ type: 'restart', attemptId: 'custom-respawn' });
    const rows = await waitForCaptures(home, 2, worker, logs);
    const isolatedConfigDir = realpathSync(join(botmuxHome, 'bots', 'cli_qoder_custom', 'qoder'));
    for (const row of rows) {
      expect(row.customAuth).toBeNull();
      expect(row.defaultAuth).toBeNull();
      expect(row.isolatedAuth).toBe('CUSTOM_AUTH');
      expect(row.customFlag).toBe('kept');
      expect(row.configDirEnv).toBe(isolatedConfigDir);
      const configDirIdx = row.argv.indexOf('--config-dir');
      const effortIdx = row.argv.indexOf('--effort');
      expect(configDirIdx).toBeGreaterThanOrEqual(0);
      expect(row.argv[configDirIdx + 1]).toBe(isolatedConfigDir);
      expect(effortIdx).toBeGreaterThanOrEqual(0);
      expect(row.argv[effortIdx + 1]).toBe('high');
      expect(row.argv).toContain('--effort-optional');
    }
  }, 60_000);

  it.skipIf(!sandboxRuntime)('keeps explicit effort strict across isolated same-worker respawn', async () => {
    const root = makeTemp('botmux-qoder-worker-explicit-');
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const custom = join(root, 'qoder-custom');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    seedHost(custom, 'CUSTOM_AUTH');
    const runnerPath = join(home, 'fake-qoder-runner.mjs');
    writeProbeRunner(runnerPath);
    const sessionId = 'qoder-explicit-respawn';
    const { worker, logs } = startWorker({ sessionId, dataDir, home, runnerPath, customQoder: custom, ambientQoder: custom });
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: home,
      cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', turnId: 'om_test',
      larkAppId: 'cli_qoder_explicit', larkAppSecret: 'test-secret', sandbox: true,
      model: 'byok/custom-fast', reasoningEffort: 'high', reasoningEffortOptional: false,
    });
    await waitForCaptures(home, 1, worker, logs);
    worker.send({ type: 'restart', attemptId: 'explicit-respawn' });
    const rows = await waitForCaptures(home, 2, worker, logs);
    const isolatedConfigDir = realpathSync(join(botmuxHome, 'bots', 'cli_qoder_explicit', 'qoder'));
    for (const row of rows) {
      const configDirIdx = row.argv.indexOf('--config-dir');
      const effortIdx = row.argv.indexOf('--effort');
      expect(configDirIdx).toBeGreaterThanOrEqual(0);
      expect(row.argv[configDirIdx + 1]).toBe(isolatedConfigDir);
      expect(row.configDirEnv).toBe(isolatedConfigDir);
      expect(effortIdx).toBeGreaterThanOrEqual(0);
      expect(row.argv[effortIdx + 1]).toBe('high');
      expect(row.argv).not.toContain('--effort-optional');
    }
  }, 60_000);

  it.skipIf(!sandboxRuntime)('never provisions one bot from another bot managed Qoder home', async () => {
    const root = makeTemp('botmux-qoder-worker-crossbot-');
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const otherBot = join(botmuxHome, 'bots', 'cli_qoder_other', 'qoder');
    const defaultHost = join(home, '.qoder');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    seedHost(otherBot, 'OTHER_BOT_AUTH');
    seedHost(defaultHost, 'DEFAULT_AUTH');
    const runnerPath = join(home, 'fake-qoder-runner.mjs');
    writeProbeRunner(runnerPath);
    const sessionId = 'qoder-crossbot-source';
    const { worker, logs } = startWorker({ sessionId, dataDir, home, runnerPath, customQoder: otherBot });
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: home,
      cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', turnId: 'om_test',
      larkAppId: 'cli_qoder_current', larkAppSecret: 'test-secret', sandbox: true,
      env: { QODER_CONFIG_DIR: otherBot },
    });
    const [row] = await waitForCaptures(home, 1, worker, logs);
    expect(row.isolatedAuth).toBe('DEFAULT_AUTH');
    expect(row.isolatedAuth).not.toBe('OTHER_BOT_AUTH');
    expect(row.customAuth).toBeNull();
    await waitForLogSubstring(logs, 'refusing Qoder provisioning source inside managed bots root');
    expect(logs()).toContain('refusing Qoder provisioning source inside managed bots root');
  }, 45_000);

  it.skipIf(!sandboxRuntime)('refuses a host-default symlink that resolves back into the managed bots root', async () => {
    const root = makeTemp('botmux-qoder-worker-fallback-link-');
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const otherBot = join(botmuxHome, 'bots', 'cli_qoder_other', 'qoder');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    seedHost(otherBot, 'OTHER_BOT_AUTH');
    symlinkSync(otherBot, join(home, '.qoder'));
    const runnerPath = join(home, 'fake-qoder-runner.mjs');
    writeProbeRunner(runnerPath);
    const sessionId = 'qoder-fallback-link-refusal';
    const { worker, logs, isClosed, messages } = startWorker({ sessionId, dataDir, home, runnerPath, customQoder: otherBot });
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: home,
      cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', turnId: 'om_test',
      larkAppId: 'cli_qoder_current', larkAppSecret: 'test-secret', sandbox: true,
      env: { QODER_CONFIG_DIR: otherBot },
    });
    await waitForWorkerClose(isClosed, () => captureFiles(home).length > 0);
    expect(captureFiles(home)).toEqual([]);
    expect(`${logs()}\n${JSON.stringify(messages)}`).toContain('host ~/.qoder resolves inside managed bots root');
    expect(readFileSync(join(otherBot, '.auth', 'user'), 'utf8')).toBe('OTHER_BOT_AUTH');
  }, 45_000);

  it.skipIf(!sandboxRuntime)('rejects a custom root containing workingDir before launching the runner', async () => {
    const root = makeTemp('botmux-qoder-worker-overlap-');
    const dataDir = join(root, '.botmux', 'data');
    const home = join(root, 'home');
    const work = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    const runnerPath = join(work, 'fake-qoder-runner.mjs');
    writeProbeRunner(runnerPath);
    const sessionId = 'qoder-overlap-refusal';
    const { worker, logs, isClosed, messages } = startWorker({ sessionId, dataDir, home, runnerPath, customQoder: work });
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: work,
      cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', turnId: 'om_test',
      larkAppId: 'cli_qoder_overlap', larkAppSecret: 'test-secret', sandbox: true,
      env: { QODER_CONFIG_DIR: work },
    });
    await waitForWorkerClose(isClosed, () => captureFiles(work).length > 0);
    expect(captureFiles(work)).toEqual([]);
    expect(`${logs()}\n${JSON.stringify(messages)}`).toMatch(/Qoder read-isolation layout.*workingDir/);
  }, 45_000);

  it.skipIf(!sandboxRuntime)('forwards safe sandboxPaths directories via --add-dir while excluding host Qoder, denied paths, and files under read isolation', async () => {
    const root = makeTemp('botmux-qoder-worker-adddir-');
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const extraRw = join(root, 'extra-rw');
    const extraRo = join(root, 'extra-ro');
    const deniedDir = join(root, 'extra-denied');
    const customQoder = join(root, 'qoder-custom');
    const defaultHost = join(home, '.qoder');
    const fileEntry = join(root, 'not-a-dir.txt');

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(extraRw, { recursive: true });
    mkdirSync(extraRo, { recursive: true });
    mkdirSync(deniedDir, { recursive: true });
    writeFileSync(join(extraRw, 'rw.txt'), 'RW_OK');
    writeFileSync(join(extraRo, 'ro.txt'), 'RO_OK');
    writeFileSync(fileEntry, 'PLAIN_FILE');
    seedHost(customQoder, 'CUSTOM_AUTH');
    seedHost(defaultHost, 'DEFAULT_AUTH');

    const runnerPath = join(workspace, 'fake-qoder-adddir-runner.mjs');
    writeFileSync(runnerPath, `
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const addDirs = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--add-dir' && argv[i + 1]) addDirs.push(argv[i + 1]);
}
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const capture = {
  argv,
  addDirs,
  rwContent: read(join(${JSON.stringify(extraRw)}, 'rw.txt')),
  roContent: read(join(${JSON.stringify(extraRo)}, 'ro.txt')),
  customAuth: read(join(${JSON.stringify(customQoder)}, '.auth', 'user')),
  defaultAuth: read(join(${JSON.stringify(defaultHost)}, '.auth', 'user')),
};
// #4791 hardened capture layout: atomic capture-*.json files consumed by
// waitForCaptures/readCaptures (the old capture.jsonl layout is gone).
const stamp = Date.now();
const capturePath = join(process.cwd(), 'capture-' + stamp + '-' + process.pid + '.json');
const tmpPath = join(process.cwd(), '.capture-' + process.pid + '-' + stamp + '.tmp');
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, capturePath);
process.stdout.write('Qoder add-dir runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const sessionId = 'qoder-add-dir-isolation';
    const { worker, logs } = startWorker({
      sessionId,
      dataDir,
      home,
      runnerPath,
      customQoder,
      ambientQoder: customQoder,
    });
    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workspace,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      prompt: '',
      turnId: 'om_test',
      larkAppId: 'cli_qoder_adddir',
      larkAppSecret: 'test-secret',
      sandbox: true,
      sandboxPaths: {
        readWrite: [extraRw, workspace, deniedDir, home],
        readOnly: [extraRo, customQoder, defaultHost, fileEntry, botmuxHome],
        deny: [deniedDir],
      },
    });
    const rows = await waitForCaptures(workspace, 1, worker, logs);
    const row = rows[0] as unknown as {
      addDirs: string[];
      rwContent: string | null;
      roContent: string | null;
      customAuth: string | null;
      defaultAuth: string | null;
    };
    expect(row.addDirs).toEqual([realpathSync(extraRw), realpathSync(extraRo)]);
    expect(row.rwContent).toBe('RW_OK');
    expect(row.roContent).toBe('RO_OK');
    expect(row.customAuth).toBeNull();
    expect(row.defaultAuth).toBeNull();
  }, 60_000);
});

describe.skipIf(!privateNsRuntime)('Qoder scratch resume (real COW, private mount namespace)', () => {
  it('keeps an overlay-only native id instead of probing the host lower tree and demoting to fresh', () => {
    const base = mkdtempSync(join(resolve('.'), '.scratch-qoder-resume-'));
    scratchBases.push(base);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BOTMUX_|LARK_)/.test(key)));
    const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { killProcessTree } from './test/helpers/process-tree.js';
import { killPrivateTmuxServerSettled } from './scripts/test-process-reaper.mjs';
import { spawnNodeTsScript } from './test/helpers/ts-runner.js';
const base = ${JSON.stringify(base)};
const work = join(base, 'work');
const home = join(base, 'home');
const dataDir = join(base, 'botmux', 'data');
mkdirSync(work, { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(join(base, 'bin'), { recursive: true });
const runnerPath = join(base, 'bin', 'fake-qoder-runner.mjs');
writeFileSync(runnerPath, \`
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const configDir = arg('--config-dir');
const cwd = arg('--cwd');
const nativeSessionId = arg('--native-session-id');
const slug = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
const transcript = join(configDir, 'projects', slug, 'scratch-native.jsonl');
const hadTranscript = existsSync(transcript);
if (!nativeSessionId && !hadTranscript) {
  mkdirSync(join(configDir, 'projects', slug), { recursive: true });
  writeFileSync(transcript, JSON.stringify({ type: 'workspace-directories', directories: [cwd] }) + '\\\\n');
}
const capture = { nativeSessionId: nativeSessionId ?? null, transcriptReadable: existsSync(transcript) };
const capturePath = join(process.env.BOTMUX_SEND_RELAY, 'capture-' + (hadTranscript ? 'second' : 'first') + '.json');
const captureTmp = capturePath + '.tmp-' + process.pid;
writeFileSync(captureTmp, JSON.stringify(capture));
renameSync(captureTmp, capturePath);
process.stdout.write('Qoder scratch runner ready\\\\n›\\\\n');
setInterval(() => {}, 1000);
\`);
const sid = 'qoder-scratch-resume';
const outbox = join(dataDir, 'sandboxes', sid, 'outbox');
const read = (phase) => {
  try { return JSON.parse(readFileSync(join(outbox, 'capture-' + phase + '.json'), 'utf8')); } catch { return null; }
};
const waitFor = async (pred, ms) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !pred()) await new Promise(r => setTimeout(r, 50));
  return pred();
};
const messages = [];
let logs = '';
async function launch(phase, resume) {
  const tmuxRoot = mkdtempSync('/tmp/bmx-qoder-ns-');
  const childEnv = { ...process.env, HOME: home, TMUX_TMPDIR: tmuxRoot, SESSION_DATA_DIR: dataDir, BOTMUX_SANDBOX: 'scratch', BOTMUX_NO_CLAIM: '1',
    BOTMUX_TEST_QODER_RUNNER_PATH: runnerPath, BOTMUX_TMUX_SERVER_LOG: join(base, 'tmux-servers.tsv'),
    BOTMUX_TMUX_FENCE_NAMESPACE_PID: '1' };
  delete childEnv.QODER_CONFIG_DIR;
  delete childEnv.TMUX;
  delete childEnv.TMUX_PANE;
  const worker = spawnNodeTsScript('src/worker.ts', [], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  worker.on('message', m => messages.push(m));
  worker.stdout.on('data', c => { logs += c; });
  worker.stderr.on('data', c => { logs += c; });
  worker.send({ type: 'init', sessionId: sid, chatId: 'oc_fixture', rootMessageId: 'om_fixture', workingDir: work,
    cliId: 'qodercli', cliPathOverride: '/bin/true', backendType: 'tmux', prompt: '', larkAppId: 'app_test', larkAppSecret: 'fixture-secret',
    ...(resume ? { resume: true, cliSessionId: 'scratch-native' } : {}) });
  await waitFor(() => !!read(phase) || worker.exitCode !== null || worker.signalCode !== null, 60_000);
  await killProcessTree(worker);
  // Stop the persistent pane/server so the next launch is a genuine cold
  // resume. Settle all actual sockets (including bmx-probe-*) against the
  // outer fence registry before leaving this PID namespace.
  const uidDir = join(childEnv.TMUX_TMPDIR, 'tmux-' + (process.getuid?.() ?? 0));
  for (const socketName of readdirSync(uidDir)) {
    const settled = killPrivateTmuxServerSettled('tmux', join(uidDir, socketName), {
      env: childEnv, registryRoot: base,
    });
    if (!settled.ok || settled.tmuxFailed.length > 0) throw new Error('tmux cleanup failed: ' + JSON.stringify(settled));
  }
  rmSync(tmuxRoot, { recursive: true, force: true });
}
await launch('first', false);
await launch('second', true);
const slug = work.replace(/[^a-zA-Z0-9-]/g, '-');
console.log(JSON.stringify({
  first: read('first'),
  second: read('second'),
  hostLowerHasTranscript: existsSync(join(home, '.qoder', 'projects', slug, 'scratch-native.jsonl')),
  errors: messages.filter(m => m.type === 'error' || m.type === 'claude_exit').map(m => m.message ?? m.logTail ?? m),
  logTail: logs.split('\\n').slice(-80).join('\\n'),
}));
`, { tmpfs: [base], env, timeoutMs: 150_000 });
    const result = lastJsonLine<{
      first: { nativeSessionId: string | null; transcriptReadable: boolean } | null;
      second: { nativeSessionId: string | null; transcriptReadable: boolean } | null;
      hostLowerHasTranscript: boolean;
      errors: string[];
      logTail: string;
    }>(run);
    expect(result.errors, result.logTail).toEqual([]);
    expect(result.second, result.logTail).toEqual({ nativeSessionId: 'scratch-native', transcriptReadable: true });
    expect(result.first?.nativeSessionId, result.logTail).toBeNull();
    expect(result.first?.transcriptReadable, result.logTail).toBe(true);
    expect(result.hostLowerHasTranscript).toBe(false);
  }, 180_000);
});
