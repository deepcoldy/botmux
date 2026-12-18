import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { WecomDashboardSessions } from '../src/dashboard/wecom/sessions.js';
import { readWecomRuntime } from '../src/im/wecom/config/runtime.js';
import { runWecomCommand } from '../src/im/wecom/gateway/command.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { releaseWecomCorePorts, reserveWecomCorePort } from './helpers/wecom-core-port.js';

// Stand in for the managed core. The Dashboard discovers the child via
// its real PID and boot, and the gateway submits a real HTTP trigger request.
const managedCore = `
  import { createServer } from 'node:http';
  import { mkdirSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { fleetProcessIdentityRuntime } from './src/core/fleet-process-identity.js';
  import { cliAuthBind, verifyHmac } from './src/dashboard/auth.js';
  import { hasTriggerIdentityClaim, validateTriggerRequest } from './src/services/trigger-types.js';
  const port = Number(process.env.BOTMUX_API_PORT);
  const coreBotId = process.env.BOTMUX_API_ONLY_BOT;
  const processStart = fleetProcessIdentityRuntime.readIdentity(process.pid);
  const identity = { pid: process.pid, processStart, coreBotId, coreOnly: true, bootInstanceId: 'fixture-boot' };
  const dir = join(process.env.BOTMUX_CORE_STATE_DIR, 'dashboard-daemons');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, coreBotId + '.json'), JSON.stringify({
    ...identity, ipcPort: port, larkAppId: coreBotId, lastHeartbeat: Date.now(),
  }));
  let output;
  createServer(async (req, res) => {
    const reply = body => res.end(JSON.stringify(body));
    if (req.url === '/api/core/source-identity') return reply(identity);
    if (req.url === '/api/trigger') {
      const auth = verifyHmac(process.env.BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL, {
        ts: req.headers['x-botmux-cli-ts'], nonce: req.headers['x-botmux-cli-nonce'], sig: req.headers['x-botmux-cli-auth'],
      }, req.socket.remoteAddress, cliAuthBind(req.method, req.url, port));
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      if (!auth.ok || !validateTriggerRequest(input).ok || hasTriggerIdentityClaim(input)
        || !input.options?.idempotencyKey || !input.instruction?.includes('fixture-input')) return reply({ ok: false });
      output = { content: 'fixture-output' };
      return reply({ ok: true, triggerId: 'turn1', target: { kind: 'turn', sessionId: 'session1' } });
    }
    if (req.url === '/api/sessions/session1/trigger-result?triggerId=turn1') {
      return reply({ ok: true, state: 'completed', output });
    }
    reply({ ok: true });
  }).listen(port, '127.0.0.1', () => {
    console.log('[core-only] listening on 127.0.0.1:' + port + ' (bot ' + coreBotId + ', cli ' + process.env.BOTMUX_CORE_CLI + ')');
  });
`;

/** Hold proactive messages until the test acknowledges them. */
class Socket extends EventEmitter {
  deliveries: { headers: unknown; body: unknown }[] = [];
  send(text: string, done?: () => void) {
    const frame = JSON.parse(text);
    done?.();
    if (frame.cmd === 'aibot_send_msg' && frame.body.msgtype === 'markdown') this.deliveries.push(frame);
    else queueMicrotask(() => this.frame({ headers: frame.headers, errcode: 0 }));
  }
  frame(value: unknown) { this.emit('message', Buffer.from(JSON.stringify(value))); }
  terminate() { this.emit('close'); }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await releaseWecomCorePorts();
});

it('delivers a signed Dashboard schedule on the original group socket and waits for its ACK', async () => {
  const port = await reserveWecomCorePort();
  const root = mkdtempSync(join(tmpdir(), 'wecom-schedule-'));
  const file = join(root, 'config.json');
  const botId = `fixture-schedule-${process.pid}`;
  const secretEnv = 'FIXTURE_SCHEDULE_SECRET';
  vi.stubEnv(secretEnv, 'fake-secret');
  writeFileSync(file, JSON.stringify({
    botId, secretEnv, allowedUsers: ['operator'], coreUrl: `http://127.0.0.1:${port}`, stateDir: root,
    managedCore: { port, botId: 'local_fixture', cli: 'codex', backend: 'pty', workingDirectory: root, stateDir: join(root, 'core') },
  }));
  const socket = new Socket();
  const running = runWecomCommand(['--config', file], {
    socketFactory: () => socket as unknown as WebSocket,
    coreSpawn: (_command, _args, options) => spawnTsEvalWithRepoImports(managedCore, { ...options, cwd: process.cwd() }),
  });
  const dashboard = new WecomDashboardSessions();
  const chatId = 'fixture-room';
  try {
    await vi.waitFor(() => expect(socket.listenerCount('open')).toBe(1), { timeout: 30_000 });
    socket.emit('open');
    await vi.waitFor(() => expect(readWecomRuntime(botId)?.phase).toBe('running'), { timeout: 10_000 });
    socket.frame({
      cmd: 'aibot_msg_callback', headers: { req_id: 'callback-1' },
      body: { msgid: 'm1', chattype: 'group', chatid: chatId, from: { userid: 'operator' }, msgtype: 'text', text: { content: '/help' } },
    });
    const bot = await vi.waitFor(async () => {
      const [row] = (await dashboard.listSchedules()).bots;
      expect(row).toMatchObject({ groups: [{ chatId }], tasks: [] });
      return row;
    }, { timeout: 10_000 });
    const create = { action: 'create' as const, createRequestId: 'a'.repeat(32),
      name: 'Sample', schedule: 'every 1h', prompt: 'fixture-input', chatId, expectedGroupRevision: bot.groups[0].revision };
    expect(await dashboard.schedule(bot.connectionId, { ...create, chatId: 'unknown' }))
      .toMatchObject({ ok: false, error: 'wecom_schedule_group_unavailable' });
    const created = await dashboard.schedule(bot.connectionId, create);
    if (!created.ok || !created.task) throw Error('missing created task');
    const id = created.task.id;
    expect(await dashboard.schedule(bot.connectionId, create)).toMatchObject({ ok: true, task: { id } });
    expect((await dashboard.listSchedules()).bots[0].tasks).toHaveLength(1);
    const run = { action: 'run' as const, id, expectedRevision: created.task.revision, expectedLastRunId: null };
    expect(await dashboard.schedule(bot.connectionId, run)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(socket.deliveries).toHaveLength(1), { timeout: 10_000 });
    const [delivery] = socket.deliveries;
    expect(delivery.body).toMatchObject({ chatid: chatId, markdown: { content: 'fixture-output' } });
    expect((await dashboard.listSchedules()).bots[0].tasks).toMatchObject([{ id, lastStatus: 'running' }]);
    expect(await dashboard.schedule(bot.connectionId, run))
      .toMatchObject({ ok: false, error: 'wecom_schedule_already_running' });
    socket.frame({ headers: delivery.headers, errcode: 0 });
    await vi.waitFor(async () => {
      expect((await dashboard.listSchedules()).bots[0].tasks).toMatchObject([{ id, lastStatus: 'ok' }]);
    }, { timeout: 10_000 });
    expect(await dashboard.schedule(bot.connectionId, { action: 'logs', id })).toMatchObject({
      ok: true, logs: [{ taskId: id, trigger: 'dashboard', outcome: 'model_dispatched' }],
    });
    expect(socket.deliveries).toHaveLength(1);
  } finally {
    socket.frame({ cmd: 'aibot_event_callback', body: { event: { eventtype: 'disconnected_event' } } });
    await running;
    rmSync(root, { recursive: true, force: true });
  }
}, 75_000);
