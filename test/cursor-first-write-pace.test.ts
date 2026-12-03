import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import type { PtyHandle } from '../src/adapters/cli/types.js';
import { flushFakeTimers } from './helpers/flush-fake-timers.js';

// cursor-agent folds a multi-line burst into `[Pasted text +N lines]`, so
// writeInput types line by line. The opening write used to pace every line at
// 80 ms after a 200 ms settle (13–17 s of pure waiting on a ~100-line prompt,
// 26–31 s from flush to submit in production) even though the worker had
// already seen Cursor's composer. These cases pin the pace by what the
// backend's screen shows at the first write.

const IDLE_COMPOSER = [
  '  Cursor Agent',
  '',
  ' ┌──────────────────────────────────────────────┐',
  ' │ → Plan, search, build anything               │',
  ' └──────────────────────────────────────────────┘',
  '   gemini-4-carbon-high · 0%',
].join('\n');
const BUSY_COMPOSER = [
  '  ⬡ Thinking…',
  '',
  ' → Add a follow-up                         ctrl+c to stop',
  '   gemini-4-carbon-high · 3%',
].join('\n');
const STARTUP_SCREEN = '  Cursor Agent\n\n  Loading…\n';

function tmuxPty(screen?: string) {
  const events: Array<{ at: number; key: string }> = [];
  const pty: PtyHandle = {
    write: vi.fn(),
    sendText: vi.fn((text: string) => { events.push({ at: Date.now(), key: `text:${text}` }); }),
    sendSpecialKeys: vi.fn((key: string) => { events.push({ at: Date.now(), key }); }),
    ...(screen === undefined ? {} : { captureViewportAsync: vi.fn(async () => screen) }),
  };
  return { pty, events };
}

const PROMPT = Array.from({ length: 6 }, (_, i) => `line ${i + 1}`).join('\n');

async function write(pty: PtyHandle, content = PROMPT): Promise<number> {
  const started = Date.now();
  const done = createCursorAdapter('/bin/cursor-agent').writeInput(pty, content);
  // The first keystroke is preceded by an awaited screen-capture probe. Drain
  // that microtask chain up to the first emit before pumping the fake clock.
  // Under `bun test` with vitest's fake timers, advanceTimersByTimeAsync(10)
  // drains the probe continuation after advancing Date by one step, stamping
  // the first key +10 ms and breaking the exact first-offset equality against
  // the synchronous second write. The inter-key gaps below remain the pace
  // guard on both runners.
  for (let i = 0; i < 16; i++) await Promise.resolve();
  await flushFakeTimers(5_000, 10);
  await done;
  return started;
}

function gaps(events: Array<{ at: number; key: string }>): number[] {
  const typed = events.filter(e => e.key !== 'Enter');
  return typed.slice(1).map((e, i) => e.at - typed[i]!.at);
}

let savedScale: string | undefined;
beforeEach(() => {
  savedScale = process.env.BOTMUX_TIME_SCALE;
  process.env.BOTMUX_TIME_SCALE = '1';
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  if (savedScale === undefined) delete process.env.BOTMUX_TIME_SCALE;
  else process.env.BOTMUX_TIME_SCALE = savedScale;
});

// A later write's pace is the reference: typing at it is known not to fold.
async function laterWrite(): Promise<{ firstKeyMs: number; gaps: number[] }> {
  const { pty, events } = tmuxPty(IDLE_COMPOSER);
  await write(pty);
  events.length = 0;
  const started = await write(pty);
  return { firstKeyMs: events[0]!.at - started, gaps: gaps(events) };
}

describe('cursor writeInput: opening-write pace', () => {
  it('types the first write at the follow-up pace once the composer is on screen', async () => {
    const reference = await laterWrite();
    const { pty, events } = tmuxPty(IDLE_COMPOSER);
    const started = await write(pty);

    expect(events[0]!.at - started).toBe(reference.firstKeyMs);
    expect(gaps(events)).toEqual(reference.gaps);
    expect(events.filter(e => e.key === 'Enter')).toHaveLength(1);
    expect(events.filter(e => e.key === 'C-j')).toHaveLength(5);
  });

  it('keeps the same pace for a type-ahead behind a running argv-baked opening turn', async () => {
    const reference = await laterWrite();
    const { pty, events } = tmuxPty(BUSY_COMPOSER);
    const started = await write(pty);

    expect(events[0]!.at - started).toBe(reference.firstKeyMs);
    expect(gaps(events)).toEqual(reference.gaps);
  });

  it.each([
    ['the screen shows no composer yet (first-prompt hard timeout)', { screen: STARTUP_SCREEN }],
    ['the backend cannot capture its screen', {}],
    ['the screen capture fails', { fails: true }],
  ])('keeps the startup settle and a slower pace when %s', async (_label, opts: { screen?: string; fails?: boolean }) => {
    const reference = await laterWrite();
    const { pty, events } = tmuxPty(opts.screen);
    if (opts.fails) pty.captureViewportAsync = vi.fn(async () => { throw new Error('capture-pane timed out'); });
    const started = await write(pty);

    expect(events[0]!.at - started).toBeGreaterThan(reference.firstKeyMs);
    expect(Math.min(...gaps(events))).toBeGreaterThan(Math.max(...reference.gaps));
  });

  it('reads the screen only on the first write', async () => {
    const { pty } = tmuxPty(STARTUP_SCREEN);
    await write(pty);
    await write(pty);
    expect(pty.captureViewportAsync).toHaveBeenCalledTimes(1);
  });
});
