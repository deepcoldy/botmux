/**
 * Per-session Advisor on Claude Code sessions (live-card picker, bots.json
 * `claudeAdvisorButton`): what a launch carries, the choice saved on the
 * session, the in-place reload that applies a pick, and the fallback when a
 * launch with `--advisor` dies at startup. Real worker-pool predicates, restart
 * request and session store; only the bot registry and the card repaint are
 * injected.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import {
  CLAUDE_ADVISOR_SESSION_MIN_VERSION,
  claudeAdvisorRejectedModel,
  isExplicitClaudeAdvisorRejection,
  resolveClaudeAdvisorLaunch,
} from '../src/services/claude-advisor-session.js';
import {
  __testOnly_resetRestartCoordinator,
  claudeAdvisorControl,
  dropClaudeAdvisorAfterRejection,
  dropClaudeAdvisorAfterStartupFailure,
  latestClaudeAdvisorForRespawn,
  noteClaudeAdvisorLaunch,
  requestSessionRestart,
  setActiveSessionsRegistry,
  setCurrentCliVersion,
  setSessionClaudeAdvisor,
} from '../src/core/worker-pool.js';
import { applyWorkerLaunchModel } from '../src/core/worker-launch-model.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { runtimeInstallationKey } from '../src/adapters/cli/runtime.js';
import { buildBotmuxEnvAssignments, shellWrapperScript } from '../src/adapters/backend/tmux-backend.js';
import { isBotmuxManagedTmuxEnvKey, isBotmuxManagedTmuxServerGlobalEnvKey } from '../src/utils/child-env.js';
import {
  applyPendingClaudeAdvisor,
  claudeAdvisorEdges,
  forgetClaudeAdvisorApplyAttempt,
} from '../src/core/claude-advisor-apply.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { RestartCoordinator } from '../src/core/restart-coordinator.js';

/** A Claude Code version that has both the flag and the disable variable. */
const V = '2.1.339';
const ON = { mode: 'on', model: 'fable' } as const;
// Claude Code's own variable and flag (external protocol values).
const DISABLE = 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL';

describe('what one launch carries', () => {
  it('on → --advisor <model>; off → the disable variable; no choice → neither', () => {
    expect(resolveClaudeAdvisorLaunch({ launch: ON, adapterId: 'claude-code', cliVersion: V }))
      .toEqual({ args: ['--advisor', 'fable'], env: {}, key: 'on:fable' });
    expect(resolveClaudeAdvisorLaunch({ launch: { mode: 'off' }, adapterId: 'claude-code', cliVersion: V }))
      .toEqual({ args: [], env: { [DISABLE]: '1' }, key: 'off' });
    expect(resolveClaudeAdvisorLaunch({ launch: undefined, adapterId: 'claude-code', cliVersion: V }))
      .toEqual({ args: [], env: {}, key: 'default' });
  });

  it('nothing for another CLI, an older or unknown Claude Code, or a malformed model', () => {
    const none = { args: [], env: {}, key: 'default' };
    for (const adapterId of ['seed', 'codex', undefined]) {
      expect(resolveClaudeAdvisorLaunch({ launch: ON, adapterId, cliVersion: V })).toEqual(none);
    }
    for (const cliVersion of ['2.1.0', '1.0.0', 'unknown', undefined]) {
      expect(resolveClaudeAdvisorLaunch({ launch: ON, adapterId: 'claude-code', cliVersion })).toEqual(none);
      expect(resolveClaudeAdvisorLaunch({ launch: { mode: 'off' }, adapterId: 'claude-code', cliVersion })).toEqual(none);
    }
    expect(resolveClaudeAdvisorLaunch({ launch: ON, adapterId: 'claude-code', cliVersion: CLAUDE_ADVISOR_SESSION_MIN_VERSION }).key)
      .toBe('on:fable');
    for (const model of ['--dangerously-skip-permissions', 'fable opus', '']) {
      expect(resolveClaudeAdvisorLaunch({ launch: { mode: 'on', model }, adapterId: 'claude-code', cliVersion: V })).toEqual(none);
    }
  });

  it('the Claude Code launch line takes the flag; the seed variant and an older version do not', () => {
    const claude = createCliAdapterSync('claude-code');
    const args = (extra: Record<string, unknown>) => claude.buildArgs({ sessionId: 's', resume: false, cliVersion: V, ...extra } as any);
    const on = args({ claudeAdvisor: ON });
    expect(on[on.indexOf('--advisor') + 1]).toBe('fable');
    expect(args({})).not.toContain('--advisor');
    expect(args({ claudeAdvisor: { mode: 'off' } })).not.toContain('--advisor');
    expect(args({ claudeAdvisor: ON, cliVersion: '2.1.0' })).not.toContain('--advisor');
    expect(createCliAdapterSync('seed').buildArgs({ sessionId: 's', resume: false, cliVersion: V, claudeAdvisor: ON } as any))
      .not.toContain('--advisor');
  });

  it('an in-place respawn keeps, replaces or drops the choice its launch snapshot carries', () => {
    const snapshot: any = { claudeAdvisor: ON };
    applyWorkerLaunchModel(snapshot, {});
    expect(snapshot.claudeAdvisor).toEqual(ON);
    applyWorkerLaunchModel(snapshot, { claudeAdvisor: { mode: 'off' } });
    expect(snapshot.claudeAdvisor).toEqual({ mode: 'off' });
    applyWorkerLaunchModel(snapshot, { claudeAdvisor: null });
    expect(snapshot.claudeAdvisor).toBeUndefined();
  });

  it('the disable variable reaches a tmux pane without deleting one the user sets', () => {
    expect(buildBotmuxEnvAssignments({ [DISABLE]: '1' })).toContain(`${DISABLE}=1`);
    expect(buildBotmuxEnvAssignments({})).not.toContain(DISABLE);
    // Kept off the shared tmux client env, but never rewritten as a server
    // global nor unset after the user's rcfiles.
    expect(isBotmuxManagedTmuxEnvKey(DISABLE)).toBe(true);
    expect(isBotmuxManagedTmuxServerGlobalEnvKey(DISABLE)).toBe(false);
    expect(shellWrapperScript('/bin')).not.toMatch(new RegExp(`unset [^;]*\\b${DISABLE}\\b`));
  });
});

