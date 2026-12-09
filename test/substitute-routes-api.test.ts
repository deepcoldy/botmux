import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { canUseSubstituteRouteBot, handleSubstituteRoutesApi } from '../src/dashboard/substitute-routes-api.js';
import { PROTECTED_RESULT_PLACEHOLDER, ProtectedResultStore } from '../src/services/protected-result-store.js';
import { admitSubstituteRoute, recordSubstituteRoute, recordSubstituteRouteReply } from '../src/services/substitute-route-audit.js';

const apiMessage = (message_id: string, chat_id: string, text: string, deleted = false) => ({
  message_id, chat_id, deleted, msg_type: 'text', body: { content: JSON.stringify({ text }) },
});
const providerResult = (...items: ReturnType<typeof apiMessage>[]) => ({ code: 0, data: { items } });

it('limits Dashboard source and reply lookup to an audit row belonging to the requested bot and host owner', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'substitute-routes-api-'));
  try {
    const first = { larkAppId: 'cli_first', larkAppSecret: '', clientAssertion: { command: 'printf', args: ['assertion-token'] } };
    const second = { larkAppId: 'cli_second', larkAppSecret: 'dummy' };
    recordSubstituteRoute(dataDir, first.larkAppId, { chatId: 'oc_group', messageId: 'om_question', reason: 'classifier_handle', ignored: false });
    admitSubstituteRoute(dataDir, first.larkAppId, 'oc_group', 'om_question', 'session-a', 'turn-a');
    recordSubstituteRouteReply(dataDir, first.larkAppId, 'oc_group', 'session-a', 'turn-a', 'om_reply');
    const readMessage = vi.fn(async (messageId: string) => messageId === 'om_question'
      ? providerResult(apiMessage('om_question', 'oc_other', 'Different group'))
      : providerResult(apiMessage('om_reply', 'oc_group', 'Answer')));
    const createMessageReader = vi.fn(() => readMessage);
    const deps = {
      dataDir, createMessageReader, findBot: (appId: string) => [first, second].find(bot => bot.larkAppId === appId),
    };
    const request = async (path: string, isHostOwner: boolean, method = 'GET') => {
      const res = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() };
      await handleSubstituteRoutesApi({ method } as any, res as any, new URL(`http://localhost/api/bots/${path}`), { ...deps, isHostOwner });
      expect(res.setHeader).toHaveBeenCalledWith('cache-control', 'no-store');
      return { status: res.writeHead.mock.calls[0][0], body: JSON.parse(res.end.mock.calls[0][0]) };
    };
    expect((await request('cli_first/substitute-routes/om_question', false)).status).toBe(403);
    expect((await request('cli_first/substitute-routes', false)).status).toBe(403);
    expect((await request('cli_first/substitute-routes/om_question', true, 'POST')).status).toBe(405);
    expect((await request('cli_second/substitute-routes/om_question', true)).status).toBe(404);
    expect((await request('cli_first/substitute-routes/om_reply', true)).status).toBe(404);
    expect((await request('cli_first/substitute-routes?status=invalid', true)).status).toBe(400);
    expect((await request('cli_first/substitute-routes?cursor=1.5', true)).status).toBe(400);
    expect((await request('cli_first/substitute-routes?status=answered', true)).body.rows).toMatchObject([{ status: 'answered' }]);
    expect(createMessageReader).not.toHaveBeenCalled();
    const detail = (await request('cli_first/substitute-routes/om_question', true)).body;
    expect(detail.source).toBeNull();
    expect(detail.reply).toMatchObject({ text: 'Answer' });
    expect(createMessageReader).toHaveBeenCalledExactlyOnceWith(first);
    expect(createMessageReader.mock.calls[0]?.[0]).toMatchObject({ clientAssertion: { command: 'printf', args: ['assertion-token'] } });
    expect(readMessage.mock.calls).toEqual([['om_question'], ['om_reply']]);

    const protectedResults = new ProtectedResultStore(dataDir);
    const context = {
      appId: first.larkAppId, pluginId: 'example', sessionId: 'session-a', turnId: 'om_question',
      ownerUnionId: 'on_example', chatId: 'oc_group',
    };
    protectedResults.begin(context, 'example-delivery', '0'.repeat(64));
    protectedResults.update(context, 'example-delivery', { message: { messageId: 'om_reply', kind: 'primary' }, status: 'delivered' });
    readMessage.mockImplementation(async messageId => messageId === 'om_question'
      ? providerResult(apiMessage('om_question', 'oc_group', 'Deleted', true))
      : providerResult(apiMessage('om_reply', 'oc_group', 'Protected content')));
    const protectedDetail = (await request('cli_first/substitute-routes/om_question', true)).body;
    expect(protectedDetail.source).toBeNull();
    expect(protectedDetail.reply).toMatchObject({ text: PROTECTED_RESULT_PLACEHOLDER });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

it('admits hosted route readers only with their own persisted hosted credential', () => {
  expect(canUseSubstituteRouteBot({ larkAppId: 'cli_direct', larkAppSecret: 'secret' })).toBe(true);
  expect(canUseSubstituteRouteBot({
    larkAppId: 'cli_assert', larkAppSecret: '', clientAssertion: { command: 'printf' },
  })).toBe(true);
  expect(canUseSubstituteRouteBot({
    larkAppId: 'cli_hosted', larkAppSecret: '',
    larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: '/private/hosted.json' },
  })).toBe(true);
  expect(canUseSubstituteRouteBot({
    larkAppId: 'cli_missing', larkAppSecret: '',
    larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
  })).toBe(false);
  expect(canUseSubstituteRouteBot({ larkAppId: 'local_only', larkAppSecret: '', apiOnly: true })).toBe(false);
});
