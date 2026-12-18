import { readFileSync } from 'node:fs';
import { registerBot, type BotConfig } from '../../src/bot-registry.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
} from '../../src/core/dashboard-ipc-server.js';
import { __testOnly_resetHostedOAuthClient } from '../../src/im/lark/hosted/hosted-oauth-client.js';
import { hostedOAuthTransportFor } from '../../src/utils/hosted-oauth-transport.js';
import {
  requestAuthorizationCode,
  type UserAuthorizationRequest,
} from '../../src/utils/user-token.js';

interface FixtureSpec {
  bot: BotConfig;
  ipcSecret: string;
  userOpenId: string;
  residualAppSecret: string;
  clearTransportAfterIssue: boolean;
}

const spec = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as FixtureSpec;
const authorizations = new Map<string, UserAuthorizationRequest>();
const realFetch = globalThis.fetch;
let userInfoFailures = 0;

// Only the identity read is answered locally. Hosted code exchange still uses
// the real transport and the parent's private loopback edge fixture.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input : input.url;
  if (new URL(raw).pathname === '/open-apis/authen/v1/user_info') {
    if (userInfoFailures > 0) {
      userInfoFailures -= 1;
      return Response.json({ code: 500, msg: 'injected identity failure' }, { status: 500 });
    }
    return Response.json({ code: 0, data: { open_id: spec.userOpenId, name: 'OAuth Fixture User' } });
  }
  return realFetch(input, init);
}) as typeof fetch;

registerBot(spec.bot);
setLarkAppId(spec.bot.larkAppId);
setIpcAuthSecret(spec.ipcSecret);
const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

function transportState(): 'missing' | 'unavailable' | 'ready' {
  const transport = hostedOAuthTransportFor(spec.bot.larkAppId);
  return transport === undefined ? 'missing' : transport === null ? 'unavailable' : 'ready';
}

async function issue(): Promise<Record<string, unknown>> {
  const authorization = await requestAuthorizationCode(
    spec.bot.larkAppId,
    spec.residualAppSecret,
    'feishu',
    [],
    spec.userOpenId,
    () => true,
    'https://user-info.example.test',
  );
  const state = authorization.state!;
  authorizations.set(state, authorization);
  const beforeClear = transportState();
  if (spec.clearTransportAfterIssue) __testOnly_resetHostedOAuthClient();
  return { state, beforeClear, afterClear: transportState() };
}

process.on('message', async (message: { command?: string; state?: string }) => {
  const command = message.command ?? '';
  try {
    let value: unknown;
    if (command === 'ready') {
      value = { appId: spec.bot.larkAppId, port: server.port };
    } else if (command === 'issue') {
      value = await issue();
    } else if (command === 'poll') {
      const authorization = authorizations.get(message.state ?? '');
      if (!authorization) throw new Error('unknown authorization state');
      const result = await authorization.poll();
      value = { status: result.status, ...(result.status === 'failed' ? { error: result.error } : {}) };
    } else if (command === 'fail-user-info') {
      userInfoFailures += 1;
      value = true;
    } else if (command === 'transport') {
      value = transportState();
    } else if (command === 'stop') {
      await server.close();
      process.send?.({ command, value: true });
      process.exit(0);
    } else {
      throw new Error(`unknown command: ${command}`);
    }
    process.send?.({ command, value });
  } catch (error) {
    process.send?.({ command, error: error instanceof Error ? error.message : String(error) });
  }
});
