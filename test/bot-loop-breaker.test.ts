import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOT_LOOP_BREAKER_DEFAULT_LIMIT as BOT_LOOP_DEFAULT_LIMIT,
  parseBotLoopLimitEnv,
  resolveBotLoopBreaker,
  resolveBotLoopLimit,
} from '../src/core/bot-loop-breaker-config.js';
import {
  BOT_LOOP_WINDOW_MS,
  BotLoopBreaker,
  botLoopKey,
  botLoopTopicKey,
} from '../src/services/bot-loop-breaker.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'loop-breaker-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); vi.unstubAllEnvs(); });

const T0 = 1_800_000_000_000;
const chat = 'oc_g';
const root = 'om_t';
const senderA = 'ou_a';
const senderB = 'ou_b';

it('keeps the high default backstop at 100 and the 30-minute window', () => {
  expect(BOT_LOOP_DEFAULT_LIMIT).toBe(100);
  expect(BOT_LOOP_WINDOW_MS).toBe(30 * 60_000);
});

it('lets the first turns through and stops the rest within the window, surviving a restart', () => {
  let breaker = BotLoopBreaker.open(directory, 'cli_me');
  const key = botLoopKey(chat, root, senderA);
  const limit = 3;
  const admitted = Array.from({ length: limit + 2 }, (_, i) => {
    if (i === 1) breaker = BotLoopBreaker.open(directory, 'cli_me');
    return breaker.admitBotMessage(key, `om_${i}`, limit, T0 + i);
  });
  expect(admitted.filter(Boolean)).toHaveLength(limit);
  expect(admitted.slice(limit).every(value => !value)).toBe(true);
  // 窗口过去后自动恢复。
  expect(breaker.admitBotMessage(key, 'om_later', limit, T0 + BOT_LOOP_WINDOW_MS + 10)).toBe(true);
});

it('does not count a replayed message twice', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const key = botLoopKey(chat, root, senderA);
  for (let i = 0; i < 5; i++) expect(breaker.admitBotMessage(key, 'om_same', 3, T0 + i)).toBe(true);
  expect(breaker.admitBotMessage(key, 'om_new', 3, T0 + 100)).toBe(true);
});

it('isolates counts by sender so collaborating bots do not share quota', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const keyA = botLoopKey(chat, root, senderA);
  const keyB = botLoopKey(chat, root, senderB);
  for (let i = 0; i < 3; i++) expect(breaker.admitBotMessage(keyA, `a${i}`, 3, T0 + i)).toBe(true);
  expect(breaker.admitBotMessage(keyA, 'a4', 3, T0 + 4)).toBe(false);
  // B 有独立额度，不受 A 影响。
  for (let i = 0; i < 3; i++) expect(breaker.admitBotMessage(keyB, `b${i}`, 3, T0 + i)).toBe(true);
  expect(breaker.admitBotMessage(keyB, 'b4', 3, T0 + 4)).toBe(false);
});

it('isolates by chat and topic', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const key = botLoopKey(chat, root, senderA);
  for (let i = 0; i < 3; i++) breaker.admitBotMessage(key, `om_${i}`, 3, T0 + i);
  expect(breaker.admitBotMessage(key, 'om_x', 3, T0)).toBe(false);
  expect(breaker.admitBotMessage(botLoopKey(chat, 'om_other', senderA), 'om_x', 3, T0)).toBe(true);
  expect(breaker.admitBotMessage(botLoopKey('oc_other', root, senderA), 'om_x', 3, T0)).toBe(true);
  // 不同接收 Bot 用不同状态文件。
  expect(BotLoopBreaker.open(directory, 'cli_other').admitBotMessage(key, 'om_x', 3, T0)).toBe(true);
});

it('resets every sender bucket and the notice cooldown for a topic on a human message', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const keyA = botLoopKey(chat, root, senderA);
  const keyB = botLoopKey(chat, root, senderB);
  for (let i = 0; i < 3; i++) {
    breaker.admitBotMessage(keyA, `a${i}`, 3, T0);
    breaker.admitBotMessage(keyB, `b${i}`, 3, T0);
  }
  expect(breaker.admitBotMessage(keyA, 'a4', 3, T0)).toBe(false);
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), T0)).toBe(true);
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), T0 + 1)).toBe(false);
  breaker.humanMessage(chat, root, T0 + 2);
  expect(breaker.admitBotMessage(keyA, 'a5', 3, T0 + 3)).toBe(true);
  expect(breaker.admitBotMessage(keyB, 'b5', 3, T0 + 3)).toBe(true);
  // 提示冷却也被清零，可再次提示。
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), T0 + 4)).toBe(true);
  // 不影响别的话题。
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, 'om_other'), T0 + 4)).toBe(true);
});

it('claims the drop notice once per topic per window even across senders and restarts', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const topic = botLoopTopicKey(chat, root);
  expect(breaker.claimDropNotice(topic, T0)).toBe(true);
  expect(BotLoopBreaker.open(directory, 'cli_me').claimDropNotice(topic, T0 + 2)).toBe(false);
  // 另一个发送方触发丢弃也不重复提示（话题级去重）。
  expect(breaker.claimDropNotice(topic, T0 + 3)).toBe(false);
  expect(breaker.claimDropNotice(topic, T0 + BOT_LOOP_WINDOW_MS + 1)).toBe(true);
});

