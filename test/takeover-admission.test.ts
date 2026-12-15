import { describe, expect, it } from 'vitest';
import { TakeoverAdmission, type TakeoverInput } from '../src/services/takeover-admission.js';

function input(text = 'coding'): TakeoverInput {
  return { appId: 'cli_test', sessionKey: 'om_root:cli_test', messageId: 'om_new', chatId: 'oc_chat',
    senderId: 'ou_submitter', replyInThread: true, receivedAtMs: 100_000, text,
    original: { message: { content: JSON.stringify({ text }) } }, resources: [] };
}

function setup(options: { enabled?: boolean; allowed?: boolean; progress?: any } = {}) {
  const effects: string[] = [];
  const messages: string[] = [];
  const now = 100_000;
  const admission = new TakeoverAdmission({
    enabled: () => options.enabled ?? true,
    authorize: () => options.allowed ?? true,
    queue: () => {
      effects.push('open-store');
      return {
        enqueue: () => { effects.push('committed'); return { kind: 'queued', expiresAtMs: now + 1000 }; },
        snapshot: () => ({ depth: 2, oldestReceivedAtMs: now - 1200 }),
      };
    },
    acknowledge: async (_input, text) => { effects.push('status'); messages.push(text); },
    receipt: async () => { effects.push('receipt'); },
    retain: () => { effects.push('attachments'); },
    progress: () => options.progress,
    now: () => now,
  });
  return { admission, effects, messages };
}

describe('takeover admission', () => {
  it('does no input reads, storage, authorization or network work while off', () => {
    const { admission, effects } = setup({ enabled: false });
    expect(admission.tryHandle('cli_test', () => { throw new Error('ordinary input must remain untouched'); })).toBeUndefined();
    expect(effects).toEqual([]);
  });

  it('commits before receipt and starts attachment work after receipt initiation', async () => {
    const { admission, effects } = setup();
    const request = input();
    const original = JSON.stringify(request);
    const held = admission.tryHandle('cli_test', () => request);
    expect(effects).toEqual(['open-store', 'committed', 'receipt', 'attachments']);
    await held;
    expect(JSON.stringify(request)).toBe(original);
  });

  it.each(['/queue', '/status x', '/STATUS', ' /status', '/status\n', '/status '])('does not execute nonallowlisted %j', async text => {
    const { admission, effects, messages } = setup();
    await admission.tryHandle('cli_test', () => input(text));
    expect(effects).toContain('committed');
    expect(messages).toEqual([]);
  });

  it('projects only fresh authorized numeric progress, never extra fields or original requests', async () => {
    const { admission, effects, messages } = setup({ progress: {
      observedAtMs: 99_000, running: 1, completed: 2, failed: 0,
      secret: 'hidden-token', url: 'http://private-terminal', prompt: 'hidden-request',
    } });
    await admission.tryHandle('cli_test', () => input('/status'));
    expect(effects).toEqual(['open-store', 'status']);
    expect(messages[0]).toContain('1970-01-01T00:01:39.000Z');
    expect(messages[0]).not.toMatch(/hidden|private|cli_test|om_root|ou_submitter/);
  });

  it.each([undefined, { observedAtMs: 1, running: 1, completed: 0, failed: 0 },
    { observedAtMs: 101_000, running: 1, completed: 0, failed: 0 },
    { observedAtMs: 99_000, running: '<script>', completed: 0, failed: 0 }])('reports unknown for unavailable or invalid progress', async progress => {
    const { admission, messages } = setup({ progress });
    await admission.tryHandle('cli_test', () => input('/status'));
    expect(messages[0]).toContain('未知');
  });

  it('does not expose a queue or progress to an unauthorized requester or mismatched app', async () => {
    const denied = setup({ allowed: false });
    await denied.admission.tryHandle('cli_test', () => input('/status'));
    expect(denied.effects).toEqual([]);
    const mismatch = setup();
    await mismatch.admission.tryHandle('cli_other', () => input('/status'));
    expect(mismatch.effects).toEqual([]);
  });
});