const app = 'claude-advisor-session-app';
let dir: string;
let previous: string;
let bot: any;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-advisor-session-'));
  previous = config.session.dataDir;
  config.session.dataDir = dir;
  store.init(app);
  bot = { cliId: 'claude-code', claudeAdvisorButton: true, claudeAdvisorButtonModel: 'fable' };
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot }) as any);
  __testOnly_resetRestartCoordinator();
});

afterEach(() => {
  vi.restoreAllMocks();
  setActiveSessionsRegistry(undefined);
  delete process.env[DISABLE];
  config.session.dataDir = previous;
  store.init(app);
  rmSync(dir, { recursive: true, force: true });
});

/** A live Claude Code session on tmux, idle at a turn boundary. */
function fixture() {
  const s = store.createSession('chat', crypto.randomUUID(), 'topic');
  Object.assign(s, { larkAppId: app, cliId: 'claude-code', backendType: 'tmux', cliSessionId: 'native-1', workingDir: dir });
  store.updateSession(s);
  const worker: any = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(), kill: vi.fn() });
  const ds: any = {
    session: s, worker, workerReady: true, cliReady: true, workerGeneration: 1,
    initConfig: { cliId: 'claude-code', backendType: 'tmux', cliVersion: V },
    larkAppId: app, chatId: 'chat', scope: 'thread', lastScreenStatus: 'idle', hasHistory: true, workingDir: dir,
  };
  return ds;
}
const stored = (ds: any) => store.getSession(ds.session.sessionId)!;
const restarts = (ds: any) => ds.worker.send.mock.calls.map((call: any[]) => call[0]).filter((m: any) => m.type === 'restart');

describe('the picker a session offers', () => {
  it('follow-default / on with the bot model / off, nothing pending on a session never picked', () => {
    expect(claudeAdvisorControl(fixture())).toEqual({ choices: ['default', 'on:fable', 'off'], selected: 'default', pending: false });
  });

  it.each([
    ['the switch not exactly true', (ds: any) => { bot.claudeAdvisorButton = 'true'; return ds; }],
    ['another CLI', (ds: any) => { bot.cliId = 'codex'; ds.session.cliId = 'codex'; ds.initConfig.cliId = 'codex'; return ds; }],
    ['an adopted pane', (ds: any) => { ds.adoptedFrom = { tmuxTarget: 'x:0.0' }; return ds; }],
    ['a headless session', (ds: any) => { ds.session.headless = true; return ds; }],
    ['a live process on an older Claude Code', (ds: any) => { ds.initConfig.cliVersion = '2.1.0'; return ds; }],
    ['the disable variable in the bot env', (ds: any) => { bot.env = { [DISABLE]: '1' }; return ds; }],
    ['the disable variable inherited by the CLI', (ds: any) => { process.env[DISABLE] = '1'; return ds; }],
  ])('none with %s', (_name, change) => {
    expect(claudeAdvisorControl(change(fixture()))).toBeUndefined();
  });

  it('a session with no live process is offered on the version probed now, applied at its next start', () => {
    const ds = fixture();
    ds.worker = null;
    expect(claudeAdvisorControl(ds)).toBeUndefined();
    setCurrentCliVersion(V, runtimeInstallationKey({ cliId: 'claude-code' }));
    expect(claudeAdvisorControl(ds)).toMatchObject({ selected: 'default', pending: false, nextStart: true });
  });

  it('a session switched on before the bot model changed keeps offering the model it runs with', () => {
    const ds = fixture();
    expect(setSessionClaudeAdvisor(ds, 'on:fable')).toBe('saved');
    bot.claudeAdvisorButtonModel = 'opus';
    expect(claudeAdvisorControl(ds)).toMatchObject({ choices: ['default', 'on:opus', 'on:fable', 'off'], selected: 'on:fable' });
  });
});

