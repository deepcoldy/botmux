import { boundSteerKey, matchesSteerScope } from '../src/utils/codex-app-steerable.js';
import { dutySteerBatch } from '../src/utils/duty-steering.js';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import {
  CODEX_APP_INPUT_PREFIX,
  decodeCodexAppRunnerInput,
  normalizeCodexAppLifecycleEvent,
  normalizeFinalUsage,
} from '../src/services/codex-app-runner-protocol.js';

function encodedLine(value: unknown): string {
  return `${CODEX_APP_INPUT_PREFIX}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}`;
}

describe('Codex App runner input protocol', () => {
  it('round-trips structured input and an independent reply turn id', () => {
    const line = `${CODEX_APP_INPUT_PREFIX}${encodeRunnerInput(
      'legacy prompt',
      {
        text: 'clean user text',
        additionalContext: {
          botmux_sender: { kind: 'untrusted', value: 'Alice' },
        },
      },
      'om_lark_message',
    )}`;

    expect(decodeCodexAppRunnerInput(line)).toEqual({
      type: 'message',
      content: 'legacy prompt',
      codexAppInput: {
        text: 'clean user text',
        additionalContext: {
          botmux_sender: { kind: 'untrusted', value: 'Alice' },
        },
      },
      replyTurnId: 'om_lark_message',
    });
  });

  it('keeps substitute steering distinct from an unrestricted grant', () => {
    const msg = { type: 'message', content: 'hello', codexAppSubstituteKey: 'pair' };
    expect(decodeCodexAppRunnerInput(encodedLine(msg))).toEqual(msg);
    expect(decodeCodexAppRunnerInput(encodedLine({ ...msg, codexAppSteerable: true }))).toBeUndefined();
  });

  it('does not manually steer past a different substitute even when the tail matches', () => {
    const input = (id: string, key: string) => ({
      replyTurnId: id, codexAppSubstituteKey: key,
      codexAppInput: { text: id, additionalContext: {
        botmux_substitute_policy: { kind: 'application' as const, value: 'substitute' },
      } },
    });
    const root = input('om_root', 'A');
    const a = input('om_a', 'A');
    const b = input('om_b', 'B');
    expect(dutySteerBatch(root, [b, a], 'om_a')).toBeUndefined();
    expect(dutySteerBatch(root, [a, b], 'om_b')).toEqual([a]);
    const direct = { replyTurnId: 'om_bot', codexAppSubstituteKey: 'mixed:alice:' };
    const first = input('om_first', 'mixed:alice:["A"]');
    const other = input('om_other', 'mixed:alice:["B"]');
    const prefix = [first, direct, other];
    const ordinary = { replyTurnId: 'om_ordinary', codexAppSteerable: true };
    expect(matchesSteerScope(undefined, direct.codexAppSubstituteKey)).toBe(false);
    expect(dutySteerBatch(direct, [ordinary, first], 'om_first')).toEqual([ordinary]);
    expect(dutySteerBatch(direct, [first], 'om_first', [{ input: direct }, { input: ordinary }])).toBeUndefined();
    expect(dutySteerBatch(direct, prefix, 'om_other')).toEqual([first, direct]);
    for (const inputs of [[direct, first, direct], [first, direct]]) {
      const scope = boundSteerKey(inputs.map(input => ({ input })));
      expect(matchesSteerScope(scope, other.codexAppSubstituteKey)).toBe(false);
      expect(dutySteerBatch(inputs[0], [other], 'om_other', inputs.map(input => ({ input })))).toBeUndefined();
    }
  });

  it('forwards the scoped key on an upgrade-steer frame so the runner keeps strict matching', () => {
    const encoded = encodeRunnerInput('follow', undefined, 'om_follow', {
      upgradeSteerToken: 'a'.repeat(64),
      substituteKey: 'pair',
    });
    const payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    expect(payload.type).toBe('upgrade_steer');
    expect(payload.upgradeSteerToken).toBe('a'.repeat(64));
    expect(payload.codexAppSubstituteKey).toBe('pair');
  });

  it('keeps legacy envelopes without correlation or a sidecar valid', () => {
    expect(decodeCodexAppRunnerInput(encodedLine({
      type: 'message',
      content: 'legacy',
    }))).toEqual({
      type: 'message',
      content: 'legacy',
    });
  });

  it('round-trips a queued root grant without sending the legacy join flag', () => {
    const line = `${CODEX_APP_INPUT_PREFIX}${encodeRunnerInput('queued', undefined, 'om_queued', { receiveOnly: true })}`;
    expect(decodeCodexAppRunnerInput(line)).toEqual({
      type: 'message', content: 'queued', replyTurnId: 'om_queued', codexAppReceiveSteer: true,
    });
  });

  it('uses the legacy sidecar client id when the top-level correlation field is absent', () => {
    expect(decodeCodexAppRunnerInput(encodedLine({
      type: 'message',
      content: 'legacy',
      codexAppInput: {
        text: 'clean',
        clientUserMessageId: 'om_legacy_sidecar',
      },
    }))).toMatchObject({
      replyTurnId: 'om_legacy_sidecar',
    });
  });

  it.each([
    'not-a-control-line',
    `${CODEX_APP_INPUT_PREFIX}not-json`,
    encodedLine({ type: 'other', content: 'x' }),
    encodedLine({ type: 'message', content: 'x', replyTurnId: 42 }),
    encodedLine({ type: 'message', content: 'x', replyTurnId: '' }),
    encodedLine({ type: 'message', content: 'x', hidden: true }),
    encodedLine({ type: 'message', content: 'x', codexAppSteerable: true, codexAppReceiveSteer: true }),
    encodedLine({ type: 'message', content: 'x', codexAppInput: { text: 42 } }),
  ])('rejects malformed external input: %s', line => {
    expect(decodeCodexAppRunnerInput(line)).toBeUndefined();
  });
});

