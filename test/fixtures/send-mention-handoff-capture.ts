import { defaultHttpInstance } from '@larksuiteoapi/node-sdk';

// Exercise the real `botmux send` against a fake Lark API. Daemon IPC goes to
// the test's own HTTP server through BOTMUX_DAEMON_IPC_PORT.
let memberCalls = 0;
let userMemberCalls = 0;
(defaultHttpInstance as any).defaults.adapter = async (config: any) => {
  const url: string = config.url;
  let data;
  if (url.includes('/auth/')) {
    data = { code: 0, tenant_access_token: 'test-token', expire: 7200 };
  } else if (url.includes('/contact/v3/users/batch_get_id')) {
    data = { code: 0, data: { user_list: [{ email: 'owner@example.test', user_id: 'ou_323704099e07e1f3291c92166ee5a9a8' }] } };
  } else if (url.endsWith('/im/v1/messages') || /\/im\/v1\/messages\/[^/]+\/reply$/.test(url)) {
    console.log('CAPTURE_MESSAGE=' + config.data);
    data = { code: 0, data: { message_id: 'om_handoff_sent' } };
  } else if (url.includes('/members/bots')) {
    memberCalls++;
    console.log(`BOT_MEMBER_CALL=${memberCalls}`);
    const mode = process.env.BOTMUX_TEST_BOT_MEMBER_MODE ?? 'success';
    const fail = mode === 'fail'
      || (mode === 'success-failure' && memberCalls === 2)
      || (mode === 'failure-success' && memberCalls === 1);
    if (fail) throw new Error(`test /members/bots failure on call ${memberCalls}`);
    data = { code: 0, data: { items: [
      { bot_id: 'ou_a1b2c3d4e5f60718293a4b5c6d7e8f90', bot_name: 'R2UnregisteredBot' },
    ] } };
  } else if (/\/im\/v1\/chats\/[^/]+\/members(?:\?|$)/.test(url)) {
    userMemberCalls++;
    console.log(`USER_MEMBER_CALL=${userMemberCalls}`);
    const mode = process.env.BOTMUX_TEST_USER_MEMBER_MODE ?? 'success';
    if (mode === 'fail') throw new Error(`test /members failure on call ${userMemberCalls}`);
    const items = mode === 'empty'
      ? []
      : [{ member_id: 'ou_323704099e07e1f3291c92166ee5a9a8', name: 'Someone' }];
    data = { code: 0, data: { items, has_more: false } };
  } else if (url.includes('/im/v1/chats/oc_test')) {
    data = { code: 0, data: { chat_mode: 'group', chat_type: 'private' } };
  } else {
    console.log('UNEXPECTED_HTTP=' + url);
    data = { code: 0, data: {} };
  }
  return { data, status: 200, statusText: 'OK', headers: {}, config };
};
process.argv = [process.execPath, './src/cli.ts', ...process.argv.slice(2)];
await import('../../src/cli.js');
