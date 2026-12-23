import { afterEach, describe, expect, it } from 'vitest';
import {
  __testOnly_resetTurnTerminalReportingClis,
  hasUnsettledAcceptedInput,
  settlePromptReadyAcceptedInputTurn,
} from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/session-manager.js';

function makeSession(
  cliId = 'antigravity',
  workerGeneration = 1,
  opts: {
    promptInjection?: 'default' | 'none';
    adoptMode?: boolean;
    sandbox?: boolean | 'off' | 'oncall' | 'scratch';
    env?: Record<string, string>;
  } = {},
): DaemonSession {
  return {
    session: {
      sessionId: `sess-${cliId}-${workerGeneration}`,
      cliId,
      ...(opts.promptInjection ? { promptInjection: opts.promptInjection } : {}),
    } as any,
    initConfig: {
      cliId,
      ...(opts.promptInjection ? { promptInjection: opts.promptInjection } : {}),
      ...(opts.adoptMode ? { adoptMode: opts.adoptMode } : {}),
      ...(opts.sandbox !== undefined ? { sandbox: opts.sandbox } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    } as any,
    workerGeneration,
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
}

function keyOf(turnId: string, dispatchAttempt?: number): string {
  return `${turnId}\0${dispatchAttempt ?? ''}`;
}

afterEach(() => {
  __testOnly_resetTurnTerminalReportingClis();
});

describe('settlePromptReadyAcceptedInputTurn (non-turn_terminal CLIs such as Antigravity)', () => {
  it('settles a finished Antigravity turn on prompt_ready and clears hasUnsettledAcceptedInput', () => {
    const ds = makeSession('antigravity', 1, { promptInjection: 'default' });
    ds.acceptedInputTurns = new Map([
      [keyOf('om_turn_1', 1), { workerGeneration: 1, turnId: 'om_turn_1', dispatchAttempt: 1, phase: 'queue-commit', at: 1000 }],
    ]);
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_turn_1', dispatchAttempt: 1 }, 1);

    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
    expect(ds.acceptedInputTurns).toBeUndefined();
    expect(ds.settledInputTurns?.has(keyOf('om_turn_1', 1))).toBe(true);
  });

  it('review-r1 finding #1: never settles queued turn B even when duplicate ACK reorders A behind B in Map', () => {
    const ds = makeSession('antigravity', 2, { promptInjection: 'default' });
    // Simulate: A accepted -> B queued -> duplicate ACK for A moves A behind B in acceptedInputTurns
    ds.acceptedInputTurns = new Map([
      [keyOf('om_B', 1), { workerGeneration: 2, turnId: 'om_B', dispatchAttempt: 1, phase: 'queue-commit', at: 1001 }],
      [keyOf('om_A', 1), { workerGeneration: 2, turnId: 'om_A', dispatchAttempt: 1, phase: 'native-submit', at: 1002 }],
    ]);

    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_A', dispatchAttempt: 1 }, 2);

    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    expect([...(ds.acceptedInputTurns?.keys() ?? [])]).toEqual([keyOf('om_B', 1)]);
    expect(ds.settledInputTurns?.has(keyOf('om_A', 1))).toBe(true);
    expect(ds.settledInputTurns?.has(keyOf('om_B', 1))).toBe(false);
  });

  it('settles explicitly reported displacedTurns together with settledTurn while preserving queued turn C', () => {
    const ds = makeSession('antigravity', 2, { promptInjection: 'default' });
    ds.acceptedInputTurns = new Map([
      [keyOf('om_C', 1), { workerGeneration: 2, turnId: 'om_C', dispatchAttempt: 1, phase: 'queue-commit', at: 1003 }],
      [keyOf('om_A', 1), { workerGeneration: 2, turnId: 'om_A', dispatchAttempt: 1, phase: 'queue-commit', at: 1001 }],
      [keyOf('om_B', 1), { workerGeneration: 2, turnId: 'om_B', dispatchAttempt: 1, phase: 'queue-commit', at: 1002 }],
    ]);

    settlePromptReadyAcceptedInputTurn(
      ds,
      { turnId: 'om_B', dispatchAttempt: 1 },
      2,
      [{ turnId: 'om_A', dispatchAttempt: 1 }],
    );

    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    expect([...(ds.acceptedInputTurns?.keys() ?? [])]).toEqual([keyOf('om_C', 1)]);
    expect(ds.settledInputTurns?.has(keyOf('om_A', 1))).toBe(true);
    expect(ds.settledInputTurns?.has(keyOf('om_B', 1))).toBe(true);
    expect(ds.settledInputTurns?.has(keyOf('om_C', 1))).toBe(false);

    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_C', dispatchAttempt: 1 }, 2);
    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
  });

  it('review-r1 #2 / review-r2 / review-r3: trusts live worker prompt_ready evidence without re-guessing mode from initConfig', () => {
    // Review-r3: Cursor started under global BOTMUX_SANDBOX=scratch has no
    // per-session initConfig.sandbox, yet the worker disables its structured
    // bridge and reports settledTurn on prompt_ready. Daemon must settle it
    // instead of rejecting based on shadow initConfig guessing.
    const cursorGlobalScratch = makeSession('cursor', 1, { promptInjection: 'default' });
    cursorGlobalScratch.acceptedInputTurns = new Map([
      [keyOf('om_cursor_scratch', 1), { workerGeneration: 1, turnId: 'om_cursor_scratch', dispatchAttempt: 1, phase: 'queue-commit', at: 1000 }],
    ]);
    settlePromptReadyAcceptedInputTurn(cursorGlobalScratch, { turnId: 'om_cursor_scratch', dispatchAttempt: 1 }, 1);
    expect(hasUnsettledAcceptedInput(cursorGlobalScratch)).toBe(false);
    expect(cursorGlobalScratch.settledInputTurns?.has(keyOf('om_cursor_scratch', 1))).toBe(true);

    // Review-r2: Default terminal Antigravity settles turn B on prompt_ready
    // even after turn A settled via an error turn_terminal in the SAME worker generation.
    const defaultSession = makeSession('antigravity', 1, { promptInjection: 'default' });
    defaultSession.settledInputTurns = new Map([[keyOf('om_err_A', 1), 900]]);
    defaultSession.acceptedInputTurns = new Map([
      [keyOf('om_norm_B', 1), { workerGeneration: 1, turnId: 'om_norm_B', dispatchAttempt: 1, phase: 'queue-commit', at: 1000 }],
    ]);
    settlePromptReadyAcceptedInputTurn(defaultSession, { turnId: 'om_norm_B', dispatchAttempt: 1 }, 1);
    expect(hasUnsettledAcceptedInput(defaultSession)).toBe(false);

    // Explicit turn_terminal CLIs (claude-code / codex / codex-app / minimax /
    // zero-prompt Antigravity / ACP Antigravity / non-scratch Cursor) omit
    // settledTurn on prompt_ready, leaving accepted turns unsettled until
    // their explicit turn_terminal arrives.
    for (const explicitDs of [
      makeSession('claude-code', 1, { promptInjection: 'default' }),
      makeSession('codex', 1, { promptInjection: 'default' }),
      makeSession('codex-app', 1, { promptInjection: 'default' }),
      makeSession('minimax', 1, { promptInjection: 'default' }),
      makeSession('antigravity', 1, { promptInjection: 'none' }),
      makeSession('antigravity', 1, { promptInjection: 'default', env: { AGY_BOTMUX_TRANSPORT: 'acp' } }),
      makeSession('cursor', 1, { promptInjection: 'default' }),
    ]) {
      explicitDs.acceptedInputTurns = new Map([
        [keyOf('om_exp', 1), { workerGeneration: 1, turnId: 'om_exp', dispatchAttempt: 1, phase: 'queue-commit', at: 1000 }],
      ]);
      settlePromptReadyAcceptedInputTurn(explicitDs, undefined, 1);
      expect(hasUnsettledAcceptedInput(explicitDs)).toBe(true);
    }
  });

  it('settles notificationWake turns (without dispatchAttempt) cleanly', () => {
    const ds = makeSession('antigravity', 1, { promptInjection: 'default' });
    ds.acceptedInputTurns = new Map([
      [keyOf('secretary-notification:k1', undefined), { workerGeneration: 1, turnId: 'secretary-notification:k1', phase: 'queue-commit', at: 2000 }],
    ]);

    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'secretary-notification:k1' }, 1);

    expect(hasUnsettledAcceptedInput(ds)).toBe(false);
    expect(ds.settledInputTurns?.has(keyOf('secretary-notification:k1', undefined))).toBe(true);
  });

  it('enforces workerGeneration and exact (turnId, dispatchAttempt) matching without wiping unrelated live turns', () => {
    const ds = makeSession('antigravity', 3, { promptInjection: 'default' });
    ds.acceptedInputTurns = new Map([
      [keyOf('om_live', 2), { workerGeneration: 3, turnId: 'om_live', dispatchAttempt: 2, phase: 'queue-commit', at: 3000 }],
    ]);

    // Stale worker generation is ignored
    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_live', dispatchAttempt: 2 }, 2);
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);

    // Older dispatchAttempt of the same turnId must NOT settle attempt 2
    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_live', dispatchAttempt: 1 }, 3);
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    expect([...(ds.acceptedInputTurns?.keys() ?? [])]).toEqual([keyOf('om_live', 2)]);

    // Already-settled unrelated turnId preserves live turn
    settlePromptReadyAcceptedInputTurn(ds, { turnId: 'om_old_already_settled', dispatchAttempt: 1 }, 3);
    expect(hasUnsettledAcceptedInput(ds)).toBe(true);
    expect([...(ds.acceptedInputTurns?.keys() ?? [])]).toEqual([keyOf('om_live', 2)]);
    expect(ds.settledInputTurns?.has(keyOf('om_old_already_settled', 1))).toBe(true);
  });
});
