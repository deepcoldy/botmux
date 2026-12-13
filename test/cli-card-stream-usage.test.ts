import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { readCardStreamUsageSnapshot } from '../src/cli/card-stream-usage.js';
import { config } from '../src/config.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { composeRowFromActive, composeRowFromClosed, composeRowFromPersistedActive } from '../src/core/dashboard-rows.js';
import type { DaemonSession } from '../src/core/types.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import type { Session } from '../src/types.js';

describe('readCardStreamUsageSnapshot', () => {
  it('returns four native buckets for an explicit custom stream without built-in card display gating', () => {
    const reader = vi.fn(() => ({
      context: null,
      turnTokens: null,
      tokens: {
        in: 160,
        out: 20,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        cacheCreateTokens: 10,
        model: 'test',
        turns: 1,
      },
    }));
    const usage = readCardStreamUsageSnapshot({
      sessionId: 'sid_1',
      cliId: 'codex',
      cliSessionId: 'native_1',
      workingDir: '/repo',
    }, 'cli_app', reader);

    expect(reader).toHaveBeenCalledWith({
      cliId: 'codex',
      sessionId: 'sid_1',
      cliSessionId: 'native_1',
      cwd: '/repo',
      larkAppId: 'cli_app',
      fresh: true,
    });
    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheCreateTokens: 10,
      totalTokens: 180,
    });
  });

  it('returns null when the native reader has no usage instead of estimating', () => {
    expect(readCardStreamUsageSnapshot({ sessionId: 'sid_1' }, 'cli_app', () => ({
      context: null,
      tokens: null,
      turnTokens: null,
    }))).toBeNull();
  });

  describe('TraeX per-bot child TRAE_HOME resolution', () => {
    let root: string;
    let prevDataDir: string;
    let prevTraeHome: string | undefined;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'card-stream-usage-traex-'));
      prevDataDir = config.session.dataDir;
      prevTraeHome = process.env.TRAE_HOME;
      config.session.dataDir = join(root, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      initSessionStore('cli_card_stream_usage', { owner: true });
      __testOnly_resetBotRegistry();
      __resetSessionUsageCachesForTest();
    });

    afterEach(() => {
      initSessionStore('cli-card-stream-usage-cleanup');
      __testOnly_resetBotRegistry();
      __resetSessionUsageCachesForTest();
      config.session.dataDir = prevDataDir;
      if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = prevTraeHome;
      rmSync(root, { recursive: true, force: true });
    });

    function writeTraexRollout(traeHome: string, cliSessionId: string, tokens: {
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
    }): void {
      const dateDir = join(traeHome, 'cli', 'sessions', '2026', '10', '21');
      mkdirSync(dateDir, { recursive: true });
      writeFileSync(
        join(dateDir, `rollout-2026-10-21T08-00-00-${cliSessionId}.jsonl`),
        `${JSON.stringify({
          timestamp: '2026-10-21T08:01:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: tokens.inputTokens,
                cached_input_tokens: tokens.cachedInputTokens,
                output_tokens: tokens.outputTokens,
              },
            },
          },
        })}\n`,
      );
    }

    it('reads cumulative tokens from a bot-configured child TRAE_HOME when daemon default home lacks the session', () => {
      const daemonHome = join(root, 'daemon-trae-home');
      const childHome = join(root, 'bot-child-trae-home');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const cliSessionId = randomUUID();
      writeTraexRollout(childHome, cliSessionId, {
        inputTokens: 1_000,
        cachedInputTokens: 200,
        outputTokens: 150,
      });

      const larkAppId = 'cli_card_stream_traex_child';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const usage = readCardStreamUsageSnapshot({
        sessionId: 'sid_traex_child',
        cliId: 'traex',
        cliSessionId,
        workingDir: root,
      }, larkAppId);

      expect(usage).toEqual({
        inputTokens: 800,
        outputTokens: 150,
        cacheReadTokens: 200,
        cacheCreateTokens: 0,
        totalTokens: 1_150,
      });
    });

    it('resolves relative bot TRAE_HOME against session cwd and keeps adopted sessions on daemon default home', () => {
      const daemonHome = join(root, 'daemon-default-trae');
      const workDir = join(root, 'workspace');
      const relativeChildHome = join(workDir, 'local-trae');
      mkdirSync(workDir, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const managedCliSid = randomUUID();
      writeTraexRollout(relativeChildHome, managedCliSid, {
        inputTokens: 600,
        cachedInputTokens: 100,
        outputTokens: 40,
      });

      const adoptedCliSid = randomUUID();
      writeTraexRollout(daemonHome, adoptedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_traex_rel';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: './local-trae' },
      });

      expect(readCardStreamUsageSnapshot({
        sessionId: 'sid_traex_rel',
        cliId: 'traex',
        cliSessionId: managedCliSid,
        workingDir: workDir,
      }, larkAppId)).toEqual({
        inputTokens: 500,
        outputTokens: 40,
        cacheReadTokens: 100,
        cacheCreateTokens: 0,
        totalTokens: 640,
      });

      const adopted = createSession('oc_adopted', 'om_adopted', 'adopted-traex', 'group', 'thread');
      Object.assign(adopted, {
        workingDir: workDir,
        larkAppId,
        cliId: 'traex' as const,
        cliSessionId: adoptedCliSid,
        adoptedFrom: {
          source: 'tmux' as const,
          tmuxTarget: 'ext:0.0',
          originalCliPid: 4242,
          cliId: 'traex' as const,
          sessionId: adoptedCliSid,
          cwd: workDir,
        },
      });
      updateSession(adopted);

      expect(readCardStreamUsageSnapshot({
        sessionId: adopted.sessionId,
        adoptedFrom: { cliId: 'traex', sessionId: adoptedCliSid, cwd: workDir },
      }, larkAppId)).toEqual({
        inputTokens: 600,
        outputTokens: 60,
        cacheReadTokens: 300,
        cacheCreateTokens: 0,
        totalTokens: 960,
      });
    });

    it('keeps an adopted session on daemon TRAE_HOME even when the local row is invisible', () => {
      // The caller (resolveSessionAppId) can already hold the authoritative
      // adopted session from the daemon IPC while this short-lived CLI's own
      // getSession re-lookup misses (sandboxed/non-owning CLI, unreadable
      // store). Adoption must then come from the passed fact, not from a
      // second store read that fails open to the bot one-shot child env.
      const daemonHome = join(root, 'daemon-default-trae-norow');
      const childHome = join(root, 'bot-child-trae-norow');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const adoptedCliSid = randomUUID();
      writeTraexRollout(daemonHome, adoptedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_traex_adopted_norow';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      // No createSession/updateSession: the adopted row is deliberately absent
      // from this process's session store.
      expect(readCardStreamUsageSnapshot({
        sessionId: 'sid_adopted_without_local_row',
        adoptedFrom: { cliId: 'traex', sessionId: adoptedCliSid, cwd: root },
      }, larkAppId)).toEqual({
        inputTokens: 600,
        outputTokens: 60,
        cacheReadTokens: 300,
        cacheCreateTokens: 0,
        totalTokens: 960,
      });
    });

    it('consumes the real IPC projection for an adopted session (no adoptedFrom on the row)', () => {
      // The production card-stream CLI gets its session from
      // GET /api/sessions/:id, whose compact row carries `adopt:true` but drops
      // adoptedFrom/cliLaunchSnapshot. The daemon must therefore project the
      // resolved traeHome and native cliSessionId. Build the row from the real
      // composer and feed THAT to the reader, with no row in this store.
      const daemonHome = join(root, 'ipc-adopt-daemon');
      const childHome = join(root, 'ipc-adopt-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const adoptedCliSid = randomUUID();
      writeTraexRollout(daemonHome, adoptedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_ipc_adopt';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const session = {
        sessionId: 'sid_ipc_adopt',
        chatId: 'oc_ipc', rootMessageId: 'om_ipc', chatType: 'group', scope: 'thread',
        status: 'active', createdAt: new Date().toISOString(), title: 't',
        larkAppId, cliId: 'traex', cliSessionId: adoptedCliSid, workingDir: root,
        adoptedFrom: {
          source: 'tmux', tmuxTarget: 'ext:0.0', originalCliPid: 4242,
          cliId: 'traex', sessionId: adoptedCliSid, cwd: root,
        },
      } as unknown as Session;

      const row = composeRowFromPersistedActive(session);
      expect(row.adopt).toBe(true);
      expect((row as Record<string, unknown>).adoptedFrom).toBeUndefined();
      expect(row.cliSessionId).toBe(adoptedCliSid);
      expect(row.traeHome).toBe(daemonHome);

      const usage = readCardStreamUsageSnapshot(row as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId);
      expect(usage).toEqual({
        inputTokens: 600, outputTokens: 60, cacheReadTokens: 300,
        cacheCreateTokens: 0, totalTokens: 960,
      });
    });

    it('projects the inherited TRAE_HOME for a /cli traex session whose bot env must be skipped', () => {
      const daemonHome = join(root, 'ipc-cli-daemon');
      const childHome = join(root, 'ipc-cli-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const managedCliSid = randomUUID();
      writeTraexRollout(daemonHome, managedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_ipc_cli';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const session = {
        sessionId: 'sid_ipc_cli',
        chatId: 'oc_ipc2', rootMessageId: 'om_ipc2', chatType: 'group', scope: 'thread',
        status: 'active', createdAt: new Date().toISOString(), title: 't',
        larkAppId, cliId: 'traex', cliSessionId: managedCliSid, workingDir: root,
        cliLaunchSnapshot: { cliId: 'traex', launchedAt: new Date().toISOString() },
      } as unknown as Session;

      const row = composeRowFromPersistedActive(session);
      // skipBotSet must keep the daemon-inherited home, not the bot child home.
      expect(row.traeHome).toBe(daemonHome);
      expect(row.cliSessionId).toBe(managedCliSid);

      const usage = readCardStreamUsageSnapshot(row as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId);
      expect(usage?.totalTokens).toBe(960);
    });

    it('populates the authoritative fields on the active-session projection too', () => {
      const daemonHome = join(root, 'ipc-active-daemon');
      const childHome = join(root, 'ipc-active-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const cliSid = randomUUID();
      writeTraexRollout(daemonHome, cliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_ipc_active';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const ds = {
        session: {
          sessionId: 'sid_ipc_active',
          larkAppId, cliId: 'traex', cliSessionId: cliSid, workingDir: root,
          status: 'active', createdAt: new Date().toISOString(),
          chatId: 'oc_a', rootMessageId: 'om_a',
          adoptedFrom: { cliId: 'traex', sessionId: cliSid, cwd: root },
        },
        larkAppId, chatId: 'oc_a', chatType: 'group', workingDir: root,
        adoptedFrom: { cliId: 'traex', sessionId: cliSid, cwd: root },
        worker: { pid: 1 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2,
      } as unknown as DaemonSession;

      const row = composeRowFromActive(ds);
      expect(row.traeHome).toBe(daemonHome);
      expect(row.cliSessionId).toBe(cliSid);
      const usage = readCardStreamUsageSnapshot(row as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId);
      expect(usage?.totalTokens).toBe(960);
    });

    it('projects authoritative fields on the closed-session projection too', () => {
      // card stream snapshot can read an existing stream after the session is
      // closed; GET /api/sessions/:id then uses composeRowFromClosed.
      const daemonHome = join(root, 'ipc-closed-daemon');
      const childHome = join(root, 'ipc-closed-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const closedCliSid = randomUUID();
      writeTraexRollout(daemonHome, closedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_ipc_closed';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const session = {
        sessionId: 'sid_ipc_closed',
        chatId: 'oc_c', rootMessageId: 'om_c', chatType: 'group', scope: 'thread',
        status: 'closed', createdAt: new Date().toISOString(), closedAt: new Date().toISOString(),
        title: 't', larkAppId, cliId: 'traex', cliSessionId: closedCliSid, workingDir: root,
        adoptedFrom: { cliId: 'traex', sessionId: closedCliSid, cwd: root },
      } as unknown as Session;

      const row = composeRowFromClosed(session);
      expect(row.adopt).toBe(true);
      expect(row.cliSessionId).toBe(closedCliSid);
      expect(row.traeHome).toBe(daemonHome);

      const usage = readCardStreamUsageSnapshot(row as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId);
      expect(usage?.totalTokens).toBe(960);
    });

    it('honors the legacy adopt boolean from an older daemon row without new fields', () => {
      // Rolling upgrade: a new CLI can receive an old daemon row that has
      // adopt:true but no adoptedFrom/traeHome. The boolean alone must select
      // the daemon-inherited home instead of the bot child home.
      const daemonHome = join(root, 'legacy-adopt-daemon');
      const childHome = join(root, 'legacy-adopt-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const adoptedCliSid = randomUUID();
      writeTraexRollout(daemonHome, adoptedCliSid, {
        inputTokens: 900,
        cachedInputTokens: 300,
        outputTokens: 60,
      });

      const larkAppId = 'cli_card_stream_legacy_adopt';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const legacyRow = {
        sessionId: 'sid_legacy_adopt',
        cliId: 'traex',
        cliSessionId: adoptedCliSid,
        larkAppId,
        workingDir: root,
        adopt: true,
      };
      const usage = readCardStreamUsageSnapshot(legacyRow, larkAppId);
      expect(usage?.totalTokens).toBe(960);
    });

    it('does not resolve traeHome on bulk list rows (includeTokenUsage:false)', () => {
      // Fleet bulk composition must not perform per-row synchronous env/config
      // I/O; the field is only needed on the single-session detail route.
      const daemonHome = join(root, 'bulk-daemon');
      const childHome = join(root, 'bulk-child');
      mkdirSync(daemonHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const cliSid = randomUUID();
      writeTraexRollout(childHome, cliSid, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });

      const larkAppId = 'cli_card_stream_bulk';
      registerBot({
        larkAppId,
        larkAppSecret: '',
        apiOnly: true,
        cliId: 'traex',
        allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const session = {
        sessionId: 'sid_bulk',
        chatId: 'oc_b', rootMessageId: 'om_b', chatType: 'group', scope: 'thread',
        status: 'active', createdAt: new Date().toISOString(), title: 't',
        larkAppId, cliId: 'traex', cliSessionId: cliSid, workingDir: root,
      } as unknown as Session;
      const bulkOpts = { includeTokenUsage: false, includeTranscriptTodos: false, includeTurnReplyContexts: false };

      expect(composeRowFromPersistedActive(session, bulkOpts).traeHome).toBeUndefined();
      expect(composeRowFromClosed({ ...session, status: 'closed', closedAt: new Date().toISOString() } as unknown as Session, bulkOpts).traeHome).toBeUndefined();

      const ds = {
        session, larkAppId, chatId: 'oc_b', chatType: 'group', workingDir: root,
        worker: { pid: 1 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2,
      } as unknown as DaemonSession;
      expect(composeRowFromActive(ds, bulkOpts).traeHome).toBeUndefined();

      // The single-session (no opts) path still projects it.
      expect(composeRowFromPersistedActive(session).traeHome).toBe(childHome);
    });
  });
});
