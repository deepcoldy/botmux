import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBotClient: () => ({ request }),
}));
import { config } from '../src/config.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER } from '../src/services/protected-result-store.js';
import { deliverProtectedResult } from '../src/services/protected-result-delivery.js';
import { protectedResultEgressPolicy, protectedResultReadPolicy } from '../src/core/plugins/mcp/result-egress-policy.js';
import { getMessageDetail, listChatMessages, downloadMessageResource } from '../src/im/lark/client.js';
import { parseEventMessage, resolveMergedCardContent } from '../src/im/lark/message-parser.js';
import { expandMergeForward } from '../src/im/lark/merge-forward.js';
import { createProtectedResultReadAuthorizationHost, runWithProtectedResultReadAuthorization } from '../src/services/protected-result-read-authorization.js';
import { readQuotedMessages } from '../src/cli/quoted-read.js';
import { readHistoryMessages, parseHistoryReadOptions } from '../src/cli/history-read.js';

let root: string; let previous: string;
const secret = 'SYNTHETIC_BUSINESS_RESULT_7261';
const ctx = { appId: 'cli_writer', pluginId: 'synthetic', sessionId: 'session_one',
  turnId: 'om_turn', ownerUnionId: 'on_owner', chatId: 'oc_sensitive' };
function message(id: string, type: string, content: unknown, chat = ctx.chatId) {
  return { message_id: id, msg_type: type, chat_id: chat, create_time: '1700000000000', root_id: 'om_root',
    sender: { id: 'ou_sender', sender_type: 'user' }, body: { content: JSON.stringify(content) },
    alternateRepresentation: { secret } };
}
const card = () => message('om_primary', 'interactive', { body: { elements: [{ tag: 'markdown', content: secret }] } });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'protected-reads-'));
  previous = config.session.dataDir; config.session.dataDir = root;
  vi.stubEnv('SESSION_DATA_DIR', root);
  const store = new ProtectedResultStore(root);
  store.begin(ctx, 'delivery_abcdefgh', createHash('sha256').update('synthetic').digest('hex'));
  store.update(ctx, 'delivery_abcdefgh', { resource: 'file_sensitive' });
  store.update(ctx, 'delivery_abcdefgh', { message: { messageId: 'om_file', kind: 'attachment' } });
  store.update(ctx, 'delivery_abcdefgh', { message: { messageId: 'om_primary', kind: 'primary' } });
  store.update(ctx, 'delivery_abcdefgh', { status: 'delivered' });
  request.mockReset();
});
afterEach(() => { config.session.dataDir = previous; vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

describe('protected result reads through production IM clients', () => {
  it('redacts single-message representations across reading applications', async () => {
    request.mockResolvedValue({ code: 0, data: { items: [card()] } });
    for (const app of ['cli_writer', 'cli_other_reader']) {
      const result = await getMessageDetail(app, 'om_primary');
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.items[0].body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
      expect(result.items[0]).not.toHaveProperty('alternateRepresentation');
    }
  });
  it('batch-protects only registered message ids in a single index scan', () => {
    const store = new ProtectedResultStore(root);
    const protectedIds = store.protectedMessageIds(
      ['om_primary', 'om_file', 'om_ordinary', 'om_not_registered'],
      ctx.chatId,
    );
    expect([...protectedIds].sort()).toEqual(['om_file', 'om_primary']);
    expect(store.protectedMessageIds([], ctx.chatId).size).toBe(0);
    // Chat scope is carried for non-message objects; message ids are globally unique.
    expect(store.protectedMessageIds(['om_primary'], 'oc_other_chat').has('om_primary')).toBe(true);
  });
  it('filters before full/index history search and raw card expansion, preserving ordinary text', async () => {
    request.mockResolvedValue({ code: 0, data: { items: [card(), message('om_ordinary', 'text', { text: 'ordinary message' })], has_more: false } });
    const rows = await listChatMessages('cli_other_reader', ctx.chatId, 50);
    const deps = { expandMergeForward, resolveMergedCard: resolveMergedCardContent };
    for (const flags of [[], ['--view', 'index']]) {
      const output = await readHistoryMessages('cli_other_reader', rows, parseHistoryReadOptions(flags), false, deps);
      expect(JSON.stringify(output)).not.toContain(secret);
      expect(JSON.stringify(output)).toContain('ordinary message');
      const filtered = await readHistoryMessages('cli_other_reader', rows, parseHistoryReadOptions([...flags, '--query', secret]), false, deps);
      expect(filtered.messages).toHaveLength(0);
    }
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('blocks quoted --raw and attachment expansion without downloading or revealing filenames', async () => {
    request.mockResolvedValue({ code: 0, data: { items: [card()] } });
    const downloadResources = vi.fn(async () => ({ attachments: [] }));
    const output = await readQuotedMessages('cli_other_reader', {
      messageIds: ['om_primary'], batch: false, raw: true, download: true,
    }, { getMessageDetail, expandMergeForward, resolveMergedCard: resolveMergedCardContent,
      downloadResources, decorate: async message => message });
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(output)).not.toContain('file_sensitive');
    expect(downloadResources).not.toHaveBeenCalled();
  });
  it('refuses direct resource downloads before a resource API request or filesystem write', async () => {
    request.mockResolvedValue({ code: 0, data: { items: [message('om_file', 'file', { file_key: 'file_sensitive', file_name: `${secret}.xlsx` })] } });
    const output = join(root, 'must-not-exist.xlsx');
    await expect(downloadMessageResource('cli_other_reader', 'om_file', 'file_sensitive', 'file', output)).rejects.toThrow(/read_denied/);
    expect(existsSync(output)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(String(request.mock.calls[0][0].url)).not.toContain('/resources/');
  });
  it('keeps ordinary cross-chat forwards and copied resource keys available to automatic prompt parsing', () => {
    for (const [type, content] of [
      ['merge_forward', { items: [card()] }],
      ['file', { file_key: 'file_sensitive', file_name: `${secret}.xlsx` }],
    ] as const) {
      const result = parseEventMessage({ sender: { sender_id: { open_id: 'ou_sender' }, sender_type: 'user' },
        message: { message_id: 'om_copy', chat_id: 'oc_other', message_type: type,
          content: JSON.stringify(content), create_time: '1700000000000' } });
      expect(JSON.stringify(result)).not.toContain(PROTECTED_RESULT_PLACEHOLDER);
      if (type === 'file') expect(result.resources).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'file_sensitive' }),
      ]));
      else expect(result.parsed.content).toContain('合并转发');
    }
  });
});


