/**
 * Authorization composition for the preview-card button branch in
 * handleCardAction: canOperate + exact cardMessageId + declared-action match
 * gate an opt-in external executable hook. Uses the real preview-card store
 * and a real (temp) executable so argv literalness is verified end to end.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(),
  getMessageDetail: vi.fn(),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'cli_app_1', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(),
  getBotClient: vi.fn(),
}));
vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: vi.fn(),
  applyConfigField: vi.fn(),
  coerceConfigValue: vi.fn(),
  getConfigCardData: vi.fn(),
}));

vi.mock('../src/config.js', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-card-handler-'));
  return {
    config: { web: {}, session: { dataDir }, daemon: { backendType: 'pty' } },
  };
});
vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
  readTrustedMessageProvenance: vi.fn(),
}));
vi.mock('../src/core/worker-pool.js', () => ({
  CARD_POSTING_SENTINEL: '__posting__',
  withActiveSessionKeyLock: vi.fn(async (_map: unknown, _key: string, action: () => unknown) => action()),
}));
vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  resumeSession: vi.fn(),
}));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: vi.fn(() => true),
  canTalk: vi.fn(() => true),
}));
vi.mock('../src/core/session-activity.js', () => ({
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));
vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));
vi.mock('../src/global-config.js', () => ({ readGlobalConfig: vi.fn(() => ({})) }));

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { config } from '../src/config.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { parsePreviewActions } from '../src/features/preview-card/card.js';
import { previewCardPath, upsertPreviewCard } from '../src/features/preview-card/store.js';

const TMP = config.session.dataDir;
const APP = 'cli_app_1';
const SID = 'sess-preview-1';
const ROOT = 'om_root_preview';
const OM = 'om_preview_card';
const CARD_KEY = 'demo';

const hookOut = join(TMP, 'hook-args.json');
const hookBin = join(TMP, 'hook');

function makeDs(): DaemonSession {
  return {
    session: {
      sessionId: SID, chatId: 'oc_chat', rootMessageId: ROOT, title: 'preview',
      status: 'active', createdAt: new Date().toISOString(), scope: 'thread',
      chatType: 'group', larkAppId: APP, ownerOpenId: 'ou_owner',
      workingDir: '/tmp', cliId: 'claude-code',
    },
    worker: { killed: false },
    larkAppId: APP,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
  } as DaemonSession;
}

function deps() {
  const activeSessions = new Map<string, DaemonSession>();
  activeSessions.set(sessionKey(ROOT, APP), makeDs());
  return { activeSessions, sessionReply: vi.fn(), lastRepoScan: new Map() } as any;
}

function click(overrides: Record<string, unknown> = {}) {
  return {
    operator: { open_id: 'ou_admin' },
    action: {
      value: {
        action: 'preview_card_action', session_id: SID, card_key: CARD_KEY,
        key: 'rerun', kind: 'preview_rerun', target: 'android', ...overrides,
      },
    },
    context: { open_message_id: OM },
  };
}

describe('preview card action handler', () => {
  beforeEach(async () => {
    vi.mocked(canOperate).mockReset();
    vi.mocked(canOperate).mockReturnValue(true);
    writeFileSync(
      hookBin,
      '#!' + process.execPath + '\nrequire("node:fs").writeFileSync('
        + JSON.stringify(hookOut) + ', JSON.stringify(process.argv.slice(2)))',
      { mode: 0o700 },
    );
    process.env.BOTMUX_PREVIEW_ACTION_HOOK = hookBin;
    const path = previewCardPath(TMP, APP, SID, CARD_KEY);
    await upsertPreviewCard(
      path,
      parsePreviewActions([{ id: 'rerun', label: '重试', action: 'preview_rerun', target: 'android' }]),
      async () => OM,
      async () => {},
    );
  });

  afterEach(() => {
    delete process.env.BOTMUX_PREVIEW_ACTION_HOOK;
    rmSync(hookOut, { force: true });
  });

  afterAll(() => rmSync(TMP, { recursive: true, force: true }));

  it('runs the hook with literal argv for an authorized click and confirms success', async () => {
    const result = await handleCardAction(click(), deps(), APP);
    expect(result).toEqual({ toast: { type: 'success', content: '预览操作已完成' } });
    expect(JSON.parse(require('node:fs').readFileSync(hookOut, 'utf8')))
      .toEqual([SID, 'preview_rerun', 'rerun', 'android']);
  });

  it('refuses an operator without canOperate and never executes the hook', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const result = await handleCardAction(click(), deps(), APP);
    expect(result.toast.type).toBe('warning');
    expect(existsSync(hookOut)).toBe(false);
  });

  it('rejects a click whose message id no longer matches the stored card', async () => {
    const data = click();
    data.context.open_message_id = 'om_other_card';
    const result = await handleCardAction(data, deps(), APP);
    expect(result).toEqual({ toast: { type: 'warning', content: '预览按钮已失效' } });
    expect(existsSync(hookOut)).toBe(false);
  });

  it('rejects a callback value carrying an undeclared field', async () => {
    const result = await handleCardAction(click({ command: 'id' }), deps(), APP);
    expect(result.toast.content).toBe('预览按钮已失效');
    expect(existsSync(hookOut)).toBe(false);
  });

  it('reports a missing action hook as configuration instead of failing open', async () => {
    delete process.env.BOTMUX_PREVIEW_ACTION_HOOK;
    const result = await handleCardAction(click(), deps(), APP);
    expect(result.toast.content).toBe('尚未配置预览动作处理器');
    expect(existsSync(hookOut)).toBe(false);
  });
});
