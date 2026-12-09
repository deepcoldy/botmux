/**
 * 🔊 语音总结 on a live Antigravity ACP worker. The ACP adapter refuses input
 * without a turn id, so a click used to sit unsubmitted until the worker gave
 * up with submit_unconfirmed. The click must reach the runner as exactly one
 * prompt, answered under the turn id the click opened.
 * Run: bun run build && bun run test test/card-handler-voice-acp.integration.test.ts
 */
import { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import * as sessionStore from '../src/services/session-store.js';
import { sessionKey } from '../src/core/types.js';
import * as registry from '../src/bot-registry.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';

const tmuxAvailable = probeTmuxFunctional().ok;
const workers: ChildProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const child of workers.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
    });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Resolve on a predicate, surfacing worker diagnostics instead of a bare timeout. */
async function waitFor(worker: { child: ChildProcess; logs: string[] }, check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (!check()) {
    if (worker.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`${label} failed\n${worker.logs.join('')}`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

for (const backendType of ['pty', 'tmux'] as const) {
  describe(`voice summary on a live Antigravity ACP worker (${backendType})`, () => {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)('reaches the runner as one prompt answered under the turn the click opened', async () => {
      const sessionId = randomUUID();
      const root = mkdtempSync(join(tmpdir(), 'botmux-agy-voice-')); roots.push(root);
      const dataDir = join(root, 'data'); mkdirSync(dataDir);
      const log = join(root, 'calls.jsonl'); writeFileSync(log, '');
      const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
      const executable = join(root, 'agy');
      writeFileSync(executable, `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-antigravity-acp.mjs')].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });

      // An idle ACP worker: started empty, so the click opens its first prompt.
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, NODE_ENV: 'test',
          BOTMUX_TEST_ANTIGRAVITY_RUNNER_PATH: resolve('dist/antigravity-runner.js'),
          AGY_TEST_LOG: log, BOTMUX_TIME_SCALE: '0.05',
          LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret' },
      });
      workers.push(child);
      const worker = { child, logs };
      child.on('message', raw => messages.push(raw as WorkerToDaemon));
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      child.send({ type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: root, cliId: 'antigravity', cliPathOverride: executable, backendType,
        prompt: '', turnId: 'om_initial', resume: false,
        env: { AGY_BOTMUX_TRANSPORT: 'acp' },
        larkAppId: 'app_test', larkAppSecret: 'secret',
      } satisfies DaemonToWorker);
      await waitFor(worker, () => messages.some(message => message.type === 'prompt_ready'), 'worker ready');

      // Daemon side: the bot's live session, holding that worker.
      const daemonDir = join(root, 'daemon'); mkdirSync(daemonDir);
      const cfg = join(daemonDir, 'bots.json');
      writeFileSync(cfg, JSON.stringify([{ larkAppId: 'h1', larkAppSecret: 's', cliId: 'antigravity' }]));
      vi.stubEnv('BOTS_CONFIG', cfg);
      vi.stubEnv('SESSION_DATA_DIR', daemonDir);
      registry.__testOnly_resetBotRegistry();
      sessionStore.init('h1');
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      const ds: any = {
        larkAppId: 'h1', chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', hasHistory: true,
        worker: child, lastScreenStatus: 'idle', session: { sessionId, cliId: 'antigravity' },
      };
      const deps = {
        activeSessions: new Map([[sessionKey('om_root', 'h1'), ds]]),
        sessionReply: vi.fn(async () => 'mid'),
        lastRepoScan: new Map(),
      } as any;
      const send = vi.spyOn(child, 'send');

      const res = await handleCardAction({
        operator: { open_id: 'ou_clicker' },
        // One card per backend: the handler dedupes voice clicks by card id.
        context: { open_message_id: `om_reply_card_${backendType}` },
        action: { value: { action: 'voice_summary', root_id: 'om_root', session_id: sessionId, lark_app_id: 'h1', chat_id: 'oc_test' } },
      } as any, deps, 'h1');
      expect(res?.toast?.type).toBe('success');

      const sent = send.mock.calls.map(([message]) => message as DaemonToWorker)
        .filter((message): message is Extract<DaemonToWorker, { type: 'message' }> => message.type === 'message');
      expect(sent).toHaveLength(1);
      const turnId = sent[0].turnId;
      await waitFor(worker,
        () => messages.some(message => message.type === 'final_output' && !!turnId && message.turnId === turnId),
        'voice turn final');
      const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line)) as Array<Record<string, unknown>>;
      const prompts = calls.filter(call => call.method === 'session/prompt');
      expect(prompts).toHaveLength(1);
      expect(JSON.stringify(prompts[0].params)).toContain('botmux send --voice');
    }, 90_000);
  });
}