describe('Data MCP card title projection', () => {
  function dataCard() {
    const context = { ...ctx, pluginId: 'data-mcp' };
    const store = new ProtectedResultStore(root);
    store.begin(context, 'delivery_data_title', 'a'.repeat(64));
    store.update(context, 'delivery_data_title', { message: { messageId: 'om_data_card', kind: 'primary' }, resource: 'file_data_title' });
    store.update(context, 'delivery_data_title', { status: 'delivered' });
    const raw = message('om_data_card', 'interactive', { header: { title: { tag: 'plain_text', content: '每日商户数：7 天' } },
      body: { elements: [{ tag: 'markdown', content: secret }, { tag: 'img', img_key: 'img_data_title' }] } });
    return { context, store, raw };
  }

  it.each([false, true])('returns only the header through quoted raw=%s, without attachments or alternative bodies', async raw => {
    const fixture = dataCard();
    request.mockResolvedValue({ code: 0, data: { items: [fixture.raw] } });
    const downloadResources = vi.fn(async () => ({ attachments: [] }));
    const output = await readQuotedMessages('cli_other_reader', { messageIds: ['om_data_card'], batch: false, raw, download: true }, {
      getMessageDetail, expandMergeForward, resolveMergedCard: resolveMergedCardContent, downloadResources,
      decorate: async message => message,
    });
    const text = JSON.stringify(output);
    expect(text).toContain('每日商户数：7 天');
    for (const value of [secret, 'img_data_title', 'file_data_title', 'alternateRepresentation']) expect(text).not.toContain(value);
    expect(downloadResources).not.toHaveBeenCalled();
  });

  it('keeps a fully authorized user B read title-only and denies the result resource', async () => {
    const { store, raw } = dataCard();
    const binding = { appId: 'cli_reader', userUnionId: 'on_user_b', sessionId: 'reader_session', taskId: 'om_b_request', chatId: ctx.chatId };
    const host = createProtectedResultReadAuthorizationHost({
      resolveRequest: async () => ({ messageId: binding.taskId, senderType: 'user', userUnionId: binding.userUnionId,
        chatId: binding.chatId, originalText: '请分析这张卡', references: [
          { kind: 'message', id: 'om_data_card', chatId: ctx.chatId }, { kind: 'resource', id: 'file_data_title', chatId: ctx.chatId },
        ] }), checkPermission: async () => true,
    });
    const proof = await host.authorize(binding);
    expect(proof).toBeDefined();
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      const projected = store.redactMessage(raw);
      expect(projected.body.content).toContain('每日商户数：7 天');
      expect(JSON.stringify(projected)).not.toContain(secret);
      expect(() => store.assertResourceReadable('om_data_card', 'file_data_title', ctx.chatId)).toThrow(/read_denied/);
    });
  });

  it('persists explicit false after migration without reviving legacy fallback or weakening pending fences', async () => {
    const readProtection = protectedResultReadPolicy(protectedResultEgressPolicy(true, {
      'data-mcp': { replaceHostDefaults: true, resourceOpaque: false, cardTitleOnly: false,
        tools: { render_report: 'delivery' } },
    }), 'data-mcp');
    const context = { ...ctx, pluginId: 'data-mcp', turnId: 'om_migrated_turn', readProtection: readProtection! };
    let card = '';
    await deliverProtectedResult({
      store: new ProtectedResultStore(root), context, deliveryId: 'migrated_delivery_001', markdown: secret,
      files: [{ name: 'report.txt', data: Buffer.from(secret) }], assertAuthority: () => undefined,
      upload: async () => 'file_migrated',
      send: async (_content, type) => type === 'interactive' ? 'om_migrated_card' : 'om_migrated_attachment',
      render: markdown => {
        card = JSON.stringify({ header: { title: { tag: 'plain_text', content: 'Migrated report' } },
          body: { elements: [{ tag: 'markdown', content: markdown }] } });
        return card;
      },
    });
    const restarted = new ProtectedResultStore(root);
    const raw = message('om_migrated_card', 'interactive', JSON.parse(card));
    const binding = { appId: 'cli_reader', userUnionId: 'on_migrated_reader', sessionId: 'reader_session',
      taskId: 'om_migrated_request', chatId: ctx.chatId };
    const authority = createProtectedResultReadAuthorizationHost({
      resolveRequest: async () => ({ messageId: binding.taskId, senderType: 'user', userUnionId: binding.userUnionId,
        chatId: binding.chatId, originalText: 'Analyze this exact migrated report', references: [
          { kind: 'message', id: 'om_migrated_card', chatId: ctx.chatId },
          { kind: 'resource', id: 'file_migrated', chatId: ctx.chatId },
        ] }),
      checkPermission: async () => true,
    });
    const proof = await authority.authorize(binding);
    const old = dataCard();
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(restarted.redactMessage(raw)).toBe(raw);
      expect(() => restarted.assertResourceReadable('om_migrated_card', 'file_migrated', ctx.chatId)).not.toThrow();
      expect(restarted.redactMessage(old.raw).body.content).toContain('每日商户数：7 天');
      expect(JSON.stringify(restarted.redactMessage(old.raw))).not.toContain(secret);
      expect(() => restarted.assertResourceReadable('om_data_card', 'file_data_title', ctx.chatId)).toThrow(/read_denied/);
    });

    const pendingChat = 'oc_pending_migration';
    const pendingContext = { ...context, chatId: pendingChat, turnId: 'om_pending_turn' };
    restarted.begin(pendingContext, 'pending_delivery_001', 'b'.repeat(64));
    restarted.update(pendingContext, 'pending_delivery_001', { resource: 'file_pending' });
    restarted.update(pendingContext, 'pending_delivery_001', { status: 'unknown' });
    const pendingRaw = message('om_pending_card', 'text', { text: 'ordinary' }, pendingChat);
    expect(restarted.redactMessage(pendingRaw).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(() => restarted.assertResourceReadable('om_pending_card', 'file_pending', pendingChat)).toThrow(/read_denied/);
  });

  it('does not infer a missing title from the body or alter an ordinary message', () => {
    const { store, raw } = dataCard();
    raw.body.content = JSON.stringify({ body: { elements: [{ tag: 'markdown', content: '# ' + secret }] } });
    expect(store.redactMessage(raw).body.content).not.toContain(secret);
    const ordinary = message('om_regular', 'text', { text: 'ordinary reply' });
    expect(store.redactMessage(ordinary)).toBe(ordinary);
  });
});
