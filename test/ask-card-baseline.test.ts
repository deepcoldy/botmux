/**
 * Byte-identity guard for the Ask card JSON. `fixtures/ask-card-baseline.json`
 * was rendered from these exact asks before the custom card shell (`--title` /
 * `--template` / `--body-file` / `--layout row` / `--timeout-default`) existed;
 * an Ask that uses none of those options must keep rendering exactly these bytes.
 *
 * Deadlines are 0 ("no deadline") so the bytes do not depend on the host time zone.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AskQuestion, AskResult, PendingAsk } from '../src/core/ask-types.js';
import { buildAskCard } from '../src/im/lark/ask-card.js';
import { setDefaultLocale } from '../src/i18n/index.js';

beforeEach(() => { setDefaultLocale('zh'); });

const single = (over: Partial<AskQuestion> = {}): AskQuestion => ({
  prompt: '按哪个范围跑？\n第二行说明，含 [链接](https://example.com/a_b) 和 *星号*', multiSelect: false,
  options: [{ key: 'a', label: '最近7天+查配置（推荐）' }, { key: 'b', label: '平销7天+查配置' }, { key: 'c', label: '最近7天', description: '只跑最近 7 天' }],
  ...over,
});

const ask = (over: Partial<PendingAsk> = {}): PendingAsk => ({
  askId: 'ask-baseline', nonce: 'n0nce000', larkAppId: 'cli_baseline', chatId: 'oc_baseline', rootMessageId: 'om_root',
  sessionId: 'sess-baseline', originKind: 'host_explicit', questions: [single()], createdAt: 0, deadlineAt: 0, settled: false,
  dispatchUuid: 'ask-'.padEnd(44, '0'),
  ...over,
});

const answeredByDesktop: AskResult = { kind: 'answered', answers: [['a']], by: 'desktop', comment: null, timedOut: false };
const timedOut: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
const invalidated: AskResult = { kind: 'invalidated', reason: 'explicit Ask session closed', selected: null, by: null, comment: null, timedOut: false };
const textReply: AskResult = { kind: 'answered', answers: [[]], by: 'desktop', comment: '第一行\n第二行 <at id=all></at>', timedOut: false };

const quick = (over: Partial<PendingAsk> = {}) => ask({ questions: [single({ allowCustom: false })], ...over });

const baseline = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ask-card-baseline.json'), 'utf8')) as Record<string, string>;

describe('Ask card JSON without shell options is unchanged', () => {
  it.each([
    ['pending quick (--quick)', quick()],
    ['pending quick, click only (--no-text-reply)', quick({ allowTextReply: false })],
    ['pending quick, designated answerer + mention', quick({ answererOpenId: 'ou_answerer', mentionedOpenId: 'ou_answerer', answererLabel: '张三' })],
    ['pending quick, designated answerer + owner', quick({ answererOpenId: 'ou_answerer', ownerAnswererOpenId: 'ou_owner' })],
    ['pending form with own answer (default)', ask()],
    ['pending multi (--multi)', ask({ questions: [single({ multiSelect: true })] })],
    ['pending two questions', ask({ questions: [single(), single({ prompt: '第二题', multiSelect: true })] })],
    ['pending five options quick', quick({ questions: [single({ allowCustom: false, options: 'abcde'.split('').map(key => ({ key, label: `选项${key}` })) })] })],
  ])('%s', (name, value) => {
    expect(buildAskCard(value)).toBe(baseline[`pending: ${name}`]);
  });

  it.each([
    ['answered by a non-Feishu actor', quick(), answeredByDesktop],
    ['answered by text reply', quick(), textReply],
    ['timed out', quick(), timedOut],
    ['invalidated', quick(), invalidated],
    ['form timed out', ask(), timedOut],
  ])('settled: %s', (name, value, result) => {
    expect(buildAskCard(value, result)).toBe(baseline[`settled: ${name}`]);
  });
});
