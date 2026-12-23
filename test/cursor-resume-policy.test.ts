import { describe, expect, it } from 'vitest';
import {
  cursorChatIdObserveDelayMs,
  shouldObserveCursorChatId,
  shouldPersistObservedCursorChatId,
} from '../src/services/cursor-resume-policy.js';

describe('cursor resume policy', () => {
  it('allows fresh Cursor launches to observe and persist the created chat id', () => {
    expect(shouldObserveCursorChatId({
      cliId: 'cursor',
      effectiveResume: false,
      effectiveCliSessionId: undefined,
    })).toBe(true);
    expect(shouldPersistObservedCursorChatId({
      effectiveResume: false,
      effectiveCliSessionId: undefined,
      observedChatId: 'fresh-chat',
    })).toBe(true);
  });

  it('allows fresh-demotion to replace a stale resume id with the new chat id', () => {
    expect(shouldObserveCursorChatId({
      cliId: 'cursor',
      effectiveResume: false,
      effectiveCliSessionId: undefined,
    })).toBe(true);
    expect(shouldPersistObservedCursorChatId({
      effectiveResume: false,
      effectiveCliSessionId: 'old-chat',
      observedChatId: 'new-chat',
    })).toBe(true);
  });

  it('allows exact resume only when the observed chat id matches the resume target', () => {
    expect(shouldObserveCursorChatId({
      cliId: 'cursor',
      effectiveResume: true,
      effectiveCliSessionId: 'chat-1',
    })).toBe(true);
    expect(shouldPersistObservedCursorChatId({
      effectiveResume: true,
      effectiveCliSessionId: 'chat-1',
      observedChatId: 'chat-1',
    })).toBe(true);
    expect(shouldPersistObservedCursorChatId({
      effectiveResume: true,
      effectiveCliSessionId: 'chat-1',
      observedChatId: 'chat-2',
    })).toBe(false);
  });

  it('resume without a cliSessionId observes and persists (adapter starts fresh, no --continue)', () => {
    // The adapter no longer falls back to --continue (a cross-session leak
    // hazard), so resume=true without a cliSessionId is effectively a FRESH
    // launch. Observing captures the new chat id that would otherwise stay
    // uncaptured — the old policy blocked it for the --continue era.
    expect(shouldObserveCursorChatId({
      cliId: 'cursor',
      effectiveResume: true,
      effectiveCliSessionId: undefined,
    })).toBe(true);
    expect(shouldPersistObservedCursorChatId({
      effectiveResume: true,
      effectiveCliSessionId: undefined,
      observedChatId: 'freshly-minted-chat',
    })).toBe(true);
  });

  it('does not observe non-Cursor sessions', () => {
    expect(shouldObserveCursorChatId({
      cliId: 'codex',
      effectiveResume: false,
    })).toBe(false);
  });
});

describe('cursor chat id observer cadence', () => {
  // Probe times (ms after spawn) of an observer whose chat never shows up.
  const probeTimes: number[] = [];
  for (let t = 250, probes = 0; t < 30 * 60_000; t += cursorChatIdObserveDelayMs(probes++)) probeTimes.push(t);
  const firstProbeAfter = (ms: number) => probeTimes.find(t => t >= ms)!;

  it('probes at least as often as before through the first 30 s', () => {
    expect(probeTimes.filter(t => t <= 30_000).length).toBeGreaterThanOrEqual(60);
  });

  // Production: a typed opening prompt opened store.db 38–41 s after spawn;
  // the old observer had stopped at ~30 s.
  it('still finds a chat that opens long after the first 30 s, within seconds', () => {
    for (const openedAt of [41_000, 5 * 60_000, 25 * 60_000]) {
      expect(firstProbeAfter(openedAt) - openedAt).toBeLessThanOrEqual(5_000);
    }
  });

  it('backs off after the first 30 s and then settles at a constant cadence', () => {
    const delays = Array.from({ length: 400 }, (_, probes) => cursorChatIdObserveDelayMs(probes));
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThanOrEqual(delays[i - 1]!);
    expect(delays.at(-1)).toBeGreaterThan(delays[0]!);
    expect(delays.at(-1)).toBe(delays.at(-200));
  });
});