it('keeps the notice cooldown when counts expire and another topic triggers cleanup', () => {
  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  const key = botLoopKey(chat, root, senderA);
  const fill = (prefix: string, at: number) => {
    for (let i = 0; i < 3; i++) breaker.admitBotMessage(key, `${prefix}${i}`, 3, at);
  };
  fill('om_a', T0);
  const noticedAt = T0 + BOT_LOOP_WINDOW_MS - 60_000;
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), noticedAt)).toBe(true);
  const later = T0 + BOT_LOOP_WINDOW_MS + 1;
  // 计数整体过期后，别的话题触发写入与清理。
  expect(breaker.admitBotMessage(botLoopKey('oc_g', 'om_other', senderA), 'om_x', 3, later)).toBe(true);
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), later + 2)).toBe(false);
  expect(breaker.claimDropNotice(botLoopTopicKey(chat, root), noticedAt + BOT_LOOP_WINDOW_MS)).toBe(true);
});

it('parses the legacy env limit with the new default and range', () => {
  expect(parseBotLoopLimitEnv({ BOTMUX_BOT_LOOP_LIMIT: '20' })).toBe(20);
  expect(parseBotLoopLimitEnv({ BOTMUX_BOT_LOOP_LIMIT: ' 150 ' })).toBe(150);
  expect(parseBotLoopLimitEnv({})).toBeUndefined();
  for (const invalid of ['0', '-3', '2.5', 'many', '10001', '']) {
    expect(parseBotLoopLimitEnv({ BOTMUX_BOT_LOOP_LIMIT: invalid })).toBeUndefined();
  }
  expect(resolveBotLoopLimit({})).toBe(BOT_LOOP_DEFAULT_LIMIT);
  expect(resolveBotLoopLimit({ BOTMUX_BOT_LOOP_LIMIT: '8' })).toBe(8);
});

it('resolves enabled/limit with per-bot over global over env over default precedence', () => {
  // 默认开启、默认 100。
  expect(resolveBotLoopBreaker({})).toEqual({ enabled: true, limit: 100 });
  // 旧环境变量继续生效。
  expect(resolveBotLoopBreaker({ env: { BOTMUX_BOT_LOOP_LIMIT: '20' } })).toEqual({ enabled: true, limit: 20 });
  // 全局配置覆盖环境变量。
  expect(resolveBotLoopBreaker({
    global: { enabled: false, limit: 50 },
    env: { BOTMUX_BOT_LOOP_LIMIT: '20' },
  })).toEqual({ enabled: false, limit: 50 });
  // 单个 Bot 配置覆盖全局。
  expect(resolveBotLoopBreaker({
    global: { enabled: true, limit: 50 },
    bot: { enabled: false },
    env: { BOTMUX_BOT_LOOP_LIMIT: '20' },
  })).toEqual({ enabled: false, limit: 50 });
  expect(resolveBotLoopBreaker({
    global: { enabled: true, limit: 50 },
    bot: { limit: 9 },
  })).toEqual({ enabled: true, limit: 9 });
  // 非法配置值被忽略并回退。
  expect(resolveBotLoopBreaker({ global: { limit: 0 } })).toEqual({ enabled: true, limit: 100 });
  expect(resolveBotLoopBreaker({ bot: { limit: 1.5 } })).toEqual({ enabled: true, limit: 100 });
  // limit=0 不是关闭：enabled 仍独立生效。
  expect(resolveBotLoopBreaker({ bot: { enabled: true, limit: 0 } })).toEqual({ enabled: true, limit: 100 });
  expect(resolveBotLoopBreaker({ bot: { enabled: false, limit: 0 } })).toEqual({ enabled: false, limit: 100 });
});

it('keeps the legacy flat state file untouched and writes v2 to a separate file (rollback safe)', () => {
  const legacyPath = join(directory, 'bot-loop-breaker-cli_me.json');
  const legacy = { 'oc_g|om_t': { hits: [{ id: 'old', at: T0 }], noticeAt: T0 } };
  writeFileSync(legacyPath, JSON.stringify(legacy));
  const legacyBefore = readFileSync(legacyPath, 'utf8');

  const breaker = BotLoopBreaker.open(directory, 'cli_me');
  expect(breaker.admitBotMessage(botLoopKey(chat, root, senderA), 'new', 3, T0 + 1)).toBe(true);
  breaker.humanMessage(chat, root, T0 + 2);
  breaker.claimDropNotice(botLoopTopicKey(chat, root), T0 + 3);

  // 旧文件逐字节不变：回滚到旧版本时它仍可被旧 reader 正常读取。
  expect(readFileSync(legacyPath, 'utf8')).toBe(legacyBefore);
  const legacyParsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as Record<string, { hits: Array<{ id: string; at: number }> }>;
  // 模拟旧实现 read()+bucket.hits.filter(...) 的关键路径，不得抛错。
  const filtered = legacyParsed['oc_g|om_t'].hits.filter(hit => T0 + 100 - hit.at < BOT_LOOP_WINDOW_MS);
  expect(filtered).toHaveLength(1);

  // v2 写到独立文件并带版本信封。
  const v2Path = join(directory, 'bot-loop-breaker-v2-cli_me.json');
  const reparsed = JSON.parse(readFileSync(v2Path, 'utf8'));
  expect(reparsed.version).toBe(2);
});

it('rejects an unsafe app id', () => {
  expect(() => BotLoopBreaker.open(directory, '../evil')).toThrow('invalid_breaker_app');
});
