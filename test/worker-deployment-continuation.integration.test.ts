import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import type { DaemonSession } from '../src/core/types.js';

const tmuxAvailable = probeTmuxFunctional().ok;
for (const backendType of ['pty', 'tmux'] as const) {
for (const scenario of ['unfinished', 'completed', 'manual', 'opening', 'accepted', 'disconnected', 'superseded', 'unconfirmed'] as const) {
  const opening = scenario === 'opening';
  const superseded = scenario === 'superseded';
  const unconfirmed = scenario === 'unconfirmed';
  const contracted = scenario === 'accepted' || scenario === 'disconnected' || superseded || unconfirmed;
  if ((contracted || opening || scenario === 'manual') && backendType !== 'tmux') continue;
  const completed = scenario === 'completed';
  const manual = scenario === 'manual';
  it.skipIf(backendType === 'tmux' && !tmuxAvailable)(`${backendType}: ${scenario} work at the first restored prompt`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'deployment-worker-'));
    // A private HOME must not enter zsh-newuser-install before the fake CLI.
    writeFileSync(join(root, '.zshrc'), '# isolated worker test\n');
    // Unix-domain sockets have a much smaller path limit than HOME paths.
    const tmuxRoot = backendType === 'tmux' ? mkdtempSync('/tmp/bmx-dc-') : root;
    const dataDir = join(root, 'data'); mkdirSync(dataDir);
    const sessions = join(root, '.codex', 'sessions', '2026', '10', '27'); mkdirSync(sessions, { recursive: true });
    const nativeId = '11111111-2222-4333-8444-555555555555';
    const transcript = join(sessions, `rollout-2026-10-27T00-00-00-${nativeId}.jsonl`);
    const timestamp = new Date(Date.now() - 10_000).toISOString();
    const rows = [
      { type: 'session_meta', timestamp, payload: { id: nativeId, cwd: dataDir } },
      { type: 'event_msg', timestamp, payload: { type: 'user_message', message: 'original task: write a test' } },
      { type: 'event_msg', timestamp, payload: { type: 'task_started', turn_id: 'native-turn' } },
      { type: 'response_item', timestamp, payload: { type: 'function_call', call_id: 'tool-1', name: 'exec_command', arguments: '{}' } },
      ...(completed ? [{ type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 'native-turn', last_agent_message: 'done' } }] : []),
    ];
    writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const input = join(root, 'input');
    const started = join(root, 'started'), release = join(root, 'release');
    const fake = join(root, 'fake-codex');
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const fd = fs.openSync(${JSON.stringify(transcript)}, 'a');
fs.writeFileSync(${JSON.stringify(started)}, 'ready');
process.stdin.setRawMode(true);
let typed = '', recorded = false, cleared = false;
process.stdin.on('data', data => {
  fs.appendFileSync(${JSON.stringify(input)}, data); typed += data.toString();
  if (${manual} && !cleared && typed.includes('/clear') && typed.includes('\\r')) {
    cleared = true;
    process.stdout.write('\\x1b[2J\\x1b[HWorking...');
    setTimeout(() => process.stdout.write(screen), 300);
  }
  const match = typed.match(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~/);
  if (match && typed.includes('\\r') && !recorded) {
    recorded = true;
    fs.appendFileSync(${JSON.stringify(join(root, '.codex', 'history.jsonl'))}, JSON.stringify({session_id:${JSON.stringify(nativeId)}, text:match[1], ts:Date.now()/1000})+'\\n');
  }
});
const screen = '\\x1b[?2004h\\x1b[2J\\x1b[H│ model: custom-model /model to change │\\r\\n│ directory: /tmp │\\r\\n› Ask Codex to do anything\\r\\n  100% context left\\x1b[3;3H';
if (${manual}) {
  let released = false;
  setInterval(() => { if (!released && fs.existsSync(${JSON.stringify(release)})) { released = true; process.stdout.write(screen); } }, 100);
} else for (const delay of [0, 200, 400, 800]) setTimeout(() => process.stdout.write(screen), delay);
setInterval(() => {}, 1000);
`);
    chmodSync(fake, 0o755);
    const messages: WorkerToDaemon[] = [], logs: string[] = [];
    let child: ChildProcess | undefined;
    let store: SessionContractStore | undefined;
    const admissions: string[] = [];
    const wait = async (predicate: () => boolean) => {
      const deadline = Date.now() + 22_000;
      while (!predicate()) {
        if (Date.now() > deadline || child?.exitCode != null) throw new Error(logs.join(''));
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    };
    try {
      child = spawnNodeTsScript(resolve('src/worker.ts'), [], { cwd: resolve('.'),
        env: privateTmuxEnv(tmuxRoot, { HOME: root, CODEX_HOME: join(root, '.codex'), USERPROFILE: root,
          BOTMUX_TMUX_SOCKET: 'botmux',
          SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: randomUUID(), LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only' }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      const sessionId = randomUUID();
      const caller = { senderType: 'user', requestLarkAppId: 'app_test', requestUserOpenId: 'ou_original' } as const;
      const init: Extract<DaemonToWorker, { type: 'init' }> = {
        type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', cliId: 'codex',
        cliPathOverride: fake, cliSessionId: nativeId, workingDir: dataDir, backendType,
        prompt: opening ? 'original task: write a test' : '', resume: !opening, larkAppId: 'app_test', larkAppSecret: 'test-only',
        ...(opening ? { turnId: 'om_original', queuedActivationToken: 'activation', trustedCaller: caller } : {
          deploymentContinuation: { state: 'claimed', turnId: 'om_original', nativeSessionId: nativeId,
            consumedAt: Date.now() - 1000, workerGeneration: 1, caller } }),
      };
      if (contracted) {
        const ds = { larkAppId: 'app_test', chatId: init.chatId, cliReadyGeneration: 0, initConfig: init,
          session: { sessionId, status: 'active', cliId: 'codex', larkAppId: 'app_test', backendType,
            cliSessionId: nativeId, workerGeneration: 2, deploymentContinuation: init.deploymentContinuation },
        } as unknown as DaemonSession;
        store = new SessionContractStore(dataDir, ds.larkAppId);
        const first = new SessionController({ ...ds }, store);
        const old = first.bindWorker(1);
        const source = first.bindRuntime('previous', old.worker, { backend: backendType, physicalId: 'old:1',
          proof: 'process_start', nativeSessionId: nativeId });
        const execution = first.admitInput('om_original');
        store.bindQueuedExecution(first.ref, execution, source.ref);
        store.apply(first.ref, { type: 'execution_phase', execution, runtime: source.ref, phase: 'accepted' });
        if (scenario === 'disconnected') first.workerLost(old.worker);
        store.close();
        store = new SessionContractStore(dataDir, ds.larkAppId);
        const controller = new SessionController(ds, store);
        const bootstrap = controller.bindWorker(2);
        init.sessionContract = bootstrap;
        let replaced = false;
        child.on('message', (msg: WorkerToDaemon) => {
          if (msg.type === 'runtime_binding_started') {
            const runtime = controller.reserveBinding(msg.bindingId, bootstrap.worker);
            child!.send({ type: 'runtime_contract_reserved', bindingId: msg.bindingId, runtime, mayStart: true });
          }
          if (msg.type === 'runtime_binding') {
            const runtime = controller.bindReportedRuntime(msg, bootstrap.worker);
            if (msg.deploymentContinuationTurnId && unconfirmed) return; // lost host reply
            if (msg.deploymentContinuationTurnId && superseded && !replaced) {
              replaced = true;
              const newer = controller.admitInput('om_new');
              child!.send({ type: 'message', content: 'new request', turnId: newer.turnId, trustedCaller: caller,
                sessionCommand: { version: 2, execution: newer } } satisfies DaemonToWorker);
            }
            const states = controller.store.executions(controller.ref);
            const assignment = { type: 'runtime_contract_assigned', bindingId: msg.bindingId, runtime: runtime.ref, mayExecute: true,
              observerDecision: true, executions: states.filter(e => e.runtime?.runtimeId === runtime.ref.runtimeId).map(e => e.ref),
              admissionStates: states.map(({ ref, runtime, phase }) => ({ ref, runtime, phase })) } satisfies DaemonToWorker;
            child!.send(assignment);
            if (msg.deploymentContinuationTurnId) child!.send(assignment);
          }
          if (msg.type === 'turn_execution_started' || msg.type === 'native_input_consumed') {
            admissions.push(controller.ingest(msg, bootstrap.worker).kind);
          }
        });
      }
      child.on('message', message => messages.push(message as WorkerToDaemon));
      child.stdout?.on('data', data => logs.push(data.toString())); child.stderr?.on('data', data => logs.push(data.toString()));
      child.send(init);
      if (manual) {
        await wait(() => existsSync(started));
        child.send({ type: 'raw_input', content: '/clear' } satisfies DaemonToWorker);
        await wait(() => logs.some(line => line.includes('Deferred passthrough slash command')));
        writeFileSync(release, 'go');
      }
      await wait(() => messages.some(message => message.type === 'prompt_ready'));
      if (manual) {
        await wait(() => existsSync(input) && readFileSync(input, 'utf8').includes('/clear'));
        await wait(() => messages.filter(message => message.type === 'prompt_ready').length >= 2);
        await new Promise(resolve => setTimeout(resolve, 1000));
        expect(readFileSync(input, 'utf8')).toBe('/clear\r');
        expect(messages.some(message => message.type === 'native_input_consumed' && message.turnId === 'om_original')).toBe(false);
      } else if (unconfirmed) {
        await wait(() => messages.some(msg => msg.type === 'user_notify' && msg.kind === 'restart_interruption'));
        expect(messages.filter(msg => msg.type === 'runtime_binding' && msg.deploymentContinuationTurnId).length).toBeGreaterThan(1);
        expect(existsSync(input) ? readFileSync(input, 'utf8') : '').toBe('');
      } else if (superseded) {
        await wait(() => messages.some(msg => msg.type === 'native_input_consumed' && msg.turnId === 'om_new'));
        const text = readFileSync(input, 'utf8');
        expect(text).toContain('new request');
        expect(text.match(/\x1b\[200~/g)).toHaveLength(1);
        expect(messages.some(msg => msg.type === 'native_input_consumed' && msg.turnId === 'om_original')).toBe(false);
        expect(messages.some(msg => msg.type === 'user_notify' && msg.kind === 'restart_interruption')).toBe(false);
      } else if (completed) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        expect(existsSync(input) ? readFileSync(input, 'utf8') : '').toBe('');
      } else {
        await wait(() => messages.some(message => (message.type === 'native_input_consumed'
          || message.type === 'turn_input_rejected') && message.turnId === 'om_original'));
        expect(messages.find(message => message.type === 'turn_input_rejected')).toBeUndefined();
        if (contracted) {
          // Repeated assignments and redraws must not submit a second note.
          await new Promise(resolve => setTimeout(resolve, 1000));
          expect(admissions).toEqual(['current', 'current']);
          const notifications = messages.filter(msg => msg.type === 'user_notify' && msg.kind === 'restart_interruption');
          expect(notifications).toHaveLength(1);
          expect(messages.indexOf(notifications[0])).toBeGreaterThan(messages.findIndex(msg => msg.type === 'native_input_consumed'));
          const executions = store!.executions(init.sessionContract!.session);
          expect(executions).toHaveLength(1);
          expect(executions[0]).toMatchObject({ phase: 'accepted', ref: init.sessionContract!.executions![0].ref,
            runtime: store!.read(init.sessionContract!.session)!.activeRuntime });
        }
        const text = readFileSync(input, 'utf8');
        if (opening) {
          expect(text).toContain('original task: write a test');
          expect(messages).toContainEqual(expect.objectContaining({ type: 'native_input_consumed',
            queuedActivationToken: 'activation', ordinaryInteractive: true }));
        } else expect(text).not.toContain('original task: write a test');
        expect(text.match(/\x1b\[200~/g)).toHaveLength(1);
        expect(messages).toContainEqual(expect.objectContaining({ type: 'managed_turn_origin', turnId: 'om_original',
          trustedCaller: expect.objectContaining({ requestUserOpenId: 'ou_original' }) }));
        expect(messages).toContainEqual(expect.objectContaining({ type: 'native_input_consumed', turnId: 'om_original', ordinaryInteractive: true }));
      }
    } finally {
      if (child) await killProcessTree(child);
      store?.close();
      if (backendType === 'tmux') {
        const socket = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`, 'botmux');
        try { execFileSync('tmux', ['-S', socket, 'kill-server'], { env: privateTmuxEnv(tmuxRoot), stdio: 'ignore' }); } catch { /* gone */ }
        rmSync(tmuxRoot, { recursive: true, force: true });
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
}
}
