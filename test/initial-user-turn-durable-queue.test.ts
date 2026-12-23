import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-opening-queue-probe-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  const sessions = new Map<string, any>();
  return {
    sessions,
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    getChatMode: vi.fn(async () => 'group' as const),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_app: string, openId: string | undefined, senderType: string | undefined) =>
      openId ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const } : undefined),
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessionsStrict: vi.fn(() => [...sessions.values()]),
    mutateOwnedSessionsAtomically: vi.fn((ids: string[], mutate: (fresh: Map<string, any>) => unknown) => {
      const fresh = new Map(ids.map(id => [id, structuredClone(sessions.get(id))]));
      const result = mutate(fresh);
      for (const [id, session] of fresh) sessions.set(id, session);
      return { result, rows: fresh };
    }),
    forkWorker: vi.fn(() => true),
    sendWorkerInput: vi.fn(() => true),
    getAvailableBots: vi.fn(async () => [] as any[]),
    downloadResources: vi.fn(async () => ({ attachments: [] as any[], needLogin: false })),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class FakeClient {} }));
vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return { ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
  };
});
vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return { ...actual,
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessionsStrict: mocks.listSessionsStrict,
    mutateOwnedSessionsAtomically: mocks.mutateOwnedSessionsAtomically,
  };
});
vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return { ...actual, forkWorker: mocks.forkWorker, sendWorkerInput: mocks.sendWorkerInput };
});
vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return { ...actual, getAvailableBots: mocks.getAvailableBots, downloadResources: mocks.downloadResources };
});
vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: mocks.resolveSender };
});

import { registerBot } from '../src/bot-registry.js';
import { sessionKey } from '../src/core/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_handleThreadReply as handleThreadReply } from '../src/daemon.js';

const APP = 'opening_queue_probe_app';
const CHAT = 'oc_opening_queue_probe';
const OWNER = 'ou_owner';
const NOW = new Date().toISOString();
const caller = { requestUserOpenId: OWNER, requestLarkAppId: APP, senderType: 'user' as const };

function event(messageId: string, text: string, anchor: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: { message_id: messageId, root_id: anchor, chat_id: CHAT, message_type: 'text', content: JSON.stringify({ text }), create_time: String(Date.now()) },
  };
}
function ctx(anchor: string, messageId: string): any {
  return { chatId: CHAT, messageId, chatType: 'group', scope: 'thread', anchor, larkAppId: APP };
}
function seed(anchor: string, live: boolean): DaemonSession {
  const ds = {
    scope: 'thread', chatId: CHAT, chatType: 'group', larkAppId: APP,
    worker: live ? { killed: false, send: vi.fn() } : null,
    workerPort: null, workerToken: null, spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(),
    hasHistory: true, ownerOpenId: OWNER, workingDir: '/tmp',
    session: {
      sessionId: `sess-${anchor}`, chatId: CHAT, rootMessageId: anchor, title: 'probe', status: 'active', createdAt: NOW,
      larkAppId: APP, cliId: 'codex', workingDir: '/tmp', initialUserTurnPending: true,
    },
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(anchor, APP), ds);
  mocks.sessions.set(ds.session.sessionId, ds.session);
  return ds;
}
function lane(ds: DaemonSession): void {
  ds.session.principalLane = {
    version: 1, sourceSessionId: 'source', laneId: 'lane', sessionId: ds.session.sessionId,
    principalKey: `user:open:${OWNER}`, principal: { kind: 'open_id', openId: OWNER },
    routingAnchor: `principal-lane:source:lane`, displayTarget: { kind: 'chat', chatId: CHAT },
    workspaceEpoch: 1, phase: 'active', revision: 1, createdAt: NOW, updatedAt: NOW,
  } as any;
  ds.session.principalLaneQueuedTurns = [{
    version: 1, turnId: 'om_existing_attempting', caller, userPrompt: 'existing', title: 'existing',
    cliInput: { content: 'existing' }, createdAt: NOW, resume: true, dispatchState: 'attempting',
  }];
}
async function runTwo(ds: DaemonSession, anchor: string): Promise<void> {
  await handleThreadReply(event('om_probe_first', 'first opening', anchor), ctx(anchor, 'om_probe_first'));
  await handleThreadReply(event('om_probe_second', 'second must follow', anchor), ctx(anchor, 'om_probe_second'));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessions.clear();
  activeSessions.clear();
  mocks.forkWorker.mockReturnValue(true);
  mocks.sendWorkerInput.mockReturnValue(true);
  mocks.getAvailableBots.mockResolvedValue([]);
  mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
  const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER] });
  bot.resolvedAllowedUsers = [OWNER];
  bot.botName = 'ProbeBot';
  bot.botOpenId = 'ou_probe_bot';
  delete process.env.BOTMUX_XPI_ENABLED;
});

describe('initial user turn opening in accepted durable queues', () => {
  it('live principal FIFO settles the marker and only the first payload opens', async () => {
    const anchor = 'om_live_principal_probe';
    const ds = seed(anchor, true);
    lane(ds);
    await runTwo(ds, anchor);
    const queued = ds.session.principalLaneQueuedTurns!.slice(1);
    expect(queued).toHaveLength(2);
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(queued[0]!.cliInput.content).toContain('<botmux_routing>');
    expect(queued[1]!.cliInput.content).not.toContain('<botmux_routing>');
  });

  it('cold principal FIFO settles the marker and only the first payload opens', async () => {
    const anchor = 'om_cold_principal_probe';
    const ds = seed(anchor, false);
    lane(ds);
    await runTwo(ds, anchor);
    const queued = ds.session.principalLaneQueuedTurns!.slice(1);
    expect(queued).toHaveLength(2);
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(queued[0]!.cliInput.content).toContain('<botmux_routing>');
    expect(queued[1]!.cliInput.content).not.toContain('<botmux_routing>');
  });

  it.each([false, true])('XPI FIFO settles the marker and only the first payload opens (live=%s)', async live => {
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const mode = live ? 'live' : 'cold';
    const anchor = `om_${mode}_xpi_probe`;
    const ds = seed(anchor, live);
    const groupId = `xpi-opening-${mode}`;
    const coordinatorId = `sess-xpi-opening-coordinator-${mode}`;
    Object.assign(ds.session, {
      xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
    });
    mocks.sessions.set(coordinatorId, {
      sessionId: coordinatorId, chatId: CHAT, rootMessageId: `om_xpi_coordinator_${mode}`, title: 'coordinator', status: 'active',
      createdAt: NOW, larkAppId: APP, xpiSharedCwdAdmissionGroupId: groupId,
      xpiSharedCwdAdmissionCoordinatorSessionId: coordinatorId,
      xpiSharedCwdAdmissionLease: {
        version: 1, groupId, holderSessionId: coordinatorId, turnId: 'om_other_active', workerGeneration: 1, acquiredAt: NOW,
      },
    });
    await runTwo(ds, anchor);
    const queued = ds.session.xpiSharedCwdQueuedTurns!.filter(turn => turn.turnId.startsWith('om_probe_'));
    expect(queued).toHaveLength(2);
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(queued[0]!.cliInput.content).toContain('<botmux_routing>');
    expect(queued[1]!.cliInput.content).not.toContain('<botmux_routing>');
  });
});
