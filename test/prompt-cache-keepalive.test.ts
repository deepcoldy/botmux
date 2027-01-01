import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InternalParentWaitStore } from '../src/core/internal-parent-wait.js';
/**
 * Daemon-side prompt-cache keep-alive: session eligibility, the sweep, the
 * worker ack, and the idle-clock restore across a keep-alive's own busy edge.
 *
 * Run: bun run vitest run test/prompt-cache-keepalive.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const globalConfig: { promptCache?: unknown } = {};
const statusline: {
  contextPercent?: number;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  contextEmpty?: boolean;
  contextPlaceholderZero?: boolean;
  claudeSessionId?: string;
} = {};

vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: () => globalConfig,
}));
vi.mock('../src/services/statusline-snapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/statusline-snapshot.js')>()),
  readStatuslineSnapshot: () => ({ ts: Date.now(), ...statusline }),
}));

import {
  notePromptCacheKeepaliveResult,
  notePromptCacheKeepaliveScreenStatus,
  notePromptCacheKeepaliveTurnStarted,
  promptCacheKeepaliveIneligibility,
  resetPromptCacheKeepalive,
  resolvedPromptCacheTtl,
  runPromptCacheKeepaliveSweep,
  statuslineContextTokens,
} from '../src/core/prompt-cache-keepalive.js';
import type { DaemonSession } from '../src/core/types.js';

const MIN = 60_000;
const NOON = new Date(2026, 9, 23, 12, 0, 0);

function session(overrides: Record<string, unknown> = {}): DaemonSession {
  return {
    session: { sessionId: 'abcdef12-0000-0000-0000-000000000000' },
    worker: { killed: false },
    workerReady: true,
    initConfig: { cliId: 'claude-code', backendType: 'tmux', locale: 'zh' },
    lastScreenStatus: 'idle',
    idleSinceAt: NOON.getTime() - 55 * MIN,
    ...overrides,
  } as unknown as DaemonSession;
}

function sweep(sessions: DaemonSession[], bot: { promptCache?: unknown } = {}, now = NOON) {
  const send = vi.fn((_ds: DaemonSession, _text: string) => true);
  const sent = runPromptCacheKeepaliveSweep(sessions, {
    bot: bot as never,
    dataDir: '/tmp/unused',
    send,
    log: () => {},
    now,
  });
  return { sent, send };
}

beforeEach(() => {
  globalConfig.promptCache = undefined;
  statusline.contextPercent = 40;
  statusline.contextUsedTokens = undefined;
  statusline.contextWindowTokens = 1_000_000;
  statusline.contextEmpty = undefined;
  statusline.contextPlaceholderZero = undefined;
  statusline.claudeSessionId = undefined;
});

describe('prompt-cache keep-alive sweep', () => {
  it('does nothing while neither layer enables it', () => {
    const { sent, send } = sweep([session()]);
    expect(sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one keep-alive once the global switch is on, and marks it in flight', () => {
    globalConfig.promptCache = { keepalive: { enabled: true } };
    const ds = session();
    const { sent, send } = sweep([ds]);
    expect(sent).toBe(1);
    expect(send.mock.calls[0][1]).toContain('BOTMUX_NOTHING_TO_SEND');
    expect(ds.promptCacheKeepalive).toEqual({ pings: 0, idleSinceAt: NOON.getTime() - 55 * MIN, inFlightSince: NOON.getTime() });
    // A second sweep in the same minute waits for the first one.
    expect(sweep([ds]).sent).toBe(0);
  });

  it('the bot override beats the global default', () => {
    globalConfig.promptCache = { keepalive: { enabled: true } };
    expect(sweep([session()], { promptCache: { keepalive: { enabled: false } } }).sent).toBe(0);
    globalConfig.promptCache = undefined;
    expect(sweep([session()], { promptCache: { keepalive: { enabled: true } } }).sent).toBe(1);
  });

  it('skips small contexts, unreadable contexts and off hours', () => {
    globalConfig.promptCache = { keepalive: { enabled: true, activeHours: '13:00-23:00' } };
    expect(sweep([session()]).sent).toBe(0);
    globalConfig.promptCache = { keepalive: { enabled: true } };
    statusline.contextPercent = 4;
    expect(sweep([session()]).sent).toBe(0);
    statusline.contextPercent = undefined;
    expect(sweep([session()]).sent).toBe(0);
  });

  it('a refused send leaves the session untouched for the next sweep', () => {
    globalConfig.promptCache = { keepalive: { enabled: true } };
    const ds = session();
    runPromptCacheKeepaliveSweep([ds], { bot: {}, dataDir: '/tmp/unused', send: () => false, log: () => {}, now: NOON });
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });
});

describe('eligibility', () => {
  it.each([
    [{ worker: null }, 'no_worker'],
    [{ workerReady: false }, 'no_worker'],
    [{ initConfig: { cliId: 'codex', backendType: 'tmux' } }, 'not_claude_code'],
    [{ initConfig: { cliId: 'claude-code', backendType: 'tmux', adoptMode: true } }, 'adopted'],
    [{ initConfig: { cliId: 'claude-code', backendType: 'tmux', promptInjection: 'none' } }, 'zero_prompt'],
    [{ initConfig: { cliId: 'claude-code', backendType: 'remote-runner' } }, 'remote_backend'],
    [{ initConfig: { cliId: 'claude-code', backendType: 'zmx' } }, 'remote_backend'],
    [{ lastScreenStatus: 'working' }, 'not_idle'],
    [{ backgroundTaskCount: 2 }, 'background_tasks'],
    [{ lastScreenCotHoldForBackground: true }, 'background_tasks'],
    [{ session: { sessionId: 'abcdef12-0000-0000-0000-000000000000', ordinaryTurnRecovery: { status: 'backoff' } } }, 'recovery_wait'],
  ])('%j → %s', (overrides, reason) => {
    expect(promptCacheKeepaliveIneligibility(session(overrides))).toBe(reason);
  });

  it('a local claude-code idle session is eligible', () => {
    expect(promptCacheKeepaliveIneligibility(session())).toBeUndefined();
    expect(promptCacheKeepaliveIneligibility(session({ initConfig: { cliId: 'claude-code', backendType: 'tmux' } }))).toBeUndefined();
    expect(promptCacheKeepaliveIneligibility(session({ initConfig: { cliId: 'claude-code', backendType: 'hc' } }))).toBeUndefined();
  });

  it('only a pending recovery wait holds keep-alives back, not a settled recovery', () => {
    for (const status of ['running', 'completed', 'exhausted', 'attention_required', 'cancelled']) {
      expect(promptCacheKeepaliveIneligibility(session({
        session: { sessionId: 'abcdef12-0000-0000-0000-000000000000', ordinaryTurnRecovery: { status } },
      }))).toBeUndefined();
    }
  });
});

describe('ack and idle-clock bookkeeping', () => {
  const idleStart = NOON.getTime() - 55 * MIN;

  it('an accepted keep-alive counts once and restores the idle start on its own idle edge', () => {
    const ds = session({ promptCacheKeepalive: { pings: 0, idleSinceAt: idleStart, inFlightSince: NOON.getTime() } });
    notePromptCacheKeepaliveResult(ds, true);
    expect(ds.promptCacheKeepalive).toMatchObject({ pings: 1, lastPingAt: NOON.getTime() });

    // working edge (the keep-alive turn running): the stretch survives
    ds.lastScreenStatus = 'working';
    ds.idleSinceAt = undefined;
    notePromptCacheKeepaliveScreenStatus(ds, 'idle', NOON.getTime() + 1_000);
    expect(ds.promptCacheKeepalive).toBeDefined();

    // idle edge: the stamp just set to "now" is put back to the stretch start
    ds.lastScreenStatus = 'idle';
    ds.idleSinceAt = NOON.getTime() + 5_000;
    notePromptCacheKeepaliveScreenStatus(ds, 'working', NOON.getTime() + 5_000);
    expect(ds.idleSinceAt).toBe(idleStart);
    expect(ds.promptCacheKeepalive).toEqual({ pings: 1, lastPingAt: NOON.getTime(), idleSinceAt: idleStart });
  });

  it('a refused keep-alive is forgotten so a later sweep can retry', () => {
    const ds = session({ promptCacheKeepalive: { pings: 0, idleSinceAt: idleStart, inFlightSince: NOON.getTime() } });
    notePromptCacheKeepaliveResult(ds, false);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('a busy edge that is not a keep-alive ends the stretch', () => {
    const ds = session({ promptCacheKeepalive: { pings: 1, lastPingAt: NOON.getTime(), idleSinceAt: idleStart } });
    ds.lastScreenStatus = 'working';
    notePromptCacheKeepaliveScreenStatus(ds, 'idle', NOON.getTime() + MIN);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('a new turn resets the stretch', () => {
    const ds = session({ promptCacheKeepalive: { pings: 2, idleSinceAt: idleStart } });
    resetPromptCacheKeepalive(ds);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });

  it('an unattended /compact the worker refuses leaves the keep-alive schedule alone', () => {
    globalConfig.promptCache = { keepalive: { enabled: true } };
    const pinged = { pings: 1, lastPingAt: NOON.getTime() - MIN, idleSinceAt: idleStart };
    // An ordinary turn ends the stretch: the next sweep pings at once.
    const human = session({ promptCacheKeepalive: { ...pinged } });
    notePromptCacheKeepaliveTurnStarted(human, {}, NOON.getTime());
    expect(sweep([human]).sent).toBe(1);
    // The refused maintenance write changed nothing on screen: no extra ping.
    const refused = session({ promptCacheKeepalive: { ...pinged } });
    notePromptCacheKeepaliveTurnStarted(refused, { unattended: true }, NOON.getTime());
    expect(refused.promptCacheKeepalive).toEqual(pinged);
    expect(sweep([refused]).sent).toBe(0);
    // When it does run, its own busy edge ends the stretch as any turn would.
    refused.lastScreenStatus = 'working';
    refused.idleSinceAt = undefined;
    notePromptCacheKeepaliveScreenStatus(refused, 'idle', NOON.getTime() + 1_000);
    expect(refused.promptCacheKeepalive).toBeUndefined();
  });

  it('with a keep-alive in flight an unattended turn still resets, so its busy edge is not taken for the ping', () => {
    const ds = session({ promptCacheKeepalive: { pings: 0, idleSinceAt: idleStart, inFlightSince: NOON.getTime() } });
    notePromptCacheKeepaliveTurnStarted(ds, { unattended: true }, NOON.getTime() + 1_000);
    expect(ds.promptCacheKeepalive).toBeUndefined();
  });
});

describe('resolvedPromptCacheTtl', () => {
  it('follows the merged policy', () => {
    expect(resolvedPromptCacheTtl({})).toBeUndefined();
    globalConfig.promptCache = { ttl: '5m' };
    expect(resolvedPromptCacheTtl({})).toBe('5m');
    expect(resolvedPromptCacheTtl({ promptCache: { ttl: '1h' } })).toBe('1h');
  });
});

describe('statuslineContextTokens', () => {
  it('prefers exact contextUsedTokens and returns 0 for explicit empty or rotated /clear sessions', () => {
    statusline.contextUsedTokens = 265_921;
    expect(statuslineContextTokens('/tmp/unused', 'sid', NOON.getTime())).toBe(265_921);

    // Explicit `/clear` empty frame returns 0 (never undefined, so idle auto-compact won't read old transcript)
    statusline.contextUsedTokens = undefined;
    statusline.contextPercent = undefined;
    statusline.contextEmpty = true;
    expect(statuslineContextTokens('/tmp/unused', 'sid', NOON.getTime())).toBe(0);

    // Rotated `/clear` session with placeholder zero returns 0 when native session mismatches
    statusline.contextEmpty = undefined;
    statusline.contextPlaceholderZero = true;
    statusline.claudeSessionId = 'native-new';
    expect(statuslineContextTokens('/tmp/unused', 'sid', NOON.getTime(), {
      claudeSession: { claudeSessionId: 'native-old' },
    })).toBe(0);

    // Same-session proxy placeholder zero returns undefined so caller can fall back to verified transcript
    expect(statuslineContextTokens('/tmp/unused', 'sid', NOON.getTime(), {
      claudeSession: { claudeSessionId: 'native-new' },
    })).toBeUndefined();
  });
});

it('waiting internal parent suppresses real keepalive sweep for two hours and resumes ordinary behavior afterward',()=>{
 const dir=mkdtempSync(join(tmpdir(),'keepalive-internal-wait-'));
 try{
  globalConfig.promptCache={ttl:'1h',keepalive:{enabled:true}};
  const ds=session({larkAppId:'app'}),store=new InternalParentWaitStore(dir);
  const turn={larkAppId:'app',sessionId:ds.session.sessionId,turnId:'original',dispatchAttempt:1};
  const execution={workerGeneration:1,nativeSessionId:'native',nativeTurnId:'native-turn',runtimeBindingId:'binding'};
  store.prepare({parentTaskId:'parent',planRevision:1,turn,execution,origin:{chatId:'chat',sourceMessageId:'original',requesterOpenId:'user',authContextRef:'host'}});
  store.confirmTerminal(turn,execution);
  const send=vi.fn(()=>true);
  for(let minute=0;minute<=120;minute++) expect(runPromptCacheKeepaliveSweep([ds],{bot:{},dataDir:dir,send,log:()=>{},now:new Date(NOON.getTime()+minute*MIN)})).toBe(0);
  expect(send).not.toHaveBeenCalled();
  // A normal independent user session sharing the app must still use its policy.
  const ordinary=session({larkAppId:'app',session:{sessionId:'other'}});
  expect(runPromptCacheKeepaliveSweep([ordinary],{bot:{},dataDir:dir,send,log:()=>{},now:NOON})).toBe(1);
  // One unreadable wait record skips the round; it must not throw out of the timer.
  writeFileSync(join(dir,'internal-parent-wait-v1',`${'c'.repeat(64)}.json`),'{');
  const next=session({larkAppId:'app',session:{sessionId:'next'}});
  expect(runPromptCacheKeepaliveSweep([next],{bot:{},dataDir:dir,send,log:()=>{},now:NOON})).toBe(0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

it('one unreadable wait record scans the shared directory only once for the whole sweep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keepalive-corrupt-'));
  try {
    globalConfig.promptCache = { keepalive: { enabled: true } };
    const records = join(dir, 'internal-parent-wait-v1');
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, `${'c'.repeat(64)}.json`), '{');
    const sessions = Array.from({ length: 3 }, (_, i) => session({ larkAppId: 'app', session: { sessionId: `sweep-${i}` } }));
    const listHot = vi.spyOn(InternalParentWaitStore.prototype, 'listHot');
    const log = vi.fn();
    expect(() => runPromptCacheKeepaliveSweep(sessions, { bot: {}, dataDir: dir, send: () => true, log, now: NOON })).not.toThrow();
    expect(listHot).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('unreadable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