describe('saving a pick', () => {
  it('writes the choice on the session record and leaves it pending until a launch reports carrying it', () => {
    const ds = fixture();
    expect(setSessionClaudeAdvisor(ds, 'on:fable', { setBy: 'ou_operator' })).toBe('saved');
    expect(stored(ds).claudeAdvisor).toMatchObject({ mode: 'on', model: 'fable', setBy: 'ou_operator' });
    expect(claudeAdvisorControl(ds)).toMatchObject({ selected: 'on:fable', pending: true });
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: ON });

    expect(noteClaudeAdvisorLaunch(ds, 'on:fable')).toBe(true);
    expect(claudeAdvisorControl(ds)).toMatchObject({ selected: 'on:fable', pending: false });
    expect(stored(ds).claudeAdvisorLaunch).toBe('on:fable');
    // The same report again writes nothing.
    expect(noteClaudeAdvisorLaunch(ds, 'on:fable')).toBe(false);
  });

  it('follow-default removes the choice from the record; off is saved as off', () => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'off');
    expect(stored(ds).claudeAdvisor).toMatchObject({ mode: 'off' });
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: { mode: 'off' } });
    expect(setSessionClaudeAdvisor(ds, 'default')).toBe('saved');
    expect('claudeAdvisor' in stored(ds)).toBe(false);
    expect(ds.session.claudeAdvisor).toBeUndefined();
    // A respawn must drop what its snapshot carried.
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: null });
  });

  it('a session that never used the picker never gains a launch record', () => {
    const ds = fixture();
    expect(noteClaudeAdvisorLaunch(ds, 'default')).toBe(false);
    expect('claudeAdvisorLaunch' in stored(ds)).toBe(false);
  });

  it('refuses an option not on offer, the current one, a session mid-close, and with the picker off', () => {
    const ds = fixture();
    expect(setSessionClaudeAdvisor(ds, 'on:opus')).toBe('invalid');
    expect(setSessionClaudeAdvisor(ds, 42)).toBe('invalid');
    expect(setSessionClaudeAdvisor(ds, 'default')).toBe('unchanged');
    ds.session.sessionLifecycle = 'closing';
    expect(setSessionClaudeAdvisor(ds, 'off')).toBe('busy');
    delete ds.session.sessionLifecycle;
    bot.claudeAdvisorButton = false;
    expect(setSessionClaudeAdvisor(ds, 'off')).toBe('unsupported');
    expect('claudeAdvisor' in stored(ds)).toBe(false);
  });

  it('a pick made from a stale view never overwrites a newer one on record', () => {
    const ds = fixture();
    // This view was taken before another writer saved a newer pick.
    ds.session = structuredClone(ds.session);
    const newer = { ...ds, session: stored(ds) };
    expect(setSessionClaudeAdvisor(newer, 'off')).toBe('saved');
    expect(() => setSessionClaudeAdvisor(ds, 'on:fable')).toThrow('session_advisor_changed');
    expect(stored(ds).claudeAdvisor).toMatchObject({ mode: 'off' });
    expect(ds.session.claudeAdvisor).toBeUndefined();
  });

  it('other CLIs get no Advisor field on a respawn', () => {
    const ds = fixture();
    ds.session.cliId = 'codex';
    ds.initConfig.cliId = 'codex';
    bot.cliId = 'codex';
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({});
  });
});

