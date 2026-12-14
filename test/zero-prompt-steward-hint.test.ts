/**
 * 零注入（promptInjection: 'none'）下管家群常驻身份提示的唯一例外。
 *
 * 产品决定：零注入仍然对用户原文/附件之外的一切信封保持绝对静默，唯一放行的是
 * 「开了 steward 的 bot × 它自己的管家群」里那一行 <botmux_steward> 指针；
 * 规则正文仍由 `botmux board guide` 按需输出。本文件从公开构造函数断言行为，
 * 覆盖首轮 / 续轮 / 缓冲折叠 / codex-app sidecar / 标题预览剥离。
 *
 * 同时可在 vitest 与 `bun test` 下运行：不使用 vi.resetModules/doMock/hoisted。
 */
import { describe, expect, it } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import {
  buildFollowUpCliInput,
  buildNewTopicCliInput,
  buildNewTopicPrompt,
} from '../src/core/session-manager.js';
import {
  buildCodexAppTurnStartParams,
  parseCodexVersion,
} from '../src/adapters/cli/codex-app-turn.js';
import { sessionTitleInput } from '../src/core/session-title-content.js';
import {
  stripBotmuxDisplayBlocks,
  stripBotmuxEnvelopeBlocks,
} from '../src/utils/prompt-display-strip.js';
import type { LarkAttachment } from '../src/types.js';

const APP_STEWARD = 'cli_zt_steward_on';
const APP_STEWARD_OFF = 'cli_zt_steward_off';
const APP_PLAIN = 'cli_zt_plain';
const HOME_CHAT = 'oc_zt_home';
const OTHER_CHAT = 'oc_zt_other';
const USER_TEXT = '帮我把看板里待办的那件事推进一下';
const ATTACHMENTS: LarkAttachment[] = [
  { type: 'file', name: 'data.csv', path: '/tmp/zt-steward/data.csv' },
];

registerBot({
  larkAppId: APP_STEWARD,
  larkAppSecret: 'secret',
  cliId: 'claude-code',
  promptInjection: 'none',
  steward: { enabled: true, chatId: HOME_CHAT },
} as Parameters<typeof registerBot>[0]);
registerBot({
  larkAppId: APP_STEWARD_OFF,
  larkAppSecret: 'secret',
  cliId: 'claude-code',
  promptInjection: 'none',
  steward: { enabled: false, chatId: HOME_CHAT },
} as Parameters<typeof registerBot>[0]);
registerBot({
  larkAppId: APP_PLAIN,
  larkAppSecret: 'secret',
  cliId: 'claude-code',
  promptInjection: 'none',
} as Parameters<typeof registerBot>[0]);

/** Opening tags only (closing tags duplicate the name in the match). */
function openingBotmuxTags(text: string): string[] {
  return [...text.matchAll(/<(botmux_[a-z_]+)(?=[\s>])/g)].map(match => match[1]!);
}

const stewardPattern = new RegExp(`<botmux_steward chat_id="${HOME_CHAT}">`);

describe('zero injection keeps only the steward pointer in the steward home chat', () => {
  it('prepends the steward line to the opening turn and keeps user text + attachments', () => {
    const content = buildNewTopicPrompt(
      USER_TEXT,
      'zt-opening-1',
      'claude-code',
      undefined,
      ATTACHMENTS,
      undefined,
      undefined,
      undefined,
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD, chatId: HOME_CHAT, promptInjection: 'none' },
    );

    // The pointer leads the turn (stable prefix) and carries the exact chat id.
    expect(content.startsWith('<botmux_steward')).toBe(true);
    expect(content).toMatch(stewardPattern);
    expect(content).toContain('botmux board guide');
    expect(content.indexOf('<botmux_steward')).toBeLessThan(content.indexOf(USER_TEXT));
    // User payload survives verbatim, attachments keep their zero-injection line.
    expect(content).toContain(USER_TEXT);
    expect(content).toContain('[file] data.csv: /tmp/zt-steward/data.csv');
    // No other BotMux envelope may ride along in a zero-injection opening.
    expect(openingBotmuxTags(content)).toEqual(['botmux_steward']);
  });

  it('keeps exactly one steward line when buffered follow-ups fold into the opening', () => {
    const content = buildNewTopicPrompt(
      '第一条',
      'zt-opening-buffered',
      'claude-code',
      undefined,
      undefined,
      undefined,
      undefined,
      ['缓冲的第二条消息'],
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD, chatId: HOME_CHAT, promptInjection: 'none' },
    );

    expect(content).toMatch(stewardPattern);
    expect(content.match(/<botmux_steward/g)).toHaveLength(1);
    expect(content).toContain('第一条');
    expect(content).toContain('缓冲的第二条消息');
    expect(openingBotmuxTags(content)).toEqual(['botmux_steward']);
  });

  it('adds the same pointer to follow-up turns for a transcript PTY CLI (Pi)', () => {
    const built = buildFollowUpCliInput(USER_TEXT, 'zt-followup-1', {
      cliId: 'pi',
      larkAppId: APP_STEWARD,
      chatId: HOME_CHAT,
      promptInjection: 'none',
      attachments: ATTACHMENTS,
    });

    expect(built.content.startsWith('<botmux_steward')).toBe(true);
    expect(built.content).toMatch(stewardPattern);
    expect(built.content).toContain(USER_TEXT);
    expect(built.content).toContain('[file] data.csv: /tmp/zt-steward/data.csv');
    expect(openingBotmuxTags(built.content)).toEqual(['botmux_steward']);
  });
});

