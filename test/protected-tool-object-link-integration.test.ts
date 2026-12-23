import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleProtectedToolObjects, type ProtectedToolObjectsRequest } from '../src/services/protected-tool-objects.js';
import { deliverProtectedObjectLink } from '../src/services/protected-object-link.js';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, type ProtectedResultContext } from '../src/services/protected-result-store.js';

const roots: string[] = [];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture(kind: 'document' | 'base' = 'document') {
  const root = mkdtempSync(join(tmpdir(), 'object-link-integration-')); roots.push(root);
  let store = new ProtectedResultStore(root);
  let current = true;
  const caller = {appId: 'cli_component', sessionId: 'session_component', openId: 'ou_component', unionId: 'on_component', turnId: 'om_original_turn'};
  const source: ProtectedResultContext = {appId: caller.appId, sessionId: caller.sessionId, ownerUnionId: caller.unionId,
    turnId: caller.turnId, chatId: 'oc_original_chat', rootMessageId: 'om_original_root', pluginId: 'private-lark-objects'};
  const object = {kind, id: kind === 'base' ? 'base_component' : 'doc_component'};
  const url = `https://tenant.feishu.cn/${kind === 'base' ? 'base' : 'docx'}/${object.id}`;
  const begin: ProtectedToolObjectsRequest = {action: 'objects.begin', caller, deadlineMs: Date.now() + 120_000,
    operationId: 'resource-op-11111111-1111-4111-8111-111111111111', revision: {version: 1, generationId: 'generation_one'},
    resourceIdentity: 'bot', command: kind === 'base' ? 'base/+base-create' : 'docs/+create', method: 'POST',
    url: `https://open.feishu.cn/open-apis/${kind === 'base' ? 'base/v3/bases' : 'docx/v1/documents'}`, body: '', intentHash: 'a'.repeat(64)};
  const ack: ProtectedToolObjectsRequest = {...begin, action: 'objects.ack', object, providerAck: {code: 0, objectId: object.id}};
  const deliveryId = sha(JSON.stringify([begin.operationId, begin.intentHash]));
  const canEdit = vi.fn(async () => false);
  const ensureCreatorReadable = vi.fn(async () => true);
  const resolveUrl = vi.fn(async (): Promise<string | undefined> => url);
  const send = vi.fn(async (_card: string, _type: 'interactive', _uuid: string) => 'om_original_link');
  const context = () => ({caller, chatId: source.chatId, rootMessageId: source.rootMessageId, origin: 'https://open.feishu.cn',
    store, isCurrent: () => current, canEdit, ensureCreatorReadable,
    deliverLink: (target: typeof object) => {
      expect(store.status(source, deliveryId).status).toBe('delivered');
      expect(store.isBotCreatedObject(source, {kind: 'document', id: object.id})).toBe(true);
      return deliverProtectedObjectLink({object: target, context: source, store, isCurrent: () => current, resolveUrl, send});
    }});
  return {begin, ack, object, url, source, deliveryId, canEdit, ensureCreatorReadable, resolveUrl, send, context,
    store: () => store, restart: () => {store = new ProtectedResultStore(root);}, revoke: () => {current = false;}};
}
afterEach(() => {for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});});

describe('protected object ACK to source-topic link bridge', () => {
  it.each(['document', 'base'] as const)('registers a bot-created %s before delivering one protected ID-only link', async kind => {
    const f = fixture(kind);
    expect((await handleProtectedToolObjects(f.begin, f.context())).allowed).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(true);
    expect(f.ensureCreatorReadable).toHaveBeenCalledWith(f.object);
    expect(f.canEdit).not.toHaveBeenCalled();
    const [card, type] = f.send.mock.calls[0];
    expect(type).toBe('interactive');
    const elements = JSON.parse(card).body.elements as Array<{tag: string; content: string}>;
    const markdown = elements.filter(element => element.tag === 'markdown').map(element => element.content).join('\n');
    expect([...markdown.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map(match => match[1])).toEqual([f.url]);
    expect(card.split(f.url)).toHaveLength(2);
    expect(card).not.toMatch(/CANARY|title|records|rows|columns|ou_component|on_component/);
    const original = {message_id: 'om_original_link', chat_id: f.source.chatId, msg_type: 'interactive', body: {content: card}};
    expect(f.store().redactMessage(original).body?.content).toContain(PROTECTED_RESULT_PLACEHOLDER);
    const copy = {...original, message_id: 'om_manual_copy', chat_id: 'oc_other'};
    expect(f.store().redactMessage(copy)).toBe(copy);
    f.restart();
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.resolveUrl).toHaveBeenCalledTimes(1);
  });

  it('retries metadata lookup after failed link resolution while preserving completed object registration', async () => {
    const f = fixture();
    await handleProtectedToolObjects(f.begin, f.context());
    f.resolveUrl.mockRejectedValueOnce(new Error('CANARY_PROVIDER_FAILURE'));
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(false);
    expect(f.store().status(f.source, f.deliveryId).status).toBe('delivered');
    expect(f.store().isObjectProtected({kind: 'document', id: f.object.id})).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    f.restart();
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('never duplicates a provider send after lost ACK and restart', async () => {
    const f = fixture('base');
    await handleProtectedToolObjects(f.begin, f.context());
    f.send.mockRejectedValueOnce(new Error('CANARY_SEND_ACK_LOST'));
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(false);
    expect(f.store().status(f.source, f.deliveryId).status).toBe('delivered');
    f.restart();
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(false);
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('does not emit a link when the explicit readable check or current turn fails', async () => {
    const f = fixture();
    await handleProtectedToolObjects(f.begin, f.context());
    f.ensureCreatorReadable.mockResolvedValueOnce(false);
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(false);
    expect(f.resolveUrl).not.toHaveBeenCalled();
    f.resolveUrl.mockImplementation(async () => {f.revoke(); return f.url;});
    expect((await handleProtectedToolObjects(f.ack, f.context())).allowed).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
  });
});
