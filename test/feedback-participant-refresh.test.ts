import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PARTICIPANT_REFRESH_MS, beginFeedbackMaintenance, startFeedbackMaintenanceParticipant,
} from '../src/services/feedback-maintenance.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'feedback-refresh-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  let tick!: () => void;
  vi.spyOn(globalThis, 'setInterval').mockImplementation((callback) => {
    tick = callback as () => void;
    return { unref() {} } as unknown as ReturnType<typeof setInterval>;
  });
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const stop = startFeedbackMaintenanceParticipant(
    directory, () => ({ busy: true, failed: 0, pending: 0 }), async () => {}, async () => {},
  );
  cleanups.push(async () => { stop(); });
  const file = join(directory, 'feedback-participants', `${process.pid}.json`);
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { updatedAt: number; migrationId?: string };
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  await vi.waitFor(() => expect(read().updatedAt).toBe(now));
  return {
    directory, read, settle,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    tick: async () => { tick(); await settle(); },
  };
}

describe('feedback maintenance participant refresh', () => {
  it('does not rewrite an unchanged report until the refresh interval elapses', async () => {
    const t = await setup();
    const first = t.read().updatedAt;
    for (let i = 0; i < 4; i++) { t.advance(500); await t.tick(); }
    expect(t.read().updatedAt).toBe(first);
    t.advance(PARTICIPANT_REFRESH_MS);
    await t.tick();
    await vi.waitFor(() => expect(t.read().updatedAt).toBe(t.now()));
  });

  it('rewrites at once when the report content changes', async () => {
    const t = await setup();
    await beginFeedbackMaintenance(t.directory, 'refresh-test');
    t.advance(500);
    await t.tick();
    await vi.waitFor(() => expect(t.read()).toMatchObject({ migrationId: 'refresh-test', updatedAt: t.now() }));
  });

  it('rewrites at once when the clock moves backwards', async () => {
    const t = await setup();
    const first = t.read().updatedAt;
    t.advance(500);
    await t.tick();
    expect(t.read().updatedAt).toBe(first);
    // A backward step makes the age negative; the non-negative-age guard must
    // defeat the skip so the report is rewritten in the current clock domain.
    t.advance(-60_000);
    await t.tick();
    await vi.waitFor(() => expect(t.read().updatedAt).toBe(t.now()));
  });

  it('keeps unchanged reports fresh well inside the 10s staleness window', () => {
    expect(PARTICIPANT_REFRESH_MS).toBeGreaterThan(500);
    expect(PARTICIPANT_REFRESH_MS + 500).toBeLessThan(10_000 / 2);
  });
});
