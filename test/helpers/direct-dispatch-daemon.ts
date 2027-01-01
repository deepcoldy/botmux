// One bot registry and one authenticated IPC listener per process. Only the
// provider and worker I/O are replaced; session and launch stores are real.
import { mock } from 'bun:test';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DaemonSession } from '../../src/core/types.js';
import { recordDispatchInputCommit } from '../../src/core/dispatch.js';

const [app, dataDir, scenario] = process.argv.slice(2);
const target = app === 'cli_target';
const projectScenario = scenario.startsWith('project');
const names = ['cli_source', 'cli_target'];
const openId = (id: string) => id.replace(/^cli_/, 'ou_');
const bootInstanceId = (target ? 'T' : 'S').repeat(43);
const observations = (key: string, value: unknown) =>
  appendFileSync(join(dataDir, key + '.jsonl'), JSON.stringify(value) + '\n');
const lark = { ...await import('../../src/im/lark/client.js') };
mock.module('../../src/im/lark/client.js', () => ({
  ...lark,
  resolveCurrentChatBotOpenIdsByLarkAppIds: async (_app: string, _chat: string, ids: string[]) =>
    ({ ok: true, mappings: ids.map(id => ({ larkAppId: id, subjectOpenId: openId(id), botName: id })) }),
  listCurrentChatBotMembers: async () => names.map(id => ({ openId: openId(id), name: id })),
  getChatModeStrict: async () => 'group',
  updateMessage: async () => {},
  pinMessage: async () => true,
  unpinMessage: async () => true,
  sendMessage: async (bot: string, chat: string, _text: string, _type: string, uuid: string) => {
    if (_type === 'interactive') return 'om_project_card';
    observations('seeds', { bot, chat, uuid });
    return 'om_reserved';
  },
}));

const manager = { ...await import('../../src/core/session-manager.js') };
mock.module('../../src/core/session-manager.js', () => ({ ...manager, getAvailableBots: async () => [] }));
const pool = { ...await import('../../src/core/worker-pool.js') };
mock.module('../../src/core/worker-pool.js', () => ({
  ...pool,
  forkWorker(ds: DaemonSession, input: unknown, context: { turnId: string }, options: { onAdmission(s: string): void }) {
    if (!target) throw new Error('unexpected fork on the source');
    if (scenario === 'project-delivery-unknown') {
      options.onAdmission('rejected');
      observations('forks', { input, turnId: context.turnId, committed: false, initialStartPending: ds.initialStartPending,
        session: ds.session });
      return false;
    }
    ds.workerGeneration = ds.session.workerGeneration = 1;
    ds.worker = { killed: false } as DaemonSession['worker'];
    ds.managedTurnOrigin = { turnId: context.turnId, capability: 'a'.repeat(64), dispatchAttempt: 1 };
    const committed = recordDispatchInputCommit(ds.session, context.turnId, ds.workerGeneration);
    observations('forks', { input, turnId: context.turnId, committed, initialStartPending: ds.initialStartPending, session: ds.session });
    options.onAdmission('accepted');
    return true;
  },
  sendWorkerInput(ds: DaemonSession, input: unknown) {
    observations('parent-inputs', { sessionId: ds.session.sessionId, input });
    return true;
  },
}));

const launchTarget = { ...await import('../../src/core/dispatch-launch-target.js') };
let rootReserved = false;
mock.module('../../src/core/dispatch-launch-target.js', () => ({
  ...launchTarget,
  createDispatchLaunchTargetCoordinator(deps: Parameters<typeof launchTarget.createDispatchLaunchTargetCoordinator>[0]) {
    const coordinator = launchTarget.createDispatchLaunchTargetCoordinator({
      ...deps,
      capacityAvailable: input => scenario === 'project-capacity-failure' && rootReserved ? false : deps.capacityAvailable(input),
      resolveRequestedWorkingDir: (operation, sourceOpenId, chatType) =>
        scenario === 'project-refusal-failure' && rootReserved
          ? Promise.resolve({ ok: false as const, errorCode: 'POLICY_DENIED' as const,
            message: 'directory permission withdrawn after reserve' })
          : deps.resolveRequestedWorkingDir!(operation, sourceOpenId, chatType),
    });
    return {
      ...coordinator,
      async reserveRoot(request: Parameters<typeof coordinator.reserveRoot>[0]) {
        const result = await coordinator.reserveRoot(request);
        if (result.ok && result.operation.state === 'root_reserved') rootReserved = true;
        return result;
      },
    };
  },
}));

