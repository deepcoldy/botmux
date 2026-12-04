import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOT_LOOP_LIMIT, BOT_LOOP_WINDOW_MS, BotLoopBreaker, botLoopKey, isProgramStructuredMessage, resolveBotLoopLimit } from '../src/services/bot-loop-breaker.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'loop-breaker-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); vi.unstubAllEnvs(); });
const T0 = 1_800_000_000_000;
const key = botLoopKey('oc_g', 'om_t');

it('lets the first bot-to-bot turns through and stops the rest within the window, surviving a restart', () => {
  let breaker = BotLoopBreaker.open(directory, 'cli_me');
  const admitted = Array.from({ length: BOT_LOOP_LIMIT + 2 }, (_, i) => {
    if (i === 3) breaker = BotLoopBreaker.open(directory, 'cli_me');
    return breaker.admitBotMessage(key, `om_${i}`, T0 + i);
  });
  expect(admitted.filter(Boolean)).toHaveLength(BOT_LOOP_LIMIT);
  expect(admitted.slice(BOT_LOOP_LIMIT).every(value => !value)).toBe(true);
  // 窗口过去后自动恢复。
  expect(breaker.admitBotMessage(key, 'om_later', T0 + BOT_LOOP_WINDOW_MS + 10)).toBe(true);
});

it('does not count a replayed message twice', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  for (let i = 0; i < BOT_LOOP_LIMIT + 3; i++) expect(breaker.admitBotMessage(key, 'om_same', T0 + i)).toBe(true);
  expect(breaker.admitBotMessage(key, 'om_new', T0 + 100)).toBe(true);
});

it('resets on a human message, per topic and per receiving bot', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  for (let i = 0; i < BOT_LOOP_LIMIT; i++) breaker.admitBotMessage(key, `om_${i}`, T0);
  expect(breaker.admitBotMessage(key, 'om_x', T0)).toBe(false);
  expect(breaker.admitBotMessage(botLoopKey('oc_g', 'om_other'), 'om_x', T0)).toBe(true);
  expect(BotLoopBreaker.open(directory, 'cli_other').admitBotMessage(key, 'om_x', T0)).toBe(true);
  breaker.humanMessage(key, T0 + 1);
  expect(breaker.admitBotMessage(key, 'om_y', T0 + 2)).toBe(true);
});

it('recognizes program follow-ups and stop notices as structured traffic', () => {
  expect(isProgramStructuredMessage('post', JSON.stringify({ zh_cn: { title: '补充要求', content: [] } }))).toBe(true);
  expect(isProgramStructuredMessage('post', JSON.stringify({ title: '任务已转交', content: [] }))).toBe(true);
  expect(isProgramStructuredMessage('post', JSON.stringify({ zh_cn: { title: '群任务开工', content: [] } }))).toBe(true);
  expect(isProgramStructuredMessage('post', JSON.stringify({ zh_cn: { title: '收编已有话题', content: [] } }))).toBe(true);
  expect(isProgramStructuredMessage('post', JSON.stringify({ zh_cn: { title: '随便聊聊', content: [] } }))).toBe(false);
  expect(isProgramStructuredMessage('text', JSON.stringify({ text: '补充要求' }))).toBe(false);
});

it('admits up to the configured limit and falls back to the default on an invalid value', () => {
  const raised = BOT_LOOP_LIMIT + 4;
  vi.stubEnv('BOTMUX_BOT_LOOP_LIMIT', String(raised));
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const admitted = Array.from({ length: raised + 2 }, (_, i) => breaker.admitBotMessage(key, `om_${i}`, T0 + i));
  expect(admitted.filter(Boolean)).toHaveLength(raised);
  for (const invalid of ['0', '-3', '2.5', 'many', '1001', '']) {
    expect(resolveBotLoopLimit({ BOTMUX_BOT_LOOP_LIMIT: invalid })).toBe(BOT_LOOP_LIMIT);
  }
});

it('claims the drop notice once per window, again after the window or a human message, surviving a restart', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  for (let i = 0; i <= BOT_LOOP_LIMIT; i++) breaker.admitBotMessage(key, `om_${i}`, T0);
  expect(breaker.claimDropNotice(key, T0 + 1)).toBe(true);
  expect(BotLoopBreaker.open(directory, 'cli_me').claimDropNotice(key, T0 + 2)).toBe(false);
  // 提示不占放行额度，也不影响别的话题。
  expect(breaker.admitBotMessage(key, 'om_0', T0 + 3)).toBe(true);
  expect(breaker.claimDropNotice(botLoopKey('oc_g', 'om_other'), T0 + 3)).toBe(false);
  // 持续循环让计数一直不清空时，过一个窗口再提示一次。
  for (let i = 0; i <= BOT_LOOP_LIMIT; i++) breaker.admitBotMessage(key, `om_b${i}`, T0 + BOT_LOOP_WINDOW_MS - 5);
  expect(breaker.claimDropNotice(key, T0 + BOT_LOOP_WINDOW_MS - 4)).toBe(false);
  expect(breaker.claimDropNotice(key, T0 + BOT_LOOP_WINDOW_MS + 1)).toBe(true);
  breaker.humanMessage(key, T0 + BOT_LOOP_WINDOW_MS + 2);
  for (let i = 0; i <= BOT_LOOP_LIMIT; i++) breaker.admitBotMessage(key, `om_c${i}`, T0 + BOT_LOOP_WINDOW_MS + 3);
  expect(breaker.claimDropNotice(key, T0 + BOT_LOOP_WINDOW_MS + 4)).toBe(true);
});

it('keeps the notice cooldown when the counts expire and another topic triggers cleanup', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const fill = (prefix: string, at: number) => { for (let i = 0; i <= BOT_LOOP_LIMIT; i++) breaker.admitBotMessage(key, `${prefix}${i}`, at); };
  fill('om_a', T0);
  const noticedAt = T0 + BOT_LOOP_WINDOW_MS - 60_000;
  expect(breaker.claimDropNotice(key, noticedAt)).toBe(true);
  // 第一轮计数全部过期后，别的话题的消息触发全表清理。
  const later = T0 + BOT_LOOP_WINDOW_MS + 1;
  expect(breaker.admitBotMessage(botLoopKey('oc_g', 'om_other'), 'om_x', later)).toBe(true);
  fill('om_b', later + 1);
  expect(breaker.claimDropNotice(key, later + 2)).toBe(false);
  expect(breaker.claimDropNotice(key, noticedAt + BOT_LOOP_WINDOW_MS)).toBe(true);
});
