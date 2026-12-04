import { describe, expect, it } from 'vitest';
import { createDispatchReportBinding, resolveVerifiedDispatchReportTarget } from '../src/core/dispatch-report-binding.js';
import * as bindingModule from '../src/core/dispatch-report-binding.js';

const secret = 'test-only-dispatch-report-secret';
const dispatchRoot = 'om_child';
const source = {
  sessionId: 'current', larkAppId: 'cli_source', chatId: 'oc_source',
  chatType: 'p2p', scope: 'thread', rootMessageId: 'om_source', ownerOpenId: 'ou_owner', status: 'active',
} as const;
const original = { ...source, sessionId: 'original', status: 'closed' } as const;
const targetChatId = 'oc_execution';
const targetAppId = 'cli_developer';

function fixture() {
  const reportBinding = createDispatchReportBinding(secret, {
    dispatchRoot, targetLarkAppId: source.larkAppId, targetSessionId: original.sessionId,
    targetChatId: source.chatId, targetScope: 'thread', sourceName: 'Original task',
  });
  return {
    [dispatchRoot]: {
      reportBinding, orchAppId: source.larkAppId, orchSessionId: original.sessionId,
      orchChatId: source.chatId, orchRoot: source.rootMessageId, orchScope: 'thread',
      targetChatId, targetAppIds: [targetAppId], lastReport: { at: '2026-12-04T00:00:00Z', line: 'Review finished' },
    },
  };
}

describe('dispatch report continuation', () => {
  it('moves the signed and indexed recipient together, keeping the same dispatch and report history', () => {
    const registry = fixture();
    const lastReport = registry[dispatchRoot].lastReport;
    const input = { registry, secret, dispatchRoot, source, original, targetChatId, targetAppId };
    const rebound = bindingModule.continueDispatchReportBinding(input);
    expect(rebound).toBe('rebound');
    expect(Object.keys(registry)).toEqual([dispatchRoot]);
    expect(registry[dispatchRoot]).toMatchObject({ orchSessionId: source.sessionId, lastReport });
    expect(resolveVerifiedDispatchReportTarget({ registry, secret, dispatchRoot })).toMatchObject({
      ok: true, binding: { targetSessionId: source.sessionId, targetChatId: source.chatId, targetScope: 'thread' },
    });
    expect(bindingModule.continueDispatchReportBinding(input)).toBe('current');
  });

  it.each([
    { name: 'another owner', override: { ownerOpenId: 'ou_other' } },
    { name: 'another topic', override: { rootMessageId: 'om_other' } },
    { name: 'another chat', override: { chatId: 'oc_other' } },
    { name: 'another app', override: { larkAppId: 'cli_other' } },
    { name: 'another scope', override: { scope: 'chat' as const } },
    { name: 'a group source', override: { chatType: 'group' as const } },
  ])('keeps the old binding when the current session is $name', ({ override }) => {
    const registry = fixture();
    const before = JSON.stringify(registry);
    expect(bindingModule.continueDispatchReportBinding({
      registry, secret, dispatchRoot, source: { ...source, ...override }, original, targetChatId, targetAppId,
    })).toBe('denied');
    expect(JSON.stringify(registry)).toBe(before);
  });

  it('requires a closed original session and the original execution bot', () => {
    const registry = fixture();
    const input = { registry, secret, dispatchRoot, source, original, targetChatId, targetAppId };
    expect(bindingModule.continueDispatchReportBinding({ ...input, original: undefined })).toBe('denied');
    expect(bindingModule.continueDispatchReportBinding({ ...input, original: { ...original, status: 'active' } })).toBe('denied');
    expect(bindingModule.continueDispatchReportBinding({ ...input, targetAppId: 'cli_other' })).toBe('denied');
  });
});
