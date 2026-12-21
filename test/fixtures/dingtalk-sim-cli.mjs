import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
const args = process.argv.slice(2);
const { base } = JSON.parse(readFileSync(join(process.env.HOME, 'sim.json'), 'utf8'));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const endpoints = new Map([
  ['/v1.0/gateway/connections/open', 'api.dingtalk.com'], ['/v1.0/oauth2/accessToken', 'api.dingtalk.com'],
  ['/v1.0/robot/oToMessages/batchSend', 'api.dingtalk.com'], ['/v1.0/robot/groupMessages/send', 'api.dingtalk.com'],
  ['/robot/sendBySession', 'oapi.dingtalk.com'],
]);
const transport = {
  request(input, init) {
    const url = new URL(input);
    assert.ok(endpoints.has(url.pathname)); assert.equal(url.origin, `https://${endpoints.get(url.pathname)}`);
    assert.equal(init.redirect, 'error'); assert.equal(init.method, 'POST', `${url.pathname}: ${JSON.stringify(init)}`);
    return fetch(base + url.pathname + url.search, init);
  },
  socketFactory(input, options) {
    const url = new URL(input);
    assert.equal(url.origin, 'wss://wss-open-connection-cn-hz.dingtalk.com');
    assert.equal(url.pathname, '/connect'); assert.match(url.search, /^\?ticket=fixture-\d+$/);
    assert.equal(options.followRedirects, false);
    return new WebSocket(base.replace('http:', 'ws:') + url.pathname + url.search, options);
  },
};
const abort = new AbortController();
const stop = () => abort.abort();
if (args[0] === 'setup' || args[0] === 'dingtalk' && args[1] === '--config') {
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  if (args[0] === 'setup') {
    const { runDingtalkSetup } = await import('./cli/dingtalk/setup.js');
    const { runDingtalkIdentityChallenge } = await import('./im/dingtalk/protocol/identity-challenge.js');
    const { DingtalkStream } = await import('./im/dingtalk/protocol/transport.js');
    process.exitCode = await runDingtalkSetup({signal:abort.signal, challenge:options => runDingtalkIdentityChallenge({
      ...options, createStream:settings => new DingtalkStream({...settings,...transport}),
    })});
  } else {
    const { runDingtalkGateway } = await import('./im/dingtalk/gateway/command.js');
    const { createDingtalkGateway } = await import('./im/dingtalk/gateway/runtime.js');
    process.exitCode = await runDingtalkGateway(args[2], {signal:abort.signal, pollMs:100,
      createGateway:options => createDingtalkGateway({...options,...transport})});
  }
  process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
} else if (args[0] === 'sim-identify') {
  const { runDingtalkIdentify } = await import('./cli/dingtalk/identify.js');
  const { DingtalkStream } = await import('./im/dingtalk/protocol/transport.js');
  const { readDingtalkConfiguration } = await import('./im/dingtalk/config/store.js');
  const { readDingtalkSecret } = await import('./im/dingtalk/config/config.js');
  const {config} = readDingtalkConfiguration(args[1], process.env.BOTMUX_DINGTALK_ROOT);
  await runDingtalkIdentify({...config, secret:()=>readDingtalkSecret(config), botRoot:dirname(args[1]),
    output:args[2], onChallenge:console.log}, {createStream:options=>new DingtalkStream({...options,...transport})});
} else {
  const gate = join(process.env.HOME, 'hold-dashboard-stop');
  if (args[0] === 'dingtalk' && args[1] === 'stop' && args.includes('--json') && existsSync(gate)) {
    writeFileSync(`${gate}.entered`, 'ready', { flag: 'wx', mode: 0o600 });
    while (existsSync(gate)) await delay(100);
  }
  await import('./cli-production.js');
}
