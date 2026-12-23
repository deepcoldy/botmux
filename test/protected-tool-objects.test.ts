import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleProtectedToolObjects, hasExplicitOwnerTransferRequest, type ProtectedToolObjectsRequest } from '../src/services/protected-tool-objects.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import type { ProtectedToolCaller } from '../src/services/protected-tool-confirmation.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const caller: ProtectedToolCaller = { appId: 'cli_reader', sessionId: 'session_private', openId: 'ou_person', unionId: 'on_person', turnId: 'om_turn' };
const source: ProtectedResultContext = { appId: caller.appId, sessionId: caller.sessionId, ownerUnionId: caller.unionId,
  turnId: caller.turnId, chatId: 'oc_private', pluginId: 'private-lark-objects' };
const origin = 'https://open.feishu.cn';
const object = { kind: 'document' as const, id: 'doc_private' };
let root: string;
let store: ProtectedResultStore;
let live: boolean;
let allowed: boolean;
let canEdit: ReturnType<typeof vi.fn<(value: { kind: 'document' | 'base'; id: string }) => Promise<boolean>>>;
let ensureCreatorReadable: ReturnType<typeof vi.fn<(value: { kind: 'document' | 'base'; id: string }) => Promise<boolean>>>;
const now = () => Date.now();
const context = () => ({ caller, chatId: source.chatId, origin, store, isCurrent: () => live, canEdit, ensureCreatorReadable, now });
const receipt = (request: ProtectedToolObjectsRequest) => sha(JSON.stringify([request.operationId, request.intentHash]));
function request(overrides: Partial<ProtectedToolObjectsRequest> = {}): ProtectedToolObjectsRequest {
  const command = 'docs/+edit', method = 'PATCH', url = `${origin}/open-apis/docx/v1/documents/${object.id}/blocks`;
  return { action: 'objects.begin', caller: { ...caller }, deadlineMs: now() + 20_000,
    operationId: 'resource-op-11111111-1111-4111-8111-111111111111', revision: { version: 1, generationId: 'generation_a' },
    resourceIdentity: 'bot', command, method, url, body: '', intentHash: sha(JSON.stringify([command, method, url, sha('')])), object: { ...object }, ...overrides };
}
const create = (overrides: Partial<ProtectedToolObjectsRequest> = {}) => request({ command: 'docs/+create', method: 'POST',
  url: `${origin}/open-apis/docx/v1/documents`, object: undefined, ...overrides });
