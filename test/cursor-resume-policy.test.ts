import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import {
  cursorChatIdObserveDelayMs,
  probeCursorFreshSessionId,
  shouldObserveCursorChatId,
  shouldPersistObservedCursorChatId,
} from '../src/services/cursor-resume-policy.js';

describe('creating a Cursor session with a chosen id', () => {
  const chatId = 'c8c78608-0eef-4930-8007-c41ba71ba05d';

  it('accepts only a verified version reported by the installed executable', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'cursor-arg-probe-'));
    const bin = join(fixtureDir, 'cursor-agent');
    try {
      for (const [output, status, expected] of [
        ['2026.11.22-e9042b2', 0, true],
        ['2026.11.19-f005e9d', 0, false],
        ['2026.11.22-some-other-build', 0, false],
        ['2026.11.22-e9042b2', 1, false],
      ] as const) {
        writeFileSync(bin, `#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --version ] || exit 9\nprintf '%s\\n' '${output}'\nexit ${status}\n`, { mode: 0o700 });
        expect(await probeCursorFreshSessionId(bin)).toBe(expected);
      }
      expect(await probeCursorFreshSessionId(join(fixtureDir, 'missing'))).toBe(false);
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('uses the pinned UUID only for fresh argv and leaves exact resume intact', () => {
    const adapter = createCursorAdapter('/bin/cursor-agent');
    const common = { sessionId: 'botmux', initialPrompt: 'first prompt', promptInjection: 'none' as const };
    expect(adapter.buildArgs({ ...common, resume: false, cursorFreshSessionId: chatId }))
      .toEqual(['--trust', '--force', '--new-session-id', chatId, 'first prompt']);
    expect(adapter.buildArgs({ ...common, resume: false }))
      .toEqual(['--trust', '--force', 'first prompt']);
    expect(adapter.buildArgs({ ...common, resume: false, reattach: true, cursorFreshSessionId: chatId }))
      .toEqual(['--trust', '--force', 'first prompt']);
    expect(adapter.buildArgs({ ...common, resume: true, resumeSessionId: 'old-chat', cursorFreshSessionId: chatId }))
      .toEqual(['--trust', '--force', '--resume', 'old-chat', 'first prompt']);
  });
});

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