describe('applying a pick with an in-place reload', () => {
  const deps = () => ({ postCard: vi.fn(async () => 'om_card'), log: vi.fn() });

  it('reloads an idle session once per pick; the respawn carries the pick, and a later pick gets its own reload', () => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'on:fable');
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('restarting');
    expect(restarts(ds)).toHaveLength(1);
    // A reload the user asked for, not crash recovery: the worker keeps the
    // conversation if the launch then fails (no new-session fallback for it).
    expect(restarts(ds)[0]).toMatchObject({ claudeAdvisor: ON, launchSettingChange: true });

    // While that reload is on its way the card says it is reloading, not
    // that the next start applies it.
    expect(claudeAdvisorControl(ds)).toMatchObject({ pending: true });
    expect(claudeAdvisorControl(ds)?.nextStart).toBeUndefined();
    // Edges after it do not ask again for the same pick.
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('none');
    expect(restarts(ds)).toHaveLength(1);

    // The respawned process came up and reported carrying it; then
    // follow-default: the next respawn is told to drop it.
    __testOnly_resetRestartCoordinator();
    Object.assign(ds, { workerReady: true, cliReady: true, inPlaceRestartTurnTerminalPending: undefined });
    noteClaudeAdvisorLaunch(ds, 'on:fable');
    setSessionClaudeAdvisor(ds, 'default');
    forgetClaudeAdvisorApplyAttempt(ds);
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('restarting');
    expect(restarts(ds)[1]).toMatchObject({ claudeAdvisor: null });
  });

  it.each([
    ['a turn running', (ds: any) => { ds.lastScreenStatus = 'working'; }, (ds: any) => { ds.lastScreenStatus = 'idle'; }],
    ['background tasks', (ds: any) => { ds.backgroundTaskCount = 2; }, (ds: any) => { ds.backgroundTaskCount = 0; }],
    ['zero-count Monitor hold', (ds: any) => { ds.lastScreenCotHoldForBackground = true; }, (ds: any) => { delete ds.lastScreenCotHoldForBackground; }],
    ['input waiting to be typed', (ds: any) => { ds.pendingRawInput = 'next'; }, (ds: any) => { delete ds.pendingRawInput; }],
  ])('waits through %s, then reloads at the next settled boundary', (_name, busy, free) => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'off');
    busy(ds);
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('waiting');
    expect(restarts(ds)).toHaveLength(0);
    free(ds);
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('restarting');
    expect(restarts(ds)[0]).toMatchObject({ claudeAdvisor: { mode: 'off' } });
  });

  it('nothing to reload once the process carries the pick, without a live process, or with no conversation to resume', () => {
    const carried = fixture();
    setSessionClaudeAdvisor(carried, 'on:fable');
    noteClaudeAdvisorLaunch(carried, 'on:fable');
    expect(applyPendingClaudeAdvisor(carried, deps())).toBe('none');

    const cold = fixture();
    setSessionClaudeAdvisor(cold, 'on:fable');
    cold.worker = null;
    setCurrentCliVersion(V, runtimeInstallationKey({ cliId: 'claude-code' }));
    expect(applyPendingClaudeAdvisor(cold, deps())).toBe('none');

    const fresh = fixture();
    setSessionClaudeAdvisor(fresh, 'on:fable');
    fresh.session.cliSessionId = undefined;
    expect(applyPendingClaudeAdvisor(fresh, deps())).toBe('none');
    expect(restarts(fresh)).toHaveLength(0);
  });

  it('a reload that could not be handed to the worker: the card says the next start applies it, the edges leave it alone, and picking it again asks again', async () => {
    const ds = fixture();
    setActiveSessionsRegistry(new Map([['a', ds]]));
    ds.worker.send.mockImplementation((m: any) => { if (m.type === 'restart') throw new Error('channel closed'); });
    setSessionClaudeAdvisor(ds, 'off');
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('none');
    expect(claudeAdvisorControl(ds)).toMatchObject({ selected: 'off', pending: true, nextStart: true });

    ds.worker.send.mockReset();
    __testOnly_resetRestartCoordinator();
    Object.assign(ds, { workerReady: true, cliReady: true, inPlaceRestartTurnTerminalPending: undefined });
    const serialize = vi.fn(async (_ds: any, run: () => void) => run());
    const edges = claudeAdvisorEdges({ serialize, postCard: vi.fn(async () => 'om_card'), log: vi.fn() });
    for (let i = 0; i < 3; i++) {
      expect(edges.turnTerminal(ds)).toBeUndefined();
      expect(edges.screenStatus(ds, 'idle')).toBeUndefined();
    }
    expect(serialize).not.toHaveBeenCalled();
    expect(restarts(ds)).toHaveLength(0);

    // The same choice picked again (what the card does for it).
    forgetClaudeAdvisorApplyAttempt(ds);
    expect(claudeAdvisorControl(ds)?.nextStart).toBeUndefined();
    expect(applyPendingClaudeAdvisor(ds, deps())).toBe('restarting');
    expect(restarts(ds)).toEqual([expect.objectContaining({ claudeAdvisor: { mode: 'off' } })]);
  });

  it('with the picker switched off, launches carry no choice; the saved one waits and is pending again once the picker is back', async () => {
    const ds = fixture();
    setActiveSessionsRegistry(new Map([['a', ds]]));
    setSessionClaudeAdvisor(ds, 'off');
    noteClaudeAdvisorLaunch(ds, 'off');
    bot.claudeAdvisorButton = false;
    expect(claudeAdvisorControl(ds)).toBeUndefined();
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: null });
    const restart = requestSessionRestart(ds, { source: 'slash', notify: vi.fn(async () => {}) });
    expect(restart && !restart.joined).toBeTruthy();
    expect(restarts(ds)).toEqual([expect.objectContaining({ claudeAdvisor: null })]);
    // The process that restart started carries nothing; edges leave it be.
    __testOnly_resetRestartCoordinator();
    Object.assign(ds, { workerReady: true, cliReady: true, inPlaceRestartTurnTerminalPending: undefined });
    noteClaudeAdvisorLaunch(ds, 'default');
    const serialize = vi.fn(async (_ds: any, run: () => void) => run());
    const edges = claudeAdvisorEdges({ serialize, postCard: vi.fn(async () => 'om_card'), log: vi.fn() });
    expect(edges.screenStatus(ds, 'idle')).toBeUndefined();
    expect(serialize).not.toHaveBeenCalled();
    expect(stored(ds).claudeAdvisor).toMatchObject({ mode: 'off' });

    bot.claudeAdvisorButton = true;
    expect(claudeAdvisorControl(ds)).toMatchObject({ selected: 'off', pending: true });
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: { mode: 'off' } });
  });

  it('an effort-only reload with the picker off carries the confirmed launch so a live snapshot keeps Off', () => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'off');
    noteClaudeAdvisorLaunch(ds, 'off');
    // The live worker snapshot carries what the running process started with.
    const snapshot: any = { claudeAdvisor: { mode: 'off' } };
    bot.claudeAdvisorButton = false;
    // The Claude reasoning-effort apply-now reload is a single-setting restart.
    requestSessionRestart(ds, { source: 'card', notify: vi.fn(async () => {}) }, { preserveClaudeAdvisor: true });
    const msg = restarts(ds)[0]!;
    expect(msg.claudeAdvisor).toEqual({ mode: 'off' });
    applyWorkerLaunchModel(snapshot, msg);
    expect(snapshot.claudeAdvisor).toEqual({ mode: 'off' });
    // The respawn therefore carries the running process's choice (the env var),
    // not the global default the switch-off gate would otherwise resolve to.
    expect(resolveClaudeAdvisorLaunch({ launch: snapshot.claudeAdvisor, adapterId: 'claude-code', cliVersion: V }).env)
      .toEqual({ [DISABLE]: '1' });
  });

  it('preserve seeds an empty reattach snapshot from the persisted launch receipt (daemon restart)', () => {
    // After a daemon restart + tmux reattach with the picker off, the new worker
    // init omits Advisor and no launch report is re-sent, so its snapshot is empty
    // even though the live pane runs Off. The effort reload must still restore it.
    const ds = fixture();
    ds.initConfig = { cliId: 'claude-code', backendType: 'tmux', cliVersion: V }; // no claudeAdvisor seed
    ds.session.claudeAdvisor = { mode: 'off', setAt: new Date().toISOString() };
    ds.session.claudeAdvisorLaunch = 'off';
    const emptySnapshot: any = {};
    bot.claudeAdvisorButton = false;
    requestSessionRestart(ds, { source: 'card', notify: vi.fn(async () => {}) }, { preserveClaudeAdvisor: true });
    const msg = restarts(ds)[0]!;
    expect(msg.claudeAdvisor).toEqual({ mode: 'off' });
    applyWorkerLaunchModel(emptySnapshot, msg);
    expect(emptySnapshot.claudeAdvisor).toEqual({ mode: 'off' });

    // An On receipt reconstructs the model too.
    const onDs = fixture();
    onDs.session.claudeAdvisorLaunch = 'on:fable';
    const onSnapshot: any = {};
    requestSessionRestart(onDs, { source: 'card', notify: vi.fn(async () => {}) }, { preserveClaudeAdvisor: true });
    applyWorkerLaunchModel(onSnapshot, restarts(onDs)[0]!);
    expect(onSnapshot.claudeAdvisor).toEqual({ mode: 'on', model: 'fable' });
  });

  it('a full restart with the picker off still explicitly clears Advisor (switch-off semantics)', () => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'off');
    noteClaudeAdvisorLaunch(ds, 'off');
    const snapshot: any = { claudeAdvisor: { mode: 'off' } };
    bot.claudeAdvisorButton = false;
    requestSessionRestart(ds, { source: 'slash', notify: vi.fn(async () => {}) });
    const msg = restarts(ds)[0]!;
    expect(msg.claudeAdvisor).toBeNull();
    applyWorkerLaunchModel(snapshot, msg);
    expect(snapshot.claudeAdvisor).toBeUndefined();
  });

  it('a preserve reload with no live worker aborts as startFailure instead of switch-gated fork', () => {
    // Worker died after the handler's liveness check but before the deferred
    // execute: the workerless branch must not tear down/fork to a default launch.
    const destroyLivePaneBeforeRestart = vi.fn();
    const forkWorker = vi.fn(() => true);
    const scope: any = {
      restartCoordinator: new RestartCoordinator({ timeoutMs: 5000 }),
      findActiveBySessionId: () => undefined,
      controllerForSession: () => undefined,
      sessionContractPrimary: () => false,
      isSessionTransferring: () => false,
      isSessionRestartInFlight: () => false,
      isSessionLaunchModelBlockedError: () => false,
      topicEffortRestartReadiness: new Map(),
      untouchedRestartReadiness: new Map(),
      restartIpcReason: () => ({}),
      restartSessionEnvFields: () => ({}),
      latestModelForRespawn: () => undefined,
      latestTraexAutoModelForRespawn: () => undefined,
      latestCodexRpcInputForRespawn: () => undefined,
      latestLarkToolBindingForRespawn: () => undefined,
      latestReplyDeliveryForRespawn: () => undefined,
      latestTriggerUserAuthForRespawn: () => undefined,
      latestPinEffortForRespawn: () => ({}),
      latestLaunchCommandsForRespawn: () => ({}),
      latestClaudeAdvisorForRespawn: () => ({ claudeAdvisor: null }),
      preservedClaudeAdvisorForRespawn: () => ({ claudeAdvisor: { mode: 'off' } }),
      destroyLivePaneBeforeRestart,
      forkWorker,
      callbacks: { getSessionWorkingDir: () => undefined, onSessionRestartAborted: vi.fn() },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      tag: () => 'test',
    };
    const restart = loadWorkerPoolFunction<(ds: any, observer: any, opts?: any) => any>('requestSessionRestart', scope);
    const ds: any = { session: { sessionId: 's1', hasHistory: true, cliSessionId: 'n1' }, worker: null, larkAppId: app };
    const result = restart(ds, { source: 'card', notify: vi.fn() }, { preserveClaudeAdvisor: true });
    expect(result?.startFailure).toBeTruthy();
    expect(destroyLivePaneBeforeRestart).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('the session edges apply a pending pick only when idle or at a turn end, and leave other sessions alone', async () => {
    const ds = fixture();
    const quiet = fixture();
    setActiveSessionsRegistry(new Map([['a', ds], ['b', quiet]]));
    const serialize = vi.fn(async (_ds: any, run: () => void) => run());
    const edges = claudeAdvisorEdges({ serialize, postCard: vi.fn(async () => 'om_card'), log: vi.fn() });

    // Nothing pending: the edge costs no lock.
    expect(edges.screenStatus(quiet, 'idle')).toBeUndefined();
    expect(edges.turnTerminal(quiet)).toBeUndefined();
    expect(serialize).not.toHaveBeenCalled();

    setSessionClaudeAdvisor(ds, 'on:fable');
    expect(edges.screenStatus(ds, 'working')).toBeUndefined();
    await edges.turnTerminal(ds);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(restarts(ds)).toHaveLength(1);

    // A session no longer the active one for its id is left alone.
    const replaced = fixture();
    setSessionClaudeAdvisor(replaced, 'off');
    await edges.screenStatus(replaced, 'idle');
    expect(restarts(replaced)).toHaveLength(0);
  });
});

