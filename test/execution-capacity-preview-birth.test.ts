import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot } from '../src/bot-registry.js';
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// These synthetic workers speak the supported legacy/unscoped IPC protocol.
// Contract-envelope validation remains real in session-lifecycle-start controls;
// this fixture substitutes only that external protocol endpoint, not capacity.
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));
import { initWorkerPool, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

const sessions = new Map<string, DaemonSession>();
const botConfig = () => ({ larkAppId: 'local_capacity_test', larkAppSecret: '', apiOnly: true, cliId: 'codex' as const });
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-execution-capacity-'));
  sessions.clear();
  registerBot({ ...botConfig(), apiOnly: false, workingDir: dataDir, executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1 } });
  sessionStore.init('local_capacity_test');
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(() => { setActiveSessionsRegistry(undefined); rmSync(dataDir, { recursive: true, force: true }); });


// External platform SDK constructor only: no network, token or sender classifier is replaced.
vi.mock('@larksuiteoapi/node-sdk', async original => ({ ...await original<typeof import('@larksuiteoapi/node-sdk')>(), Client: class {} }));
vi.mock('../src/im/lark/client.js', async original => ({ ...await original<typeof import('../src/im/lark/client.js')>(),
  getChatMode: async () => 'group', larkGet: async (_client: unknown, path: string) => { if (path.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } }; throw new Error('NOT_RED undeclared external platform read ' + path); }, getMessageChatId: async () => 'oc_preview', listChatBotMembers: async () => [], getChatInfo: async () => ({ name: 'external fixture' }), sendMessage: async () => 'om_external_reply', replyMessage: async () => 'om_external_reply' }));
import { triggerSessionTurn } from '../src/core/trigger-session.js';
import { messageListenerRunPreviewTriggerOptions } from '../src/core/dashboard-ipc-server.js';
import { validateTriggerRequest } from '../src/services/trigger-types.js';
import { createMessageListenerRunPreviewTurnId } from '../src/services/message-listener-run-preview-store.js';

describe('receiver Dashboard preview action does not borrow a historical human', () => {
  it('actual preview options → trigger → fork reservation leave victim SQLite quota empty while total is charged', async () => {
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const match = { messageId: 'om_historical_victim', senderOpenId: 'ou_historical_victim', senderType: 'user' as const, replyMode: 'none' };
    const valid = validateTriggerRequest({
      source: { type: 'ui', connectorId: 'message-listener-preview', requestId: 'preview-native-diagnostic' },
      target: { kind: 'turn', botId: 'local_capacity_test', chatId: 'oc_preview', rootMessageId: match.messageId },
      envelope: { format: 'message_listener', sourceName: 'historical preview', trusted: false, payload: match, rawText: 'selected history' },
      instruction: 'receiver preview work', presentation: { topicMessage: null }, options: { asyncReturnSessionId: true },
    });
    if (!valid.ok) throw new Error(`NOT_RED preview request setup ${JSON.stringify(valid)}`);
    const result = await triggerSessionTurn(valid.request, { larkAppId: 'local_capacity_test', activeSessions: sessions },
      messageListenerRunPreviewTriggerOptions(createMessageListenerRunPreviewTurnId(), 'local_capacity_test', match));
    writeFileSync(join(process.env.BIRTH_DIAGNOSTIC_EVIDENCE ?? dataDir, 'preview-result.json'), JSON.stringify({ result, state: sessionStore.readExecutionCapacityState('local_capacity_test') }));
    expect(result.ok, 'real trigger must allocate this allowed preview action: ' + JSON.stringify(result)).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledOnce();
    const state = sessionStore.readExecutionCapacityState('local_capacity_test')!;
    const held = Object.values(state.records).filter(row => row.token);
    expect(held).toHaveLength(1);
    expect(held.filter(row => row.initiator === JSON.stringify(['local_capacity_test', 'person', 'ou_historical_victim'])), 'actual preview allocation must never charge the historical human victim').toHaveLength(0);
    expect(held[0].creatorBirth).toMatchObject({ kind: 'unattributed', alarm: 'run_preview_history_is_not_birth_event' });
  });
});
