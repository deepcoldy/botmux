import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { readCardStreamUsageSnapshot } from '../src/cli/card-stream-usage.js';
import { config } from '../src/config.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { composeRowFromActive, composeRowFromClosed, composeRowFromPersistedActive } from '../src/core/dashboard-rows.js';
import type { DaemonSession } from '../src/core/types.js';
import {
  __testOnly_resetRestartCoordinator,
  __testOnly_setupWorkerHandlers,
  initWorkerPool,
  requestSessionRestart,
} from '../src/core/worker-pool.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { traexHomeFromSpawn } from '../src/services/transcript-resolver.js';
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

      // Single-session (no opts) persisted row resolves the bot child home from
      // launch facts + current config (the same best-effort as the other readers).
      expect(composeRowFromPersistedActive(session).traeHome).toBe(childHome);

      // A live Active session with a spawn initConfig resolves from that
      // generation snapshot, not current bot config.
      const liveDs = {
        session, larkAppId, chatId: 'oc_b', chatType: 'group', workingDir: root,
        worker: { pid: 1 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2,
        initConfig: { cliId: 'traex', env: { TRAE_HOME: childHome } },
      } as unknown as DaemonSession;
      expect(composeRowFromActive(liveDs).traeHome).toBe(childHome);
    });

    it('uses the live generation initConfig home and tracks restart env (R4/R5-2)', () => {
      // Running session started with no TRAE_HOME: its spawn initConfig carries
      // no override, so the generation root is the inherited old home even
      // after current bot config drifts to a new empty child.
      const oldHome = join(root, 'drift-old-home');
      const newChildHome = join(root, 'drift-new-child');
      mkdirSync(oldHome, { recursive: true });
      mkdirSync(newChildHome, { recursive: true });
      process.env.TRAE_HOME = oldHome;

      const cliSid = randomUUID();
      writeTraexRollout(oldHome, cliSid, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 });
      writeTraexRollout(newChildHome, cliSid, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });

      const larkAppId = 'cli_card_stream_drift';
      registerBot({ larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [] });

      const session = {
        sessionId: 'sid_drift', chatId: 'oc_d', rootMessageId: 'om_d', chatType: 'group', scope: 'thread',
        status: 'active', createdAt: new Date().toISOString(), title: 't',
        larkAppId, cliId: 'traex', cliSessionId: cliSid, workingDir: root,
      } as unknown as Session;

      const ds = {
        session, larkAppId, chatId: 'oc_d', chatType: 'group', workingDir: root,
        worker: { pid: 1 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2,
        // Spawn snapshot: no bot TRAE_HOME override.
        initConfig: { cliId: 'traex', env: {} },
      } as unknown as DaemonSession;

      // Config drift after spawn.
      __testOnly_resetBotRegistry();
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: newChildHome },
      });

      const driftRow = composeRowFromActive(ds);
      expect(driftRow.traeHome).toBe(oldHome);
      expect(readCardStreamUsageSnapshot(driftRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(960);

      // A live /restart mirrors the new env into initConfig: projection tracks
      // the new generation root (no stale durable value).
      (ds as { initConfig: unknown }).initConfig = { cliId: 'traex', env: { TRAE_HOME: newChildHome } };
      const restartRow = composeRowFromActive(ds);
      expect(restartRow.traeHome).toBe(newChildHome);
      expect(readCardStreamUsageSnapshot(restartRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(2);
    });

    it('prefers the adopted target id/home over a stale managed generation (R5-4)', () => {
      // Managed generation A wrote rollout 960 under the bot child home; the
      // session is then adopted onto external target B (220) but the stale
      // managed cliSessionId must not win.
      const daemonHome = join(root, 'adopt-switch-daemon');
      const childHome = join(root, 'adopt-switch-child');
      mkdirSync(daemonHome, { recursive: true });
      mkdirSync(childHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const managedSid = randomUUID();
      const adoptedSid = randomUUID();
      writeTraexRollout(childHome, managedSid, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 }); // 960
      writeTraexRollout(daemonHome, adoptedSid, { inputTokens: 200, cachedInputTokens: 10, outputTokens: 20 }); // 220

      const larkAppId = 'cli_card_stream_adopt_switch';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });

      const session = {
        sessionId: 'sid_adopt_switch', chatId: 'oc_as', rootMessageId: 'om_as', chatType: 'group', scope: 'thread',
        status: 'active', createdAt: new Date().toISOString(), title: 't',
        larkAppId, cliId: 'traex',
        cliSessionId: managedSid, // stale pre-adopt managed id
        workingDir: root,
        adoptedFrom: { source: 'tmux', tmuxTarget: 'ext:0.0', originalCliPid: 9, cliId: 'traex', sessionId: adoptedSid, cwd: root },
      } as unknown as Session;

      const row = composeRowFromPersistedActive(session);
      expect(row.cliSessionId).toBe(adoptedSid);
      // Adopted resolution uses the inherited daemon home, not the bot child.
      expect(row.traeHome).toBe(daemonHome);
      const usage = readCardStreamUsageSnapshot(row as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId);
      expect(usage?.totalTokens).toBe(220);
    });

    it('uses managed B id/home when old adoption is retained only for deferred routing', () => {
      const daemonHome = join(root, 'deferred-reader-daemon');
      const childHome = join(root, 'deferred-reader-child');
      process.env.TRAE_HOME = daemonHome;
      const larkAppId = 'cli_card_stream_deferred_reader';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: childHome },
      });
      const reader = vi.fn(() => ({ tokens: null }));
      readCardStreamUsageSnapshot({
        sessionId: 'sid_deferred_reader', cliId: 'traex', cliSessionId: 'native-b',
        adoptedFrom: { cliId: 'traex', sessionId: 'native-a', cwd: root },
        projectImportSource: 'resume_import', adopt: true, workingDir: root,
      }, larkAppId, reader);

      expect(reader.mock.calls[0][0].cliSessionId).toBe('native-b');
      expect(reader.mock.calls[0][0].traeHome).toBe(childHome);
    });

    it('never forces TraeX for an explicit non-TraeX cliId even with a stale home (R5-4)', () => {
      const reader = vi.fn(() => ({ tokens: null }));
      readCardStreamUsageSnapshot({
        sessionId: 'sid_codex',
        cliId: 'codex',
        traeHome: '/some/stale/trae',
      }, 'cli_app', reader);
      expect(reader.mock.calls[0][0].cliId).toBe('codex');
      expect(reader.mock.calls[0][0].traeHome).toBeUndefined();
    });

    it('keeps the previous running home across in-flight and failed live restarts, updating only on succeeded receipt (R6 P2-1)', async () => {
      const oldHome = join(root, 'r6-restart-old');
      const newHome = join(root, 'r6-restart-new');
      mkdirSync(oldHome, { recursive: true });
      mkdirSync(newHome, { recursive: true });
      process.env.TRAE_HOME = join(root, 'r6-daemon-unused');

      const cliSid = randomUUID();
      writeTraexRollout(oldHome, cliSid, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 }); // 960
      writeTraexRollout(newHome, cliSid, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }); // 2

      const larkAppId = 'cli_card_stream_r6_restart_fail';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: newHome },
      });
      initSessionStore(larkAppId, { owner: true });
      __testOnly_resetRestartCoordinator();
      initWorkerPool({
        sessionReply: async () => 'om_reply',
        getSessionWorkingDir: () => root,
        getActiveCount: () => 1,
        closeSession: () => {},
      });

      const session = createSession('oc_r6_rf', 'om_r6_rf', 'r6-restart-fail', 'group', 'thread');
      session.larkAppId = larkAppId;
      session.cliId = 'traex';
      session.cliSessionId = cliSid;
      session.workingDir = root;
      session.workerGeneration = 1;
      updateSession(session);

      const sent: Array<Record<string, unknown>> = [];
      const worker = Object.assign(new EventEmitter(), {
        pid: 4242,
        killed: false,
        connected: true,
        send: vi.fn((msg: Record<string, unknown>) => { sent.push(msg); return true; }),
        kill: vi.fn(),
      }) as unknown as ChildProcess;

      const ds = {
        session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        workingDir: root, worker, workerGeneration: 1, workerReady: true, cliReady: true,
        workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle',
        spawnedAt: 1, lastMessageAt: 2,
        initConfig: { type: 'init', cliId: 'traex', env: { TRAE_HOME: oldHome }, workingDir: root },
      } as unknown as DaemonSession;

      __testOnly_setupWorkerHandlers(ds, worker, { ready: true, failureNotified: false }, 1);
      expect(composeRowFromActive(ds).traeHome).toBe(oldHome);

      const statuses: string[] = [];
      const req = requestSessionRestart(ds, {
        source: 'user_command',
        notify: async (status) => { statuses.push(status); },
      });
      expect(req).toBeDefined();
      const restartMsg = sent.find(m => m.type === 'restart');
      expect(restartMsg?.attemptId).toBeTypeOf('string');
      // Optimistic patch already mutated initConfig.env to newHome, yet Active
      // projection must stay on oldHome until the restart actually succeeds.
      expect(ds.initConfig?.env?.TRAE_HOME).toBe(newHome);
      expect(composeRowFromActive(ds).traeHome).toBe(oldHome);

      // Correlated failed receipt: old CLI is still running oldHome.
      worker.emit('message', {
        type: 'restart_result',
        attemptId: restartMsg!.attemptId,
        status: 'failed',
        category: 'spawn_failed',
      });
      await Promise.resolve();
      const afterFailedRow = composeRowFromActive(ds);
      expect(afterFailedRow.traeHome).toBe(oldHome);
      expect(readCardStreamUsageSnapshot(afterFailedRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(960);

      // The failed replacement leaves the OLD CLI alive. Once its real
      // prompt_ready arrives, a native /clear is an episode on that ready CLI,
      // not a replacement pre-ready receipt: keep reading its confirmed A home.
      const clearedSid = randomUUID();
      writeTraexRollout(oldHome, clearedSid, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 });
      writeTraexRollout(newHome, clearedSid, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });
      worker.emit('message', { type: 'prompt_ready' });
      await Promise.resolve();
      expect(ds.cliReady).toBe(true);
      worker.emit('message', { type: 'cli_session_id', cliSessionId: clearedSid });
      await Promise.resolve();
      expect(ds.confirmedTraeHome).toBe(oldHome);
      const afterNativeClearRow = composeRowFromActive(ds);
      expect(afterNativeClearRow.traeHome).toBe(oldHome);
      expect(readCardStreamUsageSnapshot(afterNativeClearRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(960);

      // A subsequent restart that succeeds updates the confirmed running home.
      const req2 = requestSessionRestart(ds, {
        source: 'user_command',
        notify: async (status) => { statuses.push(status); },
      });
      expect(req2).toBeDefined();
      const restartMsg2 = sent.filter(m => m.type === 'restart')[1];
      worker.emit('message', {
        type: 'restart_result',
        attemptId: restartMsg2!.attemptId,
        status: 'succeeded',
        category: 'prompt_ready',
        traeHome: newHome,
      });
      await Promise.resolve();
      const afterSuccessRow = composeRowFromActive(ds);
      expect(afterSuccessRow.traeHome).toBe(newHome);
      expect(readCardStreamUsageSnapshot(afterSuccessRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(2);
    });

    it('drops the predecessor home when a replacement native id arrives before ready', async () => {
      const oldHome = join(root, 'r6-pre-ready-old');
      const newHome = join(root, 'r6-pre-ready-new');
      mkdirSync(oldHome, { recursive: true });
      mkdirSync(newHome, { recursive: true });
      const larkAppId = 'cli_card_stream_r6_pre_ready';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: newHome },
      });
      initSessionStore(larkAppId, { owner: true });
      initWorkerPool({
        sessionReply: async () => 'om_reply', getSessionWorkingDir: () => root,
        getActiveCount: () => 1, closeSession: () => {},
      });
      const session = createSession('oc_r6_pre_ready', 'om_r6_pre_ready', 'r6-pre-ready', 'group', 'thread');
      session.larkAppId = larkAppId;
      session.cliId = 'traex';
      session.cliSessionId = 'native-a';
      session.workingDir = root;
      session.workerGeneration = 1;
      updateSession(session);
      const worker = Object.assign(new EventEmitter(), {
        pid: 5109, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      }) as unknown as ChildProcess;
      const ds = {
        session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        workingDir: root, worker, workerGeneration: 1, workerReady: true, cliReady: false,
        workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle',
        spawnedAt: 1, lastMessageAt: 2, confirmedTraeHome: oldHome,
        initConfig: { type: 'init', cliId: 'traex', env: { TRAE_HOME: newHome }, workingDir: root },
      } as unknown as DaemonSession;
      __testOnly_setupWorkerHandlers(ds, worker, { ready: true, failureNotified: false }, 1);
      expect(composeRowFromActive(ds).traeHome).toBe(oldHome);

      worker.emit('message', { type: 'cli_session_id', cliSessionId: 'native-b' });
      await Promise.resolve();
      expect(session.cliSessionId).toBe('native-b');
      expect(ds.confirmedTraeHome).toBeUndefined();
      expect(composeRowFromActive(ds).traeHome).toBe(newHome);

      worker.emit('message', { type: 'ready', port: 0, token: 'tok-pre-ready', traeHome: newHome });
      await Promise.resolve();
      expect(ds.confirmedTraeHome).toBe(newHome);
      expect(composeRowFromActive(ds).traeHome).toBe(newHome);
    });

    it('preserves the surviving home on persistent reattach instead of trusting the new initConfig (R6 P2-1)', () => {
      const oldHome = join(root, 'r6-reattach-old');
      const newHome = join(root, 'r6-reattach-new');
      mkdirSync(oldHome, { recursive: true });
      mkdirSync(newHome, { recursive: true });

      const larkAppId = 'cli_card_stream_r6_reattach';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: newHome },
      });
      initSessionStore(larkAppId, { owner: true });
      initWorkerPool({
        sessionReply: async () => 'om_reply',
        getSessionWorkingDir: () => root,
        getActiveCount: () => 1,
        closeSession: () => {},
      });

      const session = createSession('oc_r6_ra', 'om_r6_ra', 'r6-reattach', 'group', 'thread');
      session.larkAppId = larkAppId;
      session.cliId = 'traex';
      session.workingDir = root;
      session.workerGeneration = 1;
      updateSession(session);

      const worker1 = Object.assign(new EventEmitter(), {
        pid: 5101, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      }) as unknown as ChildProcess;
      const ds = {
        session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        workingDir: root, worker: worker1, workerGeneration: 1, workerReady: false, cliReady: false,
        workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle',
        spawnedAt: 1, lastMessageAt: 2,
        initConfig: { type: 'init', cliId: 'traex', env: { TRAE_HOME: oldHome }, workingDir: root },
      } as unknown as DaemonSession;

      __testOnly_setupWorkerHandlers(ds, worker1, { ready: false, failureNotified: false }, 1);
      worker1.emit('message', { type: 'ready', port: 0, token: 'tok1', traeHome: oldHome });
      expect(composeRowFromActive(ds).traeHome).toBe(oldHome);

      // Worker 2 replaces worker 1 after bot config drifted to newHome, but
      // reattaches to the surviving persistent CLI pane (no fresh spawn).
      const worker2 = Object.assign(new EventEmitter(), {
        pid: 5102, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      }) as unknown as ChildProcess;
      ds.worker = worker2;
      ds.workerGeneration = 2;
      ds.session.workerGeneration = 2;
      ds.initConfig = { type: 'init', cliId: 'traex', env: { TRAE_HOME: newHome }, workingDir: root } as unknown as DaemonSession['initConfig'];
      __testOnly_setupWorkerHandlers(ds, worker2, { ready: false, failureNotified: false }, 2);
      worker2.emit('message', { type: 'ready', port: 0, token: 'tok2', persistentReattach: true });

      expect(composeRowFromActive(ds).traeHome).toBe(oldHome);
    });

    it('keeps adopted sessions on the inherited daemon home even after restart merges bot env into initConfig (R6 P2-2)', async () => {
      const daemonHome = join(root, 'r6-adopt-daemon');
      const botChildHome = join(root, 'r6-adopt-bot-child');
      mkdirSync(daemonHome, { recursive: true });
      mkdirSync(botChildHome, { recursive: true });
      process.env.TRAE_HOME = daemonHome;

      const adoptedSid = randomUUID();
      writeTraexRollout(daemonHome, adoptedSid, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 }); // 960
      writeTraexRollout(botChildHome, adoptedSid, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }); // 2

      const larkAppId = 'cli_card_stream_r6_adopt_restart';
      registerBot({
        larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
        env: { TRAE_HOME: botChildHome },
      });
      initSessionStore(larkAppId, { owner: true });
      __testOnly_resetRestartCoordinator();
      initWorkerPool({
        sessionReply: async () => 'om_reply',
        getSessionWorkingDir: () => root,
        getActiveCount: () => 1,
        closeSession: () => {},
      });

      const session = createSession('oc_r6_ar', 'om_r6_ar', 'r6-adopt-restart', 'group', 'thread');
      session.larkAppId = larkAppId;
      session.cliId = 'traex';
      session.cliSessionId = adoptedSid;
      session.workingDir = root;
      session.workerGeneration = 1;
      session.adoptedFrom = {
        source: 'tmux', tmuxTarget: 'ext:0.0', originalCliPid: 77, cliId: 'traex', sessionId: adoptedSid, cwd: root,
      };
      updateSession(session);

      const sent: Array<Record<string, unknown>> = [];
      const worker = Object.assign(new EventEmitter(), {
        pid: 4343, killed: false, connected: true,
        send: vi.fn((msg: Record<string, unknown>) => { sent.push(msg); return true; }),
        kill: vi.fn(),
      }) as unknown as ChildProcess;

      const ds = {
        session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        workingDir: root, worker, workerGeneration: 1, workerReady: true, cliReady: true,
        workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle',
        spawnedAt: 1, lastMessageAt: 2,
        adoptedFrom: { ...session.adoptedFrom },
        initConfig: { type: 'init', cliId: 'traex', adoptMode: true, env: {}, workingDir: root },
      } as unknown as DaemonSession;

      __testOnly_setupWorkerHandlers(ds, worker, { ready: true, failureNotified: false }, 1);
      expect(composeRowFromActive(ds).traeHome).toBe(daemonHome);

      requestSessionRestart(ds, { source: 'user_command', notify: async () => {} });
      const restartMsg = sent.find(m => m.type === 'restart');
      expect(restartMsg?.attemptId).toBeTypeOf('string');
      // Even though restart merged botChildHome into initConfig.env, pinWorkerTraeHome
      // is a no-op for adoptMode:true, so the live adopted projection must stay on daemonHome.
      expect(ds.initConfig?.env?.TRAE_HOME).toBe(botChildHome);
      expect(composeRowFromActive(ds).traeHome).toBe(daemonHome);

      worker.emit('message', {
        type: 'restart_result',
        attemptId: restartMsg!.attemptId,
        status: 'succeeded',
        category: 'prompt_ready',
      });
      await Promise.resolve();
      const afterRow = composeRowFromActive(ds);
      expect(afterRow.traeHome).toBe(daemonHome);
      expect(readCardStreamUsageSnapshot(afterRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(960);
    });
  });
});

describe('traexHomeFromSpawn', () => {
  const prevTraeHome = process.env.TRAE_HOME;
  afterEach(() => {
    if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = prevTraeHome;
  });

  it('uses the spawn env override and absolutizes relative paths against cwd', () => {
    process.env.TRAE_HOME = '/daemon/inherited';
    expect(traexHomeFromSpawn({ env: { TRAE_HOME: '/bot/child' }, cwd: '/work' })).toBe('/bot/child');
    expect(traexHomeFromSpawn({ env: { TRAE_HOME: './local-trae' }, cwd: '/work' })).toBe(resolve('/work', './local-trae'));
  });

  it('honors envUnset for an inherited key the bot does not re-set', () => {
    process.env.TRAE_HOME = '/daemon/inherited';
    const unset = traexHomeFromSpawn({ envUnset: ['TRAE_HOME'], cwd: '/work' });
    expect(unset.endsWith('.trae')).toBe(true);
    expect(unset).not.toBe('/daemon/inherited');
  });

  it('falls back to ~/.trae when no TRAE_HOME is composed', () => {
    delete process.env.TRAE_HOME;
    const home = traexHomeFromSpawn({ cwd: '/work' });
    expect(home.endsWith('.trae')).toBe(true);
  });
});
