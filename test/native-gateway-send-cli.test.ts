/**
 * `botmux send` in a native gateway (WeCom) session (cli/native-gateway-send.ts):
 * what it hands the core, what it refuses before asking, and how it ends for
 * each way the gateway settled the message. Exit codes are its contract with
 * the model: 0 sent, 1 not sent / not confirmed, 2 usage or authority, 3 no core.
 */
import { describe, expect, it } from 'vitest';
import { runNativeGatewaySend, NATIVE_GATEWAY_SEND_HELP, type NativeGatewaySendDeps } from '../src/cli/native-gateway-send.js';
import { nativeGatewayCliSendPath, type NativeGatewaySendOutcome } from '../src/core/native-gateway-contract.js';

function harness(answer: { status: number; body?: unknown } | (() => never) = { status: 200, body: { ok: true, id: 'send_x', outcome: { status: 'delivered', via: 'message' } } }) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: NativeGatewaySendDeps = {
    env: { BOTMUX_SESSION_ID: 'sid' },
    readStdin: async () => 'from stdin',
    readFile: path => {
      if (path !== '/tmp/body.md') throw new Error('missing');
      return 'from file';
    },
    sessionContext: () => ({ turnId: 'turn', dispatchAttempt: 2 }),
    post: async (path, body) => {
      calls.push({ path, body });
      if (typeof answer === 'function') answer();
      const { status, body: payload } = answer as { status: number; body?: unknown };
      return { status, json: async () => payload };
    },
    out: line => out.push(line),
    err: line => err.push(line),
  };
  return { deps, calls, out, err };
}

const answering = (outcome: NativeGatewaySendOutcome | { status: 'timeout' }) => ({ status: 200, body: { ok: true, id: 'send_x', outcome } });

describe('what it hands the core', () => {
  it('posts the text, the kind and the turn it froze, to its own session\'s route', async () => {
    const h = harness();
    expect(await runNativeGatewaySend(['--response-kind', 'final', '完整', '答复'], h.deps)).toBe(0);
    expect(h.calls).toEqual([{ path: nativeGatewayCliSendPath('sid'), body: { sessionId: 'sid', text: '完整 答复', responseKind: 'final', originTurnId: 'turn', originDispatchAttempt: 2 } }]);
  });

  it('defaults to progress and reads the text from --content-file or stdin', async () => {
    const file = harness();
    await runNativeGatewaySend(['--content-file', '/tmp/body.md'], file.deps);
    expect(file.calls[0].body).toMatchObject({ text: 'from file', responseKind: 'progress' });
    const stdin = harness();
    await runNativeGatewaySend([], stdin.deps);
    expect(stdin.calls[0].body).toMatchObject({ text: 'from stdin' });
  });

  it('accepts the flags that only say "do not", which mean nothing more here', async () => {
    const h = harness();
    expect(await runNativeGatewaySend(['--no-mention', '--no-quote', '--no-auto-mention', '进度'], h.deps)).toBe(0);
    expect(h.calls[0].body.text).toBe('进度');
  });

  it('supports the shared parser syntax: bare `-` reads stdin and `--flag=value` forms', async () => {
    const stdinH = harness();
    expect(await runNativeGatewaySend(['-'], stdinH.deps)).toBe(0);
    expect(stdinH.calls[0].body.text).toBe('from stdin');

    const eqKind = harness();
    expect(await runNativeGatewaySend(['--response-kind=final', '正文'], eqKind.deps)).toBe(0);
    expect(eqKind.calls[0].body.responseKind).toBe('final');

    const eqFile = harness();
    expect(await runNativeGatewaySend(['--content-file=/tmp/body.md'], eqFile.deps)).toBe(0);
    expect(eqFile.calls[0].body.text).toBe('from file');

    const badEquals = harness();
    expect(await runNativeGatewaySend(['--mention=ou_x', '正文'], badEquals.deps)).toBe(2);
    expect(badEquals.calls).toEqual([]);
  });
});

describe('what it refuses before asking the core', () => {
  it.each([
    ['an attachment', ['--files', 'a.txt', '正文']],
    ['an @mention', ['--mention', 'ou_x:某人', '正文']],
    ['another chat', ['--chat-id', 'oc_x', '正文']],
    ['an unknown kind', ['--response-kind', 'summary', '正文']],
    ['no text', ['   ']],
    ['an unreadable --content-file', ['--content-file', '/nope']],
  ])('refuses %s with exit 2', async (_label, args) => {
    const h = harness();
    expect(await runNativeGatewaySend(args, h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.err.length).toBeGreaterThan(0);
  });

  it('refuses outside a botmux session', async () => {
    const h = harness();
    h.deps.env = {};
    expect(await runNativeGatewaySend(['x'], h.deps)).toBe(2);
    expect(h.calls).toEqual([]);
  });

  it('prints its help without sending', async () => {
    const h = harness();
    expect(await runNativeGatewaySend(['--help'], h.deps)).toBe(0);
    expect(h.out).toEqual([NATIVE_GATEWAY_SEND_HELP]);
    expect(h.calls).toEqual([]);
  });
});

describe('how it ends', () => {
  it.each([
    ['delivered into the card', answering({ status: 'delivered', via: 'card' }), 0],
    ['delivered as a message', answering({ status: 'delivered', via: 'message' }), 0],
    ['refused for the rate limit', answering({ status: 'rejected', reason: 'rate_limited' }), 2],
    ['refused: the turn may not send', answering({ status: 'rejected', reason: 'not_allowed' }), 2],
    ['failed on the platform', answering({ status: 'rejected', reason: 'send_failed' }), 1],
    ['not confirmed', answering({ status: 'uncertain' }), 1],
    ['not settled in time', answering({ status: 'timeout' }), 1],
    ['a second final', { status: 409, body: { ok: false, error: 'final_already_sent' } }, 2],
    ['a turn that ended', { status: 409, body: { ok: false, error: 'turn_not_live' } }, 2],
    ['a capability the core refused', { status: 403, body: { ok: false, error: 'origin_unproven' } }, 2],
  ] as const)('%s → exit %s', async (_label, answer, code) => {
    const h = harness(answer);
    expect(await runNativeGatewaySend(['消息'], h.deps)).toBe(code);
    (code === 0 ? h.out : h.err).length > 0 || expect.fail('says what happened');
  });

  it('exits 3 when the core cannot be reached', async () => {
    const h = harness(() => { throw new Error('ECONNREFUSED'); });
    expect(await runNativeGatewaySend(['消息'], h.deps)).toBe(3);
  });
});
