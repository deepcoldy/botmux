import { describe, expect, it, vi } from 'vitest';
import {
  threadHistoryReader,
  type FeishuTestDaemonDeps,
} from './e2e-browser/feishu-test-daemon.js';

const ROOT = 'e2e-cmd-history-1798670868239 RECALL_FIRST_MARKER probe';
const LIVE = '71797cc4-8228-43d3-a171-faac35177828';
const PLACEHOLDER = '6d126755-23f8-421d-9fd2-0ba26bfe15a7';
const STALE = '11111111-2222-4333-8444-555555555555';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function session(id: string, status: string, rootMessageId = 'om_root_history', preview = ROOT) {
  return {
    sessionId: id,
    rootMessageId,
    status,
    previewUserFullText: preview,
  };
}

function depsWithSessions(sessions: any[], histories: Record<string, any[]>) {
  const paths: string[] = [];
  const deps: FeishuTestDaemonDeps = {
    daemons: () => [{ botName: 'Claude', cliId: 'claude-code', ipcPort: 1234 } as any],
    configs: () => [],
    fetch: vi.fn(async (_port: number, path: string) => {
      paths.push(path);
      if (path === '/api/sessions') return json({ sessions });
      const match = /^\/api\/sessions\/([^/]+)\/history\?limit=50&preload=1$/.exec(path);
      if (!match) throw new Error(`unexpected path: ${path}`);
      return json({ ok: true, messages: histories[decodeURIComponent(match[1])] ?? [] });
    }),
  };
  return { deps, paths };
}

describe('authenticated status history evidence', () => {
  it('reads the exact active probe and follows only its same-root replacement', async () => {
    // `/api/sessions` rows expose stream statuses, not the persisted
    // `Session.status: active`: a live worker is `idle`/`working`, and the
    // worker-less placeholder after /close is `dormant`.
    const sessions = [session('closed-before', 'closed'), session(LIVE, 'idle')];
    const histories = {
      [LIVE]: [
        { messageId: 'om_deleted', content: `/status\nSession: ${STALE}`, deleted: true },
        { messageId: 'om_command', content: '/status' },
        { messageId: 'om_reply', content: `Session: ${LIVE}\nStatus: 运行中` },
      ],
      [PLACEHOLDER]: [
        { messageId: 'om_command_2', content: '/status' },
        { messageId: 'om_reply_2', content: `Session: ${PLACEHOLDER}\nStatus: 等待中` },
      ],
      'closed-before': [{ messageId: 'om_stale', content: `/status\nSession: ${STALE}` }],
    };
    const { deps, paths } = depsWithSessions(sessions, histories);
    const read = await threadHistoryReader('Claude', ROOT, deps);

    await expect(read()).resolves.toBe(`/status\nSession: ${LIVE}\nStatus: 运行中\n`);
    sessions.splice(0, sessions.length, session(LIVE, 'closed'), session(PLACEHOLDER, 'dormant'));
    await expect(read()).resolves.toBe(`/status\nSession: ${PLACEHOLDER}\nStatus: 等待中\n`);
    expect(paths.filter(path => path.includes('/history?'))).toEqual([
      `/api/sessions/${LIVE}/history?limit=50&preload=1`,
      `/api/sessions/${PLACEHOLDER}/history?limit=50&preload=1`,
    ]);

    sessions.splice(0, sessions.length, session(PLACEHOLDER, 'closed'));
    await expect(read()).resolves.toBe('');
  });

  it('accepts every non-closed row status the daemon emits for a logical active session', async () => {
    for (const status of ['working', 'idle', 'analyzing', 'limited', 'stalled', 'starting', 'interrupted', 'dormant']) {
      const { deps } = depsWithSessions([session(LIVE, status)], {
        [LIVE]: [{ messageId: 'om_reply', content: `Session: ${LIVE}` }],
      });
      const read = await threadHistoryReader('Claude', ROOT, deps);
      await expect(read()).resolves.toContain(LIVE);
    }
  });

  it('freezes the resolved root and never reads another active topic', async () => {
    const otherRoot = 'om_other_topic_root';
    const otherId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const sessions = [
      session(LIVE, 'idle'),
      session(otherId, 'working', otherRoot, 'e2e-other-topic-9999 unrelated probe'),
    ];
    const histories = {
      [LIVE]: [{ messageId: 'om_reply', content: `Session: ${LIVE}` }],
      [otherId]: [{ messageId: 'om_other_reply', content: `Session: ${otherId}` }],
    };
    const { deps, paths } = depsWithSessions(sessions, histories);
    const read = await threadHistoryReader('Claude', ROOT, deps);

    await expect(read()).resolves.toBe(`Session: ${LIVE}\n`);
    expect(paths.filter(path => path.includes('/history?'))).toEqual([
      `/api/sessions/${LIVE}/history?limit=50&preload=1`,
    ]);
  });

  it('rejects ambiguous active ownership instead of choosing by recency', async () => {
    const { deps } = depsWithSessions([
      session(LIVE, 'working'),
      session(PLACEHOLDER, 'dormant'),
    ], {});
    await expect(threadHistoryReader('Claude', ROOT, deps)).rejects.toThrow(/ambiguous/i);
  });
});
