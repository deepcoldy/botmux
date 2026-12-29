import { type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import {
  RELAY_ORIGIN_CAPABILITY_BASENAME,
  replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';

function rmTree(root: string): void {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== 'ENOTEMPTY' && code !== 'EBUSY') || attempt === 7) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Riff test server has no TCP address');
  return address.port;
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.once('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.once('error', rejectPromise);
  });
}

describe('Riff worker session environment', () => {
  it('forwards an omitted response kind through the Riff relay as non-final', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-cli-riff-feedback-'));
    const outbox = join(root, 'outbox');
    const dataDir = join(root, 'data');
    const capability = 'ab'.repeat(32);
    writeFileSync(join(root, 'placeholder'), '');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(outbox, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    replaceManagedOriginCapabilityFile(join(outbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
      token: capability,
      turnId: 'turn-riff-feedback',
      dispatchAttempt: 1,
    }));
    const fixture = join(root, 'host-send.mjs');
    writeFileSync(fixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      process.stdout.write(JSON.stringify({
        content: readFileSync(argv[argv.indexOf('--content-file') + 1], 'utf8'),
        responseKind: argv.includes('--response-kind') ? argv[argv.indexOf('--response-kind') + 1] : null,
      }));
    `);
    const stop = (await import('../src/adapters/backend/sandbox.js')).startOutboxWatcher(
      outbox,
      { ...process.env },
      'sid-riff-feedback',
      {
        cliPath: fixture,
        authorize: claim => claim.capability === capability
          ? { ok: true as const, origin: { turnId: 'turn-riff-feedback', dispatchAttempt: 1 } }
          : { ok: false as const, error: 'stale' },
      },
    );
    try {
      const childResult = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
        const cli = spawnTsScript(resolve('src/cli.ts'), [
          'send', 'unclassified Riff progress', '--session-id', 'sid-riff-feedback', '--no-mention',
        ], {
          cwd: resolve('.'),
          env: {
            ...process.env,
            HOME: root,
            SESSION_DATA_DIR: dataDir,
            BOTMUX_SESSION_ID: 'sid-riff-feedback',
            BOTMUX_SEND_RELAY: outbox,
            BOTMUX_FEEDBACK_POLICY: JSON.stringify({ enabled: true }),
            BOTMUX_WORKFLOW: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        cli.stdout?.on('data', chunk => { stdout += String(chunk); });
        cli.stderr?.on('data', chunk => { stderr += String(chunk); });
        cli.once('error', rejectPromise);
        cli.once('close', status => resolvePromise({ status, stdout, stderr }));
      });
      expect(childResult.status, childResult.stderr).toBe(0);
      expect(JSON.parse(childResult.stdout)).toEqual({
        content: 'unclassified Riff progress',
        responseKind: null,
      });
    } finally {
      stop();
      rmTree(root);
    }
  });

  it.each(['not-a-url', "http://host/a'b/api/riff-host-tools",
    'https://user:private-config-secret@host/api/riff-host-tools',
    'http://host/api/riff-host-tools?token=private-config-secret'])('reports invalid hostToolsUrl before dispatch: %#', async hostToolsUrl => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-riff-preflight-'));
    let outbound = 0;
    const server = createServer((req, res) => {
      if (req.method === 'POST' && (req.url === '/api/task-execute' || req.url === '/api/task-follow-up')) outbound++;
      res.writeHead(404); res.end();
    });
    let child: ChildProcess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const port = await listen(server);
      // Exercise the same background probes as host port scanners. These must
      // not count as Riff task dispatch, regardless of their arrival timing.
      for (let i = 0; i < 2; i++) {
        const probe = await fetch(`http://127.0.0.1:${port}/`);
        expect(probe.status).toBe(404);
        await probe.text();
      }
      const appId = 'cli_riff_preflight', botsPath = join(root, 'bots.json');
      writeFileSync(botsPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'test-secret',
        cliId: 'riff', backendType: 'riff', riff: { baseUrl: `http://127.0.0.1:${port}` } }]));
      child = spawnTsScript(resolve('src/worker.ts'), [], { cwd: resolve('.'),
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: root, BOTS_CONFIG: botsPath,
          BOTMUX_SESSION_ID: 'sid-riff-preflight', LARK_APP_ID: appId, LARK_APP_SECRET: 'test-secret' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      const logs: string[] = [];
      child.stdout!.on('data', chunk => logs.push(String(chunk)));
      child.stderr!.on('data', chunk => logs.push(String(chunk)));
      const error = new Promise<string>((resolvePromise, reject) => {
        child!.on('message', (raw: WorkerToDaemon) => { if (raw.type === 'error') resolvePromise(raw.message); });
        child!.once('error', reject);
        child!.once('exit', () => reject(new Error(`worker exited before reporting config failure: ${logs.join('')}`)));
        timeout = setTimeout(() => reject(new Error(`worker error timeout: ${logs.join('')}`)), 15_000);
      });
      child.send({ type: 'init', sessionId: 'sid-riff-preflight', chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: root, cliId: 'riff', backendType: 'riff', larkAppId: appId, larkAppSecret: 'test-secret',
        prompt: 'must not be dispatched', turnId: 'turn-preflight',
        backendConfig: { baseUrl: `http://127.0.0.1:${port}`, jwt: 'test-jwt', hostToolsUrl },
      } satisfies DaemonToWorker);
      const message = await error;
      expect(message).toContain('hostToolsUrl');
      expect(message).not.toContain('private-config-secret');
      expect(outbound).toBe(0);
    } finally {
      clearTimeout(timeout);
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>(resolvePromise => child!.once('close', () => resolvePromise()));
        child.kill('SIGKILL'); await closed;
      }
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
      rmTree(root);
    }
  }, 25_000);

  it.each([
    { chatId: 'oc_riff_env', rootMessageId: 'om_riff_env', withTag: true },
    { chatId: 'oc_riff_env', rootMessageId: 'ml:om_riff_env', withTag: true },
    { chatId: 'oc_riff_env', rootMessageId: 'om_riff_env_no_tag', withTag: false },
    { chatId: 'schedule-private:abcdef12:run', rootMessageId: 'schedule-private:abcdef12:run', withTag: false },
  ])('forwards reply-card usage and frozen session policies into the remote sandbox ($rootMessageId, tag=$withTag)', async ({ chatId, rootMessageId, withTag }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-riff-env-'));
    const sockets = new Set<Socket>();
    let child: ChildProcess | undefined;
    let settleRequest!: (body: Record<string, any>) => void;
    let rejectRequest!: (error: Error) => void;
    let requestSettled = false;
    const taskExecuteRequest = new Promise<Record<string, any>>((resolvePromise, rejectPromise) => {
      settleRequest = body => {
        if (requestSettled) return;
        requestSettled = true;
        resolvePromise(body);
      };
      rejectRequest = error => {
        if (requestSettled) return;
        requestSettled = true;
        rejectPromise(error);
      };
    });

    const server = createServer(async (req, res) => {
      if (req.url === '/api/task-execute' && req.method === 'POST') {
        try {
          settleRequest(JSON.parse(await readRequestBody(req)));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: true, data: { id: 'task-env-1', status: 'running' } }));
        } catch (error) {
          rejectRequest(error instanceof Error ? error : new Error(String(error)));
          res.writeHead(400);
          res.end();
        }
        return;
      }
      if (req.url?.startsWith('/api2/task-stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keepalive\n\n');
        return;
      }
      if (req.url?.startsWith('/api/task-detail')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { task: {} } }));
        return;
      }
      if (req.url === '/api/task-cancel') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });

    try {
      const port = await listen(server);
      const appId = 'app_riff_usage_hidden';
      const botsPath = join(root, 'bots.json');
      writeFileSync(botsPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
        env: { TMATES_BOT_PROFILE: '/retired/per-bot.json', SAFE_RIFF_SENTINEL: 'per-bot' },
        riff: { baseUrl: `http://127.0.0.1:${port}` },
        usageDisplay: 'footer',
        adaptiveReplies: true,
      }]));

      const logs: string[] = [];
      child = spawnTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          HOME: root,
          SESSION_DATA_DIR: root,
          BOTS_CONFIG: botsPath,
          BOTMUX_SESSION_ID: 'sid-riff-env',
          LARK_APP_ID: appId,
          LARK_APP_SECRET: 'secret',
          BOTMUX_WORKFLOW_ENABLED: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      child.on('message', (raw) => {
        const msg = raw as WorkerToDaemon;
        if (msg.type === 'error') {
          rejectRequest(new Error(`worker error: ${msg.message}\n${logs.join('')}`));
        }
      });
      child.once('exit', (code, signal) => {
        rejectRequest(new Error(`worker exited before task-execute (${code ?? signal})\n${logs.join('')}`));
      });

      const init: DaemonToWorker = {
        type: 'init',
        sessionId: 'sid-riff-env',
        chatId,
        rootMessageId,
        workingDir: root,
        cliId: 'riff',
        backendType: 'riff',
        backendConfig: {
          baseUrl: `http://127.0.0.1:${port}`,
          injectStatusLines: false,
          env: {
            TMATES_BOT_PROFILE: '/retired/backend.json',
            BOTMUX_OWNER_OPEN_ID: 'ou_stale_config_owner',
            __OWNER_OPEN_ID: 'ou_stale_config_owner',
            // A stale / attacker-shaped backend env trying to flip the workflow
            // kill-switch OFF in the remote pane. riffCfg.env merges LAST and is
            // NOT sanitized (unlike per-bot env), so the host must re-freeze the
            // resolved value after the merge — otherwise this would desync the
            // pane's CLI-side gate from the daemon's authoritative decision.
            BOTMUX_WORKFLOW_ENABLED: 'false',
            BOTMUX_REPLY_STYLE: JSON.stringify({ layout: true, theme: 'vivid' }),
            // Same stale/forged attempt against the local-address snapshot:
            // the bot turned hideLocalAddresses on, the raw riff env tries to
            // turn it off in the remote pane. The host re-freeze must win.
            BOTMUX_HIDE_LOCAL_ADDRESSES: '0',
            // The host opted into adaptive replies; raw backend env must not
            // be able to turn the effective snapshot back off.
            BOTMUX_ADAPTIVE_REPLIES: '0',
            // Same stale/forged attempt against the host-owned session tag path:
            // the init carries the authoritative JSON path; the raw riff env
            // merges last and must not override the host re-freeze.
            BOTMUX_SESSION_TAG_PATH: '["stale-forged"]',
            ...(rootMessageId.startsWith('ml:') ? { BOTMUX_ROOT_MESSAGE_ID: 'om_wrong', BOTMUX_CHAT_ID: 'oc_wrong', BOTMUX_SESSION_SCOPE: 'chat' } : {}),
          },
        },
        env: { TMATES_BOT_PROFILE: '/retired/per-bot.json', SAFE_RIFF_SENTINEL: 'per-bot' },
        prompt: 'verify remote session environment',
        larkAppId: appId,
        larkAppSecret: 'secret',
        ownerOpenId: 'ou_authenticated_owner',
        hideLocalAddresses: true,
        feedback: {
          enabled: true,
          audience: 'requester',
          visibleSemantics: ['positive', 'progress', 'negative'],
          buttons: [
            { key: 'yes', label: 'Yes', semantic: 'positive', style: 'primary' },
            { key: 'progress', label: 'Progress', semantic: 'progress', style: 'default' },
            { key: 'no', label: 'No', semantic: 'negative', style: 'danger' },
          ],
          negativeFollowup: {
            reasons: [],
            comment: { enabled: false, required: false, placeholder: 'Explain', maxLength: 100 },
          },
          allowReselect: false,
        },
        replyStyle: {
          recipes: false,
          layout: false,
          theme: 'minimal',
          layoutTags: { blocked: '请处理' },
        },
        ...(withTag ? {
          sessionTag: {
            nonce: 'n-riff-env',
            messageId: 'om_riff_card',
            options: { options: [{ value: 'proj-a', text: 'Core service' }], toggles: [] },
            selection: { path: ['proj-a', 'core'], toggles: {} },
            seq: 1,
            submittedSeq: 1,
            sentAt: '2026-12-03T00:00:00.000Z',
          },
        } : {}),
      };
      child.send(init);

      const request = await Promise.race([
        taskExecuteRequest,
        new Promise<never>((_, rejectPromise) => {
          setTimeout(() => rejectPromise(new Error(`task-execute timeout\n${logs.join('')}`)), 15_000);
        }),
      ]);
      expect(request.config?.env?.BOTMUX_USAGE_DISPLAY).toBe('footer');
      expect(request.config?.env?.TMATES_BOT_PROFILE).toBeUndefined();
      expect(request.config?.env?.SAFE_RIFF_SENTINEL).toBe('per-bot');
      // The remote `botmux send` cannot read bots.json; it keeps this bot's
      // local-address policy from the worker's snapshot. The stale
      // backendConfig.env '0' above must not survive the host re-freeze.
      expect(request.config?.env?.BOTMUX_HIDE_LOCAL_ADDRESSES).toBe('1');
      expect(request.config?.env?.BOTMUX_ADAPTIVE_REPLIES).toBe('1');
      expect(request.config?.env?.BOTMUX_ROOT_MESSAGE_ID).toBe(chatId.startsWith('schedule-private:') ? undefined : rootMessageId);
      expect(request.config?.env?.BOTMUX_CHAT_ID).toBe(chatId);
      expect(request.config?.env?.BOTMUX_SESSION_SCOPE).toBe(chatId.startsWith('schedule-private:') ? 'chat' : 'thread');
      expect(request.config?.env?.BOTMUX_API_ONLY).toBeUndefined();
      expect(request.config?.env?.BOTMUX_RIFF_HOST_TOOLS).toBe('1');
      expect(request.config?.userPrompt).not.toContain('<botmux_host_tools>');
      expect(request.config?.env?.BOTMUX_OWNER_OPEN_ID).toBe('ou_authenticated_owner');
      expect(request.config?.env?.__OWNER_OPEN_ID).toBe('ou_authenticated_owner');
      // The session attribution path is host-owned and re-frozen after the raw
      // riff env merge; the stale backendConfig.env '["stale-forged"]' must not
      // reach the remote sandbox. Without a tag, the forged value must be removed.
      if (withTag) {
        expect(request.config?.env?.BOTMUX_SESSION_TAG_PATH).toBe('["proj-a","core"]');
      } else {
        expect(request.config?.env?.BOTMUX_SESSION_TAG_PATH).toBeUndefined();
      }
      // The workflow kill-switch is host-resolved and re-frozen after the merge:
      // the host is explicitly forced ON (BOTMUX_WORKFLOW_ENABLED=true in the
      // worker env), so the stale backendConfig.env `false` must NOT survive
      // into the remote pane.
      expect(request.config?.env?.BOTMUX_WORKFLOW_ENABLED).toBe('true');
      // replyStyle is another host-normalized spawn snapshot. The raw Riff env
      // tries to replace it above, but the worker must re-freeze the init value.
      expect(JSON.parse(request.config?.env?.BOTMUX_REPLY_STYLE)).toEqual({
        recipes: false,
        layout: false,
        theme: 'minimal',
        layoutTags: { blocked: '请处理' },
      });
      expect(JSON.parse(request.config?.env?.BOTMUX_FEEDBACK_POLICY)).toMatchObject({
        enabled: true,
        buttons: [{ key: 'yes' }, { key: 'progress' }, { key: 'no' }],
      });
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
      rmTree(root);
    }
  }, 25_000);

  it('rejects unsupported riff.agent at the worker spawn gate before dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-riff-agent-'));
    let outbound = 0;
    const server = createServer((req, res) => {
      if (req.method === 'POST' && (req.url === '/api/task-execute' || req.url === '/api/task-follow-up')) outbound++;
      res.writeHead(404); res.end();
    });
    let child: ChildProcess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const port = await listen(server);
      const appId = 'cli_riff_bad_agent', botsPath = join(root, 'bots.json');
      writeFileSync(botsPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'test-secret',
        cliId: 'riff', backendType: 'riff', riff: { baseUrl: `http://127.0.0.1:${port}`, agent: 'bogus' } }]));
      child = spawnTsScript(resolve('src/worker.ts'), [], { cwd: resolve('.'),
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: root, BOTS_CONFIG: botsPath,
          BOTMUX_SESSION_ID: 'sid-riff-bad-agent', LARK_APP_ID: appId, LARK_APP_SECRET: 'test-secret' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      const logs: string[] = [];
      child.stdout!.on('data', chunk => logs.push(String(chunk)));
      child.stderr!.on('data', chunk => logs.push(String(chunk)));
      const error = new Promise<string>((resolvePromise, reject) => {
        child!.on('message', (raw: WorkerToDaemon) => { if (raw.type === 'error') resolvePromise(raw.message); });
        child!.once('error', reject);
        child!.once('exit', () => reject(new Error(`worker exited before reporting config failure: ${logs.join('')}`)));
        timeout = setTimeout(() => reject(new Error(`worker error timeout: ${logs.join('')}`)), 15_000);
      });
      child.send({ type: 'init', sessionId: 'sid-riff-bad-agent', chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: root, cliId: 'riff', backendType: 'riff', larkAppId: appId, larkAppSecret: 'test-secret',
        prompt: 'must not be dispatched', turnId: 'turn-bad-agent',
        backendConfig: { baseUrl: `http://127.0.0.1:${port}`, jwt: 'test-jwt', agent: 'bogus' },
      } satisfies DaemonToWorker);
      expect(await error).toContain('riff agent 非法');
      expect(outbound).toBe(0);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
      rmTree(root);
    }
  }, 25_000);

  // 2026-07 服务端收敛前的历史 agent 值：spawn 门禁必须放行（不能让升级后的存量
  // bots.json 建不了会话），派发体里的 config.agent 统一回落 codex。
  it.each(['aiden', 'aiden-claude', 'opencode'])('admits retired riff.agent %s through the spawn gate and dispatches codex', async retiredAgent => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-riff-retired-agent-'));
    let settleDispatch!: (body: Record<string, any>) => void;
    let rejectGate!: (error: Error) => void;
    const dispatched = new Promise<Record<string, any>>((resolvePromise, rejectPromise) => {
      settleDispatch = resolvePromise;
      rejectGate = rejectPromise;
    });
    const server = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/api/task-execute') {
        settleDispatch(JSON.parse(await readRequestBody(req)));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { id: 'task-retired-1', status: 'running' } }));
        return;
      }
      res.writeHead(404); res.end();
    });
    let child: ChildProcess | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const port = await listen(server);
      const appId = `cli_riff_retired_${retiredAgent.replace(/-/g, '_')}`, botsPath = join(root, 'bots.json');
      writeFileSync(botsPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'test-secret',
        cliId: 'riff', backendType: 'riff', riff: { baseUrl: `http://127.0.0.1:${port}`, agent: retiredAgent } }]));
      child = spawnTsScript(resolve('src/worker.ts'), [], { cwd: resolve('.'),
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: root, BOTS_CONFIG: botsPath,
          BOTMUX_SESSION_ID: `sid-riff-retired-${retiredAgent}`, LARK_APP_ID: appId, LARK_APP_SECRET: 'test-secret' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      child.on('message', (raw: WorkerToDaemon) => {
        if (raw.type === 'error') rejectGate(new Error(`spawn gate refused retired agent: ${raw.message}`));
      });
      timeout = setTimeout(() => rejectGate(new Error('task-execute dispatch timeout')), 15_000);
      child.send({ type: 'init', sessionId: `sid-riff-retired-${retiredAgent}`, chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: root, cliId: 'riff', backendType: 'riff', larkAppId: appId, larkAppSecret: 'test-secret',
        prompt: 'legacy config must still dispatch', turnId: `turn-retired-${retiredAgent}`,
        backendConfig: { baseUrl: `http://127.0.0.1:${port}`, jwt: 'test-jwt', agent: retiredAgent },
      } satisfies DaemonToWorker);
      const body = await dispatched;
      clearTimeout(timeout);
      expect(body.config.agent).toBe('codex');
    } finally {
      if (timeout) clearTimeout(timeout);
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
      rmTree(root);
    }
  }, 25_000);
});
