import { describe, it, expect, vi, beforeEach } from 'vitest';
import { partialOriginalModule } from './helpers/partial-original-module.js';

/**
 * P2-1: the host-selected console entry must enter the snapshot at BOTH
 * production generation points. The daemon-side point is
 * getDaemonReplyCardRenderSnapshot; the CLI-side local fallback lives behind a
 * subprocess fixture (cli-send-reply-card.test.ts). buildReplyConsoleUrl's own
 * remote/bound selection is covered in dashboard-url.test.ts — here we only
 * pin the wiring, so removing its line from the snapshot builder must bite.
 */
vi.mock('../src/core/dashboard-url.js', function () {
  type DashboardUrl = typeof import('../src/core/dashboard-url.js');
  return partialOriginalModule(
    arguments[0],
    () => require('../src/core/dashboard-url.js') as DashboardUrl,
    { buildReplyConsoleUrl: vi.fn(() => undefined) },
  );
});

import { getDaemonReplyCardRenderSnapshot, getDaemonStreamingCardUsageSnapshot } from '../src/core/worker-pool.js';
import { buildReplyConsoleUrl } from '../src/core/dashboard-url.js';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import type { DaemonSession } from '../src/core/types.js';

const consoleEntry = 'https://m-mtest.botmux.example/';

function fakeSession(): DaemonSession {
  return {
    larkAppId: 'cli_snapshot_test',
    session: {},
    workerGeneration: 1,
    replyExecutionStarts: new Map(),
    turnReceivedAtMs: new Map(),
  } as unknown as DaemonSession;
}

describe('daemon reply-render snapshot console entry', () => {
  beforeEach(() => {
    vi.mocked(buildReplyConsoleUrl).mockReset();
  });

  it('includes consoleUrl when remote access is on and the host is platform-bound', () => {
    vi.mocked(buildReplyConsoleUrl).mockReturnValue(consoleEntry);
    const snapshot = getDaemonReplyCardRenderSnapshot(fakeSession(), {});
    expect(snapshot.consoleUrl).toBe(consoleEntry);
    expect(snapshot.usage).toEqual({ context: null, tokens: null });
  });

  it('omits the key entirely when the host selects no console entry (remote off or unbound)', () => {
    vi.mocked(buildReplyConsoleUrl).mockReturnValue(undefined);
    const snapshot = getDaemonReplyCardRenderSnapshot(fakeSession(), {});
    expect(snapshot).not.toHaveProperty('consoleUrl');
  });
});

describe('context sharing status on daemon cards', () => {
  const chatId = 'oc_card_status';
  const session = (over: Record<string, unknown> = {}) => ({ ...fakeSession(), chatId, chatType: 'group',
    session: { sessionId: 'sid-status', chatId, chatType: 'group' }, ...over }) as unknown as DaemonSession;

  it('follows this bot in this group on both cards, and stays off DMs', async () => {
    await setGroupContextSettings('cli_snapshot_test', chatId, { enabled: true, allowHistoryLookup: true });
    await setGroupContextSettings('cli_snapshot_peer', chatId, { enabled: false });
    for (const [ds, status] of [
      [session(), 'on'],
      [session({ larkAppId: 'cli_snapshot_peer' }), 'off'],
      [session({ chatType: 'p2p' }), undefined],
    ] as const) {
      expect(getDaemonReplyCardRenderSnapshot(ds, {}).contextSharing).toBe(status);
      expect(getDaemonStreamingCardUsageSnapshot(ds).contextSharing).toBe(status);
    }
  });

  it('drops the status when the turn is delivered to another chat', async () => {
    await setGroupContextSettings('cli_snapshot_test', chatId, { enabled: true, allowHistoryLookup: true });
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    const ds = session({ session: { sessionId: 'sid-status', chatId, chatType: 'group', scheduledRun: {
      taskId: 'abcdef12', runId: 'r', turnId, resultDelivery: { users: [], chats: ['oc_elsewhere'] } } } });
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId })).not.toHaveProperty('contextSharing');
    expect(getDaemonReplyCardRenderSnapshot(ds, { turnId: 'om_human' }).contextSharing).toBe('on');
  });
});
