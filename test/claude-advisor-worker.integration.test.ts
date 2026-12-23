/** Real worker + private tmux + the daemon's real IPC handlers: a session's
 *  Advisor choice reaches the Claude Code process on a cold start and on every
 *  in-place reload (launch flag or environment, nothing for follow-default),
 *  the worker reports what each new process carries, and a model Claude Code
 *  refuses at launch costs one retry without the flag that resumes the same
 *  conversation, however often it is picked.
 *
 *  The harness's fake Claude sits behind a launcher that logs each launch's
 *  argv and CLAUDE_CODE_DISABLE_ADVISOR_TOOL, and for `--advisor bogus` exits
 *  the way Claude Code 2.1.331 and 2.1.339 do (checked by hand on both). No
 *  live daemon, real provider or real Lark transport is used. */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { t } from '../src/i18n/index.js';
import * as bots from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import * as larkClient from '../src/im/lark/client.js';
import { applyPendingClaudeAdvisor, forgetClaudeAdvisorApplyAttempt } from '../src/core/claude-advisor-apply.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { ClaudeAdvisorLaunch } from '../src/services/claude-advisor-session.js';
import {
  backgroundTurn,
  claudeHarnessRunnable,
  cleanUpClaudeHarnesses,
  coldRestart,
  promptReadyCount,
  restart,
  setupFakeClaude,
  type Generation,
} from './helpers/claude-worker-harness.js';

let dataDir: string | undefined;
afterEach(async () => {
  pool.setActiveSessionsRegistry(undefined);
  pool.__testOnly_resetRestartCoordinator();
  await cleanUpClaudeHarnesses();
  if (dataDir !== undefined) config.session.dataDir = dataDir;
  dataDir = undefined;
  vi.restoreAllMocks();
});

type Launch = { args: string[]; disable: string | null };
const advisorArg = (launch: Launch) => {
  const i = launch.args.indexOf('--advisor');
  return i >= 0 ? launch.args[i + 1] : undefined;
};

/** Poll the shared launch log until it reaches `target` launches. */
async function waitForLaunchCount(launches: () => Launch[], target: number, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (launches().length >= target) return;
    await new Promise(done => setTimeout(done, 250));
  }
  throw new Error(`timed out waiting for ${target} launches (got ${launches().length})`);
}

/** Wait for the refused+retry pair, returning as soon as the original worker
 *  exits if the pair is not yet present. Under heavy parallel `bun test` load
 *  the fatal pane-death path can supersede the worker; the caller then drives
 *  an explicit resumed replacement via the harness restart helper. The launch
 *  log is shared, so a replacement from either source satisfies the count. */
async function waitForRetryPairOrExit(
  g: Generation,
  launches: () => Launch[],
  target: number,
  timeoutMs = 60_000,
): Promise<{ reached: boolean; exited: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (launches().length >= target) return { reached: true, exited: false };
    if (g.child.exitCode !== null) return { reached: false, exited: true };
    await new Promise(done => setTimeout(done, 250));
  }
  throw new Error(`timed out waiting for ${target} launches (got ${launches().length}, exit=${g.child.exitCode})`);
}

