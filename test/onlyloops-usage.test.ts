import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSessionTokenUsage, getSessionUsageSnapshot, getSessionUsageWithContext } from '../src/core/cost-calculator.js';
import { recordOnlyLoopsUsage } from '../src/services/onlyloops-usage.js';
import { cardUsageFooterSegment } from '../src/im/lark/md-card.js';

const query = { cliId: 'onlyloops', cliSessionId: 'fl_test', sessionId: 'botmux-id' } as const;
let home: string, dir: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fl-card-'));
  vi.stubEnv('ONLYLOOPS_HOME', home);
  dir = join(home, 'sessions', query.cliSessionId);
  mkdirSync(dir, { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
const meter = '[meter] turn 17 | ctx 19.1k/272.0k | transcript 58.8KB | in 253.6k (cached 92%) | out 2.0k | cost $0.1032 | 170.3s';
function transcript(role: string, content: string) {
  writeFileSync(join(dir, 'transcript.json'), JSON.stringify({ items: [
    { type: 'message', role: 'user', content: 'x'.repeat(200000) }, { type: 'message', role, content },
  ] }, null, 2));
}

it('renders the native meter during the first prompt and exact ACP totals after completion and resume', () => {
  transcript('developer', meter);
  expect(getSessionTokenUsage(query, true)).toBeNull();
  const live = getSessionUsageSnapshot(query);
  expect(live.context).toMatchObject({ usedTokens: 19100, windowTokens: 272000 });
  expect(live.tokens).toMatchObject({ in: 253600, out: 2000 });
  const line = cardUsageFooterSegment(live, 'zh', 'streaming');
  expect(line).toContain('缓存命中 92%');
  expect(line).toContain('(7%)');
  const usage = { inputTokens: 3000, cacheReadTokens: 96000, cacheCreateTokens: 1000, outputTokens: 251 };
  for (let i = 0; i < 2; i++) recordOnlyLoopsUsage(join(home, 'sessions'), query.cliSessionId, usage);
  const { snapshot } = getSessionUsageWithContext(query);
  expect(getSessionTokenUsage(query, true)).toEqual(snapshot.tokens);
  expect(snapshot.tokens).toMatchObject({ turns: 2, in: 200000, out: 502, cacheReadTokens: 192000 });
  expect(cardUsageFooterSegment(snapshot, 'zh', 'streaming')).toContain('缓存命中 96%');
  expect(snapshot.context).toEqual(live.context);
  expect(getSessionUsageSnapshot(query)).toEqual(snapshot);
});

it('ignores quoted meters, invalid paths and corrupt counters, and honors a missing window', () => {
  transcript('user', meter);
  writeFileSync(join(dir, 'botmux-usage.json'), 'broken');
  expect(getSessionUsageSnapshot(query).tokens).toBeNull();
  transcript('developer', meter.replace('/272.0k', ''));
  expect(getSessionUsageSnapshot(query).context).toEqual({ usedTokens: 19100 });
  expect(getSessionUsageSnapshot({ ...query, cliSessionId: '../sessions/fl_test' }).tokens).toBeNull();
});
