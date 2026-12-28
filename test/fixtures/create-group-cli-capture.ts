import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';
import { appendFileSync, writeFileSync } from 'node:fs';

let profileReads = 0;

// Test-only fixture that intercepts @larksuiteoapi/node-sdk HTTP calls and then
// executes the real `src/cli.ts` entrypoint so `botmux create-group` can be
// verified end-to-end without making real Feishu API requests.
const shareLinkMode = process.env.BOTMUX_TEST_SHARE_LINK_MODE ?? 'ok';
const peerBotOpenId = process.env.BOTMUX_TEST_PEER_BOT_OPEN_ID ?? 'ou_peer_obs';
async function unbindForInterleavingTest(trigger: 'members' | 'second-profile') {
  const enabled = trigger === 'members'
    ? process.env.BOTMUX_TEST_UNBIND_BEFORE_KICKOFF === '1'
    : process.env.BOTMUX_TEST_UNBIND_ON_SECOND_PROFILE === '1' && profileReads === 1;
  if (!enabled) return;
  const { unbindOncall } = await import('../../src/services/oncall-store.js');
  await unbindOncall(process.env.BOTMUX_TEST_UNBIND_APP_ID ?? 'cli_task_worker', 'oc_cli_created');
}

async function nextLiveBotProfile() {
  await unbindForInterleavingTest('second-profile');
  const names = (process.env.BOTMUX_TEST_LIVE_BOT_NAME ?? 'Peer Bot').split('|');
  const appName = names[Math.min(profileReads, names.length - 1)]!;
  profileReads++;
  return { open_id: peerBotOpenId, app_name: appName };
}

// The unified direct request executor uses global fetch rather than the SDK
// axios adapter for tenant credentials and /bot/v3/info. Intercept only those
// two endpoints; Steward IPC and every other fetch stay on the real transport.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const rawUrl = input instanceof Request ? input.url : String(input);
  const url = new URL(rawUrl, 'https://open.feishu.cn');
  if (url.pathname.endsWith('/auth/v3/tenant_access_token/internal')) {
    return Response.json({ code: 0, tenant_access_token: 't-fake-token', expire: 7200 });
  }
  if (url.pathname.endsWith('/bot/v3/info') || url.pathname.endsWith('/bot/v3/info/')) {
    return Response.json({ code: 0, bot: await nextLiveBotProfile() });
  }
  return originalFetch(input, init);
};

(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const rawUrl = String(config?.url ?? '');
  const url = new URL(rawUrl, 'https://open.feishu.cn');
  const method = String(config?.method ?? 'GET').toUpperCase();
  const path = url.pathname;
  if (process.env.BOTMUX_TEST_TRACE_HTTP === '1') console.error(`HTTP_TRACE_REQUEST ${method} ${path}`);
  if (process.env.BOTMUX_TEST_GROUP_FLOW_FILE
    && ((method === 'POST' && (path.endsWith('/im/v1/chats') || path.endsWith('/members')))
      || (method === 'PUT' && /\/im\/v1\/chats\/[^/]+$/.test(path)))) {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    appendFileSync(process.env.BOTMUX_TEST_GROUP_FLOW_FILE, `${JSON.stringify({ method, path, params: config.params, body })}\n`);
  }
  let data: any;

  if (path.endsWith('/auth/v3/tenant_access_token/internal')) {
    data = { code: 0, tenant_access_token: 't-fake-token', expire: 7200 };
  } else if (method === 'POST' && path.endsWith('/im/v1/chats')) {
    if (process.env.BOTMUX_TEST_CREATE_CHAT_MODE === 'throw') {
      throw new Error('simulated create-chat failure');
    }
    data = process.env.BOTMUX_TEST_CREATE_CHAT_MODE === 'missing-id'
      ? { code: 0, data: {} }
      : { code: 0, data: { chat_id: 'oc_cli_created', invalid_id_list: [] } };
    if (process.env.BOTMUX_TEST_TAMPER_BOTS_AFTER_CREATE === '1') {
      writeFileSync(process.env.BOTS_CONFIG!, '{broken');
    }
  } else if (method === 'POST' && path.endsWith('/members')) {
    data = { code: 0, data: { invalid_id_list: [] } };
  } else if (method === 'PUT' && /\/im\/v1\/chats\/[^/]+$/.test(path)
    && process.env.BOTMUX_TEST_TRANSFER_OWNER_MODE === 'fail') {
    data = { code: 232999, msg: 'simulated owner transfer failure' };
  } else if (method === 'POST' && path.endsWith('/link')) {
    if (shareLinkMode === 'throw') {
      throw new Error('simulated post-create transport failure');
    }
    if (shareLinkMode === 'error') {
      data = { code: 99991672, msg: 'permission_denied' };
    } else {
      data = {
        code: 0,
        data: { share_link: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=tok_cli' },
      };
    }
  } else if (method === 'GET' && path.endsWith('/members/is_in_chat')) {
    data = { code: 0, data: { is_in_chat: true } };
  } else if (method === 'GET' && path.endsWith('/members/bots')) {
    await unbindForInterleavingTest('members');
    data = {
      code: 0,
      data: {
        items: [
          { bot_id: 'ou_creator_obs', bot_name: 'claude-code' },
          { bot_id: peerBotOpenId, bot_name: 'codex' },
        ],
      },
    };
  } else if (method === 'POST' && path.endsWith('/im/v1/messages')) {
    const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
    if (process.env.BOTMUX_TEST_CAPTURE_SEND === '1') {
      console.error('CAPTURE_SEND=' + JSON.stringify(body));
    }
    data = { code: 0, data: { message_id: 'om_cli_kickoff_1' } };
  } else if (method === 'GET' && path.endsWith('/contact/v3/users/on_owner')) {
    data = process.env.BOTMUX_TEST_OWNER_UNRESOLVED === '1'
      ? { code: 0, data: {} }
      : { code: 0, data: { user: { open_id: 'ou_owner' } } };
  } else if (method === 'GET' && /\/bot\/v3\/info\/?$/.test(path)) {
    data = { code: 0, bot: await nextLiveBotProfile() };
  } else if (method === 'GET' && /\/im\/v1\/chats\/[^/]+$/.test(path) && process.env.BOTMUX_TEST_BOT_COUNT) {
    data = { code: 0, data: { bot_count: Number(process.env.BOTMUX_TEST_BOT_COUNT) } };
  } else {
    data = { code: 0, data: {} };
  }

  if (process.env.BOTMUX_TEST_TRACE_HTTP === '1') console.error(`HTTP_TRACE_RESPONSE ${method} ${path} ${JSON.stringify(data)}`);
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

await import('../../src/cli.js');
