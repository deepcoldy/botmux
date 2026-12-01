import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOT_LOOP_LIMIT, BOT_LOOP_WINDOW_MS, BotLoopBreaker, botLoopKey, isProgramStructuredMessage } from '../src/services/bot-loop-breaker.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'loop-breaker-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });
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
