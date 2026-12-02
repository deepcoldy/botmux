import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { decideDashboardAuth } from '../src/dashboard/auth.js';
import { handlePrivateGuidance } from '../src/services/private-guidance-lark.js';
import * as lark from '../src/im/lark/client.js';

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: vi.fn(async () => ({ items: [{ chat_id: 'oc_group', msg_type: 'text', body: { content: '{"text":"original question"}' } }] })),
  listThreadMessages: vi.fn(async () => []),
  replyMessage: vi.fn(async () => 'om_receipt'), sendUserMessage: vi.fn(async () => 'om_dm'),
  resolveUserUnionId: vi.fn(async () => ({ unionId: 'on_staff' })),
}));
vi.mock('../src/services/codex-app-threads.js', () => ({
  generatePrivateGuidance: vi.fn(async () => ({ answer: 'staff only', draft: 'answer for group' })),
}));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getDashboardAdminOpenIds: () => ['ou_staff'], getBot: () => ({ config: {} }),
}));

it('keeps private replies in DM, rejects a non-operator, then replies in the original thread once', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', rootMessageId: 'om_original', cliSessionId: randomUUID(), cliInstanceBinding: { codexHome: '/fixture' } } as Session;
  expect(decideDashboardAuth({ method: 'POST', pathname: '/api/sessions/s/private-guidance', hasTokenParam: false,
    presentedToken: undefined, activeToken: 'admin' }).kind).toBe('deny401');
  await expect(handlePrivateGuidance(session, { op: 'open' }, undefined, 'on_member')).rejects.toThrow('值班人员');
  expect(lark.getMessageDetail).not.toHaveBeenCalled();
  const opened = await handlePrivateGuidance(session, { op: 'open' }, undefined, 'on_staff');
  await handlePrivateGuidance(session, { op: 'ask', topic: opened.topic, text: 'internal clue', revision: opened.revision }, 'ou_staff');
  await vi.waitFor(() => expect(lark.sendUserMessage).toHaveBeenCalledWith('app', 'ou_staff', expect.stringContaining('staff only'), 'interactive'));
  expect(lark.replyMessage).not.toHaveBeenCalled();
  const same = await handlePrivateGuidance(session, { op: 'open', topic: opened.topic }, undefined, 'on_staff');
  expect(same.turns[0].input).toBe('internal clue');
  await handlePrivateGuidance(session, { op: 'publish', topic: opened.topic, revision: same.revision }, undefined, 'on_staff');
  expect(lark.replyMessage).toHaveBeenCalledExactlyOnceWith('app', 'om_original', '{"text":"answer for group"}', 'text', true, same.turns[0].id);
});
