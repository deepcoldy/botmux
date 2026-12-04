import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hcControlEnv, hcCorePaths } from '../src/adapters/backend/hc/core.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const supported = process.platform === 'linux' && process.getuid?.() !== 0 && !!process.env.BOTMUX_HC_TEST_BIN;

describe.skipIf(!supported)('Cursor allocated launch on a private hc core', () => {
  it.each(['complete', 'interrupt', 'stop'] as const)('handles %s for the argv-selected conversation with unreadable descriptors', async outcome => {
    const root = mkdtempSync('/tmp/bmx-cursor-hc-');
    const workingDir = join(root, 'Mixed.Work_2');
    const data = join(root, '.botmux', 'data');
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(data, { recursive: true });
    const bots = join(root, '.botmux', 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: 'app_fixture', larkAppSecret: '', apiOnly: true, cliId: 'cursor' }]));
    const bin = join(workingDir, 'cursor-agent');
    writeFileSync(bin, `#!/usr/bin/python3
import ctypes, json, os, re, signal, sys, time
if sys.argv[1:] == ['--version']:
 print('2026.12.02-8b70b6c'); sys.exit(0)
assert ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0
signal.signal(signal.SIGINT, lambda *args: open('interrupted', 'w').close())
chat = sys.argv[sys.argv.index('--new-session-id') + 1]
slug = re.sub(r'[^a-zA-Z0-9]+', '-', os.path.realpath(os.getcwd())).strip('-')
folder = os.path.join(os.environ['HOME'], '.cursor', 'projects', slug, 'agent-transcripts', chat)
os.makedirs(folder)
def row(role, text): return json.dumps(dict(role=role, message=dict(content=[dict(type='text', text=text)]))) + '\\n'
path = os.path.join(folder, chat + '.jsonl')
with open('native.json', 'w') as report: json.dump(dict(pid=os.getpid(), chatId=chat, path=path), report)
while not os.path.exists('open'): time.sleep(0.02)
with open(path, 'w') as transcript:
 transcript.write(row('user', sys.argv[-1])); transcript.flush()
 while not os.path.exists('finish'): time.sleep(0.02)
 transcript.write(row('assistant', 'PRIVATE_HC_FIXTURE_REPLY')); transcript.flush()
sys.stdout.write('→ Add a follow-up\\r\\n'); sys.stdout.flush()
for line in sys.stdin:
 text = line.strip().replace('\\x1b[200~', '').replace('\\x1b[201~', '')
 if not text: continue
 with open(path, 'a') as transcript:
  transcript.write('\\n' + row('user', text)); transcript.flush()
  time.sleep(1.2)
  transcript.write(row('assistant', 'PRIVATE_HC_FOLLOWUP_REPLY').rstrip('\\n'))
 sys.stdout.write('→ Add a follow-up\\r\\n'); sys.stdout.flush()
while True: time.sleep(1)
`, { mode: 0o755 });
    const sessionId = randomUUID();
    const prompt = 'isolated fixture input';
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, SHELL: '/bin/sh', SESSION_DATA_DIR: data, BOTS_CONFIG: bots, BOTMUX_NO_CLAIM: '1' };
    delete env.CURSOR_DATA_DIR;
    delete env.XDG_DATA_HOME;
    const core = hcCorePaths(env);
    expect(core.socket).toBe(join(process.env.XDG_RUNTIME_DIR!, 'herdr-core', `${core.session}.sock`));
    const shim = process.env.BOTMUX_HC_BIN;
    if (!shim) throw new Error('Missing private hc test fence');
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    const report = () => JSON.parse(readFileSync(join(workingDir, 'native.json'), 'utf8')) as { pid: number; chatId: string; path: string };
    try {
      child.send({ type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_fixture',
        workingDir, cliId: 'cursor', cliPathOverride: bin, backendType: 'hc',
        sandbox: false, apiOnly: true, promptInjection: 'none', loadedBotsConfigPath: bots, loadedBotsConfigProvenance: 'loaded',
        prompt, turnId: 'om_input', larkAppId: 'app_fixture', larkAppSecret: '',
      } satisfies DaemonToWorker);
      await vi.waitFor(() => expect(() => report(), logs.join('')).not.toThrow(), { timeout: 25_000, interval: 100 });
      expect(() => readdirSync(`/proc/${report().pid}/fd`)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      if (outcome !== 'complete') {
        await vi.waitFor(() => expect(messages, logs.join('')).toContainEqual(expect.objectContaining({
          type: 'screen_update', status: 'working', turnId: 'om_input',
        })), { timeout: 10_000 });
        if (outcome === 'interrupt') {
          child.send({ type: 'interrupt_turn', turnId: 'om_input', requestId: 'fixture-interrupt' } satisfies DaemonToWorker);
          await vi.waitFor(() => expect(messages, logs.join('')).toContainEqual(expect.objectContaining({
            type: 'turn_interrupt_result', requestId: 'fixture-interrupt', delivered: true,
          })), { timeout: 10_000 });
        } else {
          child.send({ type: 'term_action', key: 'ctrlc' } satisfies DaemonToWorker);
        }
        await vi.waitFor(() => expect(() => readFileSync(join(workingDir, 'interrupted')), logs.join('')).not.toThrow(), { timeout: 5_000 });
        writeFileSync(join(workingDir, 'open'), 'go');
        writeFileSync(join(workingDir, 'finish'), 'go');
        await vi.waitFor(() => expect(readFileSync(report().path, 'utf8')).toContain('PRIVATE_HC_FIXTURE_REPLY'), { timeout: 5_000 });
        await new Promise(done => setTimeout(done, 2_500));
        expect(messages.filter(message => message.type === 'cli_session_id' || message.type === 'final_output'), logs.join('')).toEqual([]);
        child.send({ type: 'message', turnId: 'om_followup', content: prompt } satisfies DaemonToWorker);
        await vi.waitFor(() => expect(readFileSync(report().path, 'utf8')).toContain('PRIVATE_HC_FOLLOWUP_REPLY'), { timeout: 12_000 });
        await vi.waitFor(() => expect(messages.filter(message => message.type === 'final_output'), logs.join('')).toEqual([
          expect.objectContaining({ turnId: 'om_followup', content: 'PRIVATE_HC_FOLLOWUP_REPLY' }),
        ]), { timeout: 12_000, interval: 100 });
        expect(messages.filter(message => message.type === 'cli_session_id'), logs.join('')).toEqual([
          expect.objectContaining({ cliSessionId: report().chatId, turnId: 'om_followup' }),
        ]);
        child.send({ type: 'message', turnId: 'om_later', content: 'another isolated fixture input' } satisfies DaemonToWorker);
        await vi.waitFor(() => expect(messages.filter(message => message.type === 'final_output'), logs.join('')).toEqual([
          expect.objectContaining({ turnId: 'om_followup', content: 'PRIVATE_HC_FOLLOWUP_REPLY' }),
          expect.objectContaining({ turnId: 'om_later', content: 'PRIVATE_HC_FOLLOWUP_REPLY' }),
        ]), { timeout: 12_000, interval: 100 });
        return;
      }
      writeFileSync(join(workingDir, 'open'), 'go');
      await vi.waitFor(() => expect(messages.filter(message => message.type === 'cli_session_id'), logs.join('')).toEqual([
        expect.objectContaining({ cliSessionId: report().chatId, turnId: 'om_input' }),
      ]), { timeout: 10_000, interval: 100 });
      writeFileSync(join(workingDir, 'finish'), 'go');
      await vi.waitFor(() => expect(messages.filter(message => message.type === 'final_output'), logs.join('')).toEqual([
        expect.objectContaining({ turnId: 'om_input', content: 'PRIVATE_HC_FIXTURE_REPLY' }),
      ]), { timeout: 12_000, interval: 100 });
    } finally {
      const stopped = new Promise<void>(done => child.once('exit', () => done()));
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 3_000))]);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      spawnSync(shim, ['server', 'stop'], { env: hcControlEnv(env, core), cwd: root, timeout: 8_000 });
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
