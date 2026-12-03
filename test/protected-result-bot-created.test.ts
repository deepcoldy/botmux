import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';

const context: ProtectedResultContext = { appId: 'cli_creator', pluginId: 'private-operation', sessionId: 'session_create',
  turnId: 'om_create', ownerUnionId: 'on_owner', chatId: 'oc_original' };
const object = { kind: 'document' as const, id: 'base_original' };
const roots: string[] = [];
function fixture(options: ConstructorParameters<typeof ProtectedResultStore>[1] = {}) {
  const root = mkdtempSync(join(tmpdir(), 'protected-created-')); roots.push(root);
  const store = new ProtectedResultStore(root, options);
  store.begin(context, 'receipt_create', 'c'.repeat(64));
  store.registerObject(context, 'receipt_create', object);
  return { root, store };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('host-recorded bot-created original provenance', () => {
  it('requires registered pending objects, becomes authority only after completion and survives restart', () => {
    const { root, store } = fixture();
    expect(store.isBotCreatedObject(context, object)).toBe(false);
    store.registerBotCreatedObject(context, 'receipt_create', object.id);
    store.registerBotCreatedObject(context, 'receipt_create', object.id);
    expect(store.isBotCreatedObject(context, object)).toBe(false);
    store.completeObjects(context, 'receipt_create');
    const restarted = new ProtectedResultStore(root);
    expect(restarted.isBotCreatedObject(context, object)).toBe(true);
    expect(() => restarted.checkObjectReadable(object)).toThrow();
    expect(restarted.completedFinal(context.appId, context.sessionId, context.turnId)).toBeUndefined();
    expect(() => restarted.registerBotCreatedObject(context, 'receipt_create', object.id)).not.toThrow();
    const directory = join(root, 'protected-results-v1');
    const value = JSON.parse(readFileSync(join(directory, readdirSync(directory).find(name => name.endsWith('.json'))!), 'utf8'));
    expect(Object.values(value.deliveries)).toEqual([expect.objectContaining({ botCreatedObjects: [object.id] })]);
  });

  it('scopes creation to application, session and owner while allowing subsequent turns and chats without copying provenance', () => {
    const { root, store } = fixture(); store.registerBotCreatedObject(context, 'receipt_create', object.id);
    store.completeObjects(context, 'receipt_create');
    expect(store.isBotCreatedObject({ ...context, chatId: 'oc_new', turnId: 'om_next', pluginId: 'other-operation' }, object)).toBe(true);
    for (const override of [{ appId: 'cli_other' }, { sessionId: 'session_other' }, { ownerUnionId: 'on_other' }]) {
      expect(store.isBotCreatedObject({ ...context, ...override }, object)).toBe(false);
    }
    expect(store.isBotCreatedObject(context, { ...object, id: 'base_other' })).toBe(false);
    expect(store.isBotCreatedObject(context, { kind: 'resource', id: object.id })).toBe(false);
    expect(readdirSync(join(root, 'protected-results-v1')).filter(name => name.endsWith('.json'))).toHaveLength(1);
  });

  it('does not treat existing protected originals as bot-created and rejects unregistered or wrong-kind markers', () => {
    const { store } = fixture();
    expect(() => store.registerBotCreatedObject(context, 'receipt_create', 'base_unregistered')).toThrow(/unregistered/);
    store.registerObject(context, 'receipt_create', { kind: 'resource', id: 'resource_original' });
    expect(() => store.registerBotCreatedObject(context, 'receipt_create', 'resource_original')).toThrow(/unregistered/);
    store.completeObjects(context, 'receipt_create');
    expect(store.isBotCreatedObject(context, object)).toBe(false);
    expect(() => store.registerBotCreatedObject(context, 'receipt_create', object.id)).toThrow(/not_pending/);
  });

  it('cannot mint creation authority for unknown deliveries or erase registered creation through abort', () => {
    const { store } = fixture(); store.update(context, 'receipt_create', { status: 'unknown' });
    expect(() => store.registerBotCreatedObject(context, 'receipt_create', object.id)).toThrow(/not_pending/);
    store.completeObjects(context, 'receipt_create');
    expect(store.isBotCreatedObject(context, object)).toBe(false);
    const other = fixture(); other.store.registerBotCreatedObject(context, 'receipt_create', object.id);
    expect(() => other.store.update(context, 'receipt_create', { status: 'aborted' })).toThrow(/abort_after_effect/);
    expect(other.store.isBotCreatedObject(context, object)).toBe(false);
  });

  it('fails closed after marker or completion persistence fails, rather than inventing creation authority', () => {
    let fail = false;
    const { root, store } = fixture({ persist(path, content) {
      if (fail) throw new Error('disk unavailable');
      atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
    } });
    fail = true;
    expect(() => store.registerBotCreatedObject(context, 'receipt_create', object.id)).toThrow();
    expect(new ProtectedResultStore(root).isBotCreatedObject(context, object)).toBe(false);
    fail = false; store.registerBotCreatedObject(context, 'receipt_create', object.id); fail = true;
    expect(() => store.completeObjects(context, 'receipt_create')).toThrow();
    const restarted = new ProtectedResultStore(root);
    expect(restarted.isBotCreatedObject(context, object)).toBe(false);
    restarted.completeObjects(context, 'receipt_create');
    expect(restarted.isBotCreatedObject(context, object)).toBe(true);
  });

  it.each([['unregistered'], [object.id, object.id], ['bad/token'], [123], 'base_original', null].map(marker => ({ marker })))('rejects corrupted marker payload $marker', ({ marker }) => {
    const { root, store } = fixture(); store.completeObjects(context, 'receipt_create');
    const directory = join(root, 'protected-results-v1'); const path = join(directory, readdirSync(directory).find(name => name.endsWith('.json'))!);
    const index = JSON.parse(readFileSync(path, 'utf8'));
    (Object.values(index.deliveries)[0] as any).botCreatedObjects = marker;
    writeFileSync(path, JSON.stringify(index), { mode: 0o600 });
    const restarted = new ProtectedResultStore(root);
    expect(() => restarted.hasProtection()).toThrow();
    expect(() => restarted.isBotCreatedObject(context, object)).toThrow();
  });
});
