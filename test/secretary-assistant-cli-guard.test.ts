import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { enableBinding, getBinding } from '../src/secretary-v2/bindings.js';
import { SecretaryRequests, type SecretaryOrigin } from '../src/secretary-v2/unified.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const APP = 'cli_secretary_assistant';
const DM = 'oc_private';
const GROUP = 'oc_group';
const OWNER_OPEN = 'ou_owner';
const OWNER_UNION = 'on_owner';

/**
 * Real CLI capture for the assistantMode ↔ secretary unified guard.
 *
 * Regression for two review findings:
 * - A normal (non-secretary) send from the bound DM in assistantMode must keep
 *   the old cross-group `--chat-id ... --top-level` behaviour (the live bots.json
 *   read must not rely on the in-memory registry that the plain CLI path never
 *   registers).
 * - An already-created `secretary_<id>` turn must keep its source-binding
 *   constraints even after assistantMode is switched on mid-flight.
 */
describe('secretary guard vs assistantMode in the real CLI', () => {
  function setup(assistantMode: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'sec-assistant-cli-'));
    const dataDir = join(root, 'data');
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: APP, larkAppSecret: 'test', cliId: 'claude-code', assistantMode,
    }]));
    enableBinding(dataDir, { secretaryAppId: APP, ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION, dmChatId: DM });
    seedPersistedSessionRows(dataDir, APP, {
      dm: {
        status: 'active', cliId: 'claude-code', larkAppId: APP, scope: 'chat', chatType: 'p2p',
        chatId: DM, sessionId: 'dm', workingDir: root, ownerOpenId: OWNER_OPEN,
      },
    });
    return { root, dataDir };
  }

  function spawnSend(root: string, dataDir: string, turnId: string, args: string[]) {
    // 活动回合以 pid 标记文件为准（与 BOTMUX_TURN_ID 一致），按本测试进程 pid 落盘。
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)),
      JSON.stringify({ sessionId: 'dm', turnId }));
    return spawnSyncTsScript(fixture, ['send', '--no-mention', '--response-kind', 'final', ...args], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 40_000,
      env: {
        ...process.env, HOME: root, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: 'dm', BOTMUX_LARK_APP_ID: APP, BOTMUX_TURN_ID: turnId,
      },
    });
  }

  function run(root: string, dataDir: string, turnId: string) {
    return spawnSend(root, dataDir, turnId, ['--chat-id', GROUP, '--top-level', '结果正文']);
  }

  function captureWrites(result: { stdout: string }) {
    return result.stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
  }

  it('allows a normal assistantMode DM send to redirect to a group', () => {
    const { root, dataDir } = setup(true);
    try {
      const result = run(root, dataDir, 'om_dm');
      const writes = result.stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(result.status, result.stderr).toBe(0);
      expect(writes).toHaveLength(1);
      const write = JSON.parse(writes[0]!.slice('CAPTURE_REPLY='.length));
      expect(write.body.receive_id === GROUP || write.path?.endsWith(`/${GROUP}/messages`)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still blocks an existing secretary_ request from redirecting after assistantMode is on', () => {
    const { root, dataDir } = setup(true);
    try {
      const requestId = 'a'.repeat(24);
      const result = run(root, dataDir, `secretary_${requestId}`);
      const writes = result.stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(writes).toEqual([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('秘书主会话禁止改投');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks the same redirect for a secretary_ request when assistantMode is off', () => {
    const { root, dataDir } = setup(false);
    try {
      const result = run(root, dataDir, `secretary_${'b'.repeat(24)}`);
      const writes = result.stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
      expect(writes).toEqual([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('秘书主会话禁止改投');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the private preview in assistantMode without granting external delivery', async () => {
    const { root, dataDir } = setup(true);
    try {
      const binding = getBinding(dataDir, APP)!;
      const requestId = 'd'.repeat(24);
      const origin: SecretaryOrigin = {
        requestId, revision: binding.revision, chatId: GROUP, messageId: 'om_group_orig',
        createdAt: Date.now(), allowPublicReply: true,
      };
      const requests = new SecretaryRequests(dataDir, binding);
      expect(requests.open(origin)).toBe(true);

      const result = spawnSend(root, dataDir, `secretary_${requestId}`, ['预览原稿内容 ZQX77']);
      expect(result.status, result.stderr).toBe(0);
      const writes = captureWrites(result);
      expect(writes).toHaveLength(1);
      const write = writes[0]!;
      expect(write.body.receive_id).toBe(DM);
      expect(write.body.msg_type).toBe('interactive');
      const card = typeof write.body.content === 'string' ? JSON.parse(write.body.content) : write.body.content;
      expect(card.config.enable_forward).toBe(false);
      expect(card.elements).toContainEqual(expect.objectContaining({ text: { tag: 'plain_text', content: '预览原稿内容 ZQX77' } }));
      const actions = card.elements.find((element: { tag: string }) => element.tag === 'action').actions;
      expect(actions.map((button: { value: unknown }) => button.value)).toEqual(['send', 'cancel'].map(choice =>
        expect.objectContaining({ action: 'secretary_review', requestId, choice, proof: expect.any(String) })));
      expect(requests.quotedDecision('om_separate_message', true)).toMatchObject({ requestId, proof: actions[0].value.proof });
      let sent = false;
      await expect(requests.decide(requestId, actions[0].value.proof, true, {
        internalGroup: async () => false, isUserInChat: async () => true, isBotInChat: async () => true,
        canOperate: () => true, topicRoot: async () => ({ chatId: GROUP }),
        reply: async (_origin, _body, _kind, _uuid, check) => { await check(); sent = true; return 'om_reply'; },
      }, 'om_separate_message')).rejects.toThrow('secretary_audience_changed');
      expect(sent).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