describe('a launch with --advisor that dies at startup', () => {
  function launchedOn() {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'on:fable');
    noteClaudeAdvisorLaunch(ds, 'on:fable');
    return ds;
  }

  it('drops the choice from the record so the retry starts without the flag', () => {
    const ds = launchedOn();
    expect(dropClaudeAdvisorAfterStartupFailure(ds, 'Error: The model "fable" cannot be used as an advisor')).toBe('fable');
    expect('claudeAdvisor' in stored(ds)).toBe(false);
    expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: null });
    // No output captured at all: still the flag's launch, still dropped.
    expect(dropClaudeAdvisorAfterStartupFailure(launchedOn(), undefined)).toBe('fable');
  });

  it('keeps the choice when the output names another cause, the process never carried it, or it was off', () => {
    const other = launchedOn();
    expect(dropClaudeAdvisorAfterStartupFailure(other, 'Error: connect ECONNREFUSED 127.0.0.1:443')).toBeUndefined();
    expect(stored(other).claudeAdvisor).toMatchObject({ mode: 'on', model: 'fable' });

    const notCarried = fixture();
    setSessionClaudeAdvisor(notCarried, 'on:fable');
    expect(dropClaudeAdvisorAfterStartupFailure(notCarried, 'cannot be used as an advisor')).toBeUndefined();

    const off = fixture();
    setSessionClaudeAdvisor(off, 'off');
    noteClaudeAdvisorLaunch(off, 'off');
    expect(dropClaudeAdvisorAfterStartupFailure(off, 'advisor')).toBeUndefined();
    expect(stored(off).claudeAdvisor).toMatchObject({ mode: 'off' });
  });
});

