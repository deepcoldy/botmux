import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { existsSync, unlinkSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tsImport } from 'tsx/esm/api';

const SECRET = 'SYNTHETIC_PROTECTED_RELAY_BODY';
console.error(process.env.BOTMUX_PROTECTED_SESSION_TOOL_READ === '1'
  ? 'CAPTURE_READ_MODE=host-protected' : 'CAPTURE_READ_MODE=direct');
console.error(`CAPTURE_RELAY_SHAPE=${JSON.stringify({ relay: process.env.BOTMUX_SEND_RELAY,
  marker: process.env.BOTMUX_SEND_RELAY ? existsSync(`${process.env.BOTMUX_SEND_RELAY}/.botmux-session-tools`) : false,
  credential: existsSync(`${process.env.SESSION_DATA_DIR}/../bots/cli_protected_test/send-cred.json`),
  sessionDb: existsSync(`${process.env.SESSION_DATA_DIR}/session-stores/cli_protected_test/sessions.db`) })}`);
if (process.env.BOTMUX_TEST_DELETE_RELAY_MARKER === '1' && process.env.BOTMUX_SEND_RELAY) {
  unlinkSync(`${process.env.BOTMUX_SEND_RELAY}/.botmux-session-tools`);
}
const OTHER_SECRET = 'SYNTHETIC_OTHER_PROTECTED_BODY';
const chatId = 'oc_test';
const targetId = 'om_protected';
const userText = process.env.BOTMUX_TEST_USER_TEXT ?? '请分析这条消息';
const targetType = process.env.BOTMUX_TEST_TARGET_TYPE ?? 'text';
const body = targetType === 'interactive'
  ? JSON.stringify({ schema: '2.0', header: { title: { tag: 'plain_text', content: '合成查数标题（7 天）' } }, body: { elements: [{ tag: 'markdown', content: SECRET }] } })
  : targetType === 'file'
    ? JSON.stringify({ file_key: 'file_protected', file_name: 'protected.txt' })
    : JSON.stringify({ text: SECRET });
const message = (id, text = SECRET, type = targetType) => ({
  message_id: id, chat_id: chatId, root_id: 'om_root', msg_type: id === targetId ? type : 'text',
  create_time: '1700000000000', sender: { id: 'cli_protected_test', sender_type: 'app' },
  body: { content: id === targetId ? body : JSON.stringify({ text }) },
  ...(id === targetId ? { card_json: { private: SECRET } } : {}),
});
const original = {
  message_id: 'om_protected_turn', chat_id: chatId, parent_id: targetId, msg_type: 'text',
  create_time: '1700000000001', sender: { id: 'ou_requester', sender_type: 'user' },
  body: { content: JSON.stringify({ text: userText }) },
};

(defaultHttpInstance).defaults.adapter = async (config) => {
  const url = new URL(config.url, 'https://open.feishu.cn');
  const method = String(config.method).toUpperCase();
  let data;
  if (url.pathname.includes('/auth/')) data = { code: 0, tenant_access_token: 'synthetic-tenant', expire: 7200 };
  else if (url.pathname.includes('/resources/file_protected')) {
    return { data: Readable.from([Buffer.from('SYNTHETIC_PROTECTED_ATTACHMENT')]), status: 200,
      statusText: 'OK', headers: {}, config };
  } else if (url.pathname === '/open-apis/im/v1/messages') {
    data = { code: 0, data: { has_more: false, page_token: '', items: [message(targetId), message('om_other', OTHER_SECRET)] } };
    if (targetType === 'merge_forward') data.data.items.push({ ...message('om_forward'), msg_type: 'merge_forward', body: { content: '{}' } });
  } else if (url.pathname.includes('/im/v1/messages/')) {
    const id = decodeURIComponent(url.pathname.split('/').at(-1));
    data = { code: 0, data: { items: [id === original.message_id ? original : message(id, id === 'om_other' ? OTHER_SECRET : SECRET,
      id === targetId ? targetType : 'text')] } };
    if (id === 'om_forward') data.data.items = [
      { ...message(id), msg_type: 'merge_forward', body: { content: '{}' } },
      { ...message('om_child', 'FOREIGN_CHILD_BODY'), upper_message_id: id, chat_id: 'oc_foreign' },
    ];
  } else if (url.pathname.includes('/cardkit/')) data = { code: 999, msg: 'synthetic card merge unavailable' };
  else throw new Error(`Unexpected protected-read SDK request: ${method} ${url.pathname}`);
  if (process.env.BOTMUX_TEST_ROTATE_LOOKUP === '1' && url.pathname.includes('/im/v1/messages')) {
    delete process.env.BOTMUX_TEST_ROTATE_LOOKUP;
    const settings = new URL('../../src/services/group-context-settings-store.ts', import.meta.url).href;
    const { setGroupContextSettings } = globalThis.Bun ? await import(settings) : await tsImport(settings, import.meta.url);
    for (const allowHistoryLookup of [false, true]) {
      await setGroupContextSettings('cli_protected_test', chatId, { allowHistoryLookup }, process.env.SESSION_DATA_DIR);
    }
  }
  if (process.env.BOTMUX_TEST_CAPTURE_HTTP === '1') console.error(`CAPTURE_PROVIDER=${method}:${url.pathname}`);
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === 'open.feishu.cn') {
    if (process.env.BOTMUX_TEST_REVOKE_ON_PERMISSION === '1') {
      const specifier = new URL('../helpers/protected-turn-revocation.ts', import.meta.url).href;
      const { revokeProtectedTurnForTest } = globalThis.Bun
        ? await import(specifier) : await tsImport(specifier, import.meta.url);
      revokeProtectedTurnForTest({ dataDir: process.env.SESSION_DATA_DIR,
        sessionId: 'protected-session', channelId: process.env.BOTMUX_PROTECTED_READ_CHANNEL_ID,
        token: 'b'.repeat(64), turnId: 'om_protected_turn', dispatchAttempt: 1 });
    }
    if (url.pathname.includes('/im/v1/messages/')) {
      const id = decodeURIComponent(url.pathname.split('/').at(-1));
      return new Response(JSON.stringify({ code: 0, data: { items: [{ message_id: id, chat_id: chatId, deleted: false }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ code: 0, data: { auth_result: true } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return originalFetch(input, init);
};

process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
const cliSpecifier = new URL('../../src/cli.ts', import.meta.url).href;
if (globalThis.Bun) await import(cliSpecifier);
else await tsImport(cliSpecifier, import.meta.url);