const registry = await import('../../src/bot-registry.js');
const daemon = await import('../../src/daemon.js');
const ipc = await import('../../src/core/dashboard-ipc-server.js');
const store = await import('../../src/services/session-store.js');
const cfg = registry.loadBotConfigs().find(c => c.larkAppId === app)!;
registry.registerBot(cfg);
const bot = registry.getBot(app);
bot.client = { request: async ({ url }: { url: string }) => {
  if (url.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } };
  throw new Error('unexpected Feishu request: ' + url);
} } as typeof bot.client;
bot.botOpenId = openId(app);
bot.resolvedAllowedUsers = cfg.allowedUsers ?? [];
daemon.__testOnly_setDaemonLarkAppId(app);
ipc.setLarkAppId(app);
ipc.setBotName(app);
store.init(app);
pool.setActiveSessionsRegistry(daemon.__testOnly_activeSessions);

let sessionId: string | undefined;
if (target) {
  const coordinator = daemon.createDaemonDispatchLaunchTarget(cfg);
  const release = new Promise<void>(resolve => process.on('message', msg => { if (msg === 'release') resolve(); }));
  daemon.__testOnly_setDispatchLaunchIpcTarget({ larkAppId: app, bootInstanceId, coordinator: {
    ...coordinator, async start(req) {
      const result = await coordinator.start(req);
      if (result.ok && result.operation.state === 'awaiting_proof') {
        process.send!(result.operation);
        await release;
      }
      return result;
    },
  } });
} else {
  const scope = projectScenario ? 'chat' : 'thread';
  const session = store.createSession('oc_parent', scope === 'chat' ? 'oc_parent' : 'om_parent', 'orchestrator', 'group', scope, { larkAppId: app });
  sessionId = session.sessionId;
  const ds = {
    session, chatId: session.chatId, chatType: 'group', larkAppId: app, scope,
    worker: { killed: false }, workerGeneration: 1, workingDir: cfg.workingDir,
    activeInteractiveTurn: { turnId: 'om_parentturn', caller: { senderType: 'user', requestLarkAppId: app,
      requestUserOpenId: 'ou_owner', requestUserUnionId: 'on_parentuser' } },
    managedTurnOrigin: { turnId: 'om_parentturn', capability: 'b'.repeat(64), dispatchAttempt: 1 },
  } as DaemonSession;
  daemon.__testOnly_activeSessions.set(sessionId, ds);
  if (scope === 'chat') {
    const { writeGroupCollaborationMode } = await import('../../src/services/group-collaboration-mode-store.js');
    const { projectCoordinator } = await import('../../src/services/project-coordinator-runtime.js');
    await writeGroupCollaborationMode(dataDir, { chatId: session.chatId, mode: 'project',
      coordinatorAppId: app, workerAppIds: ['cli_target'] });
    await projectCoordinator.run({ dataDir, chatId: session.chatId, larkAppId: app,
      coordinatorSessionId: sessionId, cardPublication: 'deferred' }, { action: 'init', title: 'Project', goal: 'Immediate reporting' });
  }
}

const server = await ipc.startIpcServer({ host: '127.0.0.1', port: 0, authRequired: true });
writeFileSync(join(dataDir, 'dashboard-daemons', app + '.json'), JSON.stringify({
  larkAppId: app, pid: process.pid, ipcPort: server.port, bootInstanceId, lastHeartbeat: Date.now(),
  dispatchDirectOrchestrationProtocol: 'v1', ...(target && scenario !== 'repo-defaults' ? { dispatchLaunchIpcProtocol: 'v1' } : {}),
}));
process.send!({ ready: true, port: server.port, sessionId, bots: registry.getAllBots().map(b => b.config.larkAppId) });
