import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { createProtectedResultReadAuthorizationHost, runWithProtectedResultReadAuthorization, type ProtectedResultObject } from '../src/services/protected-result-read-authorization.js';
import { redactProtectedLarkEvent } from '../src/im/lark/protected-event.js';

const roots: string[] = [];
const context: ProtectedResultContext = { appId: 'cli_writer', pluginId: 'test-plugin', sessionId: 'session_one',
  turnId: 'om_delivery_turn', ownerUnionId: 'on_writer', chatId: 'oc_source' };
const binding = { appId: 'cli_reader', userUnionId: 'on_reader', sessionId: 'session_read', taskId: 'om_request', chatId: 'oc_request' };
const message = { kind: 'message' as const, id: 'om_original', chatId: 'oc_source' };
const resource = { kind: 'resource' as const, id: 'file_private', chatId: 'oc_source' };
const document = { kind: 'document' as const, id: 'doc_private' };
const raw = (id = message.id, chatId = context.chatId, type = 'interactive') => ({ message_id: id, chat_id: chatId,
  msg_type: type, body: { content: JSON.stringify({ text: 'SYNTHETIC_SECRET', file_key: resource.id }) },
  card_json: { private: 'SYNTHETIC_SECRET' } });

function fixture(delivered = true) {
  const root = mkdtempSync(join(tmpdir(), 'protected-original-')); roots.push(root);
  const store = new ProtectedResultStore(root);
  store.begin(context, 'receipt_one', 'a'.repeat(64));
  store.update(context, 'receipt_one', { message: { messageId: message.id, kind: 'primary' }, resource: resource.id });
  store.registerObject(context, 'receipt_one', document);
  if (delivered) store.update(context, 'receipt_one', { status: 'delivered' });
  return { root, store };
}
async function proofFor(objects: ProtectedResultObject[] = [message, resource, document]) {
  const host = createProtectedResultReadAuthorizationHost({
    resolveRequest: async () => ({ messageId: binding.taskId, senderType: 'user', userUnionId: binding.userUnionId,
      chatId: binding.chatId, originalText: '请分析我引用的这些对象', references: objects }),
    checkPermission: async () => true,
  });
  return { host, proof: await host.authorize(binding) };
}

afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('original-only protected-result store boundary', () => {
  it('protects originals and registered documents while permitting completed cross-chat copies and opaque forwards', () => {
    const { store } = fixture();
    expect(store.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    const copy = raw('om_copy', 'oc_other', 'file'); const forward = raw('om_forward', 'oc_other', 'merge_forward');
    expect(store.redactMessage(copy)).toBe(copy);
    expect(store.redactMessage(forward)).toBe(forward);
    expect(store.redactMessage(raw('om_same_chat_copy')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(() => store.assertResourceReadable('om_copy', resource.id, 'oc_other')).not.toThrow();
    expect(() => store.assertResourceReadable(message.id, resource.id, 'oc_other')).toThrow(/read_denied/);
    expect(store.isObjectProtected(document)).toBe(true);
    expect(() => store.checkObjectReadable(document)).toThrow(/read_denied/);
  });

  it('authorizes exact original objects without deleting provenance or granting unrelated reads', async () => {
    const { store, root } = fixture(); const { proof } = await proofFor();
    const before = readdirSync(join(root, 'protected-results-v1')).filter(name => name.endsWith('.json'))
      .map(name => readFileSync(join(root, 'protected-results-v1', name), 'utf8'));
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      const original = raw(); expect(store.redactMessage(original)).toBe(original);
      expect(() => store.assertResourceReadable(message.id, resource.id, context.chatId)).not.toThrow();
      expect(() => store.checkObjectReadable(document)).not.toThrow();
      expect(store.isProtected(message.id)).toBe(true);
    });
    expect(store.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    const restarted = new ProtectedResultStore(root);
    expect(restarted.isObjectProtected(document)).toBe(true);
    expect(() => restarted.checkObjectReadable(document)).toThrow();
    const after = readdirSync(join(root, 'protected-results-v1')).filter(name => name.endsWith('.json'))
      .map(name => readFileSync(join(root, 'protected-results-v1', name), 'utf8'));
    expect(after).toEqual(before);
    expect(after.join('')).not.toContain('SYNTHETIC_SECRET');
  });

  it('requires separate resource permission even when the containing message is authorized', async () => {
    const { store } = fixture(); const { proof } = await proofFor([message]);
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(() => store.assertResourceReadable(message.id, resource.id, context.chatId)).toThrow(/read_denied/);
      expect(() => store.checkObjectReadable(document)).toThrow(/read_denied/);
    });
  });

  it.each(['pending', 'unknown'] as const)('never authorizes %s writes, including after reconstruction and long waits', async status => {
    vi.useFakeTimers(); const { store, root } = fixture(false);
    store.update(context, 'receipt_one', { status });
    const { proof } = await proofFor();
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(store.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
      expect(() => store.assertResourceReadable(message.id, resource.id, context.chatId)).toThrow();
      expect(() => store.checkObjectReadable(document)).toThrow();
      expect(() => store.assertResourceReadable('om_copy', resource.id, 'oc_other')).toThrow();
    });
    vi.advanceTimersByTime(35 * 24 * 60 * 60_000);
    const restarted = new ProtectedResultStore(root);
    expect(restarted.redactMessage(raw('om_unindexed')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    const unrelated = raw('om_unrelated', 'oc_other', 'merge_forward'); unrelated.body.content = '{"text":"ordinary"}';
    expect(restarted.redactMessage(unrelated)).toBe(unrelated);
    expect(() => restarted.assertResourceReadable('om_unrelated', 'file_other', 'oc_other')).not.toThrow();
    expect(() => restarted.assertResourceReadable('om_unrelated', 'file_other')).toThrow();
  });

  it('keeps upload registration fences scoped and fails closed when the chat is unknown', () => {
    const { store } = fixture(false);
    store.update(context, 'receipt_one', { resourceRegistrationPending: true });
    expect(() => store.assertResourceReadable('om_new', 'file_new', context.chatId)).toThrow();
    expect(() => store.assertResourceReadable('om_new', 'file_new')).toThrow();
    expect(() => store.assertResourceReadable('om_new', 'file_new', 'oc_other')).not.toThrow();
    expect(() => store.update(context, 'receipt_one', { status: 'delivered' })).toThrow(/resources_pending/);
  });

  it('does not allow document registration to erase provenance through abort or mutate a delivered receipt', () => {
    const { store } = fixture(false);
    expect(() => store.update(context, 'receipt_one', { status: 'aborted' })).toThrow(/abort_after_effect/);
    store.update(context, 'receipt_one', { status: 'delivered' });
    expect(() => store.registerObject(context, 'receipt_one', document)).not.toThrow();
    expect(() => store.registerObject(context, 'receipt_one', { ...document, id: 'doc_other' })).toThrow(/already_complete/);
    expect(() => store.registerObject(context, 'receipt_one', { ...document, chatId: 'oc_other' })).toThrow(/invalid_object/);
  });

  it('fails closed on corrupted or misplaced indexes even with an otherwise valid proof', async () => {
    const { store, root } = fixture(); const { proof } = await proofFor();
    const directory = join(root, 'protected-results-v1'); const filename = readdirSync(directory).find(name => name.endsWith('.json'))!;
    const content = readFileSync(join(directory, filename), 'utf8');
    writeFileSync(join(directory, filename), '{broken', { mode: 0o600 });
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(() => store.redactMessage(raw())).toThrow();
      expect(() => store.checkObjectReadable(document)).toThrow();
    });
    writeFileSync(join(directory, filename), JSON.stringify({ ...JSON.parse(content), chatId: 'oc_wrong' }));
    expect(() => store.hasProtection()).toThrow();
  });

  it('applies the same authorization to production event sanitization without retaining alternate secrets on denial', async () => {
    const { root } = fixture(); const { proof, host } = await proofFor();
    const event = { message: { message_id: message.id, chat_id: context.chatId, message_type: 'interactive',
      content: raw().body.content, card_json: { private: 'SYNTHETIC_SECRET' } } };
    expect(JSON.stringify(redactProtectedLarkEvent(event, root))).not.toContain('SYNTHETIC_SECRET');
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(redactProtectedLarkEvent(event, root)).toBe(event);
      host.revoke(proof!);
      expect(JSON.stringify(redactProtectedLarkEvent(event, root))).not.toContain('SYNTHETIC_SECRET');
    });
  });
});
