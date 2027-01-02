/**
 * dsh-runner integration tests: spawn the real runner against the fake dsh
 * SDK JSON-RPC server (test/fixtures/fake-dsh-server.mjs).
 *
 * Run: pnpm vitest run test/dsh-runner.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readlinkSync, existsSync, writeFileSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonLines } from './helpers/read-json-lines.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { captureDshProcessIdentity } from '../src/services/dsh-process-attestation.js';

const RUNNER_PATH = resolve('src/dsh-runner.ts');
const FAKE_SERVER = resolve('test/fixtures/fake-dsh-server.mjs');
const CONTROL_PREFIX = '::botmux-dsh:';

interface Harness {
  child: ChildProcessWithoutNullStreams;
  home: string;
  logPath: string;
  stdout: string;
  stderr: string;
}

const liveChildren = new Set<ChildProcessWithoutNullStreams>();

function makeFrame(content: string, replyTurnId?: string): string {
  return `${CONTROL_PREFIX}${Buffer.from(JSON.stringify({
    type: 'message', content, ...(replyTurnId ? { replyTurnId } : {}),
  }), 'utf8').toString('base64')}\n`;
}

function parseMarkers(stdout: string): Array<{ kind: string; payload: any }> {
  const markers: Array<{ kind: string; payload: any }> = [];
  const re = /\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stdout))) {
    markers.push({ kind: m[1], payload: JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')) });
  }
  return markers;
}

async function waitFor(
  get: () => boolean,
  { timeout = 15_000, interval = 50, label = 'condition' }: { timeout?: number; interval?: number; label?: string } = {},
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (get()) return;
    await new Promise(r => setTimeout(r, interval));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function spawnRunner(
  scenario: string,
  extraArgs: string[] = [],
  envOverrides: NodeJS.ProcessEnv = {},
  homeOverride?: string,
): Harness {
  const home = homeOverride ?? mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
  const logPath = join(home, 'prompts.jsonl');
  const runner = envOverrides.FAKE_DSH_ADV_TIMER_CHAIN === '1'
    ? resolve('test/fixtures/dsh-deadline-runner.mjs') : RUNNER_PATH;
  const child = spawnTsScript(runner, [
    '--session-id', 'test-session',
    '--dsh-bin', FAKE_SERVER,
    '--cwd', home,
    '--bot-name', 'TestBot',
    ...extraArgs,
  ], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: home,
      DSH_HOME: join(home, '.dsh'),
      FAKE_DSH_SCENARIO: scenario,
      FAKE_DSH_LOG: logPath,
      DSH_CORDIS_CONFIG: '',
      ...envOverrides,
    },
  }) as ChildProcessWithoutNullStreams;
  liveChildren.add(child);
  const h: Harness = { child, home, logPath, stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { h.stdout += d; });
  child.stderr.on('data', (d: string) => { h.stderr += d; });
  child.on('exit', () => liveChildren.delete(child));
  return h;
}

function readLog(h: Harness): any[] {
  return readJsonLines(h.logPath);
}

/** Only the session/prompt entries (initialize and phase markers filtered out). */
function readPrompts(h: Harness): any[] {
  return readLog(h).filter((r: any) => r.prompt);
}

/** Write a native ~/.dsh/settings.yaml + optional .credentials.yaml in the test HOME. */
function writeNativeDshConfig(home: string, settingsYaml: string, credentialsYaml?: string): void {
  const dshDir = join(home, '.dsh');
  mkdirSync(dshDir, { recursive: true });
  writeFileSync(join(dshDir, 'settings.yaml'), settingsYaml, 'utf8');
  if (credentialsYaml !== undefined) {
    writeFileSync(join(dshDir, '.credentials.yaml'), credentialsYaml, 'utf8');
  }
}

const SUPER_RELAY_SETTINGS = `
llm-pi-ai:
  providers:
    super-relay:
      apiKeyEnv: SUPER_RELAY_API_KEY
      api: openai-completions
      baseURL: https://super-relay.example.com/v1
      models:
        - id: model_hub/es1_orange_o48
          name: es1_orange_o48
          contextWindow: 1000000
agent-default-model:
  provider: super-relay
  model: model_hub/es1_orange_o48
`;

const PROFILE_MODEL = `
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: flatkey
    model: deepseek-v4-1-flash-1017
- id: unrelated-plugin
  config:
    value: !!js "(() => { throw new Error('must not execute'); })()"
    apiKey: config-secret-must-not-be-logged
`;

function profileModelWithEffort(effort: string): string {
  return PROFILE_MODEL.replace(
    '    model: deepseek-v4-1-flash-1017',
    `    model: deepseek-v4-1-flash-1017\n    reasoningEffort: ${effort}`,
  );
}

const SUPER_RELAY_SETTINGS_WITH_EFFORT = SUPER_RELAY_SETTINGS.replace(
  '  model: model_hub/es1_orange_o48\n',
  '  model: model_hub/es1_orange_o48\n  reasoningEffort: medium\n',
);

