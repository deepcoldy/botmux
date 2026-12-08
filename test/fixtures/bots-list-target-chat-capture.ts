import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';

// Test-only SDK transport: execute the real CLI without any external Lark request.
const mode = process.env.BOTMUX_TEST_ROSTER_MODE ?? 'success';

(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const rawUrl = String(config?.url ?? '');
  const url = new URL(rawUrl, 'https://open.feishu.cn');
  const method = String(config?.method ?? 'GET').toUpperCase();
  const path = url.pathname;
  let data: any;

  if (path.endsWith('/auth/v3/tenant_access_token/internal')) {
    data = { code: 0, tenant_access_token: 't-fake-token', expire: 7200 };
  } else if (method === 'GET' && path.endsWith('/members/is_in_chat')) {
    const chatId = decodeURIComponent(path.split('/chats/')[1]!.split('/members/')[0]!);
    console.error(`IS_IN_CHAT=${chatId}`);
    data = { code: 0, data: { is_in_chat: mode === 'not-member' ? false : true } };
  } else if (method === 'GET' && path.endsWith('/members/bots')) {
    const chatId = decodeURIComponent(path.split('/chats/')[1]!.split('/members/')[0]!);
    console.error(`ROSTER_LOOKUP=${chatId}`);
    if (mode === 'api-error' || mode === 'not-member') {
      data = { code: 230002, msg: 'bot is not in the chat' };
    } else {
      data = {
        code: 0,
        data: {
          items: [
            { bot_id: 'ou_caller_observer', bot_name: 'Steward Bot' },
            { bot_id: 'ou_worker_observer', bot_name: 'Worker Bot' },
          ],
        },
      };
    }
  } else {
    data = { code: 0, data: {} };
  }

  return { data, status: 200, statusText: 'OK', headers: {}, config };
};

await import('../../src/cli.js');