describe('zero injection stays absolute outside the steward home chat', () => {
  it('is byte-pure for an enabled steward bot in another chat', () => {
    const content = buildNewTopicPrompt(
      USER_TEXT,
      'zt-other-chat',
      'claude-code',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD, chatId: OTHER_CHAT, promptInjection: 'none' },
    );
    expect(content).toBe(USER_TEXT);
    expect(content).not.toContain('botmux_steward');
    expect(openingBotmuxTags(content)).toEqual([]);
  });

  it('stays pure when steward is disabled even in the configured home chat', () => {
    const content = buildNewTopicPrompt(
      USER_TEXT,
      'zt-steward-off',
      'claude-code',
      undefined,
      ATTACHMENTS,
      undefined,
      undefined,
      undefined,
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD_OFF, chatId: HOME_CHAT, promptInjection: 'none' },
    );
    expect(content).not.toContain('botmux_steward');
    expect(content).toContain(USER_TEXT);
    expect(content).toContain('[file] data.csv: /tmp/zt-steward/data.csv');
    expect(openingBotmuxTags(content)).toEqual([]);
  });

  it('stays pure for a bot without steward configuration', () => {
    const followUp = buildFollowUpCliInput(USER_TEXT, 'zt-plain-followup', {
      cliId: 'codex',
      larkAppId: APP_PLAIN,
      chatId: HOME_CHAT,
      promptInjection: 'none',
    });
    expect(followUp.content).toBe(USER_TEXT);
    expect(followUp.content).not.toContain('botmux_steward');
    expect(openingBotmuxTags(followUp.content)).toEqual([]);
  });
});

describe('codex-app zero injection carries the steward pointer on every delivery edge', () => {
  it('puts the pointer in the legacy content and keeps the sidecar text raw for opening', () => {
    const built = buildNewTopicCliInput(
      USER_TEXT,
      'zt-codex-app-open',
      'codex-app',
      undefined,
      ATTACHMENTS,
      undefined,
      undefined,
      undefined,
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD, chatId: HOME_CHAT, promptInjection: 'none', codexAppText: USER_TEXT },
    );

    expect(built.content).toMatch(stewardPattern);
    expect(built.content).toContain(USER_TEXT);
    expect(openingBotmuxTags(built.content)).toEqual(['botmux_steward']);
    // The clean sidecar's visible user text stays the raw user words.
    expect(built.codexAppInput?.text).toBe(USER_TEXT);
    // The structured channel already carries the same one-line pointer as
    // application context (the role block is rendered independently of injection).
    expect(built.codexAppInput?.additionalContext?.botmux_role?.value).toMatch(stewardPattern);

    const params = buildCodexAppTurnStartParams({
      threadId: 'zt-thread',
      cwd: '/tmp/zt',
      legacyContent: built.content,
      codexAppInput: built.codexAppInput,
      codexVersion: parseCodexVersion('codex-cli 0.135.0'),
    });
    expect(params.structured).toBe(true);
    expect(JSON.stringify(params.params.input)).toContain(USER_TEXT);
    expect(params.params.additionalContext?.botmux_role?.value).toMatch(stewardPattern);
  });

  it('covers codex-app follow-ups in the steward home chat', () => {
    const built = buildFollowUpCliInput(USER_TEXT, 'zt-codex-app-follow', {
      cliId: 'codex-app',
      larkAppId: APP_STEWARD,
      chatId: HOME_CHAT,
      promptInjection: 'none',
      codexAppText: USER_TEXT,
      attachments: ATTACHMENTS,
    });

    expect(built.content).toMatch(stewardPattern);
    expect(openingBotmuxTags(built.content)).toEqual(['botmux_steward']);
    expect(built.codexAppInput?.text).toBe(USER_TEXT);
    expect(built.codexAppInput?.additionalContext?.botmux_role?.value).toMatch(stewardPattern);
  });

  it('does not emit the pointer for codex-app in another chat', () => {
    const built = buildFollowUpCliInput(USER_TEXT, 'zt-codex-app-other', {
      cliId: 'codex-app',
      larkAppId: APP_STEWARD,
      chatId: OTHER_CHAT,
      promptInjection: 'none',
      codexAppText: USER_TEXT,
    });
    expect(built.content).toBe(USER_TEXT);
    expect(built.codexAppInput?.additionalContext?.botmux_role).toBeUndefined();
  });
});