describe('dsh-runner', () => {
  let h: Harness | undefined;

  beforeEach(() => { h = undefined; });
  afterEach(() => {
    if (h && !h.child.killed) {
      try { h.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });
  afterEach(() => {
    for (const child of liveChildren) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    liveChildren.clear();
  });

  it('restores the exact native session in another process without replaying old output', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resume-'));
    const env = { FAKE_DSH_STORE: join(home, 'native-store') };
    const first = spawnRunner('happy', [], env, home);
    await waitFor(() => first.stdout.includes('›'));
    first.child.stdin.write(makeFrame('MEMORY_TOPIC_A'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'));
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null);

    h = spawnRunner('happy', ['--resume', '--resume-session-id', nativeId], env, home);
    await waitFor(() => h!.stdout.includes('›'));
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final')).toEqual([]);
    h.child.stdin.write(makeFrame('recall'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'));
    expect(parseMarkers(h.stdout).find(m => m.kind === 'final')!.payload.content).toContain('MEMORY_TOPIC_A');
    expect(readPrompts(h).at(-1).prompt).toEqual({ sessionId: nativeId, contentBlocks: [{ type: 'text', text: 'recall' }] });
    expect(h.stdout).not.toContain('STALE RESUME OUTPUT');
  });

  it.each([false, true])('recovers native creation before the prompt ACK only in the same store (store changed: %s)', async storeChanged => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-partial-'));
    const env = { FAKE_DSH_STORE: join(home, 'native-store') };
    const first = spawnRunner('durable-before-ack', [], env, home);
    await waitFor(() => first.stdout.includes('›'));
    first.child.stdin.write(makeFrame('DURABLE_BEFORE_ACK'));
    await waitFor(() => existsSync(join(env.FAKE_DSH_STORE, 'session-test-session.json')));
    expect(parseMarkers(first.stdout).some(m => m.kind === 'thread')).toBe(false);
    first.child.kill('SIGTERM');
    await waitFor(() => first.child.exitCode !== null);
    const startOfRetry = readLog(first).length;
    h = spawnRunner('happy', ['--resume'], storeChanged ? { FAKE_DSH_STORE: join(home, 'different-store') } : env, home);
    if (storeChanged) {
      h.child.stdin.write(makeFrame('must not create another conversation'));
      await waitFor(() => h!.child.exitCode !== null);
      expect(h.child.exitCode).toBe(1);
      expect(h.stderr).toContain('Cannot resume exact DSH session');
      expect(readLog(h).slice(startOfRetry).filter(row => row.prompt)).toEqual([]);
      expect(existsSync(join(env.FAKE_DSH_STORE, 'session-test-session.json'))).toBe(true);
      return;
    }
    await waitFor(() => h!.stdout.includes('›'));
    h.child.stdin.write(makeFrame('recall'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'));
    expect(parseMarkers(h.stdout).find(m => m.kind === 'final')!.payload.content).toContain('DURABLE_BEFORE_ACK');
  });

  it.each(['missing history', 'session is locked', 'method not found', 'corrupt transcript'])(
    'fails closed on resume error: %s', async reason => {
      h = spawnRunner('happy', ['--resume', '--resume-session-id', 'session-original'], { FAKE_DSH_RESUME_ERROR: reason });
      h.child.stdin.write(makeFrame('must never reach the model'));
      await waitFor(() => h!.child.exitCode !== null);
      expect(h.child.exitCode).toBe(1);
      expect(readPrompts(h)).toEqual([]);
      expect(h.stderr).toContain(reason);
      expect(h.stdout).not.toContain('›');
      expect(readLog(h).find(r => r.resume)?.resume.sessionId).toBe('session-original');
    },
  );

  it('cancels a pending restore before admitting queued input', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-cancel-'));
    const store = join(home, 'native-store');
    mkdirSync(store);
    writeFileSync(join(store, 'session-test-session.json'), JSON.stringify({ memory: 'keep' }));
    h = spawnRunner('happy', ['--resume'], {
      FAKE_DSH_STORE: store, FAKE_DSH_RESUME_DELAY_MS: '300', FAKE_DSH_SHUTDOWN_DELAY_MS: '800',
    }, home);
    h.child.stdin.write(makeFrame('do not execute'));
    await waitFor(() => readLog(h!).some(r => r.resume));
    h.child.kill('SIGTERM');
    await waitFor(() => h!.child.exitCode !== null);
    expect(readPrompts(h)).toEqual([]);
    expect(h.stdout).not.toContain('›');
    expect(JSON.parse(readFileSync(join(store, 'session-test-session.json'), 'utf8')).memory).toBe('keep');
  });

  it('isolates concurrent Topic sessions in the same native home and cwd', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-isolation-'));
    const env = { FAKE_DSH_STORE: join(home, 'native-store') };
    const a = spawnRunner('happy', ['--session-id', 'topic-a'], env, home);
    const b = spawnRunner('happy', ['--session-id', 'topic-b'], env, home);
    await waitFor(() => a.stdout.includes('›') && b.stdout.includes('›'));
    a.child.stdin.write(makeFrame('ONLY_A'));
    b.child.stdin.write(makeFrame('ONLY_B'));
    await waitFor(() => [a, b].every(r => parseMarkers(r.stdout).some(m => m.kind === 'final')));
    const ids = [a, b].map(r => parseMarkers(r.stdout).find(m => m.kind === 'thread')!.payload.threadId);
    expect(new Set(ids).size).toBe(2);
    for (const r of [a, b]) r.child.stdin.end();
    await waitFor(() => [a, b].every(r => r.child.exitCode !== null));
    const ar = spawnRunner('happy', ['--session-id', 'topic-a', '--resume'], env, home);
    const br = spawnRunner('happy', ['--session-id', 'topic-b', '--resume'], env, home);
    await waitFor(() => ar.stdout.includes('›') && br.stdout.includes('›'));
    for (const r of [ar, br]) r.child.stdin.write(makeFrame('recall'));
    await waitFor(() => [ar, br].every(r => parseMarkers(r.stdout).some(m => m.kind === 'final')));
    const text = (r: Harness) => parseMarkers(r.stdout).find(m => m.kind === 'final')!.payload.content;
    expect(text(ar)).toContain('ONLY_A'); expect(text(ar)).not.toContain('ONLY_B');
    expect(text(br)).toContain('ONLY_B'); expect(text(br)).not.toContain('ONLY_A');
  });

  it('does not deliver a final reply or readiness when a turn settles during shutdown', async () => {
    h = spawnRunner('hang', [], { FAKE_DSH_SHUTDOWN_COMPLETES_TURN: '1', FAKE_DSH_SHUTDOWN_DELAY_MS: '200' });
    await waitFor(() => h!.stdout.includes('›'));
    h.child.stdin.write(makeFrame('pending turn'));
    await waitFor(() => readPrompts(h!).length === 1);
    h.child.kill('SIGTERM');
    await waitFor(() => h!.child.exitCode !== null);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final')).toEqual([]);
    expect(h.stdout.match(/›/g)).toHaveLength(1);
  });

  it.each([false, true])('applies the selected workspace before readiness, or fails closed (set failure=%s)', async fail => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-cwd-'));
    const oldCwd = join(home, 'previous-workspace');
    const store = join(home, 'native-store');
    mkdirSync(oldCwd); mkdirSync(store);
    const native = join(store, 'session-test-session.json');
    writeFileSync(native, JSON.stringify({ memory: 'keep history', cwd: oldCwd }));
    h = spawnRunner('happy', ['--resume'], { FAKE_DSH_STORE: store, ...(fail ? { FAKE_DSH_CWD_ERROR: 'permission denied' } : {}) }, home);
    h.child.stdin.write(makeFrame('run in selected workspace'));
    if (fail) {
      await waitFor(() => h!.child.exitCode !== null);
      expect(h.child.exitCode).toBe(1);
      expect(readPrompts(h)).toEqual([]);
      expect(h.stdout).not.toContain('›');
      expect(JSON.parse(readFileSync(native, 'utf8')).cwd).toBe(oldCwd);
    } else {
      await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'));
      expect(JSON.parse(readFileSync(native, 'utf8'))).toEqual({ memory: 'keep history', cwd: home });
      const entries = readLog(h);
      expect(entries.findIndex(r => r.setCwd)).toBeLessThan(entries.findIndex(r => r.prompt));
    }
  });

  it('syncs the selected workspace when the native stored cwd was deleted', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-cwd-deleted-'));
    const oldCwd = join(home, 'removed-workspace');
    const store = join(home, 'native-store');
    mkdirSync(oldCwd, { recursive: true });
    mkdirSync(store, { recursive: true });
    const native = join(store, 'session-test-session.json');
    writeFileSync(native, JSON.stringify({ memory: 'keep history', cwd: oldCwd }));
    // The previous workspace (e.g. a removed worktree) is gone before restart.
    rmSync(oldCwd, { recursive: true, force: true });
    h = spawnRunner('happy', ['--resume'], { FAKE_DSH_STORE: store }, home);
    h.child.stdin.write(makeFrame('recall history'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'));
    expect(JSON.parse(readFileSync(native, 'utf8'))).toEqual({ memory: 'keep history', cwd: home });
    const entries = readLog(h);
    expect(entries.findIndex(r => r.setCwd)).toBeLessThan(entries.findIndex(r => r.prompt));
    expect(parseMarkers(h.stdout).find(m => m.kind === 'final')!.payload.content).toContain('keep history');
  });

  it('fails closed when the post-set working directory still cannot be verified', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-cwd-bad-result-'));
    const oldCwd = join(home, 'previous-workspace');
    const store = join(home, 'native-store');
    mkdirSync(oldCwd, { recursive: true });
    mkdirSync(store, { recursive: true });
    const native = join(store, 'session-test-session.json');
    writeFileSync(native, JSON.stringify({ memory: 'keep history', cwd: oldCwd }));
    h = spawnRunner('happy', ['--resume'], { FAKE_DSH_STORE: store, FAKE_DSH_CWD_BAD_RESULT: '1' }, home);
    h.child.stdin.write(makeFrame('must never reach the model'));
    await waitFor(() => h!.child.exitCode !== null);
    expect(h.child.exitCode).toBe(1);
    expect(readPrompts(h)).toEqual([]);
    expect(h.stdout).not.toContain('›');
  });

  it('uses an official bundled SDK profile without installing legacy plugins or rewriting files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-bundled-'));
    const profile = join(home, '.dsh', 'profiles', 'sdk');
    mkdirSync(profile, { recursive: true });
    const pkg = JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } } });
    writeFileSync(join(profile, 'package.json'), pkg);
    h = spawnRunner('happy', ['--dsh-profile', 'sdk'], { FAKE_DSH_VERSION: '0.4.0-rc.1' }, home);
    await waitFor(() => h!.stdout.includes('›'));
    expect(readLog(h).filter(r => r.plugin)).toEqual([]);
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(pkg);
    expect(existsSync(join(profile, 'cordis.patch.yml'))).toBe(false);
  });

  it('boots, runs a turn, and delivers the final text with usage', async () => {
    h = spawnRunner('happy');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    expect(parseMarkers(h.stdout).find(m => m.kind === 'process_ready')?.payload).toEqual({});
    if (process.platform === 'linux') {
      const pid = h.child.pid!;
      const runnerArgs = readFileSync(`/proc/${pid}/cmdline`, 'utf8').slice(0, -1).split('\0').slice(1);
      const proof = captureDshProcessIdentity(pid, readlinkSync(`/proc/${pid}/exe`), runnerArgs);
      expect(proof).toMatchObject({ runnerPid: pid });
      expect(proof?.enginePid).not.toBe(pid);
      expect(readFileSync(`/proc/${proof!.enginePid}/cmdline`, 'utf8')).toContain(FAKE_SERVER);
    }

    h.child.stdin.write(makeFrame('你好'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('你好，我是 dsh。');
    expect(final.payload.usage).toEqual({
      inputTokens: 100,
      outputTokens: 42,
      cacheReadTokens: 10,
      cacheCreateTokens: 0,
    });
    const entries = parseMarkers(h.stdout).filter(m => m.kind === 'cot').flatMap(m => m.payload.entries);
    expect(entries.filter(entry => entry.kind === 'thinking')).toEqual([{ kind: 'thinking', text: 'thinking...' }]);
    expect(entries.some(entry => entry.kind === 'text')).toBe(false);
    // Tool calls render as progress lines.
    expect(h.stdout).toContain('🔧 bash');
    expect(h.stdout).toContain('✓ bash');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);
    expect(readLog(h).filter(r => r.wait)).toEqual([]);
    // The profile directory is created under the native dsh home.
    expect(existsSync(join(h.home, '.dsh', 'profiles', 'botmux'))).toBe(true);
    // The legacy ~/.botmux/dsh path must not be created anymore.
    expect(existsSync(join(h.home, '.botmux', 'dsh'))).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('keeps the SDK usable without engine attestation when proof setup is unavailable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-no-proof-'));
    const blocker = join(home, 'not-a-directory');
    writeFileSync(blocker, 'x');
    // tsx also writes a cache under TMPDIR; disable only the loader cache so
    // the real runner can reach the deliberately unavailable proof setup.
    h = spawnRunner('happy', [], { TMPDIR: blocker, TSX_DISABLE_CACHE: '1' }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready without proof' }).catch(error => {
      throw new Error(`${error}\nstdout:\n${h!.stdout}\nstderr:\n${h!.stderr}`);
    });

    const pid = h.child.pid!;
    const runnerArgs = readFileSync(`/proc/${pid}/cmdline`, 'utf8').slice(0, -1).split('\0').slice(1);
    expect(captureDshProcessIdentity(pid, readlinkSync(`/proc/${pid}/exe`), runnerArgs)).toBeUndefined();

    h.child.stdin.write(makeFrame('无证明也要完成这一轮'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'final without proof' });
    expect(parseMarkers(h.stdout).find(m => m.kind === 'final')?.payload.content).toContain('你好，我是 dsh。');
    expect(h.child.exitCode).toBeNull();
  });

  it('emits ordered CoT entries for reasoning without duplicating the final reply', async () => {
    const finalText = 'cot 最终回复';
    h = spawnRunner('reasoning', [], { FAKE_DSH_FINAL_TEXT: finalText });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('检查命令输出'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const markers = parseMarkers(h.stdout);
    const cot = markers.filter(m => m.kind === 'cot');
    expect(cot).toHaveLength(5);
    for (const marker of cot) expect(marker.payload.entries).toHaveLength(1);
    const entries = cot.flatMap(m => m.payload.entries);
    expect(entries).toEqual([
      { kind: 'thinking', text: '先确认命令' },
      { kind: 'text', text: '先执行一下命令。' },
      { kind: 'tool_call', id: 'call_cot_1', name: 'bash', args: '{"command":"echo cot-probe"}', subject: 'echo cot-probe' },
      { kind: 'tool_result', id: 'call_cot_1', result: 'cot-probe\n' },
      { kind: 'thinking', text: '输出已确认' },
    ]);
    expect(JSON.stringify(entries)).not.toContain(finalText);
    const finals = markers.filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toBe(finalText);
    expect(finals[0].payload.usage).toEqual({
      inputTokens: 100, outputTokens: 42, cacheReadTokens: 10, cacheCreateTokens: 0,
    });
    expect(h.stdout).toContain('🔧 bash {"command":"echo cot-probe"}');
    expect(h.stdout).toContain('✓ bash');
  });

  it('passes the question bridge patch to the dsh profile launch', async () => {
    h = spawnRunner('happy', ['--bridge-patch', '/tmp/botmux-bridge.yml']);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const argvEntry = readLog(h).find((entry: any) => Array.isArray(entry.argv));
    expect(argvEntry?.argv[0]).toBe('--profile');
    expect(argvEntry?.argv[1]).toBe('botmux');
    expect(argvEntry?.argv).toContain('--patch=/tmp/botmux-bridge.yml');
  });

  it('fails fast when the dsh binary is missing', async () => {
    h = spawnRunner('happy', ['--dsh-bin', '/nonexistent/dsh']);
    const exitPromise = new Promise<number | null>(resolve => h!.child.on('exit', resolve));
    const code = await exitPromise;

    expect(code).toBe(1);
    expect(h.stdout).not.toContain('dsh connected');
    expect(h.stdout).not.toContain('›');
  });

  it('boots with a profile name and reads provider/model from settings.yaml', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', ['--dsh-profile', 'botmux'], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    // The profile directory is created and seeded with package.json + cordis.yml
    // so `dsh --profile botmux` can start on a clean HOME.
    const profileDir = join(home, '.dsh', 'profiles', 'botmux');
    expect(existsSync(profileDir)).toBe(true);
    const profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    expect(profilePkg.dependencies['@deepseek-ai/dsh-tool-ask-user']).toBe('^0.1.1-rc.1');
    const profilePatch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
    expect(profilePatch).toContain("id: tool-ask-user");
    expect(profilePatch).toContain("name: '@deepseek-ai/dsh-tool-ask-user'");
    expect(profilePatch.indexOf('id: tool-ask-user')).toBeLessThan(profilePatch.indexOf('id: sdk-jsonrpc-server'));

    // initialize carries the provider + model from settings.yaml.
    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    expect(initEntry.initialize.provider).toBe('super-relay');
    expect(initEntry.initialize.model).toBe('model_hub/es1_orange_o48');
  });

  it('honors DSH_HOME for profiles, sessions and native settings', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-home-'));
    const dshHome = join(home, 'custom-dsh-home');
    mkdirSync(dshHome, { recursive: true });
    writeFileSync(join(dshHome, 'settings.yaml'), SUPER_RELAY_SETTINGS, 'utf8');
    h = spawnRunner('happy', ['--dsh-profile', 'botmux'], { DSH_HOME: dshHome }, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    expect(existsSync(join(dshHome, 'profiles', 'botmux'))).toBe(true);
    expect(existsSync(join(home, '.dsh', 'profiles', 'botmux'))).toBe(false);
    const initEntry = readLog(h).find((r: any) => r.initialize);
    expect(initEntry.initialize.provider).toBe('super-relay');
  });

  it('does not add the botmux-only ask tool to a custom profile', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', ['--dsh-profile', 'custom-profile'], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const profileDir = join(home, '.dsh', 'profiles', 'custom-profile');
    const profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    expect(profilePkg.dependencies['@deepseek-ai/dsh-tool-ask-user']).toBeUndefined();
    const profilePatch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
    expect(profilePatch).not.toContain('id: tool-ask-user');
  });

  it('migrates a pre-ask-tool botmux profile so the model can ask questions', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    const profileDir = join(home, '.dsh', 'profiles', 'botmux');
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-botmux',
      private: true,
      dependencies: {
        '@deepseek-ai/dsh-sdk-jsonrpc-server': '^0.1.1-rc.1',
        '@deepseek-ai/dsh-sdk-protocol': '^0.1.1-rc.1',
      },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }, null, 2) + '\n', 'utf8');
    writeFileSync(join(profileDir, 'cordis.yml'), '[]\n', 'utf8');
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      '# DSH profile: botmux (headless JSON-RPC server)',
      '# Auto-generated by botmux. dsh-base provides the full plugin tree;',
      '- insert:',
      '    - id: sdk-jsonrpc-server',
      "      name: '@deepseek-ai/dsh-sdk-jsonrpc-server'",
      '',
    ].join('\n'), 'utf8');

    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const migratedPkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    expect(migratedPkg.dependencies['@deepseek-ai/dsh-tool-ask-user']).toBe('^0.1.1-rc.1');
    const migratedPatch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
    expect(migratedPatch).toContain("id: tool-ask-user");
    expect(migratedPatch).toContain("name: '@deepseek-ai/dsh-tool-ask-user'");
    expect(migratedPatch.indexOf('id: tool-ask-user')).toBeLessThan(migratedPatch.indexOf('id: sdk-jsonrpc-server'));
  });

  it('keeps an ask-user version the user already set in the botmux profile', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    const profileDir = join(home, '.dsh', 'profiles', 'botmux');
    mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-tool-ask-user'), { recursive: true });
    writeFileSync(join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-tool-ask-user', 'package.json'), '{}\n', 'utf8');
    const pkgText = JSON.stringify({
      name: 'dsh-profile-botmux',
      private: true,
      dependencies: {
        '@deepseek-ai/dsh-sdk-jsonrpc-server': '^0.2.0-rc.2',
        '@deepseek-ai/dsh-sdk-protocol': '^0.2.0-rc.2',
        '@deepseek-ai/dsh-tool-ask-user': '^0.2.0-rc.2',
      },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }, null, 2) + '\n';
    writeFileSync(join(profileDir, 'package.json'), pkgText, 'utf8');
    writeFileSync(join(profileDir, 'cordis.yml'), '[]\n', 'utf8');
    writeFileSync(join(profileDir, 'cordis.patch.yml'), [
      '# DSH profile: botmux (headless JSON-RPC server)',
      '# Auto-generated by botmux. dsh-base provides the full plugin tree;',
      '- insert:',
      '    - id: tool-ask-user',
      "      name: '@deepseek-ai/dsh-tool-ask-user'",
      '    - id: sdk-jsonrpc-server',
      "      name: '@deepseek-ai/dsh-sdk-jsonrpc-server'",
      '',
    ].join('\n'), 'utf8');

    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toBe(pkgText);
  });

  it('aligns the generated SDK to the running dsh across upgrades and rollbacks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-sdk-upgrade-'));
    const profile = join(home, '.dsh', 'profiles', 'botmux');
    const names = ['dsh-sdk-jsonrpc-server', 'dsh-sdk-protocol', 'dsh-tool-ask-user']
      .map(name => `@deepseek-ai/${name}`);
    let patch: string | undefined;
    for (const [version, shouldInstall] of [
      ['0.3.0-rc.4', true], ['0.4.0-rc.1', true], ['0.4.0-rc.1', false], ['0.3.0-rc.4', true],
    ] as const) {
      rmSync(join(home, 'prompts.jsonl'), { force: true });
      h = spawnRunner('happy', [], { FAKE_DSH_VERSION: version }, home);
      await waitFor(() => h!.stdout.includes('›'), { label: version });
      const installs = readLog(h).filter(r => r.plugin);
      expect(installs).toEqual(shouldInstall ? [{
        plugin: ['plugin', '--profile', 'botmux', 'add', '--save-exact', ...names.map(name => `${name}@${version}`)],
      }] : []);
      const file = join(profile, 'package.json');
      const pkg = JSON.parse(readFileSync(file, 'utf8'));
      for (const name of names) expect(pkg.dependencies[name]).toBe(version);
      const patchFile = join(profile, 'cordis.patch.yml');
      if (patch === undefined) {
        pkg.dependencies['community-plugin'] = '1.2.3';
        writeFileSync(file, JSON.stringify(pkg));
        patch = readFileSync(patchFile, 'utf8') + '# user overlay\n';
        writeFileSync(patchFile, patch);
      } else {
        expect(pkg.dependencies['community-plugin']).toBe('1.2.3');
        expect(readFileSync(patchFile, 'utf8')).toBe(patch);
      }
      const exited = new Promise(resolve => h!.child.once('exit', resolve));
      h.child.stdin.end();
      await exited;
    }
  });

  it('fails before RPC initialization when pnpm did not install matching SDK peers', async () => {
    h = spawnRunner('happy', [], { FAKE_DSH_VERSION: '0.4.0-rc.1', FAKE_DSH_SKIP_INSTALL: '1' });
    await waitFor(() => h!.child.exitCode !== null);
    expect(h.child.exitCode).toBe(1);
    expect(h.stderr + h.stdout).toContain('could not align profile "botmux" SDK plugins with dsh 0.4.0-rc.1');
    expect(readLog(h).some(r => r.initialize)).toBe(false);
  });

  it('injects the identity preamble only on the first turn (multi-turn)', async () => {
    h = spawnRunner('happy');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('第一句'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, { label: 'first final' });
    h.child.stdin.write(makeFrame('第二句'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 2, { label: 'second final' });

    const prompts = readPrompts(h);
    expect(prompts).toHaveLength(2);
    const firstText = prompts[0].prompt.contentBlocks[0].text;
    const secondText = prompts[1].prompt.contentBlocks[0].text;
    expect(firstText).toContain('<botmux_identity>');
    expect(firstText).toContain('TestBot');
    expect(firstText).toContain('部署成功必须有实际观测依据');
    expect(firstText).toContain('第一句');
    expect(secondText).not.toContain('<botmux_identity>');
    expect(secondText).toBe('第二句');
  });

  it('delivers a JSON-RPC error as a final message', async () => {
    h = spawnRunner('error');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('触发错误'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('boom');
  });

  it('sends a diagnostic final when the agent produces no text', async () => {
    h = spawnRunner('empty');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('只调工具'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('没有生成最终回复');
    expect(final.payload.content).toContain('无法确认任务是否成功');
    expect(h.stdout).toContain('sent a diagnostic reply');
  });

  it('takes only the last assistant message as the final text and accumulates usage', async () => {
    h = spawnRunner('multi-step');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('多步任务'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    // The intermediate step text must not leak into the reply.
    expect(final.payload.content).toBe('你好，我是 dsh。');
    expect(final.payload.content).not.toContain('中间步骤');
    // Per-model-call usage accumulates into a turn total.
    expect(final.payload.usage).toEqual({
      inputTokens: 150,
      outputTokens: 50,
      cacheReadTokens: 7,
      cacheCreateTokens: 4,
    });
  });

  it('holds a subagent yield until the native tree and summary turn are quiescent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-subagent-yield-'));
    const release = join(home, 'release-subagents');
    h = spawnRunner('subagent-yield', [], { FAKE_DSH_SUBAGENT_RELEASE: release }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('并行委派后汇总', 'om_subagent_yield'));
    await waitFor(() => readLog(h!).some(r => r.subagentYielded), { label: 'first native idle' });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final' || m.kind === 'follow_up')).toEqual([]);

    writeFileSync(release, '1');
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'summary final' });
    const markers = parseMarkers(h.stdout);
    const finals = markers.filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toBe('两个子任务已结束，这是最终汇总。');
    expect(finals[0].payload.content).not.toContain('正在等待');
    expect(finals[0].payload.usage).toEqual({
      inputTokens: 30, outputTokens: 12, cacheReadTokens: 4, cacheCreateTokens: 6,
    });
    expect(markers.filter(m => m.kind === 'follow_up')).toEqual([]);
    expect(readLog(h).filter(r => r.wait)).toHaveLength(1);
    expect(readPrompts(h)).toHaveLength(1);
  });

  it('settles through native quiescence even when a subagent.finished notification is lost', async () => {
    h = spawnRunner('subagent-yield', [], { FAKE_DSH_OMIT_FINISHED: '1' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('漏掉一个完成通知', 'om_missing_finished'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'summary final' });
    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toBe('两个子任务已结束，这是最终汇总。');
    expect(h.child.exitCode).toBeNull();
  });

  it('attributes a failed tracked child without mistaking orphan or foreign failures for it', async () => {
    h = spawnRunner('subagent-yield', [], {
      FAKE_DSH_SUBAGENT_SECOND_STATUS: 'error',
      FAKE_DSH_SUBAGENT_NO_ROOT_TEXT: '1',
    });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('子任务失败', 'om_failed_child'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'failure final' });
    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('child-b');
    expect(final.payload.content).toContain('error');
    expect(final.payload.content).not.toContain('orphan');
    expect(final.payload.content).not.toContain('session-other');
  });

  it('keeps the hard watchdog over a quiescence wait that never settles', async () => {
    h = spawnRunner('subagent-yield', ['--turn-timeout-ms', '300'], { FAKE_DSH_SUBAGENT_STALL: '1' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    const closed = new Promise<number | null>(resolvePromise => h!.child.on('close', resolvePromise));
    h.child.stdin.write(makeFrame('子树始终不结算', 'om_stalled_tree'));
    expect(await closed).toBe(1);
    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toContain('hard limit');
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);
  }, 30_000);

  it('falls back to autonomous follow-up delivery when session/wait is unsupported', async () => {
    h = spawnRunner('subagent-yield', [], { FAKE_DSH_WAIT_UNSUPPORTED: '1' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('旧版 DSH 子任务', 'om_legacy_subagent'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'), { label: 'summary follow-up' });
    const markers = parseMarkers(h.stdout);
    expect(markers.filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual([
      '正在等待两个子任务完成后汇总',
    ]);
    expect(markers.filter(m => m.kind === 'follow_up')).toHaveLength(1);
    expect(markers.find(m => m.kind === 'follow_up')!.payload).toMatchObject({
      turnId: 'om_legacy_subagent',
      content: '两个子任务已结束，这是最终汇总。',
      usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 3, cacheCreateTokens: 4 },
    });
  });

  it('captures an autonomous Goal turn without dropping its final text or ownership', async () => {
    h = spawnRunner('autonomous-goal');
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('启动持久 Goal', 'om_goal_owner'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'), { label: 'Goal follow-up' });
    const markers = parseMarkers(h.stdout);
    expect(markers.filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual(['首轮 Goal 过渡答复']);
    expect(markers.filter(m => m.kind === 'follow_up')).toHaveLength(1);
    expect(markers.find(m => m.kind === 'follow_up')!.payload).toMatchObject({
      turnId: 'om_goal_owner',
      followUpId: 'session-test-session:2',
      content: 'Goal 自主续跑最终答复',
      usage: { inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheCreateTokens: 3 },
    });
    expect(JSON.stringify(markers)).not.toContain('FOREIGN_AUTONOMOUS_OUTPUT');
    expect(JSON.stringify(markers)).not.toContain('LATE_OLD_OUTPUT');
  });

  it('keeps a persistent Goal anchored to its origin across an unrelated user turn', async () => {
    h = spawnRunner('persistent-goal', [], { FAKE_DSH_FINAL_TEXT: 'USER_B_ANSWER' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('启动持久 Goal', 'om_goal_origin'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'GOAL_ROUND_2'), { label: 'Goal round two' });
    h.child.stdin.write(makeFrame('无关的新用户问题', 'om_unrelated_user'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'GOAL_ROUND_4'), { label: 'Goal round four after the user reply' });
    const markers = parseMarkers(h.stdout).filter(m => m.kind === 'final' || m.kind === 'follow_up');
    expect(markers.map(m => ({ kind: m.kind, content: m.payload.content, turnId: m.payload.turnId }))).toEqual([
      { kind: 'final', content: '首轮 Goal 过渡答复', turnId: undefined },
      { kind: 'follow_up', content: 'GOAL_ROUND_2', turnId: 'om_goal_origin' },
      { kind: 'final', content: 'USER_B_ANSWER', turnId: undefined },
      { kind: 'follow_up', content: 'GOAL_ROUND_4', turnId: 'om_goal_origin' },
    ]);
  });

  it('uses the Goal creation turn when its first autonomous round follows another user', async () => {
    h = spawnRunner('late-goal', [], { FAKE_DSH_FINAL_TEXT: 'USER_B_ANSWER' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('先创建 Goal', 'om_late_goal_origin'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'origin final' });
    h.child.stdin.write(makeFrame('Goal 尚未续跑时的新问题', 'om_late_goal_user'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'LATE_GOAL_ROUND_2'), { label: 'first autonomous Goal round' });
    const markers = parseMarkers(h.stdout).filter(m => m.kind === 'final' || m.kind === 'follow_up');
    expect(markers.map(m => ({ kind: m.kind, content: m.payload.content, turnId: m.payload.turnId }))).toEqual([
      { kind: 'final', content: '首轮 Goal 过渡答复', turnId: undefined },
      { kind: 'final', content: 'USER_B_ANSWER', turnId: undefined },
      { kind: 'follow_up', content: 'LATE_GOAL_ROUND_2', turnId: 'om_late_goal_origin' },
    ]);
  });

  it('holds an autonomous Goal subagent yield until its summary is quiescent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-autonomous-subagent-'));
    const release = join(home, 'release-summary');
    h = spawnRunner('autonomous-subagent', [], {
      FAKE_DSH_AUTONOMOUS_SUBAGENT_RELEASE: release,
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('启动会派生子任务的 Goal', 'om_goal_subagent_origin'));
    await waitFor(() => readLog(h!).some(r => r.autonomousSubagentYielded), { label: 'autonomous root idle' });
    await waitFor(() => readLog(h!).filter(r => r.wait).length === 1, { label: 'autonomous wait requested' });
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);

    writeFileSync(release, '1');
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === '自主 Goal 子任务最终汇总'), { label: 'single summary follow-up' });
    const markers = parseMarkers(h.stdout);
    const followUps = markers.filter(m => m.kind === 'follow_up');
    expect(followUps).toHaveLength(1);
    expect(followUps[0].payload).toMatchObject({
      turnId: 'om_goal_subagent_origin',
      followUpId: 'session-test-session:2',
      content: '自主 Goal 子任务最终汇总',
      usage: { inputTokens: 50, outputTokens: 16, cacheReadTokens: 6, cacheCreateTokens: 4 },
    });
    expect(markers.filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual(['首轮 Goal 过渡答复']);
  });

  it('retains the autonomous subagent fallback on servers without session/wait', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-autonomous-legacy-'));
    const release = join(home, 'release-summary');
    h = spawnRunner('autonomous-subagent', [], {
      FAKE_DSH_WAIT_UNSUPPORTED: '1',
      FAKE_DSH_AUTONOMOUS_SUBAGENT_RELEASE: release,
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('旧服务器上的自主 Goal', 'om_legacy_goal_subagent'));
    // The transitional follow-up proves the -32601 fallback settled the Goal
    // capture; only then release the child-result summary so the test does not
    // depend on the fixture's short auto-release timer under CI load.
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === '自主 Goal 正在等待子任务'), {
      timeout: 30_000, label: 'legacy transitional follow-up',
    });
    writeFileSync(release, '1');
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === '自主 Goal 子任务最终汇总'), {
      timeout: 30_000, label: 'legacy summary follow-up',
    });
    const followUps = parseMarkers(h.stdout).filter(m => m.kind === 'follow_up');
    expect(followUps.map(m => m.payload.content)).toEqual([
      '自主 Goal 正在等待子任务', '自主 Goal 子任务最终汇总',
    ]);
    expect(followUps.map(m => m.payload.turnId)).toEqual([
      'om_legacy_goal_subagent', 'om_legacy_goal_subagent',
    ]);
  });

  it.each([false, true])('preserves Goal identity and usage when a user overlaps native wait (summary first: %s)', async summaryFirst => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-interleaved-wait-'));
    const release = join(home, 'release-summary');
    const userAnswer = summaryFirst ? 'USER_AFTER_SUMMARY' : 'USER_BEFORE_SUMMARY';
    h = spawnRunner('adv-intervene', [], {
      FAKE_DSH_ADV_RELEASE: release,
      FAKE_DSH_FINAL_TEXT: userAnswer,
      ...(summaryFirst ? { FAKE_DSH_ADV_SUMMARY_BEFORE_USER: '1' } : {}),
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('创建自主 Goal', 'om_adv_interleave_origin'));
    await waitFor(() => readLog(h!).some(r => r.advAutonomousYielded)
      && readLog(h!).some(r => r.wait), { label: 'autonomous wait pending' });
    h.child.stdin.write(makeFrame('等待期间的新用户问题', 'om_adv_interleave_user'));
    await waitFor(() => readPrompts(h!).length === 2, { label: 'user prompt accepted' });
    writeFileSync(release, '1');
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final' && m.payload.content === userAnswer)
      && parseMarkers(h!.stdout).some(m => m.kind === 'follow_up' && m.payload.content === 'ADV_GOAL_SUMMARY'), {
      label: 'both user and Goal answers',
    });
    const markers = parseMarkers(h.stdout);
    expect(markers.filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual([
      'ADV_ORIGIN_FINAL', userAnswer,
    ]);
    const followUps = markers.filter(m => m.kind === 'follow_up');
    expect(followUps).toHaveLength(1);
    expect(followUps[0].payload).toMatchObject({
      turnId: 'om_adv_interleave_origin',
      followUpId: 'session-test-session:2',
      content: 'ADV_GOAL_SUMMARY',
      usage: { inputTokens: 50, outputTokens: 16, cacheReadTokens: 6, cacheCreateTokens: 4 },
    });
    expect(followUps[0].payload.content).not.toContain('ADV_GOAL_TRANSITION');
  });

  it('restores persistent Goal ownership across a runner restart and an unrelated user', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resume-goal-owner-'));
    const store = join(home, 'native-store');
    const first = spawnRunner('adv-resume', [], { FAKE_DSH_STORE: store }, home);
    await waitFor(() => first.stdout.includes('›'), { label: 'origin ready' });
    first.child.stdin.write(makeFrame('重启前创建 Goal', 'om_adv_restart_origin'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'
      && m.payload.content === 'ADV_RESUME_ORIGIN'), { label: 'origin final' });
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null, { label: 'origin stopped' });

    h = spawnRunner('adv-resume', ['--resume', '--resume-session-id', nativeId], {
      FAKE_DSH_STORE: store, FAKE_DSH_ADV_RESUMED: '1',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'resumed ready' });
    h.child.stdin.write(makeFrame('重启后的无关用户问题', 'om_adv_restart_user_b'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'ADV_RESUMED_GOAL_FINAL'), { label: 'resumed Goal follow-up' });
    const followUp = parseMarkers(h.stdout).find(m => m.kind === 'follow_up')!;
    expect(followUp.payload.turnId).toBe('om_adv_restart_origin');
  });

  it('fails closed for a resumed Goal whose persisted owner is unavailable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resume-goal-missing-owner-'));
    const store = join(home, 'native-store');
    const first = spawnRunner('adv-resume', [], { FAKE_DSH_STORE: store }, home);
    await waitFor(() => first.stdout.includes('›'), { label: 'origin ready' });
    first.child.stdin.write(makeFrame('创建将被删除归属状态的 Goal', 'om_missing_resume_origin'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'
      && m.payload.content === 'ADV_RESUME_ORIGIN'), { label: 'origin final' });
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null, { label: 'origin stopped' });
    rmSync(join(home, '.dsh', 'sessions', 'botmux', 'test-session', '.botmux-autonomous-state.json'), { force: true });

    h = spawnRunner('adv-resume', ['--resume', '--resume-session-id', nativeId], {
      FAKE_DSH_STORE: store, FAKE_DSH_ADV_RESUMED: '1',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'resumed ready' });
    h.child.stdin.write(makeFrame('归属状态缺失后的新用户问题', 'om_missing_resume_user_b'));
    await waitFor(() => readLog(h!).some(r => r.advResumedGoalCompleted), { label: 'unknown-owner Goal completed' });
    await waitFor(() => h!.stderr.includes('original owner is unavailable'), { label: 'missing-owner diagnostic' });
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);
    expect(h.stderr).toContain('original owner is unavailable');
  });

  it.each([false, true])('preserves the absolute autonomous hard deadline across merges (merged: %s)', async merged => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-autonomous-hard-deadline-'));
    h = spawnRunner('adv-intervene', ['--turn-timeout-ms', '200'], {
      FAKE_DSH_ADV_TIMER_CHAIN: '1',
      ...(merged ? {} : { FAKE_DSH_ADV_TIMER_NO_MERGE: '1' }),
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    // close follows exit and drains both pipes before inspecting the transcript.
    const closed = once(h.child, 'close', { signal: AbortSignal.timeout(5_000) });
    h.child.stdin.write(makeFrame('周期 Goal 事件与合并', 'om_timer_chain_origin'));
    await closed;
    expect(h.child.exitCode).toBe(1);
    expect(h.stderr).toContain('hard limit');
    const ticks = [...h.stderr.split('hard limit')[0].matchAll(/\[clock (\d+)\]/g)];
    expect(ticks.at(-1)?.[1]).toBe('800');
    // Receiving turn/start does not prove the runner accepted the continuation.
    const accepted = [...h.stdout.matchAll(/\[dsh\] autonomous continuation turn (\d+)/g)];
    expect(accepted.map(match => Number(match[1]))).toEqual(merged ? [2, 3] : [2]);
    expect(readLog(h).filter(r => r.advTimerSummaryTurn))
      .toEqual(merged ? [{ advTimerSummaryTurn: 3, at: 600 }] : []);
  });

  it('does not resurrect an autonomous follow-up when the engine exits during wait', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-engine-exit-wait-'));
    h = spawnRunner('adv-intervene', [], { FAKE_DSH_ADV_EXIT_ON_WAIT: '1' }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('wait 未回包时引擎退出', 'om_engine_exit_origin'));
    await waitFor(() => h!.child.exitCode !== null, { label: 'runner recycled after engine exit' });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final' || m.kind === 'follow_up')
      .map(m => ({ kind: m.kind, content: m.payload.content }))).toEqual([
      { kind: 'final', content: 'ADV_ORIGIN_FINAL' },
    ]);
  });

  it('delivers an autonomous Goal immediately after resume without a new user prompt', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resume-autonomous-start-'));
    const store = join(home, 'native-store');
    const first = spawnRunner('adv-resume', [], { FAKE_DSH_STORE: store }, home);
    await waitFor(() => first.stdout.includes('›'), { label: 'origin ready' });
    first.child.stdin.write(makeFrame('重启前创建自主 Goal', 'om_resume_autostart_origin'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'
      && m.payload.content === 'ADV_RESUME_ORIGIN'), { label: 'origin final' });
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null, { label: 'origin stopped' });

    h = spawnRunner('adv-resume', ['--resume', '--resume-session-id', nativeId], {
      FAKE_DSH_STORE: store, FAKE_DSH_ADV_GOAL_ON_RESUME: '1',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'resumed ready' });
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'ADV_GOAL_AFTER_RESUME_WITHOUT_USER'), {
      label: 'Goal follow-up without another prompt', timeout: 3000,
    });
    const followUp = parseMarkers(h.stdout).find(m => m.kind === 'follow_up')!;
    expect(followUp.payload.turnId).toBe('om_resume_autostart_origin');
  });

  it('drops an unproven resumed follow-up without blocking later valid owners', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-resume-partial-final-state-'));
    const store = join(home, 'native-store');
    const first = spawnRunner('adv-resume', [], { FAKE_DSH_STORE: store }, home);
    await waitFor(() => first.stdout.includes('›'), { label: 'origin ready' });
    first.child.stdin.write(makeFrame('制造半完成 final 状态', 'om_partial_state_origin'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'
      && m.payload.content === 'ADV_RESUME_ORIGIN'), { label: 'origin final' });
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    const statePath = join(home, '.dsh', 'sessions', 'botmux', 'test-session', '.botmux-autonomous-state.json');
    const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null, { label: 'origin stopped' });
    writeFileSync(statePath, JSON.stringify({ ...persisted, finalEmittedTurnIds: [] }));

    h = spawnRunner('adv-resume', ['--resume', '--resume-session-id', nativeId], {
      FAKE_DSH_STORE: store, FAKE_DSH_ADV_RESUMED: '1', FAKE_DSH_ADV_EXTRA_B_FOLLOWUP: '1',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'resumed ready' });
    h.child.stdin.write(makeFrame('后续合法用户 B', 'om_partial_state_user_b'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'
      && m.payload.content === 'ADV_VALID_B_CONTINUATION'), {
      label: 'later valid continuation after dropping unproven output', timeout: 3000,
    });
    const followUps = parseMarkers(h.stdout).filter(m => m.kind === 'follow_up');
    expect(followUps.map(m => m.payload.turnId)).toEqual(['om_partial_state_user_b']);
    expect(h.stderr).toContain('final proof unavailable');
  });

  it('does not let foreign notifications exhaust the local prompt ACK buffer', async () => {
    h = spawnRunner('adv-foreign-overflow');
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('本地消息不应受外部通知影响', 'om_foreign_overflow'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'local final' });
    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toBe('你好，我是 dsh。');
  });

  it('queues a new user prompt behind an autonomous turn without mixing their replies', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-autonomous-user-'));
    const release = join(home, 'release-autonomous');
    const finish = join(home, 'finish-autonomous');
    h = spawnRunner('autonomous-goal', [], {
      FAKE_DSH_AUTONOMOUS_RELEASE: release,
      FAKE_DSH_AUTONOMOUS_FINISH: finish,
      FAKE_DSH_FINAL_TEXT: '新用户问题的独立答复',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('启动 Goal', 'om_goal_before_user'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'initial final' });
    writeFileSync(release, '1');
    await waitFor(() => readLog(h!).some(r => r.autonomousStarted), { label: 'autonomous start' });

    h.child.stdin.write(makeFrame('中途的新问题', 'om_new_user_turn'));
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
    expect(readPrompts(h)).toHaveLength(2);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final')).toHaveLength(1);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toHaveLength(0);

    writeFileSync(finish, '1');
    await waitFor(() => parseMarkers(h!.stdout).filter(m => m.kind === 'final').length === 2
      && parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'), { label: 'follow-up and user final' });
    const markers = parseMarkers(h.stdout);
    expect(markers.find(m => m.kind === 'follow_up')!.payload).toMatchObject({
      turnId: 'om_goal_before_user', content: 'Goal 自主续跑最终答复',
    });
    expect(markers.filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual([
      '首轮 Goal 过渡答复', '新用户问题的独立答复',
    ]);
    expect(readPrompts(h)).toHaveLength(2);
    expect(readPrompts(h)[1].prompt.contentBlocks[0].text).toBe('中途的新问题');
  });

  it.each([false, true])('uses user/message rather than inbox receipt to separate an older Goal from a racing user turn (coalesced: %s)', async coalesced => {
    h = spawnRunner('goal-user-race', [], coalesced ? { FAKE_DSH_COALESCE_EVENTS: '1' } : {});
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('首轮用户输入', 'om_race_origin'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'initial final' });
    h.child.stdin.write(makeFrame('receipt 先到的新用户输入', 'om_race_new_user'));
    await waitFor(() => readLog(h!).some(r => r.raceCompleted)
      && parseMarkers(h!.stdout).filter(m => m.kind === 'final').length === 2
      && parseMarkers(h!.stdout).some(m => m.kind === 'follow_up'), { label: 'race-separated replies' });
    const markers = parseMarkers(h.stdout).filter(m => m.kind === 'final' || m.kind === 'follow_up');
    expect(markers.map(m => ({ kind: m.kind, turnId: m.payload.turnId, content: m.payload.content }))).toEqual([
      { kind: 'final', turnId: undefined, content: '首轮 Goal 过渡答复' },
      { kind: 'follow_up', turnId: 'om_race_origin', content: '旧 Goal 的最终答复' },
      { kind: 'final', turnId: undefined, content: '新用户自己的最终答复' },
    ]);
    expect(JSON.stringify(markers)).not.toContain('LATE_OLD_ASSISTANT');
    expect(markers[2].payload.usage).toEqual({
      inputTokens: 30, outputTokens: 8, cacheReadTokens: 4, cacheCreateTokens: 1,
    });
  });

  it('releases a new prompt when the native quiescence wait never answers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-wait-hang-'));
    h = spawnRunner('subagent-yield', [], {
      // A hung wait RPC does not stop the fake server's independent summary.
      // Keep the children yielded until the user has interrupted the first turn.
      FAKE_DSH_SUBAGENT_RELEASE: join(home, 'release-subagents'),
      FAKE_DSH_WAIT_HANG: '1',
      FAKE_DSH_COALESCE_EVENTS: '1',
      FAKE_DSH_FINAL_TEXT: 'wait 卡住时的新用户答复',
    }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('触发永不返回的 wait', 'om_wait_hang_origin'));
    await waitFor(() => readLog(h!).some(r => r.wait), { label: 'pending session/wait' });
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final')).toEqual([]);
    h.child.stdin.write(makeFrame('人工中途介入', 'om_wait_hang_new_user'));
    await waitFor(() => readPrompts(h!).length === 2
      && parseMarkers(h!.stdout).some(m => m.kind === 'final' && m.payload.content === 'wait 卡住时的新用户答复'), {
      label: 'new prompt admitted and settled without a wait response',
    });
    expect(readLog(h).some(r => r.subagentFinalized)).toBe(false);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual([
      '正在等待两个子任务完成后汇总', 'wait 卡住时的新用户答复',
    ]);
  });

  it('submits a new prompt to the native inbox even when an autonomous terminal is missing', async () => {
    h = spawnRunner('autonomous-goal', [], { FAKE_DSH_AUTONOMOUS_HANG: '1' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('首轮输入', 'om_hang_origin'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'initial final' });
    await waitFor(() => readLog(h!).some(r => r.autonomousStarted), { label: 'unfinished autonomous start' });
    h.child.stdin.write(makeFrame('不被本地捕获卡死的新输入', 'om_hang_new_user'));
    await waitFor(() => readPrompts(h!).length === 2, { label: 'second prompt reached native inbox' });
    expect(h.child.exitCode).toBeNull();
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);
  });

  it('drops aborted autonomous fragments and lets the next user turn settle normally', async () => {
    h = spawnRunner('autonomous-goal', [], {
      FAKE_DSH_AUTONOMOUS_ABORT: '1',
      FAKE_DSH_COALESCE_EVENTS: '1',
      FAKE_DSH_FINAL_TEXT: '取消后的用户答复',
    });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    h.child.stdin.write(makeFrame('启动后取消 Goal', 'om_aborted_goal'));
    await waitFor(() => readLog(h!).some(r => r.autonomousEnded), { label: 'aborted autonomous end' });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);

    h.child.stdin.write(makeFrame('取消后新问题', 'om_after_abort'));
    await waitFor(() => parseMarkers(h!.stdout).filter(m => m.kind === 'final').length === 2, { label: 'user final after abort' });
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual([
      '首轮 Goal 过渡答复', '取消后的用户答复',
    ]);
  });

  it('recycles a hung autonomous turn under the configured watchdog without publishing fragments', async () => {
    h = spawnRunner('autonomous-goal', ['--turn-timeout-ms', '300'], { FAKE_DSH_AUTONOMOUS_HANG: '1' });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });
    const closed = new Promise<number | null>(resolvePromise => h!.child.on('close', resolvePromise));
    h.child.stdin.write(makeFrame('自主轮次卡死', 'om_hung_goal'));
    expect(await closed).toBe(1);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final').map(m => m.payload.content)).toEqual(['首轮 Goal 过渡答复']);
    expect(parseMarkers(h.stdout).filter(m => m.kind === 'follow_up')).toEqual([]);
    expect(h.stderr).toContain('autonomous continuation timed out');
  }, 30_000);

  it('surfaces a turn-level error in the final instead of an empty reply', async () => {
    h = spawnRunner('turn-error');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('触发 turn 错误'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('Authentication Fails');
  });

  it('drops stale notifications that arrive before the inbox receipt', async () => {
    h = spawnRunner('stale');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('有旧通知'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    // The stale assistant/message and idle must not settle or pollute this turn.
    expect(final.payload.content).toBe('你好，我是 dsh。');
    expect(final.payload.content).not.toContain('STALE');
    expect(final.payload.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 });
  });

  it('claims the receipt when notifications arrive before the JSON-RPC response', async () => {
    h = spawnRunner('early-receipt');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('通知先到'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('你好，我是 dsh。');
    // The fixture logs phase markers: notifications must precede the response.
    // It logs the response phase only after sending the response, so the final
    // marker can show up before that line is written.
    await waitFor(() => readLog(h!).some((r: any) => r.phase === 'response'), { label: 'response phase logged' });
    const phases = readLog(h).filter((r: any) => r.phase).map((r: any) => r.phase);
    expect(phases).toEqual(['notifications', 'response']);
  });

  it('keeps the identity preamble for the retry after a rejected first prompt', async () => {
    h = spawnRunner('retry');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('第一次'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, { label: 'error final' });
    const errorFinal = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(errorFinal.payload.content).toContain('boom');

    h.child.stdin.write(makeFrame('第二次'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 2, { label: 'success final' });

    const prompts = readPrompts(h);
    expect(prompts).toHaveLength(2);
    // The first prompt was rejected, so the second one is still the first
    // EXECUTED turn and must carry the identity preamble.
    expect(prompts[1].prompt.contentBlocks[0].text).toContain('<botmux_identity>');
    expect(prompts[1].prompt.contentBlocks[0].text).toContain('第二次');
  });

  it('rejects a prompt ACK without a message id instead of waiting for the turn watchdog', async () => {
    h = spawnRunner('bad-prompt-ack', ['--turn-timeout-ms', '10000']);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('第一次'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 1, {
      timeout: 3000,
      label: 'protocol error final',
    });
    const errorFinal = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(errorFinal.payload.content).toContain('session/prompt returned no message id');

    h.child.stdin.write(makeFrame('第二次'));
    await waitFor(() => parseMarkers(h.stdout).filter(m => m.kind === 'final').length >= 2, { label: 'success final' });

    const prompts = readPrompts(h);
    expect(prompts).toHaveLength(2);
    expect(prompts[1].prompt.contentBlocks[0].text).toContain('<botmux_identity>');
    expect(prompts[1].prompt.contentBlocks[0].text).toContain('第二次');
  });

  it('rejects an initialize response without a server identity', async () => {
    h = spawnRunner('bad-initialize');
    const exitPromise = new Promise<number | null>(resolve => h!.child.on('exit', resolve));
    const code = await exitPromise;

    expect(code).toBe(1);
    expect(h.stderr).toContain('initialize returned no server identity');
    expect(h.stdout).not.toContain('dsh connected');
    expect(h.stdout).not.toContain('›');
  });

  it('retries initialize while a plugin provider has not registered its model yet', async () => {
    h = spawnRunner('model-not-ready');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    expect(h.stdout).toContain('dsh connected');
    expect(readLog(h).filter((r: any) => r.initialize)).toHaveLength(3);
  }, 30_000);

  it('fails at once on any other initialize error', async () => {
    h = spawnRunner('initialize-error');
    const code = await new Promise<number | null>(resolve => h!.child.on('exit', resolve));

    expect(code).toBe(1);
    expect(h.stderr).toContain('boom');
    expect(readLog(h).filter((r: any) => r.initialize)).toHaveLength(1);
  });

  it('reaps a wedged turn with the watchdog and exits for restart', async () => {
    h = spawnRunner('hang', ['--turn-timeout-ms', '500']);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const exitPromise = new Promise<number | null>(resolve => h!.child.on('exit', resolve));
    h.child.stdin.write(makeFrame('卡住了'));
    const code = await exitPromise;
    expect(code).toBe(1);

    const final = parseMarkers(h.stdout).find(m => m.kind === 'final')!;
    expect(final.payload.content).toContain('timed out');
  }, 30_000);

  it('does not arm a watchdog when the turn timeout is not configured', async () => {
    h = spawnRunner('hang');
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('等待外部部署'));
    await new Promise(resolvePromise => setTimeout(resolvePromise, 750));

    expect(parseMarkers(h.stdout).filter(m => m.kind === 'final')).toHaveLength(0);
    expect(h.child.exitCode).toBeNull();
  }, 30_000);

  it('keeps an active turn alive while its correlated tools make progress', async () => {
    h = spawnRunner('progressive', ['--turn-timeout-ms', '300']);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    h.child.stdin.write(makeFrame('long-running task'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'final marker' });

    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toContain('你好，我是 dsh。');
    expect(h.child.exitCode).toBeNull();
  }, 30_000);

  it('still terminates a turn that emits progress forever', async () => {
    // Progress arrives every 90ms; the 1s idle window leaves room for a loaded
    // host's scheduling gaps, so only the 4s hard limit can end this turn.
    h = spawnRunner('endless-progress', ['--turn-timeout-ms', '1000']);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const exitPromise = new Promise<number | null>(resolve => h!.child.on('close', code => resolve(code)));
    h.child.stdin.write(makeFrame('never-ending task'));
    expect(await exitPromise).toBe(1);

    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toContain('hard limit');
  }, 30_000);

  it('a watchdog that fires before the runtime accepts the prompt ends the turn with a final and recycles (no crash)', async () => {
    // The runtime has not ACKed the prompt when the 300ms idle watchdog fires
    // (a loaded host). That rejected turn must neither surface as an unhandled
    // rejection (exit 1, no reply) nor wait for an ACK that may never come:
    // here it would only arrive after the test's own timeout.
    h = spawnRunner('endless-progress', ['--turn-timeout-ms', '300'], { FAKE_DSH_PROMPT_ACK_DELAY_MS: '60000' });
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const closed = new Promise<number | null>(resolve => h!.child.on('close', code => resolve(code)));
    h.child.stdin.write(makeFrame('slow to accept'));
    expect(await closed).toBe(1);

    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toContain('timed out after 300ms');
    expect(h.stderr).not.toMatch(/unhandled|Unhandled/);
  }, 30_000);

  it('does not extend the watchdog for notifications without this turn receipt', async () => {
    h = spawnRunner('unclaimed-progress', ['--turn-timeout-ms', '300']);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const exitPromise = new Promise<number | null>(resolve => h!.child.on('exit', resolve));
    h.child.stdin.write(makeFrame('unclaimed events'));
    expect(await exitPromise).toBe(1);

    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.content).toContain('timed out after 300ms');
    expect(finals[0].payload.content).not.toContain('hard limit');
  }, 30_000);

  // -------------------------------------------------------------------------
  // Native ~/.dsh config (settings.yaml + .credentials.yaml)
  // -------------------------------------------------------------------------

  it('reads pi-ai provider/model from ~/.dsh/settings.yaml for the initialize RPC', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS, 'SUPER_RELAY_API_KEY: test-key-123\n');
    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    // The profile directory is created under the native dsh home.
    expect(existsSync(join(home, '.dsh', 'profiles', 'botmux'))).toBe(true);
    // No legacy ~/.botmux/dsh.
    expect(existsSync(join(home, '.botmux', 'dsh'))).toBe(false);

    // initialize carries the provider + model from settings.yaml.
    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    expect(initEntry.initialize.provider).toBe('super-relay');
    expect(initEntry.initialize.model).toBe('model_hub/es1_orange_o48');

    h.child.stdin.write(makeFrame('你好'));
    await waitFor(() => parseMarkers(h.stdout).some(m => m.kind === 'final'), { label: 'final marker' });
  });

  it('passes versioned credential refs to the dsh child without exposing records', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS, `
version: 1
refs:
  SUPER_RELAY_API_KEY: cred-from-versioned-file
records:
  llm-pi-ai/super-relay:
    kind: grant
    payload:
      access: must-not-be-an-env-value
`);
    h = spawnRunner('happy', [], {
      SUPER_RELAY_API_KEY: undefined,
      FAKE_DSH_EXPECT_ENV_JSON: JSON.stringify({ SUPER_RELAY_API_KEY: 'cred-from-versioned-file' }),
      FAKE_DSH_EXPECT_ABSENT_ENV: 'records',
    }, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    expect(existsSync(join(home, '.dsh', 'profiles', 'botmux'))).toBe(true);
  });

  it('retains support for pre-release flat credential files', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS, 'SUPER_RELAY_API_KEY: cred-from-flat-file\n');
    h = spawnRunner('happy', [], {
      SUPER_RELAY_API_KEY: undefined,
      FAKE_DSH_EXPECT_ENV_JSON: JSON.stringify({ SUPER_RELAY_API_KEY: 'cred-from-flat-file' }),
    }, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });
  });

  it('parses flat credential files with YAML comments through the bundled parser', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS, 'SUPER_RELAY_API_KEY: cred-from-flat-file  # production key\n');
    h = spawnRunner('happy', [], {
      SUPER_RELAY_API_KEY: undefined,
      FAKE_DSH_EXPECT_ENV_JSON: JSON.stringify({ SUPER_RELAY_API_KEY: 'cred-from-flat-file' }),
    }, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });
  });

  // 源码结构护栏(K1)：`bun build --compile` 只打包能静态解析的依赖；经 createRequire 得到的
  // `req('yaml')` 在编译态单文件二进制里解析不到，曾因此退回手写 fallback 解析器。源码态
  // node_modules 在盘上照样能跑，行为测试测不出来。来历：#1220 改回静态 import，并在编译态二进制
  // 实测凭据解析。
  it('keeps yaml as a static import so bun --compile bundles the real parser', () => {
    const source = readFileSync(RUNNER_PATH, 'utf8');
    expect(source).toMatch(/^import\s[^;]*\bfrom\s+['"]yaml['"]/m);
    expect(source).not.toMatch(/\b(?:req|require)\(\s*['"]yaml['"]\s*\)/);
  });

  it('lets ambient credentials override the versioned credential file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS, `
version: 1
refs:
  SUPER_RELAY_API_KEY: cred-from-file
  EMPTY_CREDENTIAL: ''
`);
    h = spawnRunner('happy', [], {
      SUPER_RELAY_API_KEY: 'cred-from-environment',
      FAKE_DSH_EXPECT_ENV_JSON: JSON.stringify({ SUPER_RELAY_API_KEY: 'cred-from-environment' }),
      FAKE_DSH_EXPECT_ABSENT_ENV: 'EMPTY_CREDENTIAL',
    }, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });
  });

  it('lets --model argv override the settings.yaml model', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', ['--model', 'custom-model'], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    expect(initEntry.initialize.model).toBe('custom-model');
    expect(initEntry.initialize.provider).toBe('super-relay');
  });

  it('falls back to deepseek-official provider when settings.yaml is missing agent-default-model', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, `
llm-pi-ai:
  providers:
    super-relay:
      apiKeyEnv: SUPER_RELAY_API_KEY
`);
    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    expect(initEntry.initialize.provider).toBe('deepseek-official');
    expect(initEntry.initialize.model).toBe('deepseek-v4-flash');
  });

  it('passes the provider from settings.yaml to the initialize RPC even when it is not in llm-pi-ai.providers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, `
llm-pi-ai:
  providers:
    other-provider:
      apiKeyEnv: OTHER_KEY
agent-default-model:
  provider: super-relay
  model: some-model
`);
    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    // The runner no longer validates provider against llm-pi-ai.providers —
    // the dsh --profile CLI handles plugin composition independently.
    expect(initEntry.initialize.provider).toBe('super-relay');
    expect(initEntry.initialize.model).toBe('some-model');
  });

  it('passes deepseek-official provider/model from settings.yaml to the initialize RPC', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-test-'));
    writeNativeDshConfig(home, `
agent-default-model:
  provider: deepseek-official
  model: deepseek-v4-pro
`);
    h = spawnRunner('happy', [], {}, home);
    await waitFor(() => h.stdout.includes('›'), { label: 'ready marker' });

    const entries = readLog(h);
    const initEntry = entries.find((r: any) => r.initialize);
    expect(initEntry.initialize.provider).toBe('deepseek-official');
    expect(initEntry.initialize.model).toBe('deepseek-v4-pro');
  });

  it('uses the composed profile model after legacy settings have been imported', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    mkdirSync(join(home, '.dsh'), { recursive: true });
    writeFileSync(join(home, '.dsh', 'settings.yaml.imported'), SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: PROFILE_MODEL }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    expect(readLog(h).find(entry => entry.initialize)?.initialize).toMatchObject({
      provider: 'flatkey', model: 'deepseek-v4-1-flash-1017',
    });
    h.child.stdin.write(makeFrame('你好'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'final marker' });
    expect(h.stdout + h.stderr).not.toContain('config-secret-must-not-be-logged');
    const diagnostic = h.stderr.split('\n').find(line => line.startsWith('[botmux:dsh] {'))!;
    expect(JSON.parse(diagnostic.slice('[botmux:dsh] '.length))).toEqual({
      profile: 'botmux', provider: 'flatkey', model: 'deepseek-v4-1-flash-1017',
      providerSource: 'profile', modelSource: 'profile',
    });
  });

  it.each([undefined, 'explicit-model'])('preserves pending legacy settings with model override %s', async model => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', model ? ['--model', model] : [], { FAKE_DSH_CONFIG: PROFILE_MODEL }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    expect(readLog(h).find(entry => entry.initialize)?.initialize).toMatchObject({
      provider: 'super-relay', model: model ?? 'model_hub/es1_orange_o48',
    });
  });

  it.each(['high', 'low'])('passes the composed reasoningEffort %s to initialize and completes a turn', async effort => {
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: profileModelWithEffort(effort) });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const initialize = readLog(h).find((r: any) => r.initialize)!.initialize;
    expect(initialize).toMatchObject({
      provider: 'flatkey', model: 'deepseek-v4-1-flash-1017', reasoningEffort: effort,
    });

    // Old SDK releases only read the legacy initialize fields and ignore unknown
    // params, so the lenient fake server (same wire behavior) must still finish
    // the handshake and accept a prompt.
    h!.child.stdin.write(makeFrame('你好'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'final marker' });
  });

  it('omits reasoningEffort from initialize when the composed config does not set it', async () => {
    h = spawnRunner('happy');
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const initialize = readLog(h).find((r: any) => r.initialize)!.initialize;
    expect(Object.keys(initialize).sort()).toEqual(['cwd', 'maxTokens', 'model', 'provider']);
    expect(initialize).not.toHaveProperty('reasoningEffort');
  });

  it('drops the profile reasoningEffort when --model overrides the route', async () => {
    h = spawnRunner('happy', ['--model', 'custom-model'], { FAKE_DSH_CONFIG: profileModelWithEffort('high') });
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const initialize = readLog(h).find((r: any) => r.initialize)!.initialize;
    expect(initialize.model).toBe('custom-model');
    expect(initialize).not.toHaveProperty('reasoningEffort');
  });

  it('drops the composed effort when pending settings.yaml overrides provider/model without its own effort', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: profileModelWithEffort('high') }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const initialize = readLog(h).find((r: any) => r.initialize)!.initialize;
    expect(initialize).toMatchObject({
      provider: 'super-relay', model: 'model_hub/es1_orange_o48',
    });
    expect(initialize).not.toHaveProperty('reasoningEffort');
  });

  it('uses settings.yaml reasoningEffort when it overrides the route and states one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS_WITH_EFFORT);
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: profileModelWithEffort('high') }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const initialize = readLog(h).find((r: any) => r.initialize)!.initialize;
    expect(initialize).toMatchObject({
      provider: 'super-relay', model: 'model_hub/es1_orange_o48', reasoningEffort: 'medium',
    });
    const diagnostic = h!.stderr.split('\n').find(line => line.startsWith('[botmux:dsh] {'))!;
    expect(JSON.parse(diagnostic.slice('[botmux:dsh] '.length))).toMatchObject({
      reasoningEffort: 'medium', reasoningEffortSource: 'settings.yaml',
    });
  });

  it('keeps the effort on initialize across a resume restart and never sends it on session/resume', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-resume-effort-'));
    const env = { FAKE_DSH_STORE: join(home, 'native-store'), FAKE_DSH_CONFIG: profileModelWithEffort('high') };
    const first = spawnRunner('happy', [], env, home);
    await waitFor(() => first.stdout.includes('›'), { label: 'first ready' });
    first.child.stdin.write(makeFrame('MEMORY_TOPIC_A'));
    await waitFor(() => parseMarkers(first.stdout).some(m => m.kind === 'final'), { label: 'first final' });
    const nativeId = parseMarkers(first.stdout).find(m => m.kind === 'thread')!.payload.threadId;
    first.child.stdin.end();
    await waitFor(() => first.child.exitCode !== null, { label: 'first exit' });
    const firstLogLength = readLog(first).length;

    h = spawnRunner('happy', ['--resume', '--resume-session-id', nativeId], env, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'resumed ready' });

    const secondLog = readLog(h).slice(firstLogLength);
    const initialize = secondLog.find((r: any) => r.initialize)!.initialize;
    expect(initialize).toMatchObject({
      provider: 'flatkey', model: 'deepseek-v4-1-flash-1017', reasoningEffort: 'high',
    });
    const resume = secondLog.find((r: any) => r.resume)!.resume;
    expect(resume).toEqual({ sessionId: nativeId });
    expect(resume).not.toHaveProperty('reasoningEffort');

    h!.child.stdin.write(makeFrame('recall'));
    await waitFor(() => parseMarkers(h!.stdout).some(m => m.kind === 'final'), { label: 'resumed final' });
  });

  it('queries and launches the same profile, patch, cwd and environment', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    h = spawnRunner('happy', [
      '--dsh-profile', 'custom-profile', '--bridge-patch', './overlay with spaces.yml',
      '--turn-timeout-ms', '10000',
    ], { DSH_HOME: join(home, 'custom-dsh'), FAKE_DSH_CONFIG: PROFILE_MODEL }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    const entries = readLog(h);
    const launch = entries.find(entry => entry.argv);
    expect(launch).toMatchObject({
      argv: ['--profile', 'custom-profile', '--patch=./overlay with spaces.yml'],
      cwd: realpathSync(home), dshHome: join(home, 'custom-dsh'),
      sessionRoot: join(home, 'custom-dsh', 'sessions', 'botmux', 'test-session'),
      askTimeout: '5000',
    });
    expect(entries.find(entry => entry.dump)?.dump).toEqual({
      ...launch, argv: [...launch.argv, '--dump-config'],
    });
  });

  it('uses profile fields that are absent from pending legacy settings', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, 'agent-default-model:\n  model: saved-model\n');
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: PROFILE_MODEL }, home);
    await waitFor(() => h!.stdout.includes('›'), { label: 'ready marker' });

    expect(readLog(h).find(entry => entry.initialize)?.initialize).toMatchObject({
      provider: 'flatkey', model: 'saved-model',
    });
  });

  it.each(['', 'null'])('uses profile settings when the legacy document is empty (%j)', async settings => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, settings);
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: PROFILE_MODEL }, home);
    await waitFor(() => h!.stdout.includes('›') || h!.child.exitCode !== null, { label: 'configuration result' });
    expect(readLog(h).find(entry => entry.initialize)?.initialize).toMatchObject({
      provider: 'flatkey', model: 'deepseek-v4-1-flash-1017',
    });
  });

  it.each(['group: true', 'name: cordis:group', 'name: "@deepseek-ai/cordis-plugin-group"'])('reads default model settings through nested groups (%s)', async group => {
    const config = `
- id: outer-group
  ${group}
  config:
    - id: inner-group
      group: true
      config:
        - id: agent-default-model
          config:
            provider: nested-provider
            model: nested-model
- id: unrelated-plugin
  config:
    - id: agent-default-model
      config:
        provider: not-a-plugin-entry
        model: not-a-model
- id: empty-group
  name: cordis:group
`;
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: config });
    await waitFor(() => h!.stdout.includes('›') || h!.child.exitCode !== null, { label: 'configuration result' });

    expect(readLog(h).find(entry => entry.initialize)?.initialize).toMatchObject({
      provider: 'nested-provider', model: 'nested-model',
    });
  });

  it.each(['true', '!!js process.env.DISABLED'])('rejects a default model inside a group with disabled=%s', async disabled => {
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: `
- id: model-group
  group: true
  disabled: ${disabled}
  config:
${PROFILE_MODEL.trim().split('\n').map(line => `    ${line}`).join('\n')}
` });
    await waitFor(() => h!.child.exitCode !== null || h!.stdout.includes('›'), { label: 'group configuration result' });
    expect(h.child.exitCode).toBe(1);
    expect(readLog(h).some(entry => entry.initialize || entry.argv)).toBe(false);
  });

  it('rejects duplicate default models across group boundaries', async () => {
    h = spawnRunner('happy', [], { FAKE_DSH_CONFIG: `${PROFILE_MODEL}
- id: model-group
  group: true
  config:
${PROFILE_MODEL.trim().split('\n').map(line => `    ${line}`).join('\n')}
` });
    await waitFor(() => h!.child.exitCode !== null || h!.stdout.includes('›'), { label: 'duplicate configuration result' });
    expect(h.child.exitCode).toBe(1);
    expect(readLog(h).some(entry => entry.initialize || entry.argv)).toBe(false);
  });

  it.each<[NodeJS.ProcessEnv, string]>([
    [{ FAKE_DSH_CONFIG_ERROR: 'query-secret-must-not-be-logged', FAKE_DSH_CONFIG: PROFILE_MODEL }, 'dsh --dump-config failed (exit 2)'],
    [{ FAKE_DSH_CONFIG: 'not-an-entry-list' }, 'expected a literal YAML entry list'],
    [{ FAKE_DSH_CONFIG: '- config: [yaml-secret-must-not-be-logged' }, 'invalid YAML'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('provider: flatkey', 'provider: !!js process.env.PROVIDER') }, 'agent-default-model.provider must be'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('model: deepseek-v4-1-flash-1017', 'model: !!js process.env.MODEL') }, 'agent-default-model.model must be'],
    [{ FAKE_DSH_CONFIG: profileModelWithEffort('!!js process.env.EFFORT') }, 'agent-default-model.reasoningEffort must be a literal string'],
    [{ FAKE_DSH_CONFIG: profileModelWithEffort('42') }, 'agent-default-model.reasoningEffort must be a literal string'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('provider: flatkey', 'provider: ""') }, 'agent-default-model.provider must be'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('provider: flatkey', 'provider: 42') }, 'agent-default-model.provider must be'],
    [{ FAKE_DSH_CONFIG: '- id: agent-default-model\n  config: !!js process.env.MODEL_CONFIG' }, 'agent-default-model.config must be a literal mapping'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('    provider: flatkey', '    __jsExpr: process.env.MODEL_CONFIG\n    provider: flatkey') }, 'agent-default-model.config must be a literal mapping'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('  name:', '  disabled: true\n  name:') }, 'agent-default-model or its group is disabled'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL.replace('  name:', '  disabled: !!js process.env.DISABLED\n  name:') }, 'agent-default-model or its group is disabled'],
    [{ FAKE_DSH_CONFIG: PROFILE_MODEL + PROFILE_MODEL }, 'duplicate agent-default-model entries'],
  ])('fails before SDK initialization when the profile cannot be resolved: %j', async (env, reason) => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    writeNativeDshConfig(home, SUPER_RELAY_SETTINGS);
    h = spawnRunner('happy', [], env, home);
    await waitFor(() => h!.child.exitCode !== null, { label: 'configuration failure' });

    expect(h.child.exitCode).toBe(1);
    expect(readLog(h).some(entry => entry.initialize || entry.argv)).toBe(false);
    expect(h.stdout + h.stderr).not.toContain('secret-must-not-be-logged');
    expect(h.stdout + h.stderr).toContain(reason);
  });

  it('prints a command that reproduces the failed configuration query', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-runner-profile-'));
    h = spawnRunner('happy', ['--dsh-profile', 'custom-profile', '--bridge-patch', `${home}/it's overlay.yml`], {
      DSH_HOME: join(home, 'custom dsh'), FAKE_DSH_CONFIG_ERROR: 'query failed',
    }, home);
    await waitFor(() => h!.child.exitCode !== null, { label: 'configuration failure' });
    const command = /run this to see the error: (.+)/.exec(h.stderr)?.[1];
    expect(command).toBeDefined();

    // Without the runner's DSH_HOME, the printed command must carry everything itself.
    const { DSH_HOME: _, ...ambient } = process.env;
    const rerunLog = join(home, 'rerun.jsonl');
    spawnSync('sh', ['-c', command!], { cwd: tmpdir(), env: { ...ambient, FAKE_DSH_LOG: rerunLog } });
    const { argv, dshHome } = readLog(h).find(entry => entry.dump).dump;
    expect(readJsonLines(rerunLog).find(entry => entry.dump)?.dump).toMatchObject({ argv, dshHome });
  });
});
