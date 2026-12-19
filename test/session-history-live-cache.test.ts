import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonSessionHistoryCache, type DaemonHistoryCacheOptions } from '../src/dashboard/session-history-cache.js';
import { recordCardSnapshot, sessionHistoryCardCache, updateCardSnapshotElementContent } from '../src/dashboard/session-history-card-cache.js';
import {
  SessionHistoryLiveWriter,
  type SessionHistoryLiveWriterOptions,
} from '../src/dashboard/session-history-live-cache.js';
import { buildStructuredHistoryMessage, type SessionHistorySessionRecord, type StructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';
import { getSessionHistoryRevision, setSessionHistoryLiveObserver } from '../src/dashboard/session-history-live-bridge.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, PROTECTED_TITLE_PREFIX, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { redactProtectedLarkEvent } from '../src/im/lark/protected-event.js';

const directories: string[] = [];
afterEach(() => {
  sessionHistoryCardCache.clear();
  setSessionHistoryLiveObserver(undefined);
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function session(id: string, root = `om_root_${id}`, chatId = `oc_${id}`): SessionHistorySessionRecord {
  return { sessionId: id, larkAppId: 'cli_live', chatId, rootMessageId: root, scope: 'thread', ownerOpenId: 'ou_owner' };
}

function inbound(id: string, root: string, chatId: string, content: string, createTime = 1000) {
  return {
    kind: 'message' as const,
    source: 'inbound' as const,
    larkAppId: 'cli_live',
    message: {
      message: {
        message_id: id,
        root_id: root,
        chat_id: chatId,
        message_type: 'text',
        content: JSON.stringify({ text: content }),
        create_time: String(createTime),
      },
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_human' }, sender_name: 'Cached User' },
    },
  };
}

function outbound(
  target: SessionHistorySessionRecord,
  id: string,
  content: string,
  createTime = 2000,
  msgType = 'text',
) {
  return {
    kind: 'message' as const,
    source: 'outbound' as const,
    larkAppId: target.larkAppId!,
    sessionId: target.sessionId,
    chatId: target.chatId,
    rootMessageId: target.rootMessageId,
    message: {
      message_id: id,
      root_id: target.rootMessageId,
      chat_id: target.chatId,
      msg_type: msgType,
      body: { content: msgType === 'text' ? JSON.stringify({ text: content }) : content },
      create_time: String(createTime),
      sender: { id: 'ou_bot', sender_type: 'app', sender_name: 'History Bot' },
    },
  };
}

function harness(sessions: SessionHistorySessionRecord[], cacheOptions: Partial<DaemonHistoryCacheOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-live-history-'));
  directories.push(directory);
  const cache = new DaemonSessionHistoryCache({ writeDebounceMs: 60_000, ...cacheOptions, directory });
  const options: SessionHistoryLiveWriterOptions = { cache, listSessions: () => sessions };
  return { cache, writer: new SessionHistoryLiveWriter(options), directory };
}

async function messages(cache: DaemonSessionHistoryCache, current: SessionHistorySessionRecord) {
  return ((await cache.read(current, current.larkAppId!))?.messages ?? []) as StructuredHistoryMessage[];
}

describe('daemon live session-history write-through', () => {
  it('warms inbound and outbound messages before any Dashboard read and reuses exact card snapshots', async () => {
    const current = session('s-hot');
    const sessions = [current];
    const { cache, writer } = harness(sessions);
    expect(getSessionHistoryRevision(current.sessionId)).toBeUndefined();
    await writer.observe(inbound('om_human', current.rootMessageId!, current.chatId, 'hello'));
    const inboundRevision = getSessionHistoryRevision(current.sessionId);
    expect(inboundRevision).toBeGreaterThan(0);
    expect((await messages(cache, current)).map(message => message.content)).toEqual(['hello']);

    const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'full local card' }] } };
    recordCardSnapshot('om_card', JSON.stringify(card), { larkAppId: 'cli_live', chatId: current.chatId });
    await writer.observe(outbound(current, 'om_card', JSON.stringify(card), 2000, 'interactive'));
    expect(getSessionHistoryRevision(current.sessionId)).toBeGreaterThan(inboundRevision!);
    const hot = await messages(cache, current);
    expect(hot.map(message => message.messageId)).toEqual(['om_human', 'om_card']);
    expect(hot[1]?.card?.schema).toBe('2.0');
    expect(hot[1]?.senderName).toBe('History Bot');

    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: current.chatId, messageId: 'om_card',
      card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'updated local card' }] } },
    });
    expect((await messages(cache, current))[1]?.card?.elements[0]).toMatchObject({ content: 'updated local card' });

    const next = inbound('om_human_next', current.rootMessageId!, current.chatId, 'next question', 3000);
    delete next.message.sender.sender_name;
    await writer.observe(next);
    expect((await messages(cache, current)).at(-1)).toMatchObject({ content: 'next question', senderName: 'Cached User' });
  });

  it('drains a bounded pending seed only after its new session binding exists', async () => {
    const current = session('s-new');
    const sessions: SessionHistorySessionRecord[] = [];
    const { cache, writer } = harness(sessions);
    await writer.observe(inbound('om_root_s-new', current.rootMessageId!, current.chatId, 'first question', 1000));
    expect(await messages(cache, current)).toEqual([]);

    sessions.push(current);
    await writer.observe(outbound(current, 'om_answer', 'first answer', 2000));
    expect((await messages(cache, current)).map(message => [message.messageId, message.content])).toEqual([
      ['om_root_s-new', 'first question'],
      ['om_answer', 'first answer'],
    ]);
  });

  it('applies edits and recalls only to the exact app/chat/root binding', async () => {
    const a = session('s-a', 'om_root_a', 'oc_shared');
    const b = session('s-b', 'om_root_b', 'oc_shared');
    const { cache, writer } = harness([a, b]);
    await writer.observe(inbound('om_a', a.rootMessageId!, a.chatId, 'original a', 1000));
    await writer.observe(inbound('om_b', b.rootMessageId!, b.chatId, 'original b', 1001));

    await writer.observe(inbound('om_a', a.rootMessageId!, a.chatId, 'edited a', 1000));
    await writer.observe({
      kind: 'recall', larkAppId: 'cli_live', chatId: a.chatId, messageId: 'om_a', recallTime: '3000',
    });
    expect((await messages(cache, a))[0]).toMatchObject({ content: 'edited a', deleted: true, updateTime: 3000 });
    expect((await messages(cache, b))[0]).toMatchObject({ content: 'original b' });
    expect((await messages(cache, b))[0]?.deleted).toBeUndefined();
  });

  it.each(['recall-before-binding', 'recall-before-message'] as const)('keeps a pending seed recalled with %s', async order => {
    const current = session(`s-recall-${order}`);
    const sessions: SessionHistorySessionRecord[] = [];
    const { cache, writer } = harness(sessions);
    const event = inbound(current.rootMessageId!, current.rootMessageId!, current.chatId, 'recalled seed', 1000);
    const recall = {
      kind: 'recall' as const, larkAppId: 'cli_live', chatId: current.chatId,
      messageId: current.rootMessageId!, recallTime: '3000',
    };
    if (order === 'recall-before-message') await writer.observe(recall);
    await writer.observe(event);
    if (order === 'recall-before-binding') await writer.observe(recall);

    sessions.push(current);
    await writer.observe(outbound(current, 'om_answer', 'answer', 4000));
    const recovered = await messages(cache, current);
    expect(recovered[0]).toMatchObject({ messageId: current.rootMessageId, deleted: true, updateTime: 3000 });
    expect(recovered[0]?.parts).toEqual([{ type: 'system', text: '此消息已撤回' }]);
    expect(recovered[1]?.messageId).toBe('om_answer');
  });

  it('retains a pending top-level group message when a chat-scope session binds later', async () => {
    const current = { ...session('s-group-pending', 'om_existing_root', 'oc_group'), scope: 'chat' as const, chatType: 'group' as const };
    const sessions: SessionHistorySessionRecord[] = [];
    const { cache, writer } = harness(sessions);
    const event = inbound('om_group_seed', '', current.chatId, 'group question', 1000);
    delete event.message.root_id;
    await writer.observe(event);

    sessions.push(current);
    await writer.observe(outbound(current, 'om_group_answer', 'group answer', 2000));
    expect((await messages(cache, current)).map(message => [message.messageId, message.content])).toEqual([
      ['om_group_seed', 'group question'],
      ['om_group_answer', 'group answer'],
    ]);
  });

  it('does not let an older live edit overwrite a newer version', async () => {
    const current = session('s-out-of-order-edit');
    const { cache, writer } = harness([current]);
    const newer: any = inbound('om_edit', current.rootMessageId!, current.chatId, 'new edit', 1000);
    newer.message.message.updated = true;
    newer.message.message.update_time = '5000';
    const older: any = inbound('om_edit', current.rootMessageId!, current.chatId, 'old edit', 1000);
    older.message.message.updated = true;
    older.message.message.update_time = '3000';
    await writer.observe(newer);
    await writer.observe(older);
    expect((await messages(cache, current))[0]).toMatchObject({ content: 'new edit', updateTime: 5000 });
  });

  it('applies an outbound recall without chat metadata to a disk-only snapshot', async () => {
    const current = session('s-disk-recall');
    const { cache, writer, directory } = harness([current], { memoryMaxBytes: 1, writeDebounceMs: 0 });
    await writer.observe(inbound('om_gone', current.rootMessageId!, current.chatId, 'should be recalled'));
    await vi.waitFor(() => expect(readdirSync(directory).some(name => name.endsWith('.json'))).toBe(true));

    await writer.observe({ kind: 'recall', larkAppId: 'cli_live', messageId: 'om_gone', recallTime: '5000' });
    await vi.waitFor(async () => {
      expect((await messages(cache, current))[0]).toMatchObject({ deleted: true, updateTime: 5000 });
    });
  });

  it('redacts protected outbound content before it enters the cache and blocks card-frame restore', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-live-protect-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-protect',
      turnId: 'om_delivery_turn', ownerUnionId: 'on_owner', chatId: 'oc_shared',
    };
    protection.begin(ctx, 'receipt_one', 'a'.repeat(64));
    protection.update(ctx, 'receipt_one', { message: { messageId: 'om_secret', kind: 'primary' }, resource: 'file_private' });
    protection.update(ctx, 'receipt_one', { status: 'delivered' });

    const current = session('s-protect', 'om_root_protect', 'oc_shared');
    const { cache, writer } = harness([current]);
    // Production wiring injects the same boundary the remote read path uses.
    const secured = new SessionHistoryLiveWriter({
      cache,
      listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    const raw = {
      message_id: 'om_secret', chat_id: 'oc_shared', msg_type: 'interactive',
      body: { content: JSON.stringify({ text: 'SYNTHETIC_SECRET', file_key: 'file_private' }) },
    };
    expect(protection.redactMessage(raw).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    await secured.observe({ kind: 'message', source: 'outbound', larkAppId: 'cli_live', sessionId: 's-protect',
      chatId: 'oc_shared', message: raw });
    const cachedJson = JSON.stringify(await messages(cache, current));
    expect(cachedJson).not.toContain('SYNTHETIC_SECRET');
    expect(cachedJson).toContain(PROTECTED_RESULT_PLACEHOLDER);

    // A later CardKit frame must not upgrade the masked placeholder back to raw card.
    await secured.observe({ kind: 'card', larkAppId: 'cli_live', chatId: 'oc_shared', messageId: 'om_secret',
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'SYNTHETIC_SECRET card' }] } });
    const afterFrame = JSON.stringify(await messages(cache, current));
    expect(afterFrame).not.toContain('SYNTHETIC_SECRET');
  });

  it('collapses a disk-only raw card when a protected card frame misses hot memory', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-disk-card-'));
    directories.push(directory);
    // Tiny hot memory so the raw card is persisted to disk/unflushed but not hot.
    const cache = new DaemonSessionHistoryCache({
      directory, writeDebounceMs: 0, memoryMaxBytes: 1, diskMaxBytes: 64 * 1024 * 1024,
    });
    const current = session('s-disk-card');
    const secret = 'DISK_RAW_SECRET_5623';
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_disk_card', msgType: 'interactive', content: 'card', createTime: 100,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: secret }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: () => { throw new Error('protection index down'); },
    });
    // Protected card frame; hot patch misses because memory is capped.
    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: current.chatId, messageId: 'om_disk_card',
      card: { schema: '2.0', elements: [] },
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    // A fresh cache recovering from disk must not restore the raw secret.
    const recovered = new DaemonSessionHistoryCache({
      directory, writeDebounceMs: 0, memoryMaxBytes: 64 * 1024 * 1024,
    });
    const snap = await recovered.read(current, 'cli_live');
    const row = (snap?.messages as StructuredHistoryMessage[] | undefined)?.find(m => m.messageId === 'om_disk_card');
    expect(row).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row?.protectedRedacted).toBe(true);
  });

  it('lets an authoritative post-abort ordinary message clear a temporary chat-wide fence mask', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-fence-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-fence',
      turnId: 'om_fence_turn', ownerUnionId: 'on_owner', chatId: 'oc_fence',
    };
    protection.begin(ctx, 'receipt_fence', 'c'.repeat(64));
    // A pending delivery with a resource puts a chat-wide fence on oc_fence; the
    // ordinary row below is NOT itself a registered protected message.
    protection.update(ctx, 'receipt_fence', { resource: 'file_fence_resource' });

    const current = session('s-fence', 'om_root_fence', 'oc_fence');
    const { cache, writer } = harness([current]);
    const redact = (raw: any, chatId?: string) => protection.redactMessage(raw, chatId);
    const fencedWriter = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current], redactMessage: redact,
    });

    const ordinary = inbound('om_ordinary_fence', current.rootMessageId!, current.chatId, 'ORDINARY_PUBLIC_BODY', 1000);
    await fencedWriter.observe(ordinary);
    let row = (await messages(cache, current)).find(m => m.messageId === 'om_ordinary_fence')!;
    expect(row.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.protectionFence).toBe(true);
    expect(row.protectedRedacted).not.toBe(true);

    // The pending delivery aborts -> the chat-wide fence lifts.
    protection.update(ctx, 'receipt_fence', { status: 'aborted' });
    const rawAgain = redact({
      message_id: 'om_ordinary_fence', chat_id: 'oc_fence', msg_type: 'text',
      body: { content: JSON.stringify({ text: 'ORDINARY_PUBLIC_BODY' }) },
    }, 'oc_fence');
    expect(rawAgain).not.toHaveProperty('__protectionFence');

    await fencedWriter.observe(inbound('om_ordinary_fence', current.rootMessageId!, current.chatId, 'ORDINARY_PUBLIC_BODY', 1000));
    row = (await messages(cache, current)).find(m => m.messageId === 'om_ordinary_fence')!;
    expect(row.content).toContain('ORDINARY_PUBLIC_BODY');
    expect(row.content).not.toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.protectionFence).toBeUndefined();
    expect(row.protectedRedacted).not.toBe(true);
  });

  it('keeps a temporary fence CardKit frame non-durable on a hot row and restores the card after abort', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-fence-card-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-fence-card',
      turnId: 'om_fc_turn', ownerUnionId: 'on_owner', chatId: 'oc_fence_card',
    };
    protection.begin(ctx, 'receipt_fc', 'e'.repeat(64));
    protection.update(ctx, 'receipt_fc', { resource: 'file_fc_resource' });

    const current = session('s-fence-card', 'om_root_fc', 'oc_fence_card');
    const { cache, writer } = harness([current]);
    const fenceWriter = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    // Seed a hot ordinary card.
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_fc_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'ORDINARY_CARD' }] },
      }],
    });
    // CardKit frame arrives under the active chat-wide fence.
    await fenceWriter.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_fence_card', messageId: 'om_fc_card',
      card: { schema: '2.0', elements: [] },
    });
    let row = (await messages(cache, current)).find(m => m.messageId === 'om_fc_card')!;
    expect(row.protectionFence).toBe(true);
    expect(row.protectedRedacted).not.toBe(true);
    expect(row.card).toBeUndefined();

    // Abort the fence; an authoritative unmarked card page restores it.
    protection.update(ctx, 'receipt_fc', { status: 'aborted' });
    await cache.storeRemote(current, 'cli_live', {
      messages: [{
        messageId: 'om_fc_card', msgType: 'interactive', content: 'card', createTime: 1000, updateTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'ORDINARY_CARD' }] },
      }],
    }, { fenceActive: false });
    row = (await messages(cache, current)).find(m => m.messageId === 'om_fc_card')!;
    expect(row.protectionRedacted).not.toBe(true);
    expect(row.protectionFence).toBeUndefined();
    expect(JSON.stringify(row.card)).toContain('ORDINARY_CARD');
  });

  it('folds a cold disk-only fence card frame transiently and restores it after abort', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-fence-card-cold-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-fence-card-cold',
      turnId: 'om_fcc_turn', ownerUnionId: 'on_owner', chatId: 'oc_fence_card_cold',
    };
    protection.begin(ctx, 'receipt_fcc', 'f'.repeat(64));
    protection.update(ctx, 'receipt_fcc', { resource: 'file_fcc_resource' });

    const current = session('s-fence-card-cold', 'om_root_fcc', 'oc_fence_card_cold');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-fcc-cache-'));
    directories.push(directory);
    const cache = new DaemonSessionHistoryCache({
      directory, writeDebounceMs: 0, memoryMaxBytes: 1, diskMaxBytes: 64 * 1024 * 1024,
    });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_fcc_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'COLD_ORDINARY_CARD' }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    const fenceWriter = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await fenceWriter.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_fence_card_cold', messageId: 'om_fcc_card',
      card: { schema: '2.0', elements: [] },
    });
    const folded = (await messages(cache, current)).find(m => m.messageId === 'om_fcc_card')!;
    expect(folded.protectionFence).toBe(true);
    expect(folded.protectedRedacted).not.toBe(true);

    protection.update(ctx, 'receipt_fcc', { status: 'aborted' });
    await cache.storeRemote(current, 'cli_live', {
      messages: [{
        messageId: 'om_fcc_card', msgType: 'interactive', content: 'card', createTime: 1000, updateTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'COLD_ORDINARY_CARD' }] },
      }],
    }, { fenceActive: false });
    const restored = (await messages(cache, current)).find(m => m.messageId === 'om_fcc_card')!;
    expect(restored.protectionRedacted).not.toBe(true);
    expect(restored.protectionFence).toBeUndefined();
    expect(JSON.stringify(restored.card)).toContain('COLD_ORDINARY_CARD');
  });

  it('flushes a hot durable card protection to disk before observe resolves (no-sleep restart)', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-hot-flush-d-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-hot-d',
      turnId: 'om_hd_turn', ownerUnionId: 'on_owner', chatId: 'oc_hot_d',
    };
    protection.begin(ctx, 'receipt_hd', 'a'.repeat(64));
    protection.update(ctx, 'receipt_hd', { message: { messageId: 'om_hot_card', kind: 'primary' } });
    protection.update(ctx, 'receipt_hd', { status: 'delivered' });

    const current = session('s-hot-d', 'om_root_hd', 'oc_hot_d');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-hot-d-cache-'));
    directories.push(directory);
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_hot_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'HOT_DISK_SECRET' }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_hot_d', messageId: 'om_hot_card',
      card: { schema: '2.0', elements: [] },
    });
    // No sleep: a brand-new cache must read the protected projection from disk.
    const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const snap = await restarted.read(current, 'cli_live');
    const row = (snap?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_hot_card')!;
    expect(JSON.stringify(row)).not.toContain('HOT_DISK_SECRET');
    expect(row.protectedRedacted).toBe(true);
    expect(row.card).toBeUndefined();
  });

  it('flushes a hot transient fence card protection to disk before observe resolves', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-hot-flush-f-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-hot-f',
      turnId: 'om_hf_turn', ownerUnionId: 'on_owner', chatId: 'oc_hot_f',
    };
    protection.begin(ctx, 'receipt_hf', 'b'.repeat(64));
    protection.update(ctx, 'receipt_hf', { resource: 'file_hf_resource' });

    const current = session('s-hot-f', 'om_root_hf', 'oc_hot_f');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-hot-f-cache-'));
    directories.push(directory);
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_hot_f_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'HOT_FENCE_DISK_SECRET' }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_hot_f', messageId: 'om_hot_f_card',
      card: { schema: '2.0', elements: [] },
    });
    const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const snap = await restarted.read(current, 'cli_live');
    const row = (snap?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_hot_f_card')!;
    expect(JSON.stringify(row)).not.toContain('HOT_FENCE_DISK_SECRET');
    expect(row.protectionFence).toBe(true);
    expect(row.protectedRedacted).not.toBe(true);
  });

  it('quarantines the stale raw disk entry when the hot protection flush fails', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-flush-fail-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-flush-fail',
      turnId: 'om_ff_turn', ownerUnionId: 'on_owner', chatId: 'oc_flush_fail',
    };
    protection.begin(ctx, 'receipt_ff', 'c'.repeat(64));
    protection.update(ctx, 'receipt_ff', { message: { messageId: 'om_ff_card', kind: 'primary' } });
    protection.update(ctx, 'receipt_ff', { status: 'delivered' });

    const current = session('s-flush-fail', 'om_root_ff', 'oc_flush_fail');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-flush-fail-cache-'));
    directories.push(directory);
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_ff_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'HOT_FLUSH_FAILURE_SECRET' }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    // Force every protected atomic persist to fail after the raw seed is on disk.
    const persistSpy = vi.spyOn(cache as any, 'persist').mockRejectedValue(new Error('disk unavailable'));
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    // observe must resolve (fail-closed quarantine happens inside).
    await expect(writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_flush_fail', messageId: 'om_ff_card',
      card: { schema: '2.0', elements: [] },
    })).resolves.toBeUndefined();

    // A second cache / restart must not recover the stale raw card.
    const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const snap = await restarted.read(current, 'cli_live');
    expect(JSON.stringify(snap ?? {})).not.toContain('HOT_FLUSH_FAILURE_SECRET');
    persistSpy.mockRestore();
  });

  it('still blocks a second cache when both persist and unlink fail (durable quarantine marker)', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-quarantine-double-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-q-double',
      turnId: 'om_qd_turn', ownerUnionId: 'on_owner', chatId: 'oc_q_double',
    };
    protection.begin(ctx, 'receipt_qd', 'd'.repeat(64));
    protection.update(ctx, 'receipt_qd', { message: { messageId: 'om_qd_card', kind: 'primary' } });
    protection.update(ctx, 'receipt_qd', { status: 'delivered' });

    const current = session('s-q-double', 'om_root_qd', 'oc_q_double');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-qd-cache-'));
    directories.push(directory);
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_qd_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'QUARANTINE_UNLINK_SECRET' }] },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 30));

    // Both the atomic write and the stale-file unlink fail; the sidecar marker
    // must still establish cross-instance / restart fail-closed isolation.
    const persistSpy = vi.spyOn(cache as any, 'persist').mockRejectedValue(new Error('persist down'));
    const removeSpy = vi.spyOn(cache as any, 'removeDisk').mockRejectedValue(new Error('unlink down'));
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await expect(writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_q_double', messageId: 'om_qd_card',
      card: { schema: '2.0', elements: [] },
    })).resolves.toBeUndefined();

    expect(readdirSync(directory).some(name => name.endsWith('.quarantined'))).toBe(true);
    const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const snap = await restarted.read(current, 'cli_live');
    expect(JSON.stringify(snap ?? {})).not.toContain('QUARANTINE_UNLINK_SECRET');
    persistSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('preserves a redactor-approved card title through the cache instead of the generic mask', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-live-title-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-title',
      turnId: 'om_title_turn', ownerUnionId: 'on_owner', chatId: 'oc_shared',
      readProtection: { resourceOpaque: false, cardTitleOnly: true },
    };
    protection.begin(ctx, 'receipt_title', 'b'.repeat(64));
    protection.update(ctx, 'receipt_title', { message: { messageId: 'om_title_only', kind: 'primary' } });
    protection.update(ctx, 'receipt_title', { status: 'delivered' });

    const current = session('s-title', 'om_root_title', 'oc_shared');
    const { cache } = harness([current]);
    const secured = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    const raw = {
      message_id: 'om_title_only', chat_id: 'oc_shared', msg_type: 'interactive',
      body: { content: JSON.stringify({
        header: { title: { tag: 'plain_text', content: 'Permitted Daily Title' } },
        elements: [{ tag: 'markdown', content: 'TITLE_ONLY_INNER_SECRET' }],
      }) },
    };
    const redacted = protection.redactMessage(raw);
    expect(redacted.body.content).toContain(PROTECTED_TITLE_PREFIX);
    expect(redacted.body.content).toContain('Permitted Daily Title');
    await secured.observe({ kind: 'message', source: 'outbound', larkAppId: 'cli_live', sessionId: 's-title',
      chatId: 'oc_shared', message: raw });
    const row = (await messages(cache, current)).find(m => m.messageId === 'om_title_only')!;
    expect(row.content).toContain('Permitted Daily Title');
    expect(row.content.startsWith(PROTECTED_TITLE_PREFIX)).toBe(true);
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('TITLE_ONLY_INNER_SECRET');
    expect(row.card).toBeUndefined();
  });

  it('keeps the approved title when an inbound event is redacted then the writer redacts again', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-double-title-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-double-title',
      turnId: 'om_double_turn', ownerUnionId: 'on_owner', chatId: 'oc_double',
      readProtection: { resourceOpaque: false, cardTitleOnly: true },
    };
    protection.begin(ctx, 'receipt_double', 'd'.repeat(64));
    protection.update(ctx, 'receipt_double', { message: { messageId: 'om_double_title', kind: 'primary' } });
    protection.update(ctx, 'receipt_double', { status: 'delivered' });

    const current = session('s-double-title', 'om_root_double', 'oc_double');
    const { cache } = harness([current]);
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    const rawEvent = {
      message_id: 'om_double_title', chat_id: 'oc_double', message_type: 'interactive',
      create_time: '1700000000000', sender: { id: 'ou_bot', sender_type: 'app' },
      content: JSON.stringify({
        header: { title: { tag: 'plain_text', content: 'Permitted Daily Title' } },
        elements: [{ tag: 'markdown', content: 'DOUBLE_TITLE_INNER_SECRET' }],
      }),
    };
    // First boundary: inbound event redaction (the real event-dispatcher path).
    const safeEvent = redactProtectedLarkEvent({ message: rawEvent }, protectRoot);
    expect(safeEvent.message!.content).toContain('Permitted Daily Title');

    // Second boundary: live writer re-redacts the already-text projection.
    await writer.observe({
      kind: 'message', source: 'inbound', larkAppId: 'cli_live', sessionId: current.sessionId,
      chatId: 'oc_double', message: safeEvent.message,
    });
    const row = (await messages(cache, current)).find(m => m.messageId === 'om_double_title')!;
    expect(row.content).toContain('Permitted Daily Title');
    expect(row.content).not.toContain('无可用标题');
    expect(row.content.startsWith(PROTECTED_TITLE_PREFIX)).toBe(true);
    expect(JSON.stringify(row)).not.toContain('DOUBLE_TITLE_INNER_SECRET');
  });

  it('re-redaction replaces a pre-existing secret card instead of merging it back', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-live-protect2-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'test-plugin', sessionId: 's-protect-merge',
      turnId: 'om_delivery_turn', ownerUnionId: 'on_owner', chatId: 'oc_shared',
    };
    const current = session('s-protect-merge', 'om_root_protect2', 'oc_shared');
    const { cache } = harness([current]);
    // First observation: a readable full card lands in the cache.
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_secret_card', msgType: 'interactive', content: 'card', createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'TOP_SECRET_CARD' }] } as any,
      }],
    });
    // Protection is established afterwards, then the same message is re-observed.
    protection.begin(ctx, 'receipt_two', 'b'.repeat(64));
    protection.update(ctx, 'receipt_two', { message: { messageId: 'om_secret_card', kind: 'primary' } });
    protection.update(ctx, 'receipt_two', { status: 'delivered' });
    const secured = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await secured.observe({
      kind: 'message', source: 'outbound', larkAppId: 'cli_live', sessionId: current.sessionId,
      chatId: current.chatId, message: {
        message_id: 'om_secret_card', chat_id: 'oc_shared', msg_type: 'interactive',
        body: { content: JSON.stringify({ text: 'TOP_SECRET_CARD' }) },
      },
    });
    const serialized = JSON.stringify(await messages(cache, current));
    expect(serialized).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(serialized).not.toContain('TOP_SECRET_CARD');
    const stored = (await messages(cache, current)).find(m => m.messageId === 'om_secret_card');
    expect(stored?.card).toBeUndefined();
  });

  it('fails closed when the card-frame redactor throws: collapses body/parts, not just the card', async () => {
    const current = session('s-redact-throw');
    const { cache } = harness([current]);
    const secret = 'THROW_REDACTOR_SECRET_5623';
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_throw_card', msgType: 'interactive', content: secret, createTime: 1000,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: secret }] } as any,
        parts: [
          { type: 'text', text: secret },
          { type: 'paragraph', children: [{ type: 'image', imageKey: 'throw_img_key' }] },
          { type: 'quote', parentId: 'om_throw_quote' },
        ],
        parentId: 'om_throw_parent',
      }],
    });
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: () => { throw new Error('protection index unavailable'); },
    });
    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: current.chatId,
      messageId: 'om_throw_card', card: { schema: '2.0', elements: [] },
    });
    const row = (await messages(cache, current)).find(m => m.messageId === 'om_throw_card')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.card).toBeUndefined();
    expect(row.parentId).toBeUndefined();
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('throw_img_key');
    expect(serialized).not.toContain('om_throw_quote');
    expect(row.parts).toEqual([{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }]);
  });

  it('collapses an existing raw row when the message redactor throws (fail closed)', async () => {
    const current = session('s-msg-redact-throw');
    const { cache } = harness([current]);
    const secret = 'MESSAGE_REDACT_THROW_SECRET_5623';
    // A raw secret row is already cached (e.g. observed before protection index failed).
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_msg_throw', msgType: 'text', content: secret, createTime: 1000,
        parts: [{ type: 'text', text: secret }],
      }],
    });
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: () => { throw new Error('protection index unavailable'); },
    });
    await writer.observe({
      kind: 'message', source: 'outbound', larkAppId: 'cli_live', sessionId: current.sessionId,
      chatId: current.chatId,
      message: {
        message_id: 'om_msg_throw', chat_id: current.chatId, msg_type: 'text',
        body: { content: JSON.stringify({ text: secret }) },
      },
    });
    const row = (await messages(cache, current)).find(m => m.messageId === 'om_msg_throw')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('bumps revision for cold recall and cold card observations even when nothing is patched', async () => {
    const current = session('s-cold-rev');
    const { cache, writer } = harness([current]);
    expect(getSessionHistoryRevision(current.sessionId)).toBeUndefined();
    await writer.observe({ kind: 'recall', larkAppId: 'cli_live', chatId: current.chatId, messageId: 'om_cold' });
    const recallRevision = getSessionHistoryRevision(current.sessionId);
    expect(recallRevision).toBeGreaterThan(0);
    await writer.observe({ kind: 'card', larkAppId: 'cli_live', chatId: current.chatId,
      messageId: 'om_cold_card', card: { schema: '2.0', elements: [] } });
    expect(getSessionHistoryRevision(current.sessionId)).toBeGreaterThan(recallRevision!);
  });

  it('matches a thread root edit whose readback carries only the root message id', async () => {
    const current = session('s-root-edit', 'om_root_edit');
    const { cache, writer } = harness([current]);
    await writer.observe(inbound('om_root_edit', current.rootMessageId!, current.chatId, 'original', 1000));
    // im.message.updated readback can omit root_id on the root item itself.
    await writer.observe({
      kind: 'message', source: 'inbound', larkAppId: 'cli_live',
      message: {
        message_id: 'om_root_edit', chat_id: current.chatId, msg_type: 'text',
        body: { content: JSON.stringify({ text: 'edited' }) }, create_time: '2000',
        updated: true, update_time: '2000',
      },
    });
    expect((await messages(cache, current))[0]?.content).toContain('edited');
  });

  it('keeps a rootless group seed for a thread session bound after the chat session claimed it', async () => {
    const chat = { ...session('s-chat', 'om_chat_root', 'oc_shared'), scope: 'chat' as const, chatType: 'group' as const };
    const thread = { ...session('s-thread', 'om_new_root', 'oc_shared') };
    const sessions: SessionHistorySessionRecord[] = [chat];
    const { cache, writer } = harness(sessions);
    // Top-level inbound seed with no root/thread metadata matches the chat scope.
    await writer.observe(inbound('om_new_root', '', 'oc_shared', 'question seed', 1000));
    // The new topic's thread session appears later; its answer arrives first in the warm cache.
    sessions.push(thread);
    await writer.observe(outbound(thread, 'om_thread_answer', 'answer', 2000));
    const threadMessages = await messages(cache, thread);
    expect(threadMessages.map(message => message.messageId)).toEqual(['om_new_root', 'om_thread_answer']);
    // The chat view still has the seed exactly once.
    const chatMessages = await messages(cache, chat);
    expect(chatMessages.filter(message => message.messageId === 'om_new_root')).toHaveLength(1);
  });

  it('registers deferred card hydration when a stale snapshot yields a simplified card', async () => {
    const current = session('s-stale-snapshot-card');
    const { cache, writer } = harness([current]);
    recordCardSnapshot('om_stale_card', JSON.stringify({
      schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'full snapshot' }] },
    }), { larkAppId: 'cli_live', chatId: current.chatId });
    const entry = sessionHistoryCardCache.getEntry('om_stale_card')!;
    // External edit with a newer update_time makes the snapshot stale; the
    // Format A readback normalizes to a simplified projection.
    const newerUpdate = String(entry.updatedAt + 60_000 + 10_000);
    await writer.observe({
      kind: 'message', source: 'inbound', larkAppId: 'cli_live',
      message: {
        message_id: 'om_stale_card', chat_id: current.chatId, root_id: current.rootMessageId,
        msg_type: 'interactive', create_time: '1000', update_time: newerUpdate,
        body: { content: JSON.stringify({ title: 'Updated', elements: [[{ tag: 'text', text: 'Approved' }]] }) },
      },
    });
    const cached = await cache.read(current, 'cli_live');
    expect((cached as { deferredCardIds?: string[] }).deferredCardIds).toContain('om_stale_card');
  });

  it('snapshots the binding so a session migrating chats during await cannot cross-write', async () => {
    const current = { ...session('s-migrate', 'om_root_A', 'oc_A') };
    const { cache, writer } = harness([current]);
    const observation = {
      kind: 'message' as const, source: 'outbound' as const, larkAppId: 'cli_live',
      sessionId: 's-migrate', chatId: 'oc_A', rootMessageId: 'om_root_A',
      message: {
        message_id: 'om_from_A', chat_id: 'oc_A', root_id: 'om_root_A', msg_type: 'text',
        body: { content: JSON.stringify({ text: 'A' }) }, create_time: '1000',
      },
    };
    const pending = writer.observe(observation);
    // The mutable session binding migrates while observe is parked at its first await.
    current.chatId = 'oc_B';
    current.rootMessageId = 'om_root_B';
    await pending;
    const migratedBinding = { ...current };
    const migratedMessages = await messages(cache, migratedBinding);
    expect(migratedMessages.map(message => message.messageId)).not.toContain('om_from_A');
    const originalBinding = { ...session('s-migrate', 'om_root_A', 'oc_A') };
    const originalMessages = await messages(cache, originalBinding);
    expect(originalMessages.map(message => message.messageId)).toContain('om_from_A');
  });

  it('fans a shared pending seed out to every matching view instead of first-consumer-wins', async () => {
    const thread = session('s-fan-thread', 'om_seed', 'oc_g');
    const p2p = { ...session('s-fan-p2p', 'om_seed', 'oc_g'), scope: 'chat' as const, chatType: 'p2p' as const };
    const sessions: SessionHistorySessionRecord[] = [];
    const { cache, writer } = harness(sessions);
    await writer.observe({
      kind: 'message', source: 'inbound', larkAppId: 'cli_live',
      message: { message_id: 'om_seed', chat_id: 'oc_g', msg_type: 'text', body: { content: JSON.stringify({ text: 'q' }) }, create_time: '1000' },
    });
    sessions.push(thread, p2p);
    await writer.observe({
      kind: 'message', source: 'outbound', larkAppId: 'cli_live', chatId: 'oc_g', rootMessageId: 'om_seed',
      message: { message_id: 'om_answer', chat_id: 'oc_g', root_id: 'om_seed', msg_type: 'text', body: { content: JSON.stringify({ text: 'a' }) }, create_time: '2000' },
    });
    expect((await messages(cache, thread)).map(m => m.messageId)).toEqual(['om_seed', 'om_answer']);
    expect((await messages(cache, p2p)).map(m => m.messageId)).toContain('om_seed');
  });

  it('flushes pending for a legacy active session lacking larkAppId', async () => {
    const legacy = { ...session('s-legacy', 'om_root_legacy'), larkAppId: undefined };
    const sessions: SessionHistorySessionRecord[] = [];
    const { cache, writer } = harness(sessions);
    await writer.observe({
      kind: 'message', source: 'inbound', larkAppId: 'cli_live',
      message: { message_id: 'om_legacy_q', chat_id: legacy.chatId, root_id: legacy.rootMessageId, msg_type: 'text', body: { content: JSON.stringify({ text: 'q' }) }, create_time: '1000' },
    });
    sessions.push(legacy);
    await writer.observe({
      kind: 'message', source: 'outbound', larkAppId: 'cli_live', sessionId: 's-legacy', chatId: legacy.chatId,
      message: { message_id: 'om_legacy_a', chat_id: legacy.chatId, root_id: legacy.rootMessageId, msg_type: 'text', body: { content: JSON.stringify({ text: 'a' }) }, create_time: '2000' },
    });
    // The legacy record itself has no larkAppId; reads must use the observation app.
    const cached = await cache.read(legacy, 'cli_live');
    const ids = ((cached?.messages as StructuredHistoryMessage[] | undefined) ?? []).map(m => m.messageId);
    expect(ids).toContain('om_legacy_q');
    expect(ids).toContain('om_legacy_a');
  });

  it('propagates a failed CardKit mutation invalidation to clear the daemon card and defer hydration', async () => {
    const current = session('s-card-invalidate');
    const { cache, writer } = harness([current]);
    setSessionHistoryLiveObserver(observation => { void writer.observe(observation).catch(() => undefined); });
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_card_inv', msgType: 'interactive', content: 'card', createTime: 1,
        card: { schema: '2.0', elements: [{ tag: 'div', element_id: 'el-1', text: { content: 'old' } }] } as any,
      }],
    });
    recordCardSnapshot('om_card_inv', JSON.stringify({
      schema: '2.0', body: { elements: [{ tag: 'div', element_id: 'el-1', text: { content: 'old' } }] },
    }), { larkAppId: 'cli_live', chatId: current.chatId });
    const accepted = updateCardSnapshotElementContent('card-id', 'missing-element', 'new', 'om_card_inv');
    expect(accepted).toBe(false);
    expect(sessionHistoryCardCache.getEntry('om_card_inv')).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 20));
    const cached = await cache.read(current, 'cli_live');
    const cardMessage = (cached?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_card_inv');
    expect(cardMessage?.card).toBeUndefined();
    expect((cached as { deferredCardIds?: string[] }).deferredCardIds).toContain('om_card_inv');
  });

  it('R6-SEC1A re-redaction replaces old content and resource parts, not just card', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-r6-protect-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'p', sessionId: 's', turnId: 'om_t',
      ownerUnionId: 'on_o', chatId: 'oc_shared',
    };
    protection.begin(ctx, 'r', 'c'.repeat(64));
    protection.update(ctx, 'r', { message: { messageId: 'om_sec_parts', kind: 'primary' } });
    protection.update(ctx, 'r', { status: 'delivered' });
    const current = session('s-sec-parts', 'om_root_sec', 'oc_shared');
    const { cache } = harness([current]);
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_sec_parts', msgType: 'post', content: 'OLD_SECRET_TEXT', createTime: 1,
        updated: true, updateTime: 9000,
        parts: [
          { type: 'paragraph', children: [{ type: 'text', text: 'OLD_SECRET_TEXT' }] },
          { type: 'image', imageKey: 'img_secret' },
          { type: 'file', fileKey: 'file_secret' },
        ] as any,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'CARD_SECRET' }] } as any,
      }],
    });
    const redacted = buildStructuredHistoryMessage(
      protection.redactMessage({
        message_id: 'om_sec_parts', chat_id: 'oc_shared', msg_type: 'text',
        body: { content: JSON.stringify({ text: 'OLD_SECRET_TEXT' }) },
      }, 'oc_shared'),
    );
    (redacted as StructuredHistoryMessage & { protectedRedacted?: boolean }).protectedRedacted = true;
    await cache.mergeMessages(current, 'cli_live', { messages: [redacted] });
    const serialized = JSON.stringify(await messages(cache, current));
    expect(serialized).not.toContain('OLD_SECRET_TEXT');
    expect(serialized).not.toContain('img_secret');
    expect(serialized).not.toContain('file_secret');
    expect(serialized).not.toContain('CARD_SECRET');
  });

  it('R6-SEC1B a protected card frame replaces the cached raw card', async () => {
    const protectRoot = mkdtempSync(join(tmpdir(), 'botmux-r6-card-'));
    directories.push(protectRoot);
    const protection = new ProtectedResultStore(protectRoot);
    const ctx: ProtectedResultContext = {
      appId: 'cli_live', pluginId: 'p', sessionId: 's', turnId: 'om_t',
      ownerUnionId: 'on_o', chatId: 'oc_shared',
    };
    protection.begin(ctx, 'r', 'd'.repeat(64));
    protection.update(ctx, 'r', { message: { messageId: 'om_card_secret', kind: 'primary' } });
    protection.update(ctx, 'r', { status: 'delivered' });
    const current = session('s-card-secret', 'om_root_card', 'oc_shared');
    const { cache } = harness([current]);
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{
        messageId: 'om_card_secret', msgType: 'interactive', content: 'card secret', createTime: 1,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'CARD_SECRET' }] } as any,
      }],
    });
    const writer = new SessionHistoryLiveWriter({
      cache, listSessions: () => [current],
      redactMessage: (raw, chatId) => protection.redactMessage(raw, chatId),
    });
    await writer.observe({
      kind: 'card', larkAppId: 'cli_live', chatId: 'oc_shared', messageId: 'om_card_secret',
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'CARD_SECRET' }] },
    });
    const serialized = JSON.stringify(await messages(cache, current));
    expect(serialized).not.toContain('CARD_SECRET');
    expect(serialized).toContain(PROTECTED_RESULT_PLACEHOLDER);
  });

  it('R6-SEC2 metadata-less invalidate fallback rejects a migrated cross-chat binding', async () => {
    const current = session('s-cross', 'om_root_A', 'oc_A');
    const { cache } = harness([current]);
    await cache.mergeMessages(current, 'cli_live', {
      messages: [{ messageId: 'om_A_private', msgType: 'text', content: 'chat A private', createTime: 1 }],
    });
    // Same sessionId, no app, but caller now claims chat B/root B.
    const migrated = { ...session('s-cross', 'om_root_B', 'oc_B'), larkAppId: undefined };
    const accepted = await cache.invalidateCard(migrated, '', 'om_A_private');
    expect(accepted).toBe(false);
    const a = await messages(cache, current);
    expect(a.map(m => m.messageId)).toContain('om_A_private');
  });

  it('R6-P2-3 chat-scope does not adopt an explicit foreign thread root reply', async () => {    const chatA = { ...session('s-chat-rooted', 'om_root_A', 'oc_g'), scope: 'chat' as const, chatType: 'group' as const };
    const { cache, writer } = harness([chatA]);
    await writer.observe({
      kind: 'message', source: 'outbound', larkAppId: 'cli_live', chatId: 'oc_g', rootMessageId: 'om_root_B',
      message: {
        message_id: 'om_reply_B', chat_id: 'oc_g', msg_type: 'text',
        body: { content: JSON.stringify({ text: 'b' }) }, create_time: '2000',
      },
    });
    const ids = (await messages(cache, chatA)).map(m => m.messageId);
    expect(ids).not.toContain('om_reply_B');
  });

  it('keeps a cold recall authoritative when a stale remote page resolves afterwards', async () => {
    const current = session('s-cold-recall', 'om_root', 'oc_chat');
    const { cache, writer } = harness([current]);
    // Recall arrives while the message is absent from the cache (cold).
    await writer.observe({
      kind: 'recall', larkAppId: 'cli_live', chatId: 'oc_chat', messageId: 'om_gone', recallTime: '5000',
    });
    // An in-flight stale remote page then writes the recalled content.
    await cache.storeRemote(current, 'cli_live', {
      messages: [{
        messageId: 'om_gone', msgType: 'text', content: 'recalled secret', createTime: 1000,
        parts: [{ type: 'text', text: 'recalled secret' }],
      }] as any,
    });
    const stored = (await messages(cache, current)).find(m => m.messageId === 'om_gone');
    expect(stored?.deleted).toBe(true);
    expect(JSON.stringify(stored)).not.toContain('recalled secret');
  });
});
