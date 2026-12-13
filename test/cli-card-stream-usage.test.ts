import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { readCardStreamUsageSnapshot } from '../src/cli/card-stream-usage.js';
import { config } from '../src/config.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';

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
  });
});