describe('app runner final usage normalization', () => {
  it('passes through a well-formed usage object', () => {
    const usage = { inputTokens: 60, outputTokens: 30, cacheReadTokens: 40, cacheCreateTokens: 0 };
    expect(normalizeFinalUsage(usage)).toEqual(usage);
  });

  it('drops a malformed usage object (missing/non-numeric field) rather than persist partial', () => {
    // missing cacheCreateTokens
    expect(normalizeFinalUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 1 })).toBeUndefined();
    // non-numeric
    expect(normalizeFinalUsage({ inputTokens: 'x', outputTokens: 1, cacheReadTokens: 1, cacheCreateTokens: 1 })).toBeUndefined();
    // not an object
    expect(normalizeFinalUsage(42)).toBeUndefined();
  });

  it('drops usage with a negative or fractional token count (boundary at the marker layer)', () => {
    const base = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreateTokens: 0 };
    expect(normalizeFinalUsage({ ...base, inputTokens: -1 })).toBeUndefined();
    expect(normalizeFinalUsage({ ...base, outputTokens: 2.5 })).toBeUndefined();
  });
});

describe('Codex App lifecycle event normalization', () => {
  it('accepts a safe steer acceptance event', () => {
    expect(normalizeCodexAppLifecycleEvent({
      kind: 'steer_accepted',
      atMs: 123,
      appTurnId: 'app-turn-1',
      replyTurnId: 'om_follow_up',
      queueLength: 0,
    })).toEqual({
      kind: 'steer_accepted',
      atMs: 123,
      appTurnId: 'app-turn-1',
      replyTurnId: 'om_follow_up',
      queueLength: 0,
    });
  });

  it('accepts a display-only batch acceptance but rejects the flag elsewhere', () => {
    const event = {
      kind: 'steer_accepted', atMs: 123, appTurnId: 'app-turn-1', replyTurnId: 'om_earlier', deliveryOnly: true as const,
    };
    expect(normalizeCodexAppLifecycleEvent(event)).toEqual(event);
    expect(normalizeCodexAppLifecycleEvent({ ...event, deliveryOnly: false })).toBeUndefined();
    expect(normalizeCodexAppLifecycleEvent({ ...event, kind: 'steer_attempt' })).toBeUndefined();
    expect(normalizeCodexAppLifecycleEvent({ ...event, kind: 'unknown_outcome', operation: 'turn/steer', category: 'rpc' })).toBeUndefined();
  });

  it.each([
    null,
    { kind: 'steer_accepted', atMs: 'now', appTurnId: 'app-turn-1' },
    { kind: 'steer_accepted', atMs: 123, appTurnId: '' },
    { kind: 'steer_accepted', atMs: 123, appTurnId: 'app-turn-1', queueLength: -1 },
    { kind: 'not-a-lifecycle-event', atMs: 123 },
    {
      kind: 'steer_accepted',
      atMs: 123,
      appTurnId: 'app-turn-1',
      content: 'must never cross the lifecycle boundary',
    },
  ])('rejects malformed or content-bearing lifecycle payloads: %j', payload => {
    expect(normalizeCodexAppLifecycleEvent(payload)).toBeUndefined();
  });
});
