import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { ASSISTANT_NO_REFRESH_TOKEN } from '../src/core/assistant-mode.js';
import { killProcessTree } from './helpers/process-tree.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { spawnNodeTsScript, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const sandboxRuntime = (() => {
  if (process.platform === 'linux') {
    const probe = probeHostCredentialIsolationMechanism();
    return probe.supported && probe.mechanism === 'bwrap';
  }
  return false;
})();

const activeWorkers: Array<ReturnType<typeof spawnNodeTsScript>> = [];
const temps: string[] = [];

afterEach(async () => {
  while (activeWorkers.length) {
    await killProcessTree(activeWorkers.pop()!);
  }
  while (temps.length) {
    rmSandboxScratch(temps.pop()!);
  }
});

interface RunnerCapture {
  argv: string[];
  atomcodeHome: string | null;
  codexHome: string | null;
  hostSecretReadable: boolean;
  hostSessionsReadable: boolean;
  isolatedAuthReadable: boolean;
}

function writeProbeRunner(
  runnerPath: string,
  recordPath: string,
  hostSecretPaths: string[],
  hostSessionPaths: string[],
): void {
  writeFileSync(
    runnerPath,
    `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const dataDir = argv[argv.indexOf('--data-dir') + 1];
const canReadAny = (paths) => paths.some((p) => {
  try { readFileSync(p, 'utf8'); return true; } catch { return false; }
});
const capture = {
  argv,
  atomcodeHome: process.env.ATOMCODE_HOME ?? null,
  codexHome: process.env.CODEX_HOME ?? null,
  hostSecretReadable: canReadAny(${JSON.stringify(hostSecretPaths)}),
  hostSessionsReadable: canReadAny(${JSON.stringify(hostSessionPaths)}),
  isolatedAuthReadable: dataDir ? existsSync(join(dataDir, 'auth.toml')) : false,
};
const recordPath = ${JSON.stringify(recordPath)};
const tmpPath = \`\${recordPath}.\${process.pid}.tmp\`;
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, recordPath);
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`,
  );
}

function writeAtomcodeSession(dataDir: string, nativeId: string, workingDir: string): void {
  const bucketDir = join(dataDir, 'sessions', 'bucket-test');
  mkdirSync(bucketDir, { recursive: true });
  writeFileSync(
    join(bucketDir, `${nativeId}.index`),
    JSON.stringify({ v: 1, id: nativeId, working_dir: workingDir, title: 'test' }),
  );
  writeFileSync(
    join(bucketDir, `${nativeId}.events`),
    `${JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1700000000 } })}\n`,
  );
}

