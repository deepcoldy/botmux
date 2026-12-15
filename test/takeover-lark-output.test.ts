import { describe, expect, it } from 'vitest';
import type { replyMessage } from '../src/im/lark/client.js';
import { projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { sendTakeoverNotice } from '../src/services/takeover-lark-output.js';

const target = { appId: 'cli_test', chatId: 'oc_chat', messageId: 'om_request',
  sessionKey: 'session', senderId: 'ou_submitter', replyInThread: true };

function captureReply() {
  const calls: Parameters<typeof replyMessage>[] = [];
  const reply: typeof replyMessage = async (...args) => {
    calls.push(args);
    return 'om_ack';
  };
  return { calls, reply };
}

describe('takeover notice transport', () => {
  it('sends a runtime-only template to the original thread with no hook or model context', async () => {
    const { calls, reply } = captureReply();
    const signal = new AbortController().signal;
    expect(await sendTakeoverNotice(target, 'mode/status only', 'stable-id', signal, reply)).toBe('om_ack');
    expect(calls).toHaveLength(1);
    const args = calls[0];
    expect(args.slice(0, 2)).toEqual(['cli_test', 'om_request']);
    expect(args.slice(3, 7)).toEqual(['interactive', true, 'stable-id', { chatId: 'oc_chat' }]);
    const card = JSON.parse(args[2]);
    expect(projectGroupContextCard(args[2])).toEqual({ kind: 'runtime' });
    expect(JSON.stringify(card)).not.toMatch(/controlToken|sessionId|url|button/);
    expect(args[7]).toMatchObject({ singleAttempt: true, suppressHook: true });
    expect(args[7]?.beforeWrite).toBeTypeOf('function');
    expect(() => args[7]!.beforeWrite!()).not.toThrow();
  });

  it('refuses before send and immediately before every delayed provider attempt after cancellation', async () => {
    const { calls, reply } = captureReply();
    const controller = new AbortController();
    await sendTakeoverNotice(target, 'status', 'stable-id', controller.signal, reply);
    const beforeWrite = calls[0]?.[7]?.beforeWrite;
    expect(beforeWrite).toBeTypeOf('function');
    controller.abort();
    expect(() => beforeWrite!()).toThrow();
    await expect(sendTakeoverNotice(target, 'status', 'stable-id', controller.signal, reply)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});