describe('the worker report of what a new process carries', () => {
  it('records it for the current worker only and repaints the card when it changed', () => {
    const ds = fixture();
    setSessionClaudeAdvisor(ds, 'on:fable');
    const refreshStreamingCardUsage = vi.fn();
    const scope = (workerGeneration: number) => ({
      ds, worker: ds.worker, workerGeneration, noteClaudeAdvisorLaunch, refreshStreamingCardUsage,
      logger: { warn: vi.fn() }, t: 'tag',
    });
    const fromOld = loadWorkerPoolMessageHandlers(['claude_advisor_launch'], scope(0));
    fromOld({ type: 'claude_advisor_launch', key: 'on:fable' });
    expect(ds.session.claudeAdvisorLaunch).toBeUndefined();

    const current = loadWorkerPoolMessageHandlers(['claude_advisor_launch'], scope(1));
    current({ type: 'claude_advisor_launch', key: 'on:fable' });
    expect(stored(ds).claudeAdvisorLaunch).toBe('on:fable');
    expect(refreshStreamingCardUsage).toHaveBeenCalledTimes(1);
    expect(refreshStreamingCardUsage).toHaveBeenCalledWith(ds, { stateChange: true });
    current({ type: 'claude_advisor_launch', key: 'on:fable' });
    expect(refreshStreamingCardUsage).toHaveBeenCalledTimes(1);
  });

  describe('the fatal error path clears a rejected choice exactly once', () => {
    function errorHandler(ds: any, workerGeneration: number, sessionReply: ReturnType<typeof vi.fn>, notifyStartupFailure: ReturnType<typeof vi.fn> = vi.fn(async () => {})) {
      return loadWorkerPoolMessageHandlers(['error'], {
        ds, worker: ds.worker, workerGeneration, t: 'tag',
        advisorRejectionCleared: false,
        logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
        tr: (key: string) => key, loc: 'zh',
        sessionAnchorId: (d: any) => d.session.rootMessageId ?? 'root',
        callbacks: { sessionReply },
        dropClaudeAdvisorAfterRejection,
        noteRemoteRunnerStartupFailure: () => {},
        isPermanentRemoteRunnerStartupFailure: () => false,
        backendOutage: { onStartupFailure: () => false },
        scheduleTransientStartupRetry: () => false,
        notifyStartupFailure,
      }, true);
    }

    it('clears the matching on-model, notices once, and the replacement launches default', async () => {
      const ds = fixture();
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      const sessionReply = vi.fn(async () => 'om_reply');
      const handle = errorHandler(ds, 1, sessionReply);
      const fatal = { type: 'error', message: 'CLI 启动后立即退出（退出码 1）', advisorRejected: true as const, advisorModel: 'bogus' };
      await handle(fatal);
      await handle(fatal); // duplicate delivery must not clear/notice twice

      expect(ds.session.claudeAdvisor).toBeUndefined();
      expect(stored(ds).claudeAdvisor).toBeUndefined();
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(sessionReply.mock.calls[0]![1]).toBe('card.advisor.startup_dropped');
      // A supervisor replacement built from the cleared record carries no Advisor.
      expect(latestClaudeAdvisorForRespawn(ds)).toEqual({ claudeAdvisor: null });
    });

    it('does not clear when the rejected model differs from a newer pick, and falls through', async () => {
      const ds = fixture();
      setSessionClaudeAdvisor(ds, 'on:fable');
      const sessionReply = vi.fn();
      const notifyStartupFailure = vi.fn(async () => {});
      const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure);
      await handle({ type: 'error', message: 'fatal', advisorRejected: true as const, advisorModel: 'bogus' });
      expect(ds.session.claudeAdvisor).toMatchObject({ mode: 'on', model: 'fable' });
      expect(sessionReply).not.toHaveBeenCalled();
      // The generic fatal path must still run (not swallowed by the break).
      expect(notifyStartupFailure).toHaveBeenCalledTimes(1);
    });

    it('ignores a stale-generation fatal error', async () => {
      const ds = fixture();
      ds.workerGeneration = 2;
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      const sessionReply = vi.fn();
      const notifyStartupFailure = vi.fn(async () => {});
      const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure); // bound to generation 1
      await handle({ type: 'error', message: 'fatal', advisorRejected: true as const, advisorModel: 'bogus' });
      expect(ds.session.claudeAdvisor).toMatchObject({ mode: 'on', model: 'bogus' });
      expect(sessionReply).not.toHaveBeenCalled();
      expect(notifyStartupFailure).toHaveBeenCalledTimes(1);
    });

    it('does not clear on a fatal error without structured rejection evidence', async () => {
      const ds = fixture();
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      const sessionReply = vi.fn();
      const notifyStartupFailure = vi.fn(async () => {});
      const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure);
      await handle({ type: 'error', message: 'some unrelated startup failure' });
      expect(ds.session.claudeAdvisor).toMatchObject({ mode: 'on', model: 'bogus' });
      expect(sessionReply).not.toHaveBeenCalled();
      expect(notifyStartupFailure).toHaveBeenCalledTimes(1);
    });

    it('falls through to generic handling when the persist fails and rolls the choice back', async () => {
      const ds = fixture();
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      const sessionReply = vi.fn();
      const notifyStartupFailure = vi.fn(async () => {});
      const updateSpy = vi.spyOn(store, 'updateSession').mockImplementation(() => { throw new Error('disk full'); });
      try {
        const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure);
        await handle({ type: 'error', message: 'fatal', advisorRejected: true as const, advisorModel: 'bogus' });
        // Memory choice rolled back so the loop is not silently lost; the generic
        // fatal path still notifies exactly once.
        expect(ds.session.claudeAdvisor).toMatchObject({ mode: 'on', model: 'bogus' });
        expect(sessionReply).not.toHaveBeenCalled();
        expect(notifyStartupFailure).toHaveBeenCalledTimes(1);
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('a duplicate delivery after a successful clear neither notices nor runs generic handling', async () => {
      const ds = fixture();
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      const sessionReply = vi.fn(async () => 'om_reply');
      const notifyStartupFailure = vi.fn(async () => {});
      const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure);
      const fatal = { type: 'error', message: 'fatal', advisorRejected: true as const, advisorModel: 'bogus' };
      await handle(fatal);
      await handle(fatal);
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(notifyStartupFailure).not.toHaveBeenCalled();
    });

    it('a first rejection with no saved choice (global-default bad Advisor) still runs generic handling', async () => {
      // Never used the picker: claudeAdvisor is absent, yet Claude Code's
      // global default enables a model it rejects. The empty choice must not
      // be mistaken for a duplicate of our own clear.
      const ds = fixture();
      expect(ds.session.claudeAdvisor).toBeUndefined();
      const sessionReply = vi.fn();
      const notifyStartupFailure = vi.fn(async () => {});
      const handle = errorHandler(ds, 1, sessionReply, notifyStartupFailure);
      await handle({ type: 'error', message: 'CLI 启动后立即退出', advisorRejected: true as const, advisorModel: 'bogus' });
      expect(ds.session.claudeAdvisor).toBeUndefined();
      expect(sessionReply).not.toHaveBeenCalled();
      expect(notifyStartupFailure).toHaveBeenCalledTimes(1);
    });

    it('the direct drop is idempotent and model-scoped', () => {
      const ds = fixture();
      expect(dropClaudeAdvisorAfterRejection(ds, 'bogus')).toBeUndefined(); // no choice
      ds.session.claudeAdvisor = { mode: 'on', model: 'bogus', setAt: new Date().toISOString() };
      store.updateSession(ds.session);
      expect(dropClaudeAdvisorAfterRejection(ds, 'bogus')).toBe('bogus');
      expect(ds.session.claudeAdvisor).toBeUndefined();
      expect(dropClaudeAdvisorAfterRejection(ds, 'bogus')).toBeUndefined();
      setSessionClaudeAdvisor(ds, 'on:fable');
      expect(dropClaudeAdvisorAfterRejection(ds, 'bogus')).toBeUndefined();
      expect(ds.session.claudeAdvisor).toMatchObject({ model: 'fable' });
      setSessionClaudeAdvisor(ds, 'off');
      expect(dropClaudeAdvisorAfterRejection(ds, undefined)).toBeUndefined();
    });
  });
});

describe('explicit Advisor rejection evidence', () => {
  it('accepts only the exact Claude refusal signatures', () => {
    expect(isExplicitClaudeAdvisorRejection('Error: The model "bogus" cannot be used as an advisor.')).toBe(true);
    expect(isExplicitClaudeAdvisorRejection('The model "x" does not support the advisor tool.')).toBe(true);
    expect(isExplicitClaudeAdvisorRejection('  the model "m" CANNOT BE USED AS AN ADVISOR\n')).toBe(true);
    expect(isExplicitClaudeAdvisorRejection('warn: advisor subsystem disabled by env')).toBe(false);
    expect(isExplicitClaudeAdvisorRejection('advisor configuration loaded')).toBe(false);
    expect(isExplicitClaudeAdvisorRejection(undefined)).toBe(false);
    expect(isExplicitClaudeAdvisorRejection('')).toBe(false);
  });

  it('parses and normalizes the rejected model', () => {
    expect(claudeAdvisorRejectedModel('Error: The model "Bogus-Model" cannot be used as an advisor.')).toBe('Bogus-Model');
    expect(claudeAdvisorRejectedModel('advisor subsystem note')).toBeUndefined();
  });
});
