import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { deliverProtectedResult, protectedResultProfileAvailable } from '../src/services/protected-result-delivery.js';

const roots: string[] = [];
const secret = 'SYNTHETIC_PROTECTED_RESULT_9381';
const context: ProtectedResultContext = { appId: 'cli_writer', pluginId: 'synthetic-plugin',
  sessionId: 'session_one', turnId: 'om_turn', ownerUnionId: 'on_owner', chatId: 'oc_chat', rootMessageId: 'om_root' };
function raw(id = 'om_primary', chat = context.chatId, type = 'interactive') {
  return { message_id: id, chat_id: chat, msg_type: type, create_time: '1700000000000',
    body: { content: JSON.stringify({ text: secret, file_key: 'file_sensitive', file_name: `${secret}.xlsx` }) },
    sender: { id: 'cli_writer', sender_type: 'app' }, card_json: { business: secret } };
}
function fixture(options: ConstructorParameters<typeof ProtectedResultStore>[1] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'protected-result-')); roots.push(root);
  const store = new ProtectedResultStore(root, options);
  const writes: string[] = [];
  const input = { store, context, deliveryId: 'delivery_abcdefgh', markdown: secret,
    files: [{ name: 'synthetic.xlsx', data: Buffer.from('synthetic-file-bytes') }],
    assertAuthority: vi.fn(), upload: vi.fn(async () => 'file_sensitive'),
    send: vi.fn(async (_body: string, type: string) => { writes.push(type); return type === 'file' ? 'om_attachment' : 'om_primary'; }),
    render: (markdown: string) => JSON.stringify({ body: markdown }),
  };
  return { root, store, writes, input };
}
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('protected plugin result delivery', () => {
  it('persists admitted scheduled sources through replay, restart and a later human follow-up', async () => {
    const f = fixture();
    const scheduled = { ...context, turnId: 'schedule:abc01234:11111111-1111-4111-8111-111111111111' };
    const input = { ...f.input, context: scheduled };
    expect((await deliverProtectedResult(input)).messageIds).toEqual(['om_primary', 'om_attachment']);
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(scheduled, input.deliveryId).status).toBe('delivered');
    const later = { ...scheduled, turnId: 'om_later_human' };
    expect((await deliverProtectedResult({ ...input, store: restarted, context: later })).messageIds).toEqual(['om_primary', 'om_attachment']);
    expect(f.input.send).toHaveBeenCalledTimes(2);
    expect(new ProtectedResultStore(f.root).completedFinal(context.appId, context.sessionId, later.turnId)).toEqual(['om_primary', 'om_attachment']);
    expect(restarted.status({ ...scheduled, ownerUnionId: 'on_other' }, input.deliveryId).status).toBe('not_found');
    expect(restarted.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
  });
  it.each(['schedule:abc01234:', 'schedule:abc01234:forged', 'schedule::11111111-1111-4111-8111-111111111111'])('rejects malformed scheduled source %s before sending', async turnId => {
    const f = fixture();
    await expect(deliverProtectedResult({ ...f.input, context: { ...context, turnId } })).rejects.toThrow(/invalid_context/);
    expect(f.input.send).not.toHaveBeenCalled();
  });
  it('keeps provider message and topic ids restricted to message ids', async () => {
    const f = fixture(), turnId = 'schedule:abc01234:11111111-1111-4111-8111-111111111111';
    expect(() => f.store.begin({ ...context, turnId, rootMessageId: turnId }, 'scheduled', 'a'.repeat(64))).toThrow(/invalid_context/);
    f.store.begin({ ...context, turnId }, 'scheduled', 'a'.repeat(64));
    expect(() => f.store.update({ ...context, turnId }, 'scheduled', { message: { messageId: turnId, kind: 'primary' } })).toThrow(/invalid_message/);
  });
  it('only advertises result delivery for an oncall managed local session without requiring credential withholding', () => {
    const input = { enabled: true, managedBinding: true, sandboxMode: 'oncall', platform: 'linux' as const };
    expect(protectedResultProfileAvailable(input)).toBe(true);
    expect(protectedResultProfileAvailable({ ...input, platform: 'darwin' })).toBe(true);
    for (const change of [{ enabled: false }, { managedBinding: false },
      { sandboxMode: 'off' }, { sandboxMode: 'scratch' }, { platform: 'win32' as const }]) {
      expect(protectedResultProfileAvailable({ ...input, ...change })).toBe(false);
    }
  });
  it('fences before the first visible write, delivers one set, and leaves ordinary history readable', async () => {
    const f = fixture();
    f.input.send.mockImplementation(async (_body, type) => {
      expect(f.store.redactMessage(raw('om_not_yet_recorded')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
      expect(f.store.status(context, f.input.deliveryId).status).toBe('pending');
      f.writes.push(type);
      return type === 'file' ? 'om_attachment' : 'om_primary';
    });
    expect((await deliverProtectedResult(f.input)).messageIds).toEqual(['om_primary', 'om_attachment']);
    expect(f.writes).toEqual(['file', 'interactive']);
    expect(f.store.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(JSON.stringify(f.store.redactMessage(raw()))).not.toContain(secret);
    for (const deleted of [true, false]) {
      expect(f.store.redactMessage({ ...raw(), deleted }).deleted).toBe(deleted);
    }
    expect(f.store.redactMessage(raw()).deleted).toBeUndefined();
    const ordinary = { message_id: 'om_ordinary', chat_id: context.chatId, msg_type: 'text', body: { content: '{"text":"ordinary"}' } };
    expect(f.store.redactMessage(ordinary)).toBe(ordinary);
    expect(f.store.redactMessage({ ...ordinary, chat_id: 'oc_other' })).toEqual({ ...ordinary, chat_id: 'oc_other' });
    expect(() => f.store.assertResourceReadable('om_attachment', 'file_sensitive')).toThrow(/read_denied/);
    expect(JSON.stringify(f.store.status(context, f.input.deliveryId))).not.toContain(secret);
    expect(f.store.status({ ...context, ownerUnionId: 'on_other' }, f.input.deliveryId).status).toBe('not_found');
    expect(f.store.status({ ...context, appId: 'cli_other' }, f.input.deliveryId).status).toBe('not_found');
    expect(f.store.status({ ...context, sessionId: 'session_other' }, f.input.deliveryId).status).toBe('not_found');
    expect((await deliverProtectedResult(f.input)).messageIds).toEqual(['om_primary', 'om_attachment']);
    expect(f.input.send).toHaveBeenCalledTimes(2);
    expect((await deliverProtectedResult({ ...f.input, context: { ...context, turnId: 'om_retry_turn' } })).messageIds).toEqual(['om_primary', 'om_attachment']);
    expect(f.input.send).toHaveBeenCalledTimes(2);
    expect(f.store.statusForCaller(context, context.pluginId, f.input.deliveryId).status).toBe('delivered');
    expect(f.store.completedFinal(context.appId, context.sessionId, 'om_retry_turn')).toEqual(['om_primary', 'om_attachment']);
  });
  it('keeps uncertain writes fenced through timeout, process reconstruction and late failures', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const f = fixture();
    f.input.send.mockRejectedValueOnce(new Error('provider accepted, ACK lost'));
    await expect(deliverProtectedResult(f.input)).rejects.toThrow('protected_result_delivery_uncertain');
    vi.advanceTimersByTime(35 * 24 * 60 * 60_000);
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, f.input.deliveryId).status).toBe('unknown');
    expect(restarted.redactMessage(raw('om_unknown')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    await expect(deliverProtectedResult({ ...f.input, store: restarted })).rejects.toThrow(/uncertain/);
    await expect(deliverProtectedResult({ ...f.input, store: restarted,
      context: { ...context, turnId: 'om_uncertain_retry_turn' } })).rejects.toThrow(/uncertain/);
    expect(restarted.hasUncertainFinal(context.appId, context.sessionId, 'om_uncertain_retry_turn')).toBe(true);
    expect(new ProtectedResultStore(f.root).hasUncertainFinal(context.appId, context.sessionId, 'om_uncertain_retry_turn')).toBe(true);
    expect(f.input.send).toHaveBeenCalledTimes(1);
  });
  it('does not publish after manual authority replacement during upload', async () => {
    const f = fixture(); let allowed = true;
    f.input.assertAuthority.mockImplementation(() => { if (!allowed) throw new Error('authority replaced'); });
    f.input.upload.mockImplementation(async () => { allowed = false; return 'file_sensitive'; });
    await expect(deliverProtectedResult(f.input)).rejects.toThrow(/uncertain/);
    expect(f.input.send).not.toHaveBeenCalled();
    expect(f.store.status(context, f.input.deliveryId).status).toBe('unknown');
    expect(() => f.store.assertResourceReadable('om_copy', 'file_sensitive', 'oc_other')).toThrow(/read_denied/);
  });
  it('retains the read fence when the provider succeeds but committing provenance fails', async () => {
    let writes = 0;
    const f = fixture({ persist(path, content) {
      writes += 1;
      if (writes >= 4) throw new Error('disk unavailable');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    await expect(deliverProtectedResult(f.input)).rejects.toThrow(/uncertain/);
    expect(f.input.send).toHaveBeenCalledTimes(1);
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, f.input.deliveryId).status).toBe('pending');
    expect(restarted.redactMessage(raw('om_provider_accepted')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
  });
  it('protects original messages without globally blocking completed copies or opaque forwarded trees', async () => {
    const f = fixture(); await deliverProtectedResult(f.input);
    expect(f.store.redactMessage(raw()).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    const copy = raw('om_copy', 'oc_other', 'file');
    const forward = raw('om_forward', 'oc_other', 'merge_forward');
    expect(f.store.redactMessage(copy)).toBe(copy);
    expect(f.store.redactMessage(forward)).toBe(forward);
    expect(() => f.store.assertResourceReadable('om_copy', 'file_sensitive', 'oc_other')).not.toThrow();
  });
  it('fails closed on a corrupted index and rejects a reused id with a different payload', async () => {
    const f = fixture(); await deliverProtectedResult(f.input);
    await expect(deliverProtectedResult({ ...f.input, markdown: 'different' })).rejects.toThrow(/conflict/);
    const index = readdirSync(join(f.root, 'protected-results-v1')).find(path => path.endsWith('.json'))!;
    writeFileSync(join(f.root, 'protected-results-v1', index), '{broken', { mode: 0o600 });
    expect(() => f.store.redactMessage(raw())).toThrow();
    expect(f.input.send).toHaveBeenCalledTimes(2);
  });
  it('preserves explicit opt-in provenance after a clean restart without storing result bodies', async () => {
    const f = fixture(); const hash = createHash('sha256').update('payload').digest('hex');
    f.store.begin(context, 'receipt_abcdefgh', hash);
    f.store.update(context, 'receipt_abcdefgh', { message: { messageId: 'om_primary', kind: 'primary' } });
    f.store.update(context, 'receipt_abcdefgh', { status: 'delivered' });
    f.store.update(context, 'receipt_abcdefgh', { status: 'unknown' });
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, 'receipt_abcdefgh').status).toBe('delivered');
    expect(() => restarted.update(context, 'receipt_abcdefgh', { message: { messageId: 'om_late', kind: 'attachment' } })).toThrow(/already_complete/);
  });
  it('leaves protected primary recovery with its owner until positively aborted', () => {
    const f = fixture();
    const hash = createHash('sha256').update('result').digest('hex');
    const key = 'receipt_abcdefgh';
    const owns = (turnId: string) => f.store.ownsFinalForTurn(context.appId, context.sessionId, turnId);
    f.store.begin({ ...context, responseKind: 'auxiliary' }, 'auxiliary_message', hash);
    expect(owns(context.turnId)).toBe(false);
    f.store.begin(context, key, hash);
    expect(owns(context.turnId)).toBe(true);
    expect(owns('om_another_turn')).toBe(false);
    f.store.update(context, key, { status: 'unknown' });
    expect(owns(context.turnId)).toBe(true);
    f.store.update(context, key, { status: 'aborted' });
    expect(owns(context.turnId)).toBe(false);
  });
  it('rejects NUL boundary collisions instead of replaying another file layout', async () => {
    const f = fixture();
    await deliverProtectedResult({ ...f.input, files: [{ name: 'a', data: Buffer.from('x') }, { name: 'b', data: Buffer.from('y') }] });
    await expect(deliverProtectedResult({ ...f.input, files: [{ name: 'a', data: Buffer.from('x\0b\0y') }] })).rejects.toThrow(/conflict/);
    expect(f.input.send).toHaveBeenCalledTimes(3);
    const equalCount = fixture();
    await deliverProtectedResult({ ...equalCount.input,
      files: [{ name: 'a', data: Buffer.from('x') }, { name: 'b', data: Buffer.from('y\0c\0z') }] });
    await expect(deliverProtectedResult({ ...equalCount.input,
      files: [{ name: 'a', data: Buffer.from('x\0b\0y') }, { name: 'c', data: Buffer.from('z') }],
    })).rejects.toThrow(/conflict/);
    expect(equalCount.input.send).toHaveBeenCalledTimes(3);
  });
  it('keeps accepted uploads fenced when resource registration fails once and error persistence recovers', async () => {
    let writes = 0;
    const f = fixture({ persist(path, content) {
      if (++writes === 3) throw new Error('transient registration failure');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    await expect(deliverProtectedResult(f.input)).rejects.toThrow(/uncertain/);
    expect(f.input.upload).toHaveBeenCalledTimes(1);
    expect(f.input.send).not.toHaveBeenCalled();
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, f.input.deliveryId).status).toBe('unknown');
    expect(() => restarted.assertResourceReadable('om_copy', 'file_sensitive', context.chatId)).toThrow(/read_denied/);
    expect(() => restarted.assertResourceReadable('om_copy', 'file_sensitive')).toThrow(/read_denied/);
    expect(() => restarted.assertResourceReadable('om_copy', 'file_sensitive', 'oc_other')).not.toThrow();
    expect(restarted.redactMessage(raw('om_copy', context.chatId, 'file')).body.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    await expect(deliverProtectedResult({ ...f.input, store: restarted })).rejects.toThrow(/uncertain/);
    expect(f.input.upload).toHaveBeenCalledTimes(1);
  });
  it('rearms a pre-provider abort once, while an ambiguous upload is never retried', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.input.assertAuthority.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('cancelled'); });
    await expect(deliverProtectedResult(f.input)).rejects.toThrow(/uncertain/);
    expect(f.input.upload).not.toHaveBeenCalled();
    expect(f.store.status(context, f.input.deliveryId).status).toBe('aborted');
    vi.advanceTimersByTime(60_000);
    const restarted = new ProtectedResultStore(f.root);
    const result = await deliverProtectedResult({ ...f.input, store: restarted });
    expect(result.messages).toEqual([{ messageId: 'om_primary', kind: 'primary' }, { messageId: 'om_attachment', kind: 'attachment' }]);
    expect(f.input.upload).toHaveBeenCalledTimes(1);
    const other = fixture(); other.input.upload.mockRejectedValue(new Error('lost upload ACK'));
    await expect(deliverProtectedResult(other.input)).rejects.toThrow(/uncertain/);
    other.input.upload.mockResolvedValue('file_sensitive');
    await expect(deliverProtectedResult(other.input)).rejects.toThrow(/uncertain/);
    expect(other.input.upload).toHaveBeenCalledTimes(1);
  });
  it('records attachment-only partial receipts without labelling them primary', async () => {
    const f = fixture();
    f.input.send.mockImplementation(async (_body, type) => { if (type === 'interactive') throw new Error('lost ACK'); return 'om_attachment'; });
    const failure = await deliverProtectedResult(f.input).catch(error => error);
    expect(failure.messages).toEqual([{ messageId: 'om_attachment', kind: 'attachment' }]);
    expect(f.store.completedFinal(context.appId, context.sessionId, context.turnId)).toBeUndefined();
  });

  it('registers images before publishing and retains originals without globally blocking completed copies', async () => {
    const f = fixture();
    const markdown = 'summary\n\n![](img_v3_sensitive_chart)';
    const input = { ...f.input, files: [], markdown, render: (text: string) => buildCanonicalFinalReplyCard({ markdown: text }) };
    f.input.send.mockImplementation(async body => {
      expect(body).toContain('img_v3_sensitive_chart');
      expect(() => f.store.assertResourceReadable('om_copy', 'img_v3_sensitive_chart', 'oc_other')).toThrow(/read_denied/);
      return 'om_primary';
    });
    await deliverProtectedResult(input);
    const restarted = new ProtectedResultStore(f.root);
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_sensitive_chart', 'oc_other')).not.toThrow();
    expect(() => restarted.assertResourceReadable('om_primary', 'img_v3_sensitive_chart', context.chatId)).toThrow(/read_denied/);
    const copy = { message_id: 'om_copy', chat_id: 'oc_other', msg_type: 'image',
      body: { content: JSON.stringify({ image_key: 'img_v3_sensitive_chart' }) } };
    expect(restarted.redactMessage(copy)).toBe(copy);
  });
  it('delivers the eight-attachment protocol maximum together with an inline image', async () => {
    const f = fixture();
    f.input.markdown = '![](img_v3_sensitive)';
    f.input.files = Array.from({ length: 8 }, (_, index) => ({ name: `f${index}.txt`, data: Buffer.from(`bytes-${index}`) }));
    f.input.render = () => JSON.stringify({ body: { elements: [{ tag: 'img', img_key: 'img_v3_sensitive' }] } });
    let uploads = 0;
    f.input.upload.mockImplementation(async () => `file_${++uploads}`);
    let sends = 0;
    f.input.send.mockImplementation(async (_body, type) => type === 'file' ? `om_file_${++sends}` : 'om_primary');
    const result = await deliverProtectedResult(f.input);
    expect(result.messageIds).toEqual(['om_primary', ...Array.from({ length: 8 }, (_, index) => `om_file_${index + 1}`)]);
    expect(result.messages.map(message => message.kind)).toEqual(['primary', ...Array.from({ length: 8 }, () => 'attachment')]);
    expect(f.store.status(context, f.input.deliveryId)).toMatchObject({ status: 'delivered', attachmentCount: 8 });
    expect(f.input.upload).toHaveBeenCalledTimes(8);
    expect(f.input.send).toHaveBeenCalledTimes(9);
    await expect(deliverProtectedResult(f.input)).resolves.toEqual(result);
    expect(f.input.upload).toHaveBeenCalledTimes(8);
    expect(f.input.send).toHaveBeenCalledTimes(9);
  });
  it('never publishes a card whose image registration failed', async () => {
    let writes = 0;
    const f = fixture({ persist(path, content) {
      if (++writes === 3) throw new Error('resource registration failed');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    await expect(deliverProtectedResult({ ...f.input, files: [], markdown: '![](img_v3_sensitive_chart)',
      render: text => buildCanonicalFinalReplyCard({ markdown: text }) })).rejects.toThrow(/uncertain/);
    expect(f.input.send).not.toHaveBeenCalled();
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, f.input.deliveryId).status).toBe('unknown');
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_sensitive_chart', context.chatId)).toThrow(/read_denied/);
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_sensitive_chart')).toThrow(/read_denied/);
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_sensitive_chart', 'oc_other')).not.toThrow();
  });

  it('embeds uploaded image bytes in the body card while keeping Excel as one attachment', async () => {
    const f = fixture();
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const uploadImage = vi.fn(async () => 'img_v3_private_plot');
    const input = { ...f.input, markdown: 'Summary\n\n![plot](img:0)\n\nScope',
      files: [{ name: 'plot.bin', data: image }, { name: 'book.xlsx', data: Buffer.from('workbook') }],
      uploadImage,
      render: (markdown: string, imageKeys: string[]) => buildCanonicalFinalReplyCard({ markdown, imageKeys }),
    };
    f.input.send.mockImplementation(async (body, type) => {
      expect(() => f.store.assertResourceReadable('om_copy', 'img_v3_private_plot', context.chatId)).toThrow(/read_denied/);
      if (type === 'interactive') {
        const rendered = JSON.stringify(JSON.parse(body));
        expect(rendered.indexOf('Summary')).toBeLessThan(rendered.indexOf('img_v3_private_plot'));
        expect(rendered.indexOf('img_v3_private_plot')).toBeLessThan(rendered.indexOf('Scope'));
        expect(rendered).not.toContain('img:0');
      }
      return type === 'file' ? 'om_attachment' : 'om_primary';
    });
    const result = await deliverProtectedResult(input);
    expect(result.messageIds).toEqual(['om_primary', 'om_attachment']);
    expect(uploadImage).toHaveBeenCalledExactlyOnceWith(image);
    expect(f.input.upload).toHaveBeenCalledExactlyOnceWith('book.xlsx', Buffer.from('workbook'));
    expect(f.input.send.mock.calls.map(call => call[1])).toEqual(['file', 'interactive']);
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, input.deliveryId)).toMatchObject({ status: 'delivered', attachmentCount: 1 });
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_private_plot', context.chatId)).toThrow(/read_denied/);
    await expect(deliverProtectedResult({ ...input, store: restarted })).resolves.toEqual(result);
    expect(uploadImage).toHaveBeenCalledTimes(1);
    expect(f.input.send).toHaveBeenCalledTimes(2);
  });

  it('appends an unplaced image to the same card without publishing a PNG file message', async () => {
    const f = fixture();
    const input = { ...f.input, markdown: '', files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }],
      uploadImage: vi.fn(async () => 'img_v3_private_plot'),
      render: (markdown: string, imageKeys: string[]) => buildCanonicalFinalReplyCard({ markdown, imageKeys }),
    };
    await deliverProtectedResult(input);
    expect(f.input.upload).not.toHaveBeenCalled();
    expect(f.input.send).toHaveBeenCalledTimes(1);
    expect(f.input.send.mock.calls[0][1]).toBe('interactive');
    expect(f.input.send.mock.calls[0][0]).toContain('img_v3_private_plot');
    expect(f.store.status(context, input.deliveryId)).toMatchObject({ status: 'delivered', attachmentCount: 0 });
  });

  it('does not publish after authority changes while an image upload is pending', async () => {
    const f = fixture(); let allowed = true;
    f.input.assertAuthority.mockImplementation(() => { if (!allowed) throw new Error('cancelled'); });
    let completeUpload!: (key: string) => void, noteUpload!: () => void;
    const uploaded = new Promise<void>(resolve => { noteUpload = resolve; });
    const uploadImage = vi.fn(() => new Promise<string>(resolve => { completeUpload = resolve; noteUpload(); }));
    const input = { ...f.input, files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }], uploadImage };
    const pending = deliverProtectedResult(input);
    await uploaded;
    allowed = false;
    completeUpload('img_v3_private_plot');
    await expect(pending).rejects.toThrow(/uncertain/);
    expect(f.input.send).not.toHaveBeenCalled();
    expect(f.store.status(context, input.deliveryId).status).toBe('unknown');
    expect(() => new ProtectedResultStore(f.root).assertResourceReadable('om_copy', 'img_v3_private_plot', context.chatId)).toThrow(/read_denied/);
  });

  it('keeps an ambiguous image upload fenced and never repeats it after reconstruction', async () => {
    const f = fixture(); const uploadImage = vi.fn(async () => { throw new Error('image upload ACK lost'); });
    const input = { ...f.input, files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }], uploadImage };
    await expect(deliverProtectedResult(input)).rejects.toThrow(/uncertain/);
    const restarted = new ProtectedResultStore(f.root);
    await expect(deliverProtectedResult({ ...input, store: restarted })).rejects.toThrow(/uncertain/);
    expect(uploadImage).toHaveBeenCalledTimes(1);
    expect(f.input.send).not.toHaveBeenCalled();
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_unacknowledged', context.chatId)).toThrow(/read_denied/);
  });

  it('protects a returned image key when its provenance write fails before card rendering', async () => {
    let uploaded = false, failed = false;
    const f = fixture({ persist(path, content) {
      if (uploaded && !failed) { failed = true; throw new Error('provenance unavailable'); }
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    const uploadImage = vi.fn(async () => { uploaded = true; return 'img_v3_private_plot'; });
    const input = { ...f.input, files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }], uploadImage };
    await expect(deliverProtectedResult(input)).rejects.toThrow(/uncertain/);
    expect(f.input.send).not.toHaveBeenCalled();
    const restarted = new ProtectedResultStore(f.root);
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_private_plot', context.chatId)).toThrow(/read_denied/);
    await expect(deliverProtectedResult({ ...input, store: restarted })).rejects.toThrow(/uncertain/);
    expect(uploadImage).toHaveBeenCalledTimes(1);
  });

  it('does not repeat an in-flight image delivery when another call overlaps it', async () => {
    const f = fixture();
    let completeUpload!: (key: string) => void, noteUpload!: () => void;
    const uploaded = new Promise<void>(resolve => { noteUpload = resolve; });
    const uploadImage = vi.fn(() => new Promise<string>(resolve => { completeUpload = resolve; noteUpload(); }));
    const input = { ...f.input, files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }], uploadImage,
      render: (markdown: string, imageKeys: string[]) => buildCanonicalFinalReplyCard({ markdown, imageKeys }),
    };
    const first = deliverProtectedResult(input);
    await expect(deliverProtectedResult({ ...input, store: new ProtectedResultStore(f.root) })).rejects.toThrow(/uncertain/);
    completeUpload('img_v3_private_plot');
    await first;
    expect(uploadImage).toHaveBeenCalledTimes(1);
    expect(f.input.send).toHaveBeenCalledTimes(1);
    expect(f.store.status(context, input.deliveryId).status).toBe('delivered');
  });

  it('never marks a renderer that omitted an uploaded image as delivered', async () => {
    const f = fixture();
    const uploadImage = vi.fn(async () => 'img_v3_private_plot');
    const input = { ...f.input, files: [{ name: 'plot.png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }], uploadImage };
    await expect(deliverProtectedResult(input)).rejects.toThrow(/uncertain/);
    expect(f.input.send).not.toHaveBeenCalled();
    const restarted = new ProtectedResultStore(f.root);
    expect(restarted.status(context, input.deliveryId).status).toBe('unknown');
    expect(() => restarted.assertResourceReadable('om_copy', 'img_v3_private_plot', context.chatId)).toThrow(/read_denied/);
    await expect(deliverProtectedResult({ ...input, store: restarted })).rejects.toThrow(/uncertain/);
    expect(uploadImage).toHaveBeenCalledTimes(1);
  });

});
