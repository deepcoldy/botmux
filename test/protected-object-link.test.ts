import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliverProtectedObjectLink } from '../src/services/protected-object-link.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';

const roots: string[] = [];
const context: ProtectedResultContext = {appId: 'cli_component', pluginId: 'data-mcp', sessionId: 'session_component',
  ownerUnionId: 'on_component', turnId: 'om_original_turn', chatId: 'oc_original_topic', rootMessageId: 'om_original_root'};
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'protected-object-link-')); roots.push(root);
  const store = new ProtectedResultStore(root);
  store.begin(context, 'object-receipt', 'a'.repeat(64));
  store.registerObject(context, 'object-receipt', {kind: 'document', id: 'doc_component'});
  store.completeObjects(context, 'object-receipt');
  const input = {object: {kind: 'document' as const, id: 'doc_component'}, context, store,
    isCurrent: vi.fn(() => true), resolveUrl: vi.fn(async (): Promise<string | undefined> => 'https://tenant.feishu.cn/docx/doc_component'),
    send: vi.fn(async (_card: string, _type: 'interactive', _uuid: string) => 'om_link_receipt')};
  return {root, store, input};
}
afterEach(() => {for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});});

describe('protected object link delivery', () => {
  it('sends a fixed link-only card, marks the exact original and leaves manual copies ordinary', async () => {
    const {store, input, root} = fixture();
    expect(await deliverProtectedObjectLink(input)).toBe(true);
    const [card, type, uuid] = input.send.mock.calls[0];
    expect(type).toBe('interactive');
    expect(uuid).toMatch(/^prd_/);
    const elements = JSON.parse(card).body.elements as Array<{tag: string; content: string}>;
    const markdown = elements.filter(element => element.tag === 'markdown').map(element => element.content).join('\n');
    expect([...markdown.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map(match => match[1])).toEqual(['https://tenant.feishu.cn/docx/doc_component']);
    expect(card).not.toMatch(/PRIVATE|CANARY|title|records|rows|columns/);
    const raw = {message_id: 'om_link_receipt', chat_id: context.chatId, msg_type: 'interactive', body: {content: card}};
    // R12 title-only projection: a delivered data-mcp card is redacted to the
    // real card header title (or the explicit no-title fallback for this
    // titleless link card). The doc link and card body must not reach the
    // outer model through message redaction.
    const redactedContent = store.redactMessage(raw).body?.content ?? '';
    expect(redactedContent).toContain('[查数结果卡标题]');
    expect(redactedContent).not.toContain('doc_component');
    expect(redactedContent).not.toContain('https://tenant.feishu.cn');
    const copy = {...raw, message_id: 'om_manual_copy', chat_id: 'oc_other'};
    expect(store.redactMessage(copy)).toBe(copy);
    expect(store.isObjectProtected({kind: 'document', id: input.object.id})).toBe(true);
    const indexes = readdirSync(join(root, 'protected-results-v1')).filter(name => name.endsWith('.json'));
    const records = indexes.flatMap(name => Object.values(JSON.parse(readFileSync(join(root, 'protected-results-v1', name), 'utf8')).deliveries)) as Array<{context: ProtectedResultContext}>;
    expect(records.some(record => record.context.responseKind === 'auxiliary')).toBe(true);
  });

  it('returns the existing receipt after retry/restart without fetching or sending again', async () => {
    const {input, root} = fixture();
    expect(await deliverProtectedObjectLink(input)).toBe(true);
    expect(await deliverProtectedObjectLink({...input, store: new ProtectedResultStore(root),
      resolveUrl: async () => {throw new Error('metadata unavailable');}})).toBe(true);
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(input.resolveUrl).toHaveBeenCalledTimes(1);
    expect(await deliverProtectedObjectLink({...input, context: {...context, turnId: 'om_next_turn'}})).toBe(true);
    expect(input.send).toHaveBeenCalledTimes(2);
  });

  it('supports provider Base URLs without titles/names or synthesized tenant hosts', async () => {
    const {input} = fixture();
    expect(await deliverProtectedObjectLink({...input, object: {kind: 'base', id: 'base_component'},
      resolveUrl: async () => 'https://tenant.larksuite.com/base/base_component'})).toBe(true);
    const elements = JSON.parse(input.send.mock.calls[0][0]).body.elements as Array<{tag: string; content: string}>;
    const markdown = elements.filter(element => element.tag === 'markdown').map(element => element.content).join('\n');
    expect([...markdown.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map(match => match[1])).toEqual(['https://tenant.larksuite.com/base/base_component']);
    expect(markdown.split('https://tenant.larksuite.com/base/base_component')).toHaveLength(2);
    expect(input.send.mock.calls[0][0]).not.toMatch(/PRIVATE|CANARY|title|records|rows|columns/);
  });

  it('coalesces overlapping ACK callbacks into one protected send', async () => {
    const {input} = fixture();
    const attempts = await Promise.all([deliverProtectedObjectLink(input), deliverProtectedObjectLink(input)]);
    expect(attempts).toContain(true);
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(await deliverProtectedObjectLink(input)).toBe(true);
  });

  it.each([undefined, '', 'https://evil.example/docx/doc_component', 'http://tenant.feishu.cn/docx/doc_component',
    'https://tenant.feishu.cn.evil.example/docx/doc_component', 'https://user:pass@tenant.feishu.cn/docx/doc_component',
    'https://tenant.feishu.cn:444/docx/doc_component', 'https://tenant.feishu.cn/docx/doc_other',
    'https://tenant.feishu.cn/base/doc_component', 'https://tenant.feishu.cn/docx/doc_component?title=PRIVATE',
    'https://tenant.feishu.cn/docx/doc_component#PRIVATE', 'https://tenant.feishu.cn/docx/%64oc_component',
    'https://tenant.feishu.cn/docx/doc_component/../doc_component', 'https://tenant.feishu.cn/docx/doc_component)',
    'https://tenant.feishu.cn/docx/doc_component\n'])('fails closed without a matching canonical provider URL %s', async value => {
    const {input} = fixture();
    input.resolveUrl.mockResolvedValue(value);
    expect(await deliverProtectedObjectLink(input)).toBe(false);
    expect(input.send).not.toHaveBeenCalled();
  });

  it('allows retry after metadata failure, without altering completed object registration', async () => {
    const {input, store} = fixture();
    input.resolveUrl.mockRejectedValueOnce(new Error('provider failure'));
    expect(await deliverProtectedObjectLink(input)).toBe(false);
    expect(store.status(context, 'object-receipt').status).toBe('delivered');
    expect(await deliverProtectedObjectLink(input)).toBe(true);
    expect(input.send).toHaveBeenCalledTimes(1);
  });

  it('keeps a lost send ACK uncertain across restart and never duplicates it', async () => {
    const {input, root} = fixture();
    input.send.mockRejectedValueOnce(new Error('accepted but ACK lost'));
    expect(await deliverProtectedObjectLink(input)).toBe(false);
    expect(await deliverProtectedObjectLink({...input, store: new ProtectedResultStore(root)})).toBe(false);
    expect(input.send).toHaveBeenCalledTimes(1);
  });

  it('checks current task before metadata and after its wait', async () => {
    const {input} = fixture();
    input.isCurrent.mockReturnValue(false);
    expect(await deliverProtectedObjectLink(input)).toBe(false);
    expect(input.resolveUrl).not.toHaveBeenCalled();
    input.isCurrent.mockReturnValue(true);
    input.resolveUrl.mockImplementation(async () => {input.isCurrent.mockReturnValue(false); return 'https://tenant.feishu.cn/docx/doc_component';});
    expect(await deliverProtectedObjectLink(input)).toBe(false);
    expect(input.send).not.toHaveBeenCalled();
  });
});