describe('the steward pointer never leaks into human-facing title/preview text', () => {
  it('is stripped from the derived session title and envelope-extracted preview', () => {
    const content = buildNewTopicPrompt(
      USER_TEXT,
      'zt-title',
      'claude-code',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'zh',
      undefined,
      { larkAppId: APP_STEWARD, chatId: HOME_CHAT, promptInjection: 'none' },
    );

    const title = sessionTitleInput(content).text;
    expect(title).toContain(USER_TEXT);
    expect(title).not.toContain('botmux_steward');
    expect(title).not.toContain('decision board');

    const preview = stripBotmuxEnvelopeBlocks(content, { replacement: ' ' });
    expect(preview).not.toContain('botmux_steward');
    expect(preview).toContain(USER_TEXT);

    // The narrow regex strip used by CLI transcript/picker title extractors
    // must also remove the leading steward element whole.
    const narrow = stripBotmuxDisplayBlocks(content);
    expect(narrow).not.toContain('botmux_steward');
    expect(narrow).not.toContain('decision board');
    expect(narrow).toContain(USER_TEXT);
  });
});

describe('narrow display strip stays linear on malformed repeated blocks', () => {
  // Regression (#5211 R2 P2): the chained lazy regexes rescanned the whole tail
  // for a close from every repeated UNCLOSED opener -> O(N^2) (~1.6s at 272k
  // chars). The cursor walker must handle the same input in single-digit ms.
  it('does not blow up on many unclosed steward openers', () => {
    const evil = '<botmux_steward chat_id="oc_home">'.repeat(10_000) + '实际任务';
    const started = performance.now();
    const out = stripBotmuxDisplayBlocks(evil);
    const elapsedMs = performance.now() - started;
    // Generous ceiling: the linear walk is tens of ms even under load, while
    // the old regex took multiple seconds at this size.
    expect(elapsedMs).toBeLessThan(1000);
    // Malformed/unclosed input is preserved (no close to pair), but the real
    // trailing user text survives and the call terminates.
    expect(out).toContain('实际任务');
  });

  it('still strips a well-formed block that follows an unclosed run', () => {
    const mixed = '<botmux_steward chat_id="oc_home">'.repeat(5)
      + '<botmux_steward chat_id="oc_home">real pointer</botmux_steward>'
      + '实际任务';
    const out = stripBotmuxDisplayBlocks(mixed);
    expect(out).toContain('实际任务');
    expect(out).not.toContain('real pointer');
  });

  // R3 P2-1: the hand-written walker re-ran an unbounded indexOf('>') from
  // every opener sharing one far '>', which was still O(N^2) on
  // `<tag … `.repeat(N) + '>'. Cover both self-closing and paired tags.
  it.each([
    ['message_location', '<message_location '],
    ['cross_chat_reply_hint', '<cross_chat_reply_hint '],
  ])('stays linear on a far shared > for %s', (_name, opener) => {
    const evil = opener.repeat(160_000) + '>';
    const started = performance.now();
    const out = stripBotmuxDisplayBlocks(evil);
    const elapsedMs = performance.now() - started;
    // Fixed implementation is single-digit ms at ~3MB; the quadratic scanner
    // took several seconds at this size on both Node and Bun.
    expect(elapsedMs).toBeLessThan(2000);
    expect(out).toHaveLength(evil.length); // no complete element -> verbatim
  });
});

describe('narrow display strip preserves legacy opening-boundary semantics', () => {
  // R3 P2-2: the linear rewrite must not narrow what the old regex chain
  // removed. These malformed lookalikes are matched by the legacy `\b[^>]*`
  // opener (colon / embedded '<' / vertical tab are all non-word boundary
  // chars and allowed by `[^>]*`).
  const normalized = (s: string) => stripBotmuxDisplayBlocks(s).replace(/\s+/g, ' ').trim();

  it.each([
    '<botmux_steward:foo>board guide</botmux_steward>task',
    '<message_location:foo/>task',
    '<botmux_steward x<y>secret</botmux_steward>task',
    '<botmux_steward\v>secret</botmux_steward>task',
  ])('strips legacy attribute opener shape: %s', (input) => {
    expect(normalized(input)).toBe('task');
  });

  it('keeps the exact (attribute-less) opener requirement for formatting', () => {
    // The legacy formatting regex is the literal `<botmux_formatting>` with no
    // `[^>]*`, so an attribute-bearing opener is not a match.
    const input = '<botmux_formatting x>fmt</botmux_formatting>z';
    expect(stripBotmuxDisplayBlocks(input)).toBe(input);
    expect(normalized('<botmux_formatting>fmt</botmux_formatting>z')).toBe('z');
  });

  it('respects the word boundary after the tag name', () => {
    const input = '<botmux_stewardX>x</botmux_stewardX>keep';
    expect(stripBotmuxDisplayBlocks(input)).toBe(input);
  });

  // R4 P2: the per-pattern chain must keep the legacy order, with
  // message_location BEFORE cross_chat_reply_hint. Removing the inner
  // self-closing <message_location/> first changes where the outer
  // cross_chat opener's first '>' falls; reversing the order over-strips the
  // nested overlap. Pins the exact legacy output.
  it('runs message_location before cross_chat_reply_hint', () => {
    const input = '<cross_chat_reply_hint <message_location/></cross_chat_reply_hint>task';
    expect(stripBotmuxDisplayBlocks(input)).toBe('<cross_chat_reply_hint  </cross_chat_reply_hint>task');
  });
});