const ack = (begin: ProtectedToolObjectsRequest, objectId = object.id) => ({ ...begin, action: 'objects.ack' as const,
  object: { kind: /\/open-apis\/(?:bitable|base)\//.test(begin.url) ? 'base' as const : 'document' as const, id: objectId },
  providerAck: { code: 0 as const, objectId } });
const restart = () => new ProtectedResultStore(root, { now });
const records = () => {
  const directory = join(root, 'protected-results-v1');
  try { return readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name =>
    Object.values(JSON.parse(readFileSync(join(directory, name), 'utf8')).deliveries) as Array<{ status: string; objects?: unknown[] }>); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
};

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
  root = mkdtempSync(join(tmpdir(), 'protected-objects-'));
  store = new ProtectedResultStore(root, { now });
  live = true; allowed = true;
  canEdit = vi.fn(async () => allowed);
  ensureCreatorReadable = vi.fn(async () => true);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('host-private protected object sidecar', () => {
  it('requires human edit permission even when the resource identity is a writable bot', async () => {
    allowed = false;
    const begin = request();
    expect(await handleProtectedToolObjects(begin, context())).toMatchObject({ allowed: false });
    expect(canEdit).toHaveBeenCalledWith(object);
    expect(restart().status(source, receipt(begin)).status).toBe('not_found');
    expect(records()).toHaveLength(0);
  });

  it('persists reservation and original-object provenance before returning permission for a provider effect', async () => {
    const begin = request();
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(true);
    const recovered = restart();
    expect(recovered.status(source, receipt(begin)).status).toBe('pending');
    expect(recovered.isObjectProtected(object)).toBe(true);
    expect(() => recovered.checkObjectReadable(object)).toThrow(/read_denied/);
    expect(records()).toMatchObject([{ status: 'pending', objects: [object] }]);
  });

  it('fails before provider permission when the durable begin cannot be written', async () => {
    store = new ProtectedResultStore(root, { now, persist: () => { throw new Error('synthetic disk unavailable'); } });
    await expect(handleProtectedToolObjects(request(), context())).rejects.toThrow('synthetic disk unavailable');
    expect(records()).toHaveLength(0);
  });

  it('keeps a reservation fail-closed when object registration is the failed second storage write', async () => {
    let writes = 0;
    store = new ProtectedResultStore(root, { now, persist: (path, content) => {
      if (++writes === 2) throw new Error('synthetic registration crash');
      atomicWriteFileSync(path, content, { mode: 0o600 });
    } });
    const begin = request();
    await expect(handleProtectedToolObjects(begin, context())).rejects.toThrow('synthetic registration crash');
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
    expect((await handleProtectedToolObjects(begin, { ...context(), store: restart() })).allowed).toBe(false);
  });

  it.each(['pending', 'unknown'] as const)('registers ACK provenance before permission recheck and keeps %s fenced after revocation/restart', async status => {
    const begin = create({ resourceIdentity: 'user' });
    await handleProtectedToolObjects(begin, context());
    if (status === 'unknown') store.update(source, receipt(begin), { status });
    allowed = false;
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(false);
    const recovered = restart();
    expect(recovered.status(source, receipt(begin)).status).toBe(status);
    expect(recovered.isObjectProtected(object)).toBe(true);
    expect(() => recovered.checkObjectReadable(object)).toThrow(/read_denied/);
    expect((await handleProtectedToolObjects(begin, { ...context(), store: recovered })).allowed).toBe(false);
  });

  it('preserves ACK object registration when permission lookup throws after the provider created it', async () => {
    const begin = create({ resourceIdentity: 'user' }); await handleProtectedToolObjects(begin, context());
    canEdit.mockRejectedValueOnce(new Error('synthetic provider timeout'));
    await expect(handleProtectedToolObjects(ack(begin), context())).rejects.toThrow('synthetic provider timeout');
    expect(restart().isObjectProtected(object)).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('keeps partial ACK registration durable when object-only completion fails to persist', async () => {
    const begin = create({ resourceIdentity: 'user' }); await handleProtectedToolObjects(begin, context());
    let writes = 0;
    store = new ProtectedResultStore(root, { now, persist: (path, content) => {
      if (++writes === 3) throw new Error('synthetic completion crash');
      atomicWriteFileSync(path, content, { mode: 0o600 });
    } });
    await expect(handleProtectedToolObjects(ack(begin), context())).rejects.toThrow('synthetic completion crash');
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
    expect(restart().isObjectProtected(object)).toBe(true);
    expect((await handleProtectedToolObjects(ack(begin), { ...context(), store: restart() })).allowed).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('delivered');
  });

  it('requires a durable begin and registered object before object-only completion', async () => {
    const begin = create();
    await expect(handleProtectedToolObjects(ack(begin), context())).rejects.toThrow('protected_tool_objects_denied');
    expect(records()).toHaveLength(0);
    await handleProtectedToolObjects(begin, context());
    expect(() => store.completeObjects(source, receipt(begin))).toThrow('protected_result_objects_missing');
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('delivered');
    expect(restart().isObjectProtected(object)).toBe(true);
    expect(() => restart().checkObjectReadable(object)).toThrow(/read_denied/);
  });

  it.each([
    ['document', '/open-apis/docx/v1/documents', 'doc_private'],
    ['base', '/open-apis/bitable/v1/apps', 'base_private'],
    ['base', '/open-apis/base/v3/bases', 'base_private'],
  ] as const)('records a bot-created %s with caller view only and allows its root bot writes without human edit', async (_kind, path, id) => {
    const begin = create({ url: origin + path });
    await handleProtectedToolObjects(begin, context());
    allowed = false;
    ensureCreatorReadable.mockImplementationOnce(async created => {
      expect(created).toEqual({ kind: _kind, id });
      expect(restart().status(source, receipt(begin)).status).toBe('pending');
      expect(restart().isBotCreatedObject(source, { kind: 'document', id })).toBe(false);
      expect(restart().isObjectProtected({ kind: 'document', id })).toBe(true);
      return true;
    });
    expect((await handleProtectedToolObjects(ack(begin, id), context())).allowed).toBe(true);
    expect(canEdit).not.toHaveBeenCalled();
    expect(ensureCreatorReadable).toHaveBeenCalledExactlyOnceWith({ kind: _kind, id });
    expect(restart().status(source, receipt(begin)).status).toBe('delivered');
    expect(restart().isBotCreatedObject(source, { kind: 'document', id })).toBe(true);
    expect(() => restart().checkObjectReadable({ kind: 'document', id })).toThrow(/read_denied/);
    const follow = request({ url: `${origin}${path}/${id}/tables/records`, method: 'POST', object: { kind: _kind, id }, intentHash: 'b'.repeat(64) });
    expect((await handleProtectedToolObjects(follow, { ...context(), store: restart() })).allowed).toBe(true);
    expect((await handleProtectedToolObjects(ack(follow, id), { ...context(), store: restart() })).allowed).toBe(true);
    expect(canEdit).not.toHaveBeenCalled();
    expect(ensureCreatorReadable).toHaveBeenCalledTimes(1);
    const unrelated = { ...follow, intentHash: 'c'.repeat(64), url: `${origin}${path}/other_root/records`, object: { kind: _kind, id: 'other_root' } };
    expect((await handleProtectedToolObjects(unrelated, { ...context(), store: restart() })).allowed).toBe(false);
    expect(canEdit).toHaveBeenCalledExactlyOnceWith({ kind: _kind, id: 'other_root' });
  });

  it.each(['missing', 'false', 'throw', 'stale', 'expired'])('keeps bot creation pending without confirmed caller view (%s)', async reason => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    const gate = reason === 'missing' ? undefined : vi.fn(async () => {
      if (reason === 'throw') throw new Error('synthetic view grant failure');
      if (reason === 'stale') live = false;
      if (reason === 'expired') vi.advanceTimersByTime(20_001);
      return reason !== 'false';
    });
    const result = await handleProtectedToolObjects(ack(begin), { ...context(), ensureCreatorReadable: gate }).catch(() => ({ allowed: false }));
    expect(result.allowed).toBe(false);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
    expect(restart().isObjectProtected(object)).toBe(true);
    expect(restart().isBotCreatedObject(source, object)).toBe(false);
    expect(canEdit).not.toHaveBeenCalled();
  });

  it('can reconcile a failed caller view grant by ACK replay without rerunning collection creation', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    ensureCreatorReadable.mockResolvedValueOnce(false);
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(false);
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(false);
    expect((await handleProtectedToolObjects(ack(begin), { ...context(), store: restart() })).allowed).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('delivered');
    expect(restart().isBotCreatedObject(source, object)).toBe(true);
  });

  it('never uses the caller view grant to replace user-identity create edit permission', async () => {
    const begin = create({ resourceIdentity: 'user' }); await handleProtectedToolObjects(begin, context()); allowed = false;
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(false);
    expect(ensureCreatorReadable).not.toHaveBeenCalled();
    expect(canEdit).toHaveBeenCalledWith(object);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('does not promote ordinary existing-target provenance into bot-created authority', async () => {
    const begin = request(); await handleProtectedToolObjects(begin, context());
    await handleProtectedToolObjects(ack(begin), context());
    expect(restart().isBotCreatedObject(source, object)).toBe(false);
    allowed = false;
    expect((await handleProtectedToolObjects({ ...begin, intentHash: 'b'.repeat(64) }, context())).allowed).toBe(false);
  });

  it.each(['appId', 'sessionId', 'unionId'] as const)('does not lend a created bot root to a foreign %s', async field => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    await handleProtectedToolObjects(ack(begin), context());
    const foreign = { ...caller, [field]: field === 'appId' ? 'cli_other' : field === 'unionId' ? 'on_other' : 'session_other' };
    allowed = false; canEdit.mockClear();
    const follow = request({ caller: foreign, intentHash: 'b'.repeat(64) });
    expect((await handleProtectedToolObjects(follow, { ...context(), caller: foreign, store: restart() })).allowed).toBe(false);
    expect(canEdit).toHaveBeenCalledWith(object);
  });

  it('does not bypass human ACL for user-identity writes even to a proven bot-created root', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    await handleProtectedToolObjects(ack(begin), context()); allowed = false; canEdit.mockClear();
    expect((await handleProtectedToolObjects(request({ resourceIdentity: 'user' }), context())).allowed).toBe(false);
    expect(canEdit).toHaveBeenCalledWith(object);
  });

  it('does not authorize a root from a bot creation whose final completion never persisted', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    let writes = 0;
    store = new ProtectedResultStore(root, { now, persist: (path, content) => {
      if (++writes === 4) throw new Error('synthetic completion crash');
      atomicWriteFileSync(path, content, { mode: 0o600 });
    } });
    await expect(handleProtectedToolObjects(ack(begin), context())).rejects.toThrow('synthetic completion crash');
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
    expect(restart().isBotCreatedObject(source, object)).toBe(false);
    allowed = false; canEdit.mockClear();
    expect((await handleProtectedToolObjects(request(), { ...context(), store: restart() })).allowed).toBe(false);
  });

  it('requires human permission for an existing nested POST target without bot-creation proof', async () => {
    const begin = request({ method: 'POST', url: `${origin}/open-apis/docx/v1/documents/${object.id}/blocks/children` });
    allowed = false;
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(false);
    allowed = true;
    await handleProtectedToolObjects(begin, context());
    allowed = false;
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(false);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('rejects foreign caller collection ACKs before registering bot-created authority', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context()); allowed = false;
    for (const field of ['openId', 'unionId', 'sessionId', 'appId', 'turnId'] as const) {
      const changed = { ...ack(begin), caller: { ...caller, [field]: `foreign_${field}` } };
      await expect(handleProtectedToolObjects(changed, context())).rejects.toThrow('protected_tool_objects_denied');
    }
    expect(restart().isBotCreatedObject(source, object)).toBe(false);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('allows explicit owner transfer of a proven bot root without erasing its protected provenance', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context()); await handleProtectedToolObjects(ack(begin), context());
    const transfer = request({ command: 'drive/transfer_owner', method: 'POST',
      url: `${origin}/open-apis/drive/v1/permissions/${object.id}/members/transfer_owner`, intentHash: 'b'.repeat(64) });
    const authorizeOwnerTransfer = vi.fn(async () => true);
    allowed = false; canEdit.mockClear();
    expect((await handleProtectedToolObjects(transfer, { ...context(), authorizeOwnerTransfer })).allowed).toBe(true);
    expect((await handleProtectedToolObjects(ack(transfer), { ...context(), authorizeOwnerTransfer })).allowed).toBe(true);
    expect(authorizeOwnerTransfer).toHaveBeenCalledTimes(2);
    expect(canEdit).not.toHaveBeenCalled();
    expect(restart().isBotCreatedObject(source, object)).toBe(true);
    expect(restart().isObjectProtected(object)).toBe(true);
    expect(() => restart().checkObjectReadable(object)).toThrow(/read_denied/);
  });

  it.each(['missing', 'false', 'throw', 'stale', 'expired'])('denies bot owner transfer with %s host authorization', async reason => {
    const begin = create(); await handleProtectedToolObjects(begin, context()); await handleProtectedToolObjects(ack(begin), context());
    const transfer = request({ method: 'POST', url: `${origin}/open-apis/drive/v1/permissions/${object.id}/members/transfer_owner`, intentHash: 'b'.repeat(64) });
    const authorizeOwnerTransfer = reason === 'missing' ? undefined : vi.fn(async () => {
      if (reason === 'throw') throw new Error('synthetic authorization failure');
      if (reason === 'stale') live = false;
      if (reason === 'expired') vi.advanceTimersByTime(20_001);
      return reason !== 'false';
    });
    const result = await handleProtectedToolObjects(transfer, { ...context(), authorizeOwnerTransfer }).catch(() => ({ allowed: false }));
    expect(result.allowed).toBe(false);
    expect(restart().status(source, receipt(transfer)).status).toBe('not_found');
    expect(restart().isObjectProtected(object)).toBe(true);
  });

  it('does not authorize transfer of an existing unproven root even with human edit and transfer consent', async () => {
    const authorizeOwnerTransfer = vi.fn(async () => true);
    const transfer = request({ method: 'POST', url: `${origin}/open-apis/drive/v1/permissions/${object.id}/members/transfer_owner` });
    expect((await handleProtectedToolObjects(transfer, { ...context(), authorizeOwnerTransfer })).allowed).toBe(false);
    expect(authorizeOwnerTransfer).not.toHaveBeenCalled();
    expect(records()).toHaveLength(0);
  });

  it.each(['请转移所有者给我', '请把 owner 转给我', 'please transfer ownership to me'])('recognizes direct owner transfer intent: %s', text => {
    expect(hasExplicitOwnerTransferRequest(text)).toBe(true);
  });

  it.each([
    '请读取文档', '> 请转移所有者给我', '```\n请转移所有者给我\n```', '~~~\ntransfer ownership to me\n~~~',
    '不要转移所有者', '别把 owner 转给我', 'do not transfer ownership', "don't transfer owner", 'never transfer ownership',
  ])('never grants owner transfer from quoted/fenced/negative or unrelated text: %s', text => {
    expect(hasExplicitOwnerTransferRequest(text)).toBe(false);
  });

  it.each(['don’t transfer ownership', 'don‘t transfer ownership', '不需要转移所有者给我', '不用转移所有者给我', '无须转移所有者给我'])(
    'never grants owner transfer from scoped prohibition: %s', text => {
      expect(hasExplicitOwnerTransferRequest(text)).toBe(false);
    },
  );

  it('rearms a proven pre-effect begin through the trusted abort arm without retaining object authority', async () => {
    const begin = request();
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(true);
    const abort = { ...begin, action: 'objects.abort' as const };
    expect((await handleProtectedToolObjects(abort, context())).allowed).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('aborted');
    expect(restart().isObjectProtected(object)).toBe(false);
    expect(restart().hasUncertainFinal(caller.appId, caller.sessionId, caller.turnId)).toBe(false);
    expect((await handleProtectedToolObjects(abort, { ...context(), store: restart() })).allowed).toBe(true);
    expect((await handleProtectedToolObjects(begin, { ...context(), store: restart() })).allowed).toBe(true);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
    expect(restart().isObjectProtected(object)).toBe(true);
  });

  it('allows a collection-create reservation to abort only before an ACK and then retries the same operation', async () => {
    const begin = create(); await handleProtectedToolObjects(begin, context());
    const abort = { ...begin, action: 'objects.abort' as const };
    expect((await handleProtectedToolObjects(abort, context())).allowed).toBe(true);
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(true);
    await handleProtectedToolObjects(ack(begin), context());
    await expect(handleProtectedToolObjects(abort, context())).rejects.toThrow(/abort_after_effect/);
  });

  it.each(['unknown', 'delivered'] as const)('does not abort an object operation after uncertain or confirmed effects (%s)', async status => {
    const begin = request(); await handleProtectedToolObjects(begin, context());
    if (status === 'delivered') await handleProtectedToolObjects(ack(begin), context());
    else store.update(source, receipt(begin), { status });
    await expect(handleProtectedToolObjects({ ...begin, action: 'objects.abort' }, context()))
      .rejects.toThrow(/abort_after_effect/);
    expect(restart().status(source, receipt(begin)).status).toBe(status);
    expect(restart().isObjectProtected(object)).toBe(true);
  });

  it('rejects abort replay with a changed bound payload instead of clearing another intent', async () => {
    const begin = request(); await handleProtectedToolObjects(begin, context());
    await expect(handleProtectedToolObjects({ ...begin, action: 'objects.abort', url: `${begin.url}/children` }, context()))
      .rejects.toThrow(/conflict/);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('rejects repeated begin and treats exact ACK replay as idempotent without additional provenance', async () => {
    const begin = request();
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(true);
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(false);
    await handleProtectedToolObjects(ack(begin), context());
    expect((await handleProtectedToolObjects(ack(begin), context())).allowed).toBe(true);
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(false);
    expect(records()).toMatchObject([{ status: 'delivered', objects: [object] }]);
  });

  it('permits only one winner for overlapping begins of the same operation', async () => {
    const begin = request();
    const results = await Promise.all([handleProtectedToolObjects(begin, context()), handleProtectedToolObjects(begin, context())]);
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(records()).toHaveLength(1);
  });

  it.each(['version', 'generation', 'identity', 'command', 'method', 'url'] as const)('rejects bound-operation %s mutation without rearming it', async field => {
    const begin = request(); await handleProtectedToolObjects(begin, context());
    const changed = structuredClone(begin);
    if (field === 'version') changed.revision.version++;
    if (field === 'generation') changed.revision.generationId = 'generation_b';
    if (field === 'identity') changed.resourceIdentity = 'user';
    if (field === 'command') changed.command = 'docs/+other';
    if (field === 'method') changed.method = 'PUT';
    if (field === 'url') changed.url += '/children';
    await expect(handleProtectedToolObjects(changed, context())).rejects.toThrow(/conflict/);
    expect(records()).toHaveLength(1);
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it('keeps distinct approved write intents under one operation independently reserved and settled', async () => {
    const begin = request(); await handleProtectedToolObjects(begin, context());
    const changed = { ...begin, url: `${begin.url}/children`, intentHash: 'b'.repeat(64) };
    expect((await handleProtectedToolObjects(changed, context())).allowed).toBe(true);
    expect((await handleProtectedToolObjects(changed, context())).allowed).toBe(false);
    expect(records()).toHaveLength(2);
    await handleProtectedToolObjects(ack(changed), context());
    expect(restart().status(source, receipt(changed)).status).toBe('delivered');
    expect(restart().status(source, receipt(begin)).status).toBe('pending');
  });

  it.each(['begin', 'ack'] as const)('rechecks authority after the %s permission await', async phase => {
    const begin = request();
    if (phase === 'ack') await handleProtectedToolObjects(begin, context());
    canEdit.mockImplementationOnce(async () => { live = false; return true; });
    expect((await handleProtectedToolObjects(phase === 'ack' ? ack(begin) : begin, context())).allowed).toBe(false);
    expect(restart().status(source, receipt(begin)).status).toBe(phase === 'ack' ? 'pending' : 'not_found');
  });

  it.each(['begin', 'ack'] as const)('expires the %s attempt while canEdit is awaiting', async phase => {
    const begin = request();
    if (phase === 'ack') await handleProtectedToolObjects(begin, context());
    canEdit.mockImplementationOnce(async () => { vi.advanceTimersByTime(20_001); return true; });
    expect((await handleProtectedToolObjects(phase === 'ack' ? ack(begin) : begin, context())).allowed).toBe(false);
    expect(restart().status(source, receipt(begin)).status).toBe(phase === 'ack' ? 'pending' : 'not_found');
  });

  it('does not consume changed request fields while a permission callback is waiting', async () => {
    const begin = request();
    canEdit.mockImplementationOnce(async () => { begin.object!.id = 'doc_other'; begin.revision.version++; return true; });
    expect((await handleProtectedToolObjects(begin, context())).allowed).toBe(true);
    expect(restart().isObjectProtected(object)).toBe(true);
    expect(restart().isObjectProtected({ kind: 'document', id: 'doc_other' })).toBe(false);
  });

  it.each([
    { body: undefined }, { body: null }, { body: '{}' }, { method: 'GET' }, { method: 'DELETE' },
    { deadlineMs: 0 }, { deadlineMs: Number.MAX_SAFE_INTEGER }, { revision: { version: 0, generationId: 'generation' } },
    { revision: { version: 1, generationId: '../generation' } }, { resourceIdentity: 'machine' },
    { url: 'https://foreign.example/open-apis/docx/v1/documents/doc_private/blocks' },
    { url: `${origin}/open-apis/docx/v1/documents/doc_private/blocks?token=secret` },
    { url: `${origin}/open-apis/docx/v1/documents/doc_private/blocks#fragment` },
    { url: 'https://user:password@open.feishu.cn/open-apis/docx/v1/documents/doc_private' },
    { url: `${origin}/open-apis/drive/v1/permissions/doc_private/public` },
    { url: `${origin}/open-apis/im/v1/messages` },
    { url: `${origin}/open-apis/docx/v1/documents/doc_other/blocks` },
    { object: { kind: 'base', id: 'doc_private' } }, { object: undefined },
    { caller: { ...caller, unionId: 'on_attacker' } }, { providerAck: { code: 0, objectId: 'doc_private' } },
  ])('rejects malformed/no-body/foreign execution descriptors %j', async change => {
    await expect(handleProtectedToolObjects(request(change as Partial<ProtectedToolObjectsRequest>), context())).rejects.toThrow();
    expect(records()).toHaveLength(0);
    expect(canEdit).not.toHaveBeenCalled();
  });

  it.each([null, undefined, {}, { action: 'objects.begin' }])('rejects missing request schema %j without storage', async value => {
    await expect(handleProtectedToolObjects(value as ProtectedToolObjectsRequest, context())).rejects.toThrow();
    expect(records()).toHaveLength(0);
  });
});