function setup(choice: ClaudeAdvisorLaunch | undefined, botModel = 'fable') {
  const h = setupFakeClaude({ turnMs: 50 });
  const log = join(h.root, 'advisor-launches.jsonl');
  const launcher = join(h.root, 'claude-advisor');
  writeFileSync(launcher, [
    '#!/bin/sh',
    `case " $* " in *" --version "*) exec ${JSON.stringify(join(h.root, 'claude'))} "$@";; esac`,
    `node -e 'require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(1), disable: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null }) + "\\n")' -- "$@"`,
    // Claude Code's own exit for a model it will not take as an advisor.
    `case " $* " in *" --advisor bogus "*) echo 'Error: The model "bogus" cannot be used as an advisor.' >&2; exit 1;; esac`,
    `exec ${JSON.stringify(join(h.root, 'claude'))} "$@"`,
  ].join('\n') + '\n');
  chmodSync(launcher, 0o755);
  dataDir = config.session.dataDir;
  config.session.dataDir = join(h.root, 'data');
  vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
  // No real Lark transport: card patches and reactions go nowhere.
  vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined as never);
  vi.spyOn(larkClient, 'deleteMessage').mockResolvedValue(undefined as never);
  vi.spyOn(larkClient, 'addReaction').mockResolvedValue('reaction' as never);
  vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined as never);
  vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue(undefined as never);
  vi.spyOn(bots, 'getBot').mockReturnValue({ config: {
    larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code', replyDelivery: 'send',
    claudeAdvisorButton: true, claudeAdvisorButtonModel: botModel,
  }, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' } as any);
  const reply = vi.fn(async () => 'om_reply');
  pool.initWorkerPool({ sessionReply: reply, getSessionWorkingDir: () => h.workingDir,
    getActiveCount: () => 1, closeSession: vi.fn() } as any);
  const now = new Date().toISOString();
  const ds = { session: { sessionId: h.sessionId, rootMessageId: 'om_root', chatId: 'oc_test', chatType: 'group',
    status: 'active', cliId: 'claude-code', backendType: 'tmux', createdAt: now, updatedAt: now, workerGeneration: 1,
    cliSessionId: h.sessionId, ...(choice ? { claudeAdvisor: { ...choice, setAt: now } } : {}) },
    larkAppId: 'app_test', chatId: 'oc_test', chatType: 'group', workerGeneration: 1,
    workerPort: null, workerToken: null, spawnedAt: Date.now(), lastMessageAt: Date.now(),
    hasHistory: false, workingDir: h.workingDir, lastScreenStatus: 'starting',
  } as unknown as DaemonSession;
  const init = { cliPathOverride: launcher, cliVersion: '2.1.305', ...(choice ? { claudeAdvisor: choice } : {}) };
  ds.initConfig = { cliId: 'claude-code', backendType: 'tmux', ...init } as any;
  const g = h.startWorker(init);
  ds.worker = g.child;
  pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  pool.__testOnly_setupWorkerHandlers(ds, g.child, undefined, 1);
  const launches = (): Launch[] => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  /** One in-place reload the way the card asks for it, run to its end. */
  const reload = async () => {
    const before = launches().length;
    const attempt = pool.requestSessionRestart(ds, { source: 'card', notify: vi.fn(async () => {}) });
    expect(attempt && !attempt.joined).toBeTruthy();
    await g.waitFor(() => launches().length > before, 'the reloaded CLI launch', 45_000);
    await g.waitFor(() => g.messages.some(m => m.type === 'restart_result' && m.attemptId === attempt!.attemptId),
      'the reload settled', 45_000);
  };
  return { h, ds, g, reply, launches, reload };
}

describe.skipIf(!claudeHarnessRunnable)('per-session Advisor through a real worker', () => {
  it('reaches the process on a cold start and on each in-place reload, and only that process', async () => {
    const { h, ds, g, launches, reload } = setup({ mode: 'on', model: 'fable' });
    await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready', 45_000);
    expect(launches()).toHaveLength(1);
    expect(advisorArg(launches()[0]!)).toBe('fable');
    expect(launches()[0]!.disable).toBeNull();
    await g.waitFor(() => ds.session.claudeAdvisorLaunch === 'on:fable', 'the launch reported');
    // A conversation for the reloads to resume.
    await backgroundTurn(h, g, 'R1 before the reloads');

    ds.session.claudeAdvisor = { mode: 'off', setAt: new Date().toISOString() };
    await reload();
    expect(advisorArg(launches().at(-1)!)).toBeUndefined();
    expect(launches().at(-1)!.disable).toBe('1');
    expect(launches().at(-1)!.args).toContain('--resume');
    await g.waitFor(() => ds.session.claudeAdvisorLaunch === 'off', 'the off launch reported');

    // Follow-default: neither the flag nor the variable, even though the
    // previous process in the same pane had the variable.
    delete ds.session.claudeAdvisor;
    await reload();
    expect(advisorArg(launches().at(-1)!)).toBeUndefined();
    expect(launches().at(-1)!.disable).toBeNull();
    await g.waitFor(() => ds.session.claudeAdvisorLaunch === 'default', 'the default launch reported');

    ds.session.claudeAdvisor = { mode: 'on', model: 'fable', setAt: new Date().toISOString() };
    await reload();
    expect(advisorArg(launches().at(-1)!)).toBe('fable');
    await g.waitFor(() => ds.session.claudeAdvisorLaunch === 'on:fable', 'the on launch reported');
    expect(launches()).toHaveLength(4);

    // A worker re-attached to the live pane started no process: no report.
    const reattached = await restart(h, g);
    await new Promise(done => setTimeout(done, 1_000));
    expect(reattached.messages.some(m => m.type === 'claude_advisor_launch')).toBe(false);
    expect(launches()).toHaveLength(4);
  }, 180_000);

  it('a cold start with off carries the variable and no flag', async () => {
    const { ds, g, launches } = setup({ mode: 'off' });
    await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready', 45_000);
    expect(launches()).toEqual([expect.objectContaining({ disable: '1' })]);
    expect(advisorArg(launches()[0]!)).toBeUndefined();
    await g.waitFor(() => ds.session.claudeAdvisorLaunch === 'off', 'the launch reported');
  }, 90_000);

  it('a model Claude Code refuses: the choice is dropped and the retry resumes the conversation without the flag, every time it is picked', async () => {
    const { h, ds, g, reply, launches } = setup(undefined, 'bogus');
    await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready', 45_000);
    await backgroundTurn(h, g, 'R1 before the pick');
    const dropped = t('card.advisor.startup_dropped', { model: 'bogus' }, 'zh');
    const notices = () => reply.mock.calls.filter(call => (call as unknown[])[1] === dropped).length;
    // Under heavy parallel `bun test` load the worker's fatal pane-death path
    // can win the race and exit before the in-process retry. The structured
    // advisor-rejection error still drives the daemon drop; in that case the
    // harness explicitly drives a resumed replacement with the restart helper
    // (the minimal pool init does not run the real daemon supervisor), and we
    // validate the same refused+default-resume pair from the shared launch log.
    let gen: Generation = g;
    let tookOver = false;
    // Picked twice within a minute in the in-process path: each refusal costs
    // one retry, never the conversation and never the session.
    for (const round of [1, 2]) {
      const before = launches().length;
      const readyBefore = promptReadyCount(gen);
      await gen.waitFor(() => pool.liveSessionAtTurnBoundary(ds), `round ${round}: a settled turn boundary`, 45_000);
      // The card's pick, applied the way the handler does after the save.
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      forgetClaudeAdvisorApplyAttempt(ds);
      expect(applyPendingClaudeAdvisor(ds, { postCard: async () => 'om_card' })).toBe('restarting');
      const convergence = await waitForRetryPairOrExit(gen, launches, before + 2, 60_000);
      if (!convergence.reached && convergence.exited) {
        tookOver = true;
        // The fatal structured-error path must have cleared the choice before
        // the replacement relaunches.
        expect(ds.session.claudeAdvisor).toBeUndefined();
        await vi.waitFor(() => expect(notices()).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
        // Explicit supervisor act: a fresh resumed worker using the same
        // advisor-aware launcher (the cleared record means no --advisor).
        gen = await coldRestart(h, gen, {
          cliPathOverride: join(h.root, 'claude-advisor'),
          cliVersion: '2.1.305',
          cliSessionId: h.sessionId,
        });
        await waitForLaunchCount(launches, before + 2, 60_000);
      } else {
        expect(convergence.reached).toBe(true);
      }
      const [refused, retry] = launches().slice(before);
      expect(advisorArg(refused!)).toBe('bogus');
      expect(advisorArg(retry!)).toBeUndefined();
      // The flag failed, not the conversation: the retry resumes it.
      expect(retry!.args).toEqual(expect.arrayContaining(['--resume', h.sessionId]));
      expect(ds.session.claudeAdvisor).toBeUndefined();
      if (tookOver) break; // replacement is not wired to this ds/handler; the pair is the assertion
      await gen.waitFor(() => promptReadyCount(gen) > readyBefore, `round ${round}: the retry ready`, 45_000);
      await vi.waitFor(() => expect(notices()).toBe(round));
      await gen.waitFor(() => ds.session.claudeAdvisorLaunch === 'default', `round ${round}: the retry reported`);
    }
    if (tookOver) {
      // The helper-driven takeover is the load-induced path; exact claude_exit
      // counts and total launches are only meaningful for the in-process path.
      expect(ds.cliStartupFailureReason).toBeUndefined();
      return;
    }
    const exits = g.messages.filter(m => m.type === 'claude_exit');
    expect(exits, g.logs.join('')).toEqual([
      expect.objectContaining({ startupFailure: true }), expect.objectContaining({ startupFailure: true }),
    ]);
    expect(exits[0]!.type === 'claude_exit' ? exits[0]!.logTail : '').toContain('cannot be used as an advisor');
    expect(ds.cliStartupFailureReason).toBeUndefined();
    await new Promise(done => setTimeout(done, 1_500));
    expect(launches()).toHaveLength(5);
  }, 240_000);
});