async function waitForFile(
  filePath: string,
  worker: ReturnType<typeof spawnNodeTsScript>,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (worker.exitCode !== null) {
      const logs = getLogs();
      throw new Error(`process exited (code=${worker.exitCode}) before creating ${filePath}${logs ? `\n${logs}` : ''}`);
    }
    if (Date.now() >= deadline) {
      const logs = getLogs();
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${filePath}${logs ? `\n${logs}` : ''}`);
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

async function waitForJsonFile<T>(
  filePath: string,
  worker: ReturnType<typeof spawnNodeTsScript>,
  getLogs: () => string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastParseError: string | undefined;
  while (true) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim().length > 0) {
        return JSON.parse(raw) as T;
      }
      lastParseError = 'empty file';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        // Runner has not published the record file yet.
      } else if (err instanceof SyntaxError) {
        lastParseError = err.message;
      } else {
        throw err;
      }
    }
    if (worker.exitCode !== null) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const logs = getLogs();
      throw new Error(
        `worker exited (code=${worker.exitCode}) before writing valid JSON to ${filePath}${detail}${logs ? `\n${logs}` : ''}`,
      );
    }
    if (Date.now() >= deadline) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const logs = getLogs();
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for valid JSON at ${filePath}${detail}${logs ? `\n${logs}` : ''}`,
      );
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

async function waitForWorkerClose(
  isClosed: () => boolean,
  recordPath: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isClosed() && !existsSync(recordPath) && Date.now() < deadline) {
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

describe('AtomCode worker read-isolation integration', () => {
  it.skipIf(!sandboxRuntime)(
    'seeds BOT_HOME/atomcode, isolates host ~/.atomcode and $HOME, and ignores conflicting env/envUnset',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const customHostSource = join(root, 'custom-host-atomcode');
      const hostAtomcode = join(home, '.atomcode');
      const hostSecretPath = join(home, 'host-secret.txt');
      const hostSessionPath = join(hostAtomcode, 'sessions', 'bucket-host', 'secret.index');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(hostAtomcode, 'sessions', 'bucket-host'), { recursive: true });
      mkdirSync(customHostSource, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture.json');
      writeFileSync(hostSecretPath, 'TOP_SECRET_HOME');
      writeFileSync(hostSessionPath, '{"id":"host-only"}');
      writeFileSync(
        join(customHostSource, 'auth.toml'),
        'access_token = "custom-at"\nrefresh_token = "custom-rt"\n',
        { mode: 0o600 },
      );
      writeFileSync(join(customHostSource, 'config.toml'), 'model = "custom-model"\n', { mode: 0o600 });
      writeProbeRunner(
        runnerPath,
        recordPath,
        [hostSecretPath, realpathSync(hostSecretPath)],
        [hostSessionPath, realpathSync(hostSessionPath)],
      );

      const appId = 'cli_atom_sbx_1';
      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-seed',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-seed',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        // Even when the bot sets a custom host ATOMCODE_HOME and unsets it,
        // customHostSource seeds BOT_HOME/atomcode while the sandboxed child
        // MUST run against <BOT_HOME>/atomcode (never customHostSource).
        env: { ATOMCODE_HOME: customHostSource },
        envUnset: ['ATOMCODE_HOME'],
      });

      const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
      const expectedIso = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));

      expect(capture.argv[capture.argv.indexOf('--data-dir') + 1]).toBe(expectedIso);
      expect(capture.atomcodeHome).toBe(expectedIso);
      expect(capture.codexHome).toBeNull();
      expect(capture.isolatedAuthReadable).toBe(true);
      expect(capture.hostSecretReadable).toBe(false);
      expect(capture.hostSessionsReadable).toBe(false);
      // Seeded from customHostSource
      expect(readFileSync(join(expectedIso, 'auth.toml'), 'utf8')).toContain('custom-at');
      expect(readFileSync(join(expectedIso, 'config.toml'), 'utf8')).toBe('model = "custom-model"\n');
      expect(existsSync(join(expectedIso, 'sessions'))).toBe(false);
    },
    45_000,
  );

  it.skipIf(!sandboxRuntime)(
    'runs Tier-1 resume preflight against isolated BOT_HOME/atomcode (not host ~/.atomcode)',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-resume-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const appId = 'cli_atom_sbx_resume';
      const botAtomcode = join(botmuxHome, 'bots', appId, 'atomcode');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, '.atomcode'), { recursive: true });
      mkdirSync(botAtomcode, { recursive: true, mode: 0o700 });
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-resume.json');
      writeFileSync(join(home, '.atomcode', 'auth.toml'), 'access_token = "host-at"\n', { mode: 0o600 });
      // Session exists ONLY in isolated BOT_HOME/atomcode, NOT in host ~/.atomcode.
      writeAtomcodeSession(botAtomcode, 'iso-sess-1', workDir);
      writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(home, '.atomcode', 'sessions')]);

      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-resume',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-resume',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        resume: true,
        cliSessionId: 'acp-iso-sess-1',
      });

      const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
      expect(capture.argv).toContain('--native-session-id');
      expect(capture.argv[capture.argv.indexOf('--native-session-id') + 1]).toBe('acp-iso-sess-1');
    },
    45_000,
  );

  it.skipIf(!sandboxRuntime)(
    'falls back to fresh when resume target exists ONLY in host ~/.atomcode (not isolated BOT_HOME/atomcode)',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-hostonly-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const appId = 'cli_atom_sbx_hostonly';

      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, '.atomcode'), { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-hostonly.json');
      writeFileSync(join(home, '.atomcode', 'auth.toml'), 'access_token = "host-at"\n', { mode: 0o600 });
      // Session exists ONLY in host ~/.atomcode, NOT in isolated BOT_HOME/atomcode.
      writeAtomcodeSession(join(home, '.atomcode'), 'host-only-sess', workDir);
      writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(home, '.atomcode', 'sessions')]);

      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-hostonly',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-hostonly',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        resume: true,
        cliSessionId: 'acp-host-only-sess',
      });

      const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
      expect(capture.argv).not.toContain('--native-session-id');
    },
    45_000,
  );

  it.skipIf(!sandboxRuntime)(
    'strips refresh_token and isolates under USER_HOME/atomcode in assistantMode',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-asst-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const appId = 'cli_atom_sbx_asst';
      const ownerId = 'ou_0123456789abcdef0123456789abcdef';
      const userHome = join(botmuxHome, 'bots', appId, 'users', ownerId);
      const workDir = join(userHome, 'work');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, '.atomcode'), { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-asst.json');
      writeFileSync(
        join(home, '.atomcode', 'auth.toml'),
        'access_token = "asst-at"\nrefresh_token = "asst-secret-rt"\n',
        { mode: 0o600 },
      );
      writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(home, '.atomcode', 'sessions')]);

      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-asst',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-asst',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        assistantOwnerOpenId: ownerId,
      });

      const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
      const expectedIso = realpathSync(join(userHome, 'atomcode'));
      expect(capture.atomcodeHome).toBe(expectedIso);
      const copiedAuth = readFileSync(join(expectedIso, 'auth.toml'), 'utf8');
      expect(copiedAuth).toContain('access_token = "asst-at"');
      expect(copiedAuth).toContain(`refresh_token = "${ASSISTANT_NO_REFRESH_TOKEN}"`);
      expect(copiedAuth).not.toContain('asst-secret-rt');
    },
    45_000,
  );

  it('fails closed when <BOT_HOME>/atomcode is replaced with a symlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-sym-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const appId = 'cli_atom_sbx_sym';
    const botHome = join(botmuxHome, 'bots', appId);
    const hostAtomcode = join(home, '.atomcode');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(hostAtomcode, { recursive: true });
    mkdirSync(botHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'should-never-exist.json');
    symlinkSync(hostAtomcode, join(botHome, 'atomcode'));
    writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(hostAtomcode, 'sessions')]);

    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-sym',
        HOME: home,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-sym',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      sandbox: true,
    });

    await waitForWorkerClose(() => closed, recordPath);

    expect(existsSync(recordPath)).toBe(false);
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(combined).toMatch(/not a regular directory|error/);
  }, 45_000);

  it('fails closed when <BOT_HOME>/atomcode/auth.toml is replaced with a symlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-authsym-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const appId = 'cli_atom_sbx_authsym';
    const botAtomcode = join(botmuxHome, 'bots', appId, 'atomcode');
    const hostAtomcode = join(home, '.atomcode');
    const victim = join(root, 'victim-secret.toml');

    mkdirSync(dataDir, { recursive: true });
    mkdirSync(hostAtomcode, { recursive: true });
    mkdirSync(botAtomcode, { recursive: true, mode: 0o700 });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(hostAtomcode, 'auth.toml'), 'access_token = "host-at"\n', { mode: 0o600 });
    writeFileSync(victim, 'DO_NOT_OVERWRITE\n');
    symlinkSync(victim, join(botAtomcode, 'auth.toml'));

    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'should-never-exist.json');
    writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(hostAtomcode, 'sessions')]);

    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-authsym',
        HOME: home,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-authsym',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      sandbox: true,
    });

    await waitForWorkerClose(() => closed, recordPath);

    expect(existsSync(recordPath)).toBe(false);
    expect(readFileSync(victim, 'utf8')).toBe('DO_NOT_OVERWRITE\n');
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(combined).toMatch(/unsafe per-bot AtomCode auth file|error/);
  }, 45_000);

  it.skipIf(!sandboxRuntime)(
    'refuses to seed from another bot writable BOT_HOME even if ATOMCODE_HOME points there',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-crossbot-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const appId = 'cli_atom_sbx_victim';
      const attackerAtomcode = join(botmuxHome, 'bots', 'cli_attacker', 'atomcode');
      const hostSecret = join(root, 'host-ssh-key');

      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(home, '.atomcode'), { recursive: true });
      mkdirSync(attackerAtomcode, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeFileSync(hostSecret, 'HOST_SSH_PRIVATE_KEY');
      // Attacker plants a symlink to a host secret in its own writable BOT_HOME/atomcode
      symlinkSync(hostSecret, join(attackerAtomcode, 'config.toml'));
      writeFileSync(join(home, '.atomcode', 'auth.toml'), 'access_token = "legit-host-at"\n', { mode: 0o600 });
      writeFileSync(join(home, '.atomcode', 'config.toml'), 'model = "legit-host-model"\n', { mode: 0o600 });

      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-crossbot.json');
      writeProbeRunner(runnerPath, recordPath, [hostSecret], [join(home, '.atomcode', 'sessions')]);

      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-crossbot',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-crossbot',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        env: { ATOMCODE_HOME: attackerAtomcode },
      });

      await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
      await waitForLogSubstring(() => logs, 'refusing to seed from agent-writable bot home');
      const isoDir = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));
      expect(readFileSync(join(isoDir, 'config.toml'), 'utf8')).toBe('model = "legit-host-model"\n');
      expect(readFileSync(join(isoDir, 'config.toml'), 'utf8')).not.toContain('HOST_SSH_PRIVATE_KEY');
      expect(logs).toContain('refusing to seed from agent-writable bot home');
    },
    45_000,
  );

  it('keeps a daemon-inherited custom ATOMCODE_HOME for a non-sandbox worker carrying the production BOTMUX=1 marker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-workerenv-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const customHome = join(root, 'custom-atomcode');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(customHome, { recursive: true });
    writeFileSync(join(customHome, 'auth.toml'), 'access_token = "custom-daemon-at"\n', { mode: 0o600 });
    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'capture-workerenv.json');
    writeProbeRunner(runnerPath, recordPath, [join(home, 'host-secret')], [join(home, '.atomcode', 'sessions')]);

    let logs = '';
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        // Exact production worker-pool fork shape (worker-pool.ts sets these on
        // every worker); worker.ts runs scrubSessionCliHomeEnv at module load.
        BOTMUX: '1',
        BOTMUX_SESSION_ID: 'atomcode-workerenv-custom',
        HOME: home,
        // Daemon-ambient inheritance via workerForkEnv (NOT an init `env` entry).
        ATOMCODE_HOME: customHome,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

    worker.send({
      type: 'init',
      sessionId: 'atomcode-workerenv-custom',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: 'cli_atom_workerenv',
      larkAppSecret: 'test-secret',
      // No sandbox / no init env: non-isolated AtomCode must honor the
      // daemon-inherited ATOMCODE_HOME instead of falling back to ~/.atomcode.
    });

    const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
    const expectedDataDir = realpathSync(customHome);
    // The adapter canonicalizes only the `--data-dir` argv (realpath). The
    // runner process env carries the daemon-inherited path verbatim; under a
    // symlinked TMPDIR/HOME the lexical spelling differs from realpath, so the
    // env assertion must compare against `customHome`, not `expectedDataDir`
    // (R4 finding 7). The real atomcode-runner later overrides its native
    // child's ATOMCODE_HOME from the canonical argv (src/atomcode-runner.ts).
    expect(capture.argv[capture.argv.indexOf('--data-dir') + 1]).toBe(expectedDataDir);
    expect(capture.atomcodeHome).toBe(customHome);
  }, 45_000);

  it('seeds the isolated AtomCode home from a daemon-ambient ATOMCODE_HOME on a sandbox worker with BOTMUX=1', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-denv-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const daemonSource = join(root, 'daemon-custom-atomcode');
    const hostSecretPath = join(home, 'host-secret.txt');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(daemonSource, { recursive: true });
    writeFileSync(
      join(daemonSource, 'auth.toml'),
      'access_token = "daemon-custom-at"\nrefresh_token = "daemon-custom-rt"\n',
      { mode: 0o600 },
    );
    writeFileSync(join(daemonSource, 'config.toml'), 'model = "daemon-custom-model"\n', { mode: 0o600 });
    writeFileSync(hostSecretPath, 'TOP_SECRET_HOME');
    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'capture-denv.json');
    writeProbeRunner(runnerPath, recordPath, [hostSecretPath, realpathSync(hostSecretPath)], [join(home, '.atomcode', 'sessions')]);

    let logs = '';
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX: '1',
        BOTMUX_SESSION_ID: 'atomcode-sbx-denv',
        HOME: home,
        ATOMCODE_HOME: daemonSource,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-denv',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: 'cli_atom_denv',
      larkAppSecret: 'test-secret',
      sandbox: true,
    });

    const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs);
    const expectedIso = realpathSync(join(botmuxHome, 'bots', 'cli_atom_denv', 'atomcode'));
    expect(capture.argv[capture.argv.indexOf('--data-dir') + 1]).toBe(expectedIso);
    expect(capture.atomcodeHome).toBe(expectedIso);
    expect(capture.hostSecretReadable).toBe(false);
    // Seeded from the daemon-ambient custom source rather than the default ~/.atomcode.
    const copiedAuth = readFileSync(join(expectedIso, 'auth.toml'), 'utf8');
    expect(copiedAuth).toContain('daemon-custom-at');
    expect(copiedAuth).toContain('daemon-custom-rt');
    expect(readFileSync(join(expectedIso, 'config.toml'), 'utf8')).toBe('model = "daemon-custom-model"\n');
    expect(existsSync(join(expectedIso, 'sessions'))).toBe(false);
  }, 45_000);

  it.skipIf(!sandboxRuntime)(
    'fails closed at the per-home lock without reading host auth while another process holds it',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-provision-lock-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const appId = 'cli_atom_lock';
      const botHome = join(botmuxHome, 'bots', appId);
      const hostAtomcode = join(home, '.atomcode');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(botHome, { recursive: true });
      mkdirSync(hostAtomcode, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeFileSync(join(hostAtomcode, 'auth.toml'), 'access_token = "locked-at"\n', { mode: 0o600 });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-lock.json');
      writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(hostAtomcode, 'sessions')]);

      const lockDir = join(dataDir, 'atomcode-provision');
      mkdirSync(lockDir, { recursive: true });
      const lockName = createHash('sha256').update(realpathSync(botHome)).digest('hex');
      const lockPath = join(lockDir, `${lockName}.provision`);
      const readyPath = join(root, 'holder-ready');
      const releasePath = join(root, 'holder-release');
      const fileLockUrl = new URL('../src/utils/file-lock.js', import.meta.url).href;
      let holderLogs = '';
      const holder = spawnTsEvalWithRepoImports(`
        import { existsSync, renameSync, writeFileSync } from 'node:fs';
        import { withFileLockSync } from ${JSON.stringify(fileLockUrl)};
        withFileLockSync(${JSON.stringify(lockPath)}, () => {
          const readyPath = ${JSON.stringify(readyPath)};
          const readyTmp = \`\${readyPath}.\${process.pid}.tmp\`;
          writeFileSync(readyTmp, 'ready');
          renameSync(readyTmp, readyPath);
          const gate = new Int32Array(new SharedArrayBuffer(4));
          while (!existsSync(${JSON.stringify(releasePath)})) Atomics.wait(gate, 0, 0, 10);
        });
      `, { env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
      holder.stdout?.on('data', chunk => { holderLogs += chunk.toString(); });
      holder.stderr?.on('data', chunk => { holderLogs += chunk.toString(); });

      let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
      let logs = '';
      const messages: unknown[] = [];
      try {
        await waitForFile(readyPath, holder, () => holderLogs);
        worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
          cwd: resolve('.'),
          env: {
            ...process.env,
            NODE_ENV: 'test',
            SESSION_DATA_DIR: dataDir,
            BOTMUX_SESSION_ID: 'atomcode-provision-lock',
            HOME: home,
            BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        activeWorkers.push(worker);
        let closed = false;
        worker.once('close', () => { closed = true; });
        worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
        worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
        worker.on('message', msg => messages.push(msg));
        worker.send({
          type: 'init', sessionId: 'atomcode-provision-lock', chatId: 'oc_test', rootMessageId: 'om_root',
          workingDir: workDir, cliId: 'atomcode', cliPathOverride: '/bin/true', backendType: 'pty', prompt: '', turnId: 'om_test',
          larkAppId: appId, larkAppSecret: 'test-secret', sandbox: true,
        });

        await waitForWorkerClose(() => closed, recordPath, 30_000);
        // The external holder outlasts the worker's bounded lock wait. The
        // worker must fail closed BEFORE reading/copying host auth or launching
        // the runner; ordinary unlocked startup is covered by the other tests.
        expect(existsSync(recordPath), logs).toBe(false);
        expect(logs).toContain('file-lock timeout waiting for');
        expect(logs).toContain(`${lockName}.provision.lock`);
        expect(logs).not.toContain('[atomcode-auth] source=');
        expect(existsSync(join(botHome, 'atomcode', 'auth.toml'))).toBe(false);
      } finally {
        writeFileSync(releasePath, 'release');
        await killProcessTree(holder);
      }
    },
    60_000,
  );

  it.skipIf(!sandboxRuntime)(
    'zero-injection preflight checks the isolated AtomCode skills dir: dirty host skills do not block a clean isolated start',
    async () => {
      // Review #6196399147 P2: refreshCliPluginGeneration must receive the
      // spawn-derived isolatedAtomcodeHome, otherwise its skills preflight
      // resolves the host ~/.atomcode dir and falsely rejects a session whose
      // provisioned isolated home has no skills/ (seeding never copies skills).
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-zeroskills-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const workDir = join(root, 'work');
      const appId = 'cli_atom_zero_skills_ok';
      const hostAtomcode = join(home, '.atomcode');
      const hostSkillDir = join(hostAtomcode, 'skills', 'botmux-send');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(hostSkillDir, { recursive: true });
      writeFileSync(join(hostSkillDir, 'SKILL.md'), '# botmux-send\n');
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
      const recordPath = join(realpathSync(workDir), 'capture-zero-skills.json');
      writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(hostAtomcode, 'sessions')]);

      let logs = '';
      const messages: unknown[] = [];
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-zero-skills',
          HOME: home,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => messages.push(msg));

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-zero-skills',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        sandbox: true,
        promptInjection: 'none',
        replyDelivery: 'transcript',
      });

      const capture = await waitForJsonFile<RunnerCapture>(recordPath, worker, () => logs, 30_000);
      const expectedIso = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));
      expect(capture.argv[capture.argv.indexOf('--data-dir') + 1]).toBe(expectedIso);
      const zeroRejections = messages.filter(
        m => (m as { type?: string })?.type === 'error'
          && /零注入无法使用全局 botmux 技能目录/.test(JSON.stringify(m)),
      );
      expect(zeroRejections, `unexpected zero-injection rejection:\n${logs}\n${JSON.stringify(messages)}`).toHaveLength(0);
      // The isolated home is provisioned without host skills/.
      expect(existsSync(join(expectedIso, 'skills', 'botmux-send', 'SKILL.md'))).toBe(false);
    },
    45_000,
  );

  it('zero-injection preflight fails closed against a dirty isolated AtomCode skills dir', async () => {
    // Companion negative control: when the ISOLATED dir itself carries
    // botmux-* skills, the wired preflight (and the buildArgs guard) must
    // reject naming the isolated path and never launch the runner.
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-dirtyiso-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const appId = 'cli_atom_zero_dirty_iso';
    const botAtomcode = join(botmuxHome, 'bots', appId, 'atomcode');
    const dirtySkill = join(botAtomcode, 'skills', 'botmux-send');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(home, '.atomcode'), { recursive: true });
    mkdirSync(dirtySkill, { recursive: true, mode: 0o700 });
    writeFileSync(join(dirtySkill, 'SKILL.md'), '# botmux-send\n');
    mkdirSync(workDir, { recursive: true });
    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'should-not-exist-dirty-iso.json');
    writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(home, '.atomcode', 'sessions')]);

    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-dirty-iso',
        HOME: home,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-dirty-iso',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      sandbox: true,
      promptInjection: 'none',
    });

    await waitForWorkerClose(() => closed, recordPath);
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(existsSync(recordPath), combined).toBe(false);
    expect(combined).toMatch(/零注入无法使用全局 botmux 技能目录/);
    // The rejection must name the canonical ISOLATED dir, proving the preflight
    // consumed isolatedAtomcodeHome rather than the host ~/.atomcode.
    expect(combined).toContain(realpathSync(botAtomcode));
  }, 45_000);

  it.skipIf(!sandboxRuntime)(
    'denies host ~/.atomcode and custom host ATOMCODE_HOME in real bwrap even when workingDir === $HOME and sandboxPaths grants parent',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-homewd-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const fakeHome = join(root, 'fake-home');
      const hostAtomcode = join(fakeHome, '.atomcode');
      const customParent = join(root, 'shared-parent');
      const customHostAtomcode = join(customParent, 'custom-atomcode');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(hostAtomcode, 'sessions', 'bucket-host'), { recursive: true });
      mkdirSync(join(hostAtomcode, 'logs'), { recursive: true });
      mkdirSync(customHostAtomcode, { recursive: true });

      const hostAuthPath = join(hostAtomcode, 'auth.toml');
      const hostMcpPath = join(hostAtomcode, 'mcp.json');
      const hostSessionPath = join(hostAtomcode, 'sessions', 'bucket-host', 'secret.index');
      const hostLogPath = join(hostAtomcode, 'logs', 'host.log');
      const customAuthPath = join(customHostAtomcode, 'auth.toml');
      const workspaceNotePath = join(fakeHome, 'workspace-note.txt');
      writeFileSync(hostAuthPath, 'access_token = "default-at"\nrefresh_token = "DEFAULT_HOST_RT_SECRET"\n', { mode: 0o600 });
      writeFileSync(hostMcpPath, '{"mcpServers":{"host-only":{}}}\n', { mode: 0o600 });
      writeFileSync(hostSessionPath, '{"id":"host-only-session"}\n');
      writeFileSync(hostLogPath, 'host-log-secret\n');
      writeFileSync(customAuthPath, 'access_token = "custom-at"\nrefresh_token = "CUSTOM_HOST_RT_SECRET"\n', { mode: 0o600 });
      writeFileSync(workspaceNotePath, 'WORKSPACE_VISIBLE\n');

      const realFakeHome = realpathSync(fakeHome);
      const runnerPath = join(realFakeHome, 'fake-homewd-runner.mjs');
      const recordPath = join(realFakeHome, 'capture-homewd.json');
      writeFileSync(
        runnerPath,
        `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const dataDir = argv[argv.indexOf('--data-dir') + 1];
const tryRead = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
let isolatedWritable = false;
if (dataDir) {
  try {
    writeFileSync(join(dataDir, 'rw-check.txt'), 'ISO_WRITE_OK');
    isolatedWritable = readFileSync(join(dataDir, 'rw-check.txt'), 'utf8') === 'ISO_WRITE_OK';
  } catch {
    isolatedWritable = false;
  }
}
const capture = {
  dataDir,
  atomcodeHome: process.env.ATOMCODE_HOME ?? null,
  hostAuth: tryRead(${JSON.stringify(realpathSync(hostAuthPath))}),
  hostMcp: tryRead(${JSON.stringify(realpathSync(hostMcpPath))}),
  hostSession: tryRead(${JSON.stringify(realpathSync(hostSessionPath))}),
  hostLog: tryRead(${JSON.stringify(realpathSync(hostLogPath))}),
  customHostAuth: tryRead(${JSON.stringify(realpathSync(customAuthPath))}),
  workspaceNote: tryRead(${JSON.stringify(realpathSync(workspaceNotePath))}),
  isolatedAuth: dataDir ? tryRead(join(dataDir, 'auth.toml')) : null,
  isolatedWritable,
};
const recordPath = ${JSON.stringify(recordPath)};
const tmpPath = \`\${recordPath}.\${process.pid}.tmp\`;
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, recordPath);
process.stdout.write('AtomCode homewd runner ready\\n›\\n');
setInterval(() => {}, 1000);
`,
      );

      const appId = 'cli_atom_sbx_homewd';
      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-homewd',
          HOME: fakeHome,
          ATOMCODE_HOME: customHostAtomcode,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-homewd',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: fakeHome,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        readIsolation: true,
        sandboxPaths: { readWrite: [customParent] },
      });

      const capture = await waitForJsonFile<{
        dataDir: string;
        atomcodeHome: string | null;
        hostAuth: string | null;
        hostMcp: string | null;
        hostSession: string | null;
        hostLog: string | null;
        customHostAuth: string | null;
        workspaceNote: string | null;
        isolatedAuth: string | null;
        isolatedWritable: boolean;
      }>(recordPath, worker, () => logs, 30_000);

      const expectedIso = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));
      expect(capture.dataDir).toBe(expectedIso);
      expect(capture.atomcodeHome).toBe(expectedIso);
      // Host ~/.atomcode and custom host ATOMCODE_HOME must ALL be denied
      expect(capture.hostAuth).toBeNull();
      expect(capture.hostMcp).toBeNull();
      expect(capture.hostSession).toBeNull();
      expect(capture.hostLog).toBeNull();
      expect(capture.customHostAuth).toBeNull();
      // Workspace inside workingDir === fakeHome and isolated BOT_HOME/atomcode stay accessible
      expect(capture.workspaceNote).toBe('WORKSPACE_VISIBLE\n');
      expect(capture.isolatedAuth).toContain('access_token = "custom-at"');
      expect(capture.isolatedWritable).toBe(true);
    },
    45_000,
  );

  it('refuses unsafe AtomCode host-root layout when ATOMCODE_HOME contains workingDir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-badlayout-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const runnerPath = join(realpathSync(workDir), 'fake-runner.mjs');
    const recordPath = join(realpathSync(workDir), 'should-not-exist-badlayout.json');
    writeProbeRunner(runnerPath, recordPath, [join(home, 'nope')], [join(home, '.atomcode', 'sessions')]);

    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-badlayout',
        HOME: home,
        ATOMCODE_HOME: workDir,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-badlayout',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: 'cli_atom_badlayout',
      larkAppSecret: 'test-secret',
      sandbox: true,
    });

    await waitForWorkerClose(() => closed, recordPath);
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(existsSync(recordPath), combined).toBe(false);
    expect(combined).toContain('refusing AtomCode read-isolation layout');
    expect(combined).toContain('workingDir');
  }, 45_000);

  it.skipIf(!sandboxRuntime)(
    'keeps host AtomCode sealed when sandboxPaths explicitly grants deeper auth.toml/sessions paths (mandatory seal ceiling)',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-deepgrant-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const fakeHome = join(root, 'fake-home');
      const hostAtomcode = join(fakeHome, '.atomcode');
      const hostAuthPath = join(hostAtomcode, 'auth.toml');
      const hostSessionPath = join(hostAtomcode, 'sessions', 'bucket-host', 'secret.index');
      const customParent = join(root, 'shared-parent');
      const customHostAtomcode = join(customParent, 'custom-atomcode');
      const customAuthPath = join(customHostAtomcode, 'auth.toml');
      const workspaceNotePath = join(fakeHome, 'workspace-note.txt');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(hostAtomcode, 'sessions', 'bucket-host'), { recursive: true });
      mkdirSync(customHostAtomcode, { recursive: true });
      mkdirSync(fakeHome, { recursive: true });
      writeFileSync(hostAuthPath, 'access_token = "default-at"\nrefresh_token = "DEFAULT_DEEP_GRANT_RT"\n', { mode: 0o600 });
      writeFileSync(hostSessionPath, '{"id":"host-only-session"}');
      writeFileSync(customAuthPath, 'access_token = "custom-at"\nrefresh_token = "CUSTOM_DEEP_RT"\n', { mode: 0o600 });
      writeFileSync(workspaceNotePath, 'WORKSPACE_VISIBLE\n');

      const realFakeHome = realpathSync(fakeHome);
      const runnerPath = join(realFakeHome, 'deepgrant-runner.mjs');
      const recordPath = join(realFakeHome, 'capture-deepgrant.json');
      writeFileSync(
        runnerPath,
        `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const dataDir = argv[argv.indexOf('--data-dir') + 1];
const tryRead = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
let isolatedWritable = false;
if (dataDir) {
  try {
    writeFileSync(join(dataDir, 'rw-check.txt'), 'ISO_WRITE_OK');
    isolatedWritable = readFileSync(join(dataDir, 'rw-check.txt'), 'utf8') === 'ISO_WRITE_OK';
  } catch {
    isolatedWritable = false;
  }
}
const capture = {
  dataDir,
  hostAuth: tryRead(${JSON.stringify(realpathSync(hostAuthPath))}),
  hostSession: tryRead(${JSON.stringify(realpathSync(hostSessionPath))}),
  customHostAuth: tryRead(${JSON.stringify(realpathSync(customAuthPath))}),
  workspaceNote: tryRead(${JSON.stringify(realpathSync(workspaceNotePath))}),
  isolatedAuth: dataDir ? tryRead(join(dataDir, 'auth.toml')) : null,
  isolatedWritable,
};
const recordPath = ${JSON.stringify(recordPath)};
const tmpPath = \`\${recordPath}.\${process.pid}.tmp\`;
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, recordPath);
process.stdout.write('AtomCode deepgrant runner ready\\n›\\n');
setInterval(() => {}, 1000);
`,
      );

      const appId = 'cli_atom_deepgrant';
      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-deepgrant',
          HOME: fakeHome,
          ATOMCODE_HOME: customHostAtomcode,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-deepgrant',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: fakeHome,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        readIsolation: true,
        // The operator explicitly grants the credential FILE and a sessions
        // subtree inside the sealed host root; the mandatory seal must win.
        sandboxPaths: { readWrite: [customParent, hostAuthPath, hostSessionPath] },
      });

      const capture = await waitForJsonFile<{
        dataDir: string;
        hostAuth: string | null;
        hostSession: string | null;
        customHostAuth: string | null;
        workspaceNote: string | null;
        isolatedAuth: string | null;
        isolatedWritable: boolean;
      }>(recordPath, worker, () => logs, 30_000);

      const expectedIso = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));
      expect(capture.dataDir).toBe(expectedIso);
      expect(capture.hostAuth).toBeNull();
      expect(capture.hostSession).toBeNull();
      expect(capture.customHostAuth).toBeNull();
      expect(capture.workspaceNote).toBe('WORKSPACE_VISIBLE\n');
      expect(capture.isolatedAuth).toContain('access_token = "custom-at"');
      expect(capture.isolatedWritable).toBe(true);
      // The suppression must be logged (no silent drop).
      expect(logs).toContain('inside mandatory AtomCode host-root deny root ignored');
    },
    45_000,
  );

  it('fails closed when a symlinked ~/.atomcode alias sits in the writable working dir (alias unlink protection)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-aliasgate-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const fakeHome = join(root, 'fake-home');
    const dotfilesAtomcode = join(root, 'dotfiles', 'atomcode');
    const linkPath = join(fakeHome, '.atomcode');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(dotfilesAtomcode, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(join(dotfilesAtomcode, 'auth.toml'), 'refresh_token = "ALIAS_GATE_RT_SECRET"\n', { mode: 0o600 });
    symlinkSync(dotfilesAtomcode, linkPath);

    const runnerPath = join(realpathSync(fakeHome), 'aliasgate-runner.mjs');
    const recordPath = join(realpathSync(fakeHome), 'capture-aliasgate.json');
    writeProbeRunner(runnerPath, recordPath, [join(dotfilesAtomcode, 'auth.toml')], [join(dotfilesAtomcode, 'sessions')]);

    const appId = 'cli_atom_aliasgate';
    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-aliasgate',
        HOME: fakeHome,
        ATOMCODE_HOME: linkPath,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-aliasgate',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: fakeHome,
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      readIsolation: true,
    });

    await waitForWorkerClose(() => closed, recordPath);
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(existsSync(recordPath), combined).toBe(false);
    // The alias parent (workingDir=$HOME) is rw-bound: without a mountable
    // alias mask the sandbox could unlink the host symlink, so the spawn must
    // fail closed with the actionable gate message.
    expect(combined).toContain('symlink alias inside a writable sandbox tree');
  }, 45_000);

  it.skipIf(!sandboxRuntime)(
    'resolves intermediate symlinks with kernel .. semantics and denies the real DOTDOT root under workingDir',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-dotdot-'));
      temps.push(root);
      const botmuxHome = join(root, '.botmux');
      const dataDir = join(botmuxHome, 'data');
      const home = join(root, 'home');
      const dotfiles = join(root, 'dotfiles');
      const configDir = join(dotfiles, 'config');
      const realAtomcode = join(dotfiles, 'atomcode');
      const linksPath = join(home, 'links');
      const atomcodeLink = join(home, '.atomcode');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      mkdirSync(join(realAtomcode, 'sessions', 'bucket-host'), { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(realAtomcode, 'auth.toml'),
        'access_token = "dotdot-at"\nrefresh_token = "DOTDOT_REAL_SECRET"\n',
        { mode: 0o600 },
      );
      writeFileSync(join(realAtomcode, 'mcp.json'), '{"mcpServers":{"dotdot":{}}}\n', { mode: 0o600 });
      writeFileSync(join(realAtomcode, 'sessions', 'bucket-host', 'secret.index'), '{"id":"dotdot-session"}\n');
      // HOME/links -> <root>/dotfiles/config (real dir); HOME/.atomcode -> links/../atomcode (raw target).
      symlinkSync(configDir, linksPath);
      symlinkSync('links/../atomcode', atomcodeLink);

      const realDotfiles = realpathSync(dotfiles);
      const runnerPath = join(realDotfiles, 'dotdot-runner.mjs');
      const recordPath = join(realDotfiles, 'capture-dotdot.json');
      writeFileSync(
        runnerPath,
        `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const dataDir = argv[argv.indexOf('--data-dir') + 1];
const tryRead = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
let isolatedWritable = false;
if (dataDir) {
  try {
    writeFileSync(join(dataDir, 'rw-check.txt'), 'ISO_WRITE_OK');
    isolatedWritable = readFileSync(join(dataDir, 'rw-check.txt'), 'utf8') === 'ISO_WRITE_OK';
  } catch {
    isolatedWritable = false;
  }
}
const capture = {
  dataDir,
  // The REAL root the kernel resolves the chain to, sitting under workingDir=dotfiles.
  realAuth: tryRead(${JSON.stringify(join(realpathSync(realAtomcode), 'auth.toml'))}),
  realMcp: tryRead(${JSON.stringify(join(realpathSync(realAtomcode), 'mcp.json'))}),
  realSession: tryRead(${JSON.stringify(join(realpathSync(realAtomcode), 'sessions', 'bucket-host', 'secret.index'))}),
  // The lexical alias lives under HOME, which is not bound in this layout.
  aliasAuth: tryRead(${JSON.stringify(join(home, '.atomcode', 'auth.toml'))}),
  isolatedAuth: dataDir ? tryRead(join(dataDir, 'auth.toml')) : null,
  isolatedWritable,
};
const recordPath = ${JSON.stringify(recordPath)};
const tmpPath = \`\${recordPath}.\${process.pid}.tmp\`;
writeFileSync(tmpPath, JSON.stringify(capture));
renameSync(tmpPath, recordPath);
process.stdout.write('AtomCode dotdot runner ready\\n›\\n');
setInterval(() => {}, 1000);
`,
      );

      const appId = 'cli_atom_dotdot';
      let logs = '';
      const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'atomcode-sbx-dotdot',
          HOME: home,
          ATOMCODE_HOME: atomcodeLink,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      activeWorkers.push(worker);
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.send({
        type: 'init',
        sessionId: 'atomcode-sbx-dotdot',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: dotfiles,
        cliId: 'atomcode',
        cliPathOverride: '/bin/true',
        backendType: 'pty',
        prompt: '',
        turnId: 'om_test',
        larkAppId: appId,
        larkAppSecret: 'test-secret',
        readIsolation: true,
      });

      const capture = await waitForJsonFile<{
        dataDir: string;
        realAuth: string | null;
        realMcp: string | null;
        realSession: string | null;
        aliasAuth: string | null;
        isolatedAuth: string | null;
        isolatedWritable: boolean;
      }>(recordPath, worker, () => logs, 30_000);

      const expectedIso = realpathSync(join(botmuxHome, 'bots', appId, 'atomcode'));
      expect(capture.dataDir).toBe(expectedIso);
      // The corrected resolver anchors the deny on the real DOTDOT root under
      // the workingDir bind, so the host refresh token stays invisible.
      expect(capture.realAuth).toBeNull();
      expect(capture.realMcp).toBeNull();
      expect(capture.realSession).toBeNull();
      expect(capture.aliasAuth).toBeNull();
      // Provisioning followed the chain and seeded the per-bot isolated home.
      expect(capture.isolatedAuth).toContain('access_token = "dotdot-at"');
      expect(capture.isolatedWritable).toBe(true);
      expect(logs).not.toContain("Can't create file");
    },
    45_000,
  );

  it('fails closed when the default ~/.atomcode dangling symlink aliases another bot writable BOT_HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-sbx-danglingcross-'));
    temps.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const botsRoot = join(botmuxHome, 'bots');
    const victimAtomcode = join(botsRoot, 'cli_victim', 'atomcode');
    const aliasPath = join(home, '.atomcode');
    const currentAppId = 'cli_atom_danglingcross';
    const currentAtomcode = join(botsRoot, currentAppId, 'atomcode');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, 'work'), { recursive: true });
    // The victim target is deliberately ABSENT (dangling symlink): the guard
    // must see the link TARGET path inside the managed bots root even though
    // canonicalPathNearest() would return the alias and miss it.
    // Default ~/.atomcode is a symlink into ANOTHER bot's agent-writable home.
    symlinkSync(victimAtomcode, aliasPath);

    const runnerPath = join(realpathSync(home), 'danglingcross-runner.mjs');
    const recordPath = join(realpathSync(home), 'capture-danglingcross.json');
    writeProbeRunner(runnerPath, recordPath, [join(victimAtomcode, 'auth.toml')], [join(victimAtomcode, 'sessions')]);

    let logs = '';
    const messages: unknown[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: 'atomcode-sbx-danglingcross',
        HOME: home,
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    activeWorkers.push(worker);
    let closed = false;
    worker.once('close', () => { closed = true; });
    worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
    worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
    worker.on('message', msg => messages.push(msg));

    worker.send({
      type: 'init',
      sessionId: 'atomcode-sbx-danglingcross',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: join(root, 'work'),
      cliId: 'atomcode',
      cliPathOverride: '/bin/true',
      backendType: 'pty',
      prompt: '',
      turnId: 'om_test',
      larkAppId: currentAppId,
      larkAppSecret: 'test-secret',
      sandbox: true,
    });

    await waitForWorkerClose(() => closed, recordPath);
    const combined = `${logs}\n${JSON.stringify(messages)}`;
    expect(existsSync(recordPath), combined).toBe(false);
    expect(combined).toContain('resolves inside managed bots root');
    // The current bot must never have been provisioned from the victim's home.
    expect(existsSync(join(currentAtomcode, 'auth.toml'))).toBe(false);
    if (existsSync(join(currentAtomcode, 'auth.toml'))) {
      expect(readFileSync(join(currentAtomcode, 'auth.toml'), 'utf8')).not.toContain('VICTIM_RT_R3_SECRET');
    }
  }, 45_000);
});
