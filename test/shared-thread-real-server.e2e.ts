import { it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { SharedThreadClient, openSharedThread, isUnsupportedAppServerMethodError } from '../src/core/shared-thread-opening.js';
import type { Session } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { MockLlmServer } from './helpers/mock-llm-server/index.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const codexBin = process.env.BOTMUX_TEST_REAL_CODEX_BIN;

it.skipIf(!codexBin)('preserves independent topic defaults on one real server across clients and retries', async () => {
  const home = mkdtempSync(join(tmpdir(), 'botmux-shared-defaults-'));
  const socket = join(home, 'server.sock');
  writeFileSync(join(home, 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "low"\n');
  const server = spawn(codexBin!, ['app-server', '-c', 'features.plugins=false', '--listen', `unix://${socket}`], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr!.on('data', data => { stderr += String(data); });
  const clients: SharedThreadClient[] = [];
  try {
    const deadline = Date.now() + 10000;
    while (!existsSync(socket) && Date.now() < deadline && server.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(existsSync(socket), stderr).toBe(true);
    clients.push(new SharedThreadClient(`unix://${socket}`), new SharedThreadClient(`unix://${socket}`));
    await Promise.all(clients.map(client => client.initialize()));
    const before = await clients[0]!.request('config/read', { includeLayers: false });
    for (const [index, model, reasoningEffort] of [[0, 'gpt-5.4', 'medium'], [1, 'gpt-5.3-codex', 'high']] as const) {
      let session = { status: 'active', cliId: 'codex', model, reasoningEffort, sharedThreadOpening: {
        endpoint: `unix://${socket}`, cwd: home, title: `Topic ${index + 1}`,
      } } as Session;
      const mutate = <T>(change: (row: Session) => T): T => {
        const copy = structuredClone(session);
        const result = change(copy);
        session = copy;
        return result;
      };
      const id = await openSharedThread(mutate, clients[index]!);
      const resumed = await clients[1 - index]!.request('thread/resume', { threadId: id, excludeTurns: true });
      expect(resumed.model).toBe(model);
      expect(resumed.reasoningEffort).toBe(reasoningEffort);
      session.model = 'different-session-default';
      session.reasoningEffort = 'low';
      expect(await openSharedThread(mutate, clients[index]!)).toBe(id);
      const retried = await clients[index]!.request('thread/resume', { threadId: id, excludeTurns: true });
      expect(retried.model).toBe(model);
      expect(retried.reasoningEffort).toBe(reasoningEffort);
    }
    const after = await clients[0]!.request('config/read', { includeLayers: false });
    expect(after.config.model).toBe(before.config.model);
    expect(after.config.model_reasoning_effort).toBe(before.config.model_reasoning_effort);
  } finally {
    clients.forEach(client => client.close());
    if (server.exitCode === null) {
      const exited = once(server, 'close');
      server.kill();
      await exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!codexBin)('hands the persisted thread to the real remote worker and exposes its completed turn to another client', async () => {
  const home = mkdtempSync(join(tmpdir(), 'botmux-shared-worker-'));
  const socket = join(home, 'server.sock');
  const model = new MockLlmServer();
  const { baseUrl } = await model.start();
  writeFileSync(join(home, 'config.toml'), [
    'model = "gpt-4o"', 'model_provider = "fixture"',
    'approval_policy = "never"', 'sandbox_mode = "read-only"',
    '[features]', 'plugins = false',
    '[model_providers.fixture]', 'name = "fixture"',
    `base_url = ${JSON.stringify(baseUrl)}`, 'wire_api = "responses"',
  ].join('\n'));
  const env = { ...process.env, HOME: home, CODEX_HOME: home,
    SESSION_DATA_DIR: join(home, 'data'), BOTMUX_SESSION_ID: 'shared-worker-test',
    LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test' };
  const startServer = () => spawn(codexBin!, ['app-server', '--listen', `unix://${socket}`], {
    cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let server = startServer();
  let worker: ChildProcess | undefined;
  let client: SharedThreadClient | undefined;
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  server.stderr!.on('data', data => logs.push(String(data)));
  async function waitFor(check: () => boolean, label: string, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > deadline || server.exitCode !== null || worker?.exitCode != null) {
        throw new Error(`${label}\n${logs.join('')}\n${JSON.stringify(messages)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  try {
    await waitFor(() => existsSync(socket), 'server socket');
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    const sharedThreadDefaults = { model: 'gpt-5.3-codex', reasoningEffort: 'high' } as const;
    let session = { status: 'active', cliId: 'codex', sharedThreadOpening: {
      endpoint: `unix://${socket}`, cwd: home, title: 'Shared worker topic',
    } } as Session;
    const threadId = await openSharedThread(change => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    }, client, sharedThreadDefaults);
    // BotMux closes its bootstrap connection before the viewer resumes the thread.
    client.close();
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    const source = spawnLoadedSourceWorker({ cwd: process.cwd(), env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    worker = source.child;
    worker.stdout?.on('data', data => logs.push(String(data)));
    worker.stderr?.on('data', data => logs.push(String(data)));
    worker.on('message', message => {
      messages.push(message as WorkerToDaemon);
      const attached = message.type === 'prompt_ready' ? message.sharedThreadAttached
        : message.type === 'shared_thread_attached' ? message.threadId : undefined;
      if (attached && typeof message.cliGeneration === 'number') {
        worker?.send({ type: 'shared_thread_attached_ack', threadId: attached,
          cliGeneration: message.cliGeneration } satisfies DaemonToWorker);
      }
    });
    await source.loaded;
    worker.send({ type: 'init', sessionId: 'shared-worker-test', chatId: 'oc_test',
      rootMessageId: 'om_test', workingDir: home, cliId: 'codex', cliPathOverride: codexBin, backendType: 'pty',
      existingAppServerEndpoint: `unix://${socket}`, cliSessionId: threadId,
      sharedThreadDefaults: session.sharedThreadOpening?.pendingDefaults, resume: true, prompt: 'Reply with ACK-e2e-shared-worker', turnId: 'om_first',
      replyDelivery: 'transcript', promptInjection: 'none',
      larkAppId: 'app_test', larkAppSecret: 'test',
    } satisfies DaemonToWorker);
    await waitFor(() => messages.some(message => message.type === 'turn_input_committed'), 'input receipt', 30000);
    const deadline = Date.now() + 30000;
    let completed: any;
    do {
      const read = await client.request('thread/read', { threadId, includeTurns: true });
      completed = read.thread.turns?.find((turn: any) => turn.status === 'completed');
      if (!completed) await new Promise(resolve => setTimeout(resolve, 100));
    } while (!completed && Date.now() < deadline);
    expect(completed, logs.join('')).toBeDefined();
    client.close();
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    const read = await client.request('thread/read', { threadId, includeTurns: true });
    expect(read.thread.id).toBe(threadId);
    const selected = await client.request('thread/resume', { threadId, excludeTurns: true });
    expect(selected).toMatchObject(sharedThreadDefaults);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'prompt_ready', sharedThreadAttached: threadId }));
    expect(JSON.stringify(read.thread.turns)).toContain('ACK-e2e-shared-worker');
    const latest = await client.request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    });
    expect(latest.data).toEqual([expect.objectContaining({ id: read.thread.turns.at(-1).id, status: 'completed' })]);
    const invalidEnum = await client.request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'definitelyUnknown',
    }).then(() => undefined, (error: unknown) => error);
    expect(invalidEnum).toMatchObject({ code: -32600 });
    expect(String((invalidEnum as Error).message)).toContain('unknown variant `definitelyUnknown`');
    expect(isUnsupportedAppServerMethodError(invalidEnum, 'thread/turns/list')).toBe(false);
    const boundary = latest.data[0].id;
    await client.request('turn/start', { threadId,
      input: [{ type: 'text', text: 'Reply with ACK-after-fork-boundary' }] });
    const sourceDeadline = Date.now() + 30000;
    let sourceAfterBoundary: any;
    do {
      sourceAfterBoundary = await client.request('thread/read', { threadId, includeTurns: true });
      if (sourceAfterBoundary.thread.turns?.some((turn: any) =>
        turn.status === 'completed' && JSON.stringify(turn).includes('ACK-after-fork-boundary'))) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < sourceDeadline);
    expect(JSON.stringify(sourceAfterBoundary.thread.turns)).toContain('ACK-after-fork-boundary');
    let fork = { status: 'active', cliId: 'codex', sharedThreadOpening: {
      endpoint: `unix://${socket}`, cwd: home, title: 'Fork with history', sourceThreadId: threadId,
      sourceLastTurnId: boundary,
    } } as Session;
    const forkId = await openSharedThread(change => {
      const result = change(fork);
      return result;
    }, client);
    expect(forkId).not.toBe(threadId);
    const forkRead = await client.request('thread/read', { threadId: forkId, includeTurns: true });
    expect(JSON.stringify(forkRead.thread.turns)).toContain('ACK-e2e-shared-worker');
    expect(JSON.stringify(forkRead.thread.turns)).not.toContain('ACK-after-fork-boundary');
    await client.request('turn/start', { threadId: forkId,
      input: [{ type: 'text', text: 'Reply with ACK-e2e-fork-child' }] });
    const forkDeadline = Date.now() + 30000;
    let childCompleted: any;
    do {
      const childRead = await client.request('thread/read', { threadId: forkId, includeTurns: true });
      childCompleted = childRead.thread.turns?.find((turn: any) =>
        turn.status === 'completed' && JSON.stringify(turn).includes('ACK-e2e-fork-child'));
      if (!childCompleted) await new Promise(resolve => setTimeout(resolve, 100));
    } while (!childCompleted && Date.now() < forkDeadline);
    expect(childCompleted).toBeDefined();
    const sourceRead = await client.request('thread/read', { threadId, includeTurns: true });
    expect(sourceRead.thread.turns).toEqual(sourceAfterBoundary.thread.turns);

    // Change only this session through the real terminal picker, then restart the worker's CLI.
    worker.send({ type: 'tui_keys', keys: [...'/model'], isFinal: false } satisfies DaemonToWorker);
    const pause = () => new Promise(resolve => setTimeout(resolve, 650));
    await pause();
    for (const key of ['Enter', 'Enter', 'Down', 's']) {
      worker.send({ type: 'tui_keys', keys: [key], isFinal: key === 's' } satisfies DaemonToWorker);
      await pause();
    }
    const switched = await client.request('thread/resume', { threadId, excludeTurns: true });
    expect(switched.model).toBeTruthy();
    expect(switched.model).not.toBe(sharedThreadDefaults.model);
    expect(switched.reasoningEffort).toBeTruthy();
    expect(switched.reasoningEffort).not.toBe(sharedThreadDefaults.reasoningEffort);
    const attemptId = 'restart-after-model-switch';
    worker.send({ type: 'restart', attemptId, reason: 'operator' } satisfies DaemonToWorker);
    await waitFor(() => messages.some(m => m.type === 'restart_result' && m.attemptId === attemptId
      && m.status === 'succeeded'), 'restart after terminal switch');
    const restored = await client.request('thread/resume', { threadId, excludeTurns: true });
    expect(restored).toMatchObject({ model: switched.model, reasoningEffort: switched.reasoningEffort });
    expect(messages.filter(m => m.type === 'prompt_ready' && m.sharedThreadAttached)).toHaveLength(1);

    // Replace the server behind the same socket, leaving the old viewer disconnected.
    client.close();
    const exited = once(server, 'close');
    server.kill();
    await exited;
    rmSync(socket, { force: true });
    server = startServer();
    server.stderr!.on('data', data => logs.push(String(data)));
    await waitFor(() => existsSync(socket), 'replacement server socket');
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    worker.send({ type: 'restart', attemptId: 'reconnect', reason: 'operator' } satisfies DaemonToWorker);
    await waitFor(() => messages.some(m => m.type === 'restart_result' && m.attemptId === 'reconnect'
      && m.status === 'succeeded'), 'reconnect to replacement server');
    worker.send({ type: 'message', content: 'Reply with ACK-after-reconnect', turnId: 'om_reconnect' } satisfies DaemonToWorker);
    const reconnectDeadline = Date.now() + 20000;
    let history: string;
    do {
      history = JSON.stringify((await client.request('thread/read', { threadId, includeTurns: true })).thread.turns);
      if (history.includes('ACK-after-reconnect')) break;
      await pause();
    } while (Date.now() < reconnectDeadline);
    expect(history).toContain('ACK-e2e-shared-worker');
    expect(history).toContain('ACK-after-reconnect');
  } finally {
    if (worker?.connected) worker.send({ type: 'close' } satisfies DaemonToWorker);
    if (worker && worker.exitCode === null) {
      await Promise.race([once(worker, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
      if (worker.exitCode === null) worker.kill('SIGKILL');
    }
    client?.close();
    if (server.exitCode === null) {
      const exited = once(server, 'close');
      server.kill();
      await exited;
    }
    await model.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 90000);

it.skipIf(!codexBin)('creates a persisted thread on a real server and a second client resumes the same ID', async () => {
  const home = mkdtempSync(join(tmpdir(), 'botmux-shared-real-'));
  const socket = join(home, 'server.sock');
  const child = spawn(codexBin!, ['app-server', '-c', 'features.plugins=false', '--listen', `unix://${socket}`], {
    cwd: home, env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', data => { stderr += String(data); });
  let client: SharedThreadClient | undefined;
  try {
    const deadline = Date.now() + 10000;
    while (!existsSync(socket) && Date.now() < deadline && child.exitCode === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(existsSync(socket), stderr).toBe(true);
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    let session = { status: 'active', cliId: 'codex', sharedThreadOpening: {
      endpoint: `unix://${socket}`, cwd: home, title: 'Shared new topic',
    } } as Session;
    const id = await openSharedThread(change => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    }, client);
    client.close();
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    const resumed = await client.request('thread/resume', { threadId: id });
    expect(resumed.thread.id).toBe(id);
    expect(resumed.thread.name).toBe('Shared new topic');
    expect(existsSync(resumed.thread.path)).toBe(true);
    const original = await client.request('thread/read', { threadId: id, includeTurns: true });
    let fork = { status: 'active', cliId: 'codex', sharedThreadOpening: {
      endpoint: `unix://${socket}`, cwd: home, title: 'Shared fork', sourceThreadId: id,
    } } as Session;
    const forkId = await openSharedThread(change => {
      const copy = structuredClone(fork);
      const result = change(copy);
      fork = copy;
      return result;
    }, client);
    expect(forkId).not.toBe(id);
    client.close();
    client = new SharedThreadClient(`unix://${socket}`);
    await client.initialize();
    const forkResumed = await client.request('thread/resume', { threadId: forkId });
    expect(forkResumed.thread.id).toBe(forkId);
    expect(forkResumed.thread.name).toBe('Shared fork');
    expect(existsSync(forkResumed.thread.path)).toBe(true);
    const after = await client.request('thread/read', { threadId: id, includeTurns: true });
    expect(after.thread.turns).toEqual(original.thread.turns);
    expect(after.thread.name).toBe(original.thread.name);
  } finally {
    client?.close();
    const exited = once(child, 'close');
    child.kill();
    await exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
