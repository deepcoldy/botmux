import { describe, expect, it } from 'vitest';
import {
  claudeComposerHoldsInput,
  decideSessionStartGatedSubmitWarning,
  diagnoseSubmitFailure,
  diagnoseBackendSubmitFailure,
  SUBMIT_FAILURE_ACTIVE_WINDOW_MS,
  shouldWaitThroughBusyTurn,
  programStatusRulesOutPtyActivity,
} from '../src/services/submit-failure-diagnosis.js';
import { messages as enMessages } from '../src/i18n/en.js';
import { messages as zhMessages } from '../src/i18n/zh.js';
import { t } from '../src/i18n/index.js';

/**
 * submit_unconfirmed 发卡前的失败现场分类（纯函数）：
 *   - logged_out / interactive_menu / draft_parked 来自当前屏幕文本（ANSI 先清洗）；
 *   - still_active 只来自 PTY/结构化活跃度时钟，是弱证据（只用于有限静默）；
 *   - 屏幕门证据优先于活跃度；其余（含空屏幕）一律 unknown。
 */

const NOW = 1_000_000_000_000;

interface ScreenCase {
  name: string;
  screenText: string;
  reason: string;
  matched: string;
}

const SCREEN_CASES: ScreenCase[] = [
  {
    name: 'codex 风 waiting for login',
    screenText: 'Codex CLI\n\nWaiting for login to complete in browser...',
    reason: 'logged_out',
    matched: 'logged_out:waiting_for_login',
  },
  {
    name: 'Please run /login 提示',
    screenText: 'Error: not authenticated.\nPlease run /login to authenticate.',
    reason: 'logged_out',
    matched: 'logged_out:please_run_login',
  },
  {
    name: 'traex 真机登录页 Sign in to TraeCode CLI',
    screenText: 'Sign in to TraeCode CLI\nUse arrow keys to select an account',
    reason: 'logged_out',
    matched: 'logged_out:sign_in_to',
  },
  {
    name: 'Unauthorized 鉴权失效',
    screenText: 'Request failed: Unauthorized (credentials expired)',
    reason: 'logged_out',
    matched: 'logged_out:unauthorized',
  },
  {
    name: '403 与 auth 近邻共现',
    screenText: 'Error: 403 Forbidden — auth token missing or expired',
    reason: 'logged_out',
    matched: 'logged_out:http_401_403',
  },
  {
    name: 'hooks review 确认界面',
    screenText: 'New hooks need review\n❯ Yes\n  No',
    reason: 'interactive_menu',
    matched: 'interactive_menu:hooks_need_review',
  },
  {
    name: 'Legacy TraeCode 迁移菜单',
    screenText: 'Legacy TraeCode CLI data detected in ~/.trae. Migrate?\n❯ Yes\n  No',
    reason: 'interactive_menu',
    matched: 'interactive_menu:legacy_trae_migrate',
  },
  {
    name: 'Replace goal? 确认框',
    screenText: 'A conversation is already running. Replace goal?',
    reason: 'interactive_menu',
    matched: 'interactive_menu:replace_goal',
  },
  {
    name: 'Press enter to continue 暂停页',
    screenText: 'Update downloaded.\nPress enter to continue',
    reason: 'interactive_menu',
    matched: 'interactive_menu:press_enter',
  },
  {
    name: 'Update now 更新提示',
    screenText: 'A new CLI version is available. Update now?',
    reason: 'interactive_menu',
    matched: 'interactive_menu:update_now',
  },
  {
    name: 'Codex workspace trust title',
    screenText: 'Trust this folder?\n› 1. Trust and continue\n  2. Quit',
    reason: 'interactive_menu',
    matched: 'interactive_menu:trust_this_folder',
  },
  {
    name: 'Codex workspace trust option only',
    screenText: '› 1. Trust and continue\n  2. Quit',
    reason: 'interactive_menu',
    matched: 'interactive_menu:trust_and_continue',
  },
  {
    name: '行首编号选择光标 ❯ 1.',
    screenText: 'Choose an option:\n\n❯ 1. Continue\n  2. Start over',
    reason: 'interactive_menu',
    matched: 'interactive_menu:numbered_cursor',
  },
  {
    name: '正文停在 [Pasted Content 3882 chars]',
    screenText: '❯\n[Pasted Content 3882 chars]\n⏎ to submit',
    reason: 'draft_parked',
    matched: 'draft_parked:pasted_content',
  },
];

const NEGATIVE_SCREENS: { name: string; screenText: string }[] = [
  {
    // traex 启动骨架屏：loading 横幅绝不能判成菜单/登录；❯ 后是普通提示不是编号。
    name: 'traex 启动 loading 骨架屏',
    screenText: [
      '│ model:     loading   /model to change',
      '│',
      '❯ Ask TraeCode CLI to do anything',
    ].join('\n'),
  },
  {
    name: '已就绪 banner',
    screenText: '✻ Welcome to Claude Code v2.0 — type /help for commands',
  },
  {
    name: '普通执行中屏幕（无命中词）',
    screenText: '⠋ Fetching repository context…\n  src/worker.ts\n  src/config.ts',
  },
  {
    name: '普通代码输出',
    screenText: '3 files changed, 82 insertions(+), 14 deletions(-)',
  },
  {
    name: '空文本',
    screenText: '',
  },
];

describe('diagnoseSubmitFailure 屏幕证据', () => {
  it.each(SCREEN_CASES)('$name → $reason ($matched)', ({ screenText, reason, matched }) => {
    const d = diagnoseSubmitFailure({ screenText, nowMs: NOW });
    expect(d.reason).toBe(reason);
    expect(d.evidence).toBe('screen');
    expect(d.matched).toBe(matched);
  });

  it.each(NEGATIVE_SCREENS)('负例 $name → unknown/none', ({ screenText }) => {
    const d = diagnoseSubmitFailure({ screenText, nowMs: NOW });
    expect(d.reason).toBe('unknown');
    expect(d.evidence).toBe('none');
    expect(d.matched).toBeUndefined();
  });

  it('ANSI 彩色包裹的命中文本仍识别', () => {
    const d = diagnoseSubmitFailure({
      screenText: '\x1b[32m\x1b[1mwaiting for login\x1b[0m',
      nowMs: NOW,
    });
    expect(d.reason).toBe('logged_out');
    expect(d.evidence).toBe('screen');
    expect(d.matched).toBe('logged_out:waiting_for_login');
  });

  it('裸 401/403 数字（无登录/鉴权词共现）不判登录门', () => {
    const d = diagnoseSubmitFailure({
      screenText: 'http stats: 200 ok=12, 403 blocked=7, 500 errors=1',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });
});

describe('Claude Code unknown slash command rejection', () => {
  const claudeScreen = [
    '● Previous turn completed.',
    '────────────────────────────────────────',
    '∷ Unknown command: /worktree',
    '∷ Args from unknown skill: /root/example-repo',
    '────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────',
    '  bypass permissions on',
  ].join('\n');

  it('matches the current command in the visible tail and reports its name', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d).toEqual({
      reason: 'unknown_command',
      evidence: 'screen',
      matched: 'unknown_command:claude_code',
      command: '/worktree',
      rejectionKey: expect.any(String),
    });
  });

  it('recognizes the live Claude 2.1 capture with a titled composer rule and context hint', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '',
      '∷ Args from unknown skill: /some/path',
      '                                                                     new task? /clear to save 436.7k tokens',
      '─────────────────────────────────────────────────────────────────────────────── 会话标题文本 ─',
      '❯',
      '────────────────────────────────────────────────────────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      currentViewportSize: { cols: 92, rows: 24 },
      cliId: 'claude-code',
      submittedInput: '/worktree /some/path',
      nowMs: NOW,
    });
    expect(d).toMatchObject({ reason: 'unknown_command', command: '/worktree' });
  });

  it('accepts a wrapped unknown-skill argument and blank lines before a titled composer rule', () => {
    const argumentRow = '∷ Args from unknown skill: /some/long/path/that/reaches/the/viewport/edge';
    const screenText = [
      '∷ Unknown command: /worktree',
      '',
      argumentRow,
      '  and/then/continues/on/the/next/visual/row',
      '',
      ' '.repeat(24) + 'new task? /clear to save 1.2M tokens',
      '━━━━━━ session title ━',
      '❯',
      '────────────────────────────────────────',
      '  ? for shortcuts',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      currentViewportSize: { cols: argumentRow.length, rows: 24 },
      cliId: 'claude-code',
      submittedInput: '/worktree /some/long/path/that/reaches/the/viewport/edge/and/then/continues/on/the/next/visual/row',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
  });

  it('does not treat later assistant prose or a column-0 hint quotation as Claude chrome', () => {
    for (const laterOutput of [
      '● The assistant suggests new task? /clear to save 436.7k tokens in its explanation.',
      'new task? /clear to save 436.7k tokens',
    ]) {
      const screenText = [
        '∷ Unknown command: /worktree',
        '∷ Args from unknown skill: /some/path',
        laterOutput,
        '──────────────────────── 会话标题文本 ─',
        '❯',
        '────────────────────────────────────────',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n');
      const d = diagnoseSubmitFailure({
        screenText,
        baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
        cliId: 'claude-code',
        submittedInput: '/worktree /some/path',
        nowMs: NOW,
      });
      expect(d.reason).toBe('unknown');
    }
  });

  it('requires horizontal runs on both sides of a titled composer rule', () => {
    for (const invalidRule of [
      '──────────────────────── 会话标题文本',
      '会话标题文本 ────────────────────────',
      '── 会话标题文本 ─',
    ]) {
      const screenText = [
        '∷ Unknown command: /worktree',
        '∷ Args from unknown skill: /some/path',
        ' '.repeat(24) + 'new task? /clear to save 436.7k tokens',
        invalidRule,
        '❯',
        '────────────────────────────────────────',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\n');
      expect(diagnoseSubmitFailure({
        screenText,
        baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
        cliId: 'claude-code',
        submittedInput: '/worktree /some/path',
        nowMs: NOW,
      }).reason).toBe('unknown');
    }
  });

  it('does not accept a chrome-shaped assistant row after the rejection block closes', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '  new task? /clear to save 436.7k tokens',
      '──────────────────────── 会话标题文本 ─',
      '❯',
      '────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n');
    expect(diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      cliId: 'claude-code',
      submittedInput: '/worktree /some/path',
      nowMs: NOW,
    }).reason).toBe('unknown');
  });

  it('does not let a changing context hint make a baseline rejection look new', () => {
    const rejection = [
      '∷ Unknown command: /worktree',
      '∷ Args from unknown skill: /some/path',
      '──────────────────────── 会话标题文本 ─',
      '❯',
      '────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ];
    const baselineScreen = [
      rejection[0],
      rejection[1],
      ' '.repeat(24) + 'new task? /clear to save 400.1k tokens',
      ...rejection.slice(2),
    ].join('\n');
    const screenText = [
      rejection[0],
      rejection[1],
      ' '.repeat(24) + 'new task? /clear to save 436.7k tokens',
      ...rejection.slice(2),
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen,
      cliId: 'claude-code',
      submittedInput: '/worktree /some/path',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('accepts leading whitespace before the slash command', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: '  /worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/worktree');
  });

  it('ignores foreign-bot and quote metadata prefixes before the command', () => {
    for (const prefix of [
      '[来自 协作 Bot 的 @mention]\n@Claude\n',
      '[用户引用了消息 用 botmux quoted om_example 查看]\n',
    ]) {
      const d = diagnoseSubmitFailure({
        screenText: claudeScreen,
        cliId: 'claude-code',
        submittedInput: `${prefix}/worktree /root/example-repo`,
        nowMs: NOW,
      });
      expect(d.reason).toBe('unknown_command');
      expect(d.command).toBe('/worktree');
    }
  });

  it('does not accept a slash command quoted later in ordinary prose', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: 'please inspect /worktree later',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not use an older rejection when newer command output follows it', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '● Later command ran successfully',
      '  workspace ready',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match an old unknown command when the current input is plain text', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: 'please summarize the result',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
    expect(d.command).toBeUndefined();
  });

  it('does not match an old command when the current slash command differs', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: '/bar',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match a rejection scrolled outside the visible tail', () => {
    const history = Array.from({ length: 40 }, (_, i) => `older transcript line ${i}`);
    const screenText = [
      ...history,
      'Unknown command: /old-command',
      ...Array.from({ length: 25 }, (_, i) => `recent output line ${i}`),
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/old-command',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('ignores the Claude rule for other CLIs', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'codex',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('prefers a draft still held by the composer over a historical rejection', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ /worktree /root/example-repo',
      '────────────────────────────────────────',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('draft_parked');
  });

  it('renders zh/en copy with command and preview', () => {
    const zh = t('submitDiag.unknown_command', {
      cliName: 'Claude Code',
      command: '/worktree',
      preview: '/worktree /root/example-repo',
    }, 'zh');
    const en = t('submitDiag.unknown_command', {
      cliName: 'Claude Code',
      command: '/worktree',
      preview: '/worktree /root/example-repo',
    }, 'en');
    expect(zh).toContain('/worktree');
    expect(zh).toContain('/help');
    expect(en).toContain('/worktree');
    expect(en).toContain('/help');
    expect(en).not.toMatch(/[一-鿿]/);
  });

  it('does not match when a later submitted-command echo and output follow the rejection', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ /doctor',
      '● Done working',
      '  workspace ready',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match when a non-empty human draft sits in the composer', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ /doctor draft text',
      '  more draft',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match a same-name rejection already present in the pre-write baseline', () => {
    const postWriteScreen = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const baselineScreen = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText: postWriteScreen,
      baselineScreen,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not use row movement alone to turn an old rejection into new evidence', () => {
    const baselineScreen = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const postWriteScreen = [
      'older output line 1',
      'older output line 2',
      'older output line 3',
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText: postWriteScreen,
      baselineScreen,
      baselineViewportSize: { cols: 80, rows: 24 },
      currentViewportSize: { cols: 80, rows: 24 },
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('accepts an indented unmarked continuation of a long rejection argument', () => {
    const screenText = [
      '⎿  Unknown command: /btw how do I use this very long command',
      '  and continue the argument on the next row',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      currentViewportSize: { cols: 40, rows: 24 },
      cliId: 'claude-code',
      submittedInput: '/btw how do I use this very long command and continue the argument on the next row',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/btw');
  });

  it('rejects indented ordinary output instead of treating it as a wrapped rejection', () => {
    const screenText = [
      '∷ Unknown command: /foo',
      '  const answer = unrelatedLaterOutput();',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      currentViewportSize: { cols: 40, rows: 24 },
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('accepts normal notification and status rows below the composer', () => {
    const screenText = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '⚠ cache-keeper: cache-keeper stopped · cache not served',
      'git:main',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      baselineScreen: '● Previous turn finished.\n────────────────────────────────────────\n❯ ',
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
  });

  it('does not treat viewport reflow of the same rejection block as new evidence', () => {
    const baselineScreen = [
      '∷ Unknown command: /worktree',
      '∷ Args from unknown skill: /a/very/long/path/that/was/',
      'wrapped/by/the/narrow/viewport',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const postWriteScreen = baselineScreen.replace(
      '/a/very/long/path/that/was/\nwrapped/by/the/narrow/viewport',
      '/a/very/long/path/that/was/wrapped/by/the/narrow/viewport',
    );
    const d = diagnoseSubmitFailure({
      screenText: postWriteScreen,
      baselineScreen,
      cliId: 'claude-code',
      submittedInput: '/worktree /a/very/long/path/that/was/wrapped/by/the/narrow/viewport',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('recognizes a changed rejection block even when the occurrence count is unchanged', () => {
    const baselineScreen = [
      '∷ Unknown command: /foo',
      '∷ Args from unknown skill: old-arg',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const postWriteScreen = baselineScreen.replace('old-arg', 'new-arg');
    const d = diagnoseSubmitFailure({
      screenText: postWriteScreen,
      baselineScreen,
      cliId: 'claude-code',
      submittedInput: '/foo new-arg',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/foo');
  });

  it('matches a rejection absent from the pre-write baseline', () => {
    const postWriteScreen = [
      '● Earlier turn finished.',
      '────────────────────────────────────────',
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText: postWriteScreen,
      baselineScreen: '● Earlier turn finished.\n────────────────────────────────────────\n❯ ',
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
  });

  it('fails closed when the baseline could not be established', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      baselineScreen: null,
      cliId: 'claude-code',
      submittedInput: '/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match when the composer prompt is absent from the capture', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '∷ Args from unknown skill: /tmp/x',
      '────────────────────────────────────────',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /tmp/x',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('does not match when a draft continuation line follows an empty prompt', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
      '  draft body line',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /tmp/x',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('matches a new /foo rejection even when the baseline contains /foobar', () => {
    const current = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
    ].join('\n');
    const baseline = [
      '∷ Unknown command: /foobar',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText: current,
      baselineScreen: baseline,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/foo');
  });

  it('rejects an indented assistant-style rejection row', () => {
    const screenText = [
      '  Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('requires the composer closing rule after the empty prompt', () => {
    const screenText = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('allows a column-0 rejection row without the ∷ marker', () => {
    const screenText = [
      'Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
  });

  it('accepts the real ⎿ marker with inline arguments', () => {
    const screenText = [
      '⎿  Unknown command: /btw extra-arg',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/btw extra-arg',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/btw');
  });

  it('accepts the real indented ⎿ marker with inline arguments', () => {
    // Mirrors test/claude-btw-overlay.test.ts capture, with the complete
    // composer box (closing rule + footer) as in live worker screens.
    const screenText = [
      '  ⎿  Unknown command: /btw how do I use this',
      '───────────',
      '❯ ',
      '───────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/btw how do I use this',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/btw');
  });

  it('still rejects an indented bare Unknown command without a marker', () => {
    const screenText = [
      '  Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('rejects a draft rule line followed by the real composer rule and footer', () => {
    const screenText = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  pasted separator inside draft',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('rejects two consecutive rules after the prompt (draft rule masquerading as boundary)', () => {
    const screenText = [
      '∷ Unknown command: /foo',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('allows the composer footer after an empty prompt', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      '  ? for shortcuts',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /tmp/x',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
  });

  it('does not treat assistant prose quoting the error as a rejection row', () => {
    const screenText = [
      '● Earlier turn finished.',
      '  The log said "Unknown command: /foo" in the old session.',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/foo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('rejects a footer-shaped draft line without the composer closing rule', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
      '  bypass permissions on my files',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /tmp/x',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('rejects an exact footer-shaped continuation before the closing rule', () => {
    const screenText = [
      '∷ Unknown command: /worktree',
      '────────────────────────────────────────',
      '❯ ',
      '  bypass permissions on',
    ].join('\n');
    const d = diagnoseSubmitFailure({
      screenText,
      cliId: 'claude-code',
      submittedInput: '/worktree /tmp/x',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });

  it('detects a command prefixed by a zero-width space', () => {
    const d = diagnoseSubmitFailure({
      screenText: claudeScreen,
      cliId: 'claude-code',
      submittedInput: '\u200B/worktree /root/example-repo',
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown_command');
    expect(d.command).toBe('/worktree');
  });
});

describe('diagnoseSubmitFailure still_active 活跃度', () => {
  it('19s 前有活动 → still_active（默认窗口 20s）', () => {
    const d = diagnoseSubmitFailure({
      screenText: '',
      lastActivityAtMs: NOW - 19_000,
      nowMs: NOW,
    });
    expect(d.reason).toBe('still_active');
    expect(d.evidence).toBe('activity');
    expect(d.matched).toBeUndefined();
    expect(SUBMIT_FAILURE_ACTIVE_WINDOW_MS).toBe(20_000);
  });

  it('21s 前的活动 → unknown', () => {
    const d = diagnoseSubmitFailure({
      screenText: '',
      lastActivityAtMs: NOW - 21_000,
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
    expect(d.evidence).toBe('none');
  });

  it.each([0, undefined])('lastActivityAtMs=%s → unknown', (lastActivityAtMs) => {
    const d = diagnoseSubmitFailure({ screenText: '', lastActivityAtMs, nowMs: NOW });
    expect(d.reason).toBe('unknown');
  });

  it('activeWindowMs 可注入（边界 <= 算活跃）', () => {
    const input = { screenText: '', lastActivityAtMs: NOW - 5_000, nowMs: NOW };
    expect(diagnoseSubmitFailure({ ...input, activeWindowMs: 4_000 }).reason).toBe('unknown');
    expect(diagnoseSubmitFailure({ ...input, activeWindowMs: 5_000 }).reason).toBe('still_active');
  });

  it('普通执行中屏幕但无新鲜活动 → unknown', () => {
    const d = diagnoseSubmitFailure({
      screenText: '⠋ Fetching repository context…',
      lastActivityAtMs: NOW - 21_000,
      nowMs: NOW,
    });
    expect(d.reason).toBe('unknown');
  });
});

describe('diagnoseSubmitFailure 优先级', () => {
  it('登录屏同时有新鲜活动 → logged_out（屏幕门优先于活跃度）', () => {
    const d = diagnoseSubmitFailure({
      screenText: 'Sign in to TraeCode CLI',
      lastActivityAtMs: NOW - 1_000,
      nowMs: NOW,
    });
    expect(d.reason).toBe('logged_out');
    expect(d.evidence).toBe('screen');
    expect(d.matched).toBe('logged_out:sign_in_to');
  });

  it('菜单屏同帧有 [Pasted Content] → interactive_menu（菜单优先于 draft_parked）', () => {
    const d = diagnoseSubmitFailure({
      screenText: 'Hooks need review\n[Pasted Content 3882 chars]',
      lastActivityAtMs: NOW - 1_000,
      nowMs: NOW,
    });
    expect(d.reason).toBe('interactive_menu');
    expect(d.evidence).toBe('screen');
    expect(d.matched).toBe('interactive_menu:hooks_need_review');
  });
});

const DIAG_KEYS = [
  'submitDiag.logged_out',
  'submitDiag.interactive_menu',
  'submitDiag.draft_parked',
  'submitDiag.draft_parked_held',
  'submitDiag.draft_parked_activation',
  'submitDiag.session_locked',
  'submitDiag.unknown_command',
] as const;

describe('submitDiag i18n 文案接缝', () => {
  it.each(DIAG_KEYS)('%s 在 zh/en 都存在且非空', (key) => {
    expect(Object.prototype.hasOwnProperty.call(zhMessages, key)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(enMessages, key)).toBe(true);
    expect(zhMessages[key]).toBeTruthy();
    expect(enMessages[key]).toBeTruthy();
  });

  it.each(DIAG_KEYS)('%s 两张文案都保留 {cliName} 与 {preview}', (key) => {
    expect(zhMessages[key]).toContain('{cliName}');
    expect(zhMessages[key]).toContain('{preview}');
    expect(enMessages[key]).toContain('{cliName}');
    expect(enMessages[key]).toContain('{preview}');
  });

  it.each(DIAG_KEYS)('%s en 渲染后模板本身不含 CJK', (key) => {
    const rendered = t(key, { cliName: 'TraeCode CLI', preview: 'run the tests' }, 'en');
    expect(rendered).not.toMatch(/[一-鿿]/);
  });

  it('zh 渲染后包含原消息预览', () => {
    for (const key of DIAG_KEYS) {
      const rendered = t(key, { cliName: 'TraeCode CLI', preview: '帮我跑一下测试' }, 'zh');
      expect(rendered).toContain('原消息：帮我跑一下测试');
    }
  });
});

describe('expanded Claude composer draft', () => {
  const screenText = 'previous response\n────────────────────────\n❯ <botmux_reminder>reply</botmux_reminder>\\\n  <user_message>\\\n  first line\\\n  second line\\\n  </user_message>\n────────────────────────\n  bypass permissions on';
  it('finds a parked BotMux payload even while the previous turn is active', () => {
    expect(diagnoseSubmitFailure({ screenText, cliId: 'claude-code', nowMs: NOW, lastActivityAtMs: NOW })).toEqual({ reason: 'draft_parked', evidence: 'screen', matched: 'draft_parked:claude_composer' });
  });
  it('does not reinterpret another CLI or quoted transcript as a draft', () => {
    expect(diagnoseSubmitFailure({ screenText, cliId: 'codex' }).reason).toBe('unknown');
    expect(diagnoseSubmitFailure({ screenText: '<user_message>quoted example</user_message>\n────────────────────────\n❯\n────────────────────────', cliId: 'claude-code' }).reason).toBe('unknown');
  });
});

describe('collapsed pasted-text chip in Claude composer', () => {
  // Mirrors a real Claude Code 2.1.289 capture: while a turn is running, one
  // bracketed-paste frame whose Enter was lost sits in the only (bottom)
  // composer box as a collapsed chip — the expanded <user_message> shape never
  // renders because BotMux does not paste a second time.
  const RULE = '────────────────────────────────────────────────────────────';
  const parkedChipScreen = [
    '▐▛███▛█   Claude Code v2.1.289',
    '/tmp/bmx-probe',
    '',
    '● Running python sleep with busy marker',
    '  ❯  $ python3 -c "import time; time.sleep(20)"',
    '',
    'Razzmatazzing… (6s)',
    RULE,
    '❯ [Pasted text #2 +3 lines]',
    '  paste again to expand',
    RULE,
  ].join('\n');

  it('detects a parked multi-line paste rendered as a collapsed chip', () => {
    expect(diagnoseSubmitFailure({ screenText: parkedChipScreen, cliId: 'claude-code', nowMs: NOW, lastActivityAtMs: NOW })).toEqual({ reason: 'draft_parked', evidence: 'screen', matched: 'draft_parked:claude_pasted_chip' });
  });

  it('ignores a chip quoted in transcript when the current composer is empty', () => {
    const emptyComposer = [
      '● I quoted your earlier input: [Pasted text #2 +3 lines] in my reply',
      RULE,
      '❯ ',
      RULE,
      '  bypass permissions on',
    ].join('\n');
    expect(diagnoseSubmitFailure({ screenText: emptyComposer, cliId: 'claude-code' }).reason).toBe('unknown');
  });

  it('ignores a complete historical composer example when the current composer is empty', () => {
    const quotedComposer = [
      RULE, '❯ [Pasted text #2 +3 lines]', RULE,
      'That was the earlier example.',
      RULE, '❯ ', RULE,
    ].join('\n');
    expect(diagnoseSubmitFailure({ screenText: quotedComposer, cliId: 'claude-code' }).reason).toBe('unknown');
  });

  it('needs the composer prompt marker: a chip-shaped line elsewhere in a box is not a draft', () => {
    const noPrompt = [RULE, '[Pasted text #2 +3 lines]', '  some other pane content', RULE].join('\n');
    expect(diagnoseSubmitFailure({ screenText: noPrompt, cliId: 'claude-code' }).reason).toBe('unknown');
  });

  it('is gated to the claude-code family like the expanded-composer rule', () => {
    expect(diagnoseSubmitFailure({ screenText: parkedChipScreen, cliId: 'codex' }).reason).toBe('unknown');
    expect(diagnoseSubmitFailure({ screenText: parkedChipScreen }).reason).toBe('unknown');
  });
});

describe('Doubao composer draft', () => {
  const rule = '─'.repeat(40);
  const NOW = 1_000_000;
  it('reports a draft Doubao kept in its composer as parked, even while the pane is active', () => {
    const screen = ['◆ FIRST_ANSWER', rule, '❯ second task: summarize the failures', rule, '  Default model · Default · /work'].join('\n');
    expect(diagnoseSubmitFailure({ screenText: screen, cliId: 'doubao', nowMs: NOW, lastActivityAtMs: NOW }))
      .toEqual({ reason: 'draft_parked', evidence: 'screen', matched: 'draft_parked:doubao_composer' });
    // The same rows from another CLI are not read as a Doubao composer.
    expect(diagnoseSubmitFailure({ screenText: screen, cliId: 'kimi' }).reason).toBe('unknown');
  });

  it('does not call an empty composer or a queued input a parked draft', () => {
    const empty = [rule, '❯  Ask Doubao to do anything', rule].join('\n');
    expect(diagnoseSubmitFailure({ screenText: empty, cliId: 'doubao' }).reason).toBe('unknown');
    const queued = [rule, '❯  Ask Doubao to do anything', rule, '1 queued · second task · Ctrl+Q manage'].join('\n');
    expect(diagnoseSubmitFailure({ screenText: queued, cliId: 'doubao' }).reason).toBe('unknown');
  });
});

describe('claudeComposerHoldsInput', () => {
  const RULE = '─'.repeat(40);
  const input = 'please review the attached handoff and summarise the open risks';

  it('matches the input soft-wrapped across composer rows', () => {
    const screen = [RULE, '❯ please review the attached handoff and', '  summarise the open risks', RULE].join('\n');
    expect(claudeComposerHoldsInput(screen, input)).toBe(true);
  });

  it('matches a typed multi-line draft whose soft newlines still show their backslash', () => {
    const screen = [RULE, '❯ short\\', '  second line of the draft', RULE].join('\n');
    expect(claudeComposerHoldsInput(screen, 'short\nsecond line of the draft')).toBe(true);
  });

  it('matches the collapsed chip of a multi-line paste', () => {
    const screen = [RULE, '❯ [Pasted text #1 +12 lines]', RULE].join('\n');
    expect(claudeComposerHoldsInput(screen, 'line one\nline two')).toBe(true);
  });

  describe('a long draft scrolled inside the composer', () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1} of the forwarded message`);
    const longInput = lines.join('\n');
    const scrolledScreen = [
      '✻ Cogitated for 10m 6s · done 9:26 PM · 1 shell still running',
      '─── ↑ 18 more ───────────────────────────────────────────',
      ...lines.slice(-6).map(line => `  ${line}\\`),
      RULE,
      '  ⏵⏵ bypass permissions on · 1 shell',
    ].join('\n');

    it('matches the input by its tail when the head scrolled out', () => {
      expect(claudeComposerHoldsInput(scrolledScreen, longInput)).toBe(true);
    });

    it('is diagnosed as a parked draft', () => {
      const screen = scrolledScreen.replace('line 25 of the forwarded message', '</user_message>');
      expect(diagnoseSubmitFailure({ screenText: screen, cliId: 'claude-code', nowMs: NOW }).reason).toBe('draft_parked');
    });

    it('recognizes a parked draft whose only visible envelope tag is botmux_response_style', () => {
      // PR #4850 added <botmux_response_style>; a long rule can scroll the user
      // body out of the composer, leaving only the new tag visible.
      const screen = [
        '─── ↑ 18 more ───────────────────────────────────────────',
        '  <botmux_response_style>Lead with the result. Number only multi-step work.</botmux_response_style>\\',
        RULE,
        '  ⏵⏵ bypass permissions on · 1 shell',
      ].join('\n');
      const diag = diagnoseSubmitFailure({ screenText: screen, cliId: 'claude-code', nowMs: NOW });
      expect(diag.reason).toBe('draft_parked');
      expect(diag.matched).toBe('draft_parked:claude_composer');
    });

    it('matches by the user_message body when the envelope is shared', () => {
      const wrap = (body: string) => `<botmux_formatting>fmt</botmux_formatting>\n<user_message>\n${body}\n</user_message>\n<sender id="ou_1" />\n<mentions>\n  @bot\n</mentions>`;
      const bodyA = Array.from({ length: 20 }, (_, i) => `alpha row ${i} of the first draft`).join('\n');
      const bodyB = Array.from({ length: 20 }, (_, i) => `bravo row ${i} of the second draft`).join('\n');
      const screenOf = (wrapped: string) => {
        const rows = wrapped.split('\n').slice(-12);
        return [RULE.slice(0, 3) + ' ↑ 18 more ' + RULE, ...rows.map(r => `  ${r}\\`), RULE, '  ⏵⏵ bypass permissions on · 1 shell'].join('\n');
      };
      expect(claudeComposerHoldsInput(screenOf(wrap(bodyA)), wrap(bodyA))).toBe(true);
      expect(claudeComposerHoldsInput(screenOf(wrap(bodyA)), wrap(bodyB))).toBe(false);
    });

    it('does not match a different scrolled draft', () => {
      expect(claudeComposerHoldsInput(scrolledScreen, 'something else entirely, long enough to compare against')).toBe(false);
    });
  });

  it('does not let a shared tail override a different visible head in an unscrolled composer', () => {
    const sharedTail = ' common instruction suffix: keep the implementation unchanged and report test results.';
    const wrap = (body: string) => `<botmux_formatting>fmt</botmux_formatting>\n<user_message>\n${body}\n</user_message>\n<sender id="ou_1" />`;
    const input = wrap(`Handle the alpha file first.${sharedTail}`);
    const otherDraft = wrap(`Handle a completely different bravo file.${sharedTail}`);
    const screen = [
      RULE,
      ...otherDraft.split('\n').map((row, index) => `${index === 0 ? '❯ ' : '  '}${row}\\`),
      RULE,
      '  ? for shortcuts',
    ].join('\n');

    expect(claudeComposerHoldsInput(screen, otherDraft)).toBe(true);
    expect(claudeComposerHoldsInput(screen, input)).toBe(false);
  });

  it('does not match once the input left the composer for the transcript', () => {
    const screen = [`> ${input}`, '', '● Working on it', RULE, '❯ ', RULE].join('\n');
    expect(claudeComposerHoldsInput(screen, input)).toBe(false);
  });

  it('does not match a different draft in the composer', () => {
    const screen = [RULE, '❯ something the user typed in the web terminal', RULE].join('\n');
    expect(claudeComposerHoldsInput(screen, input)).toBe(false);
  });
});

describe('diagnoseBackendSubmitFailure worker seam', () => {
  const RULE = '────────────────────────────────────────────────────────────';
  const parkedChipScreen = [
    RULE,
    '❯ [Pasted text #7 +2 lines]',
    '  paste again to expand',
    RULE,
  ].join('\n');

  it('threads the session cliId so a Claude chip is classified on a live backend', () => {
    expect(diagnoseBackendSubmitFailure({ backendType: 'pty', cliId: 'claude-code', capturedScreenText: parkedChipScreen, nowMs: NOW }).matched).toBe('draft_parked:claude_pasted_chip');
  });

  it('does not apply the claude-only composer rule when cliId is absent', () => {
    expect(diagnoseBackendSubmitFailure({ backendType: 'pty', capturedScreenText: parkedChipScreen, nowMs: NOW }).reason).toBe('unknown');
  });

  it('ignores captured screen text on ZMX, whose pane history is non-authoritative', () => {
    const loginScreen = 'some stale pane text\nplease run /login\n';
    expect(diagnoseBackendSubmitFailure({ backendType: 'zmx', cliId: 'claude-code', capturedScreenText: loginScreen, nowMs: NOW }).reason).toBe('unknown');
  });

  it('still uses the activity clock on ZMX after the screen is blanked', () => {
    const loginScreen = 'please run /login';
    expect(diagnoseBackendSubmitFailure({ backendType: 'zmx', cliId: 'claude-code', capturedScreenText: loginScreen, lastActivityAtMs: NOW, nowMs: NOW })).toEqual({ reason: 'still_active', evidence: 'activity' });
  });
});

describe('decideSessionStartGatedSubmitWarning (2026-10-20 incident timelines)', () => {
  const at = (hms: string) => Date.parse(`2026-10-20T${hms}Z`);

  it('8c6fc852: no warning while Claude holds the record until its late SessionStart', () => {
    // Prompt submitted 17:46:26, in-band confirm gave up 17:46:35; every 20s
    // recheck saw only PTY activity; SessionStart reported 17:49:00, record 17:49:01.
    const waitingSinceMs = at('17:46:35');
    for (const recheck of ['17:46:55', '17:47:15', '17:47:35', '17:47:55', '17:48:15', '17:48:35', '17:48:55']) {
      expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: undefined, waitingSinceMs, nowMs: at(recheck) }))
        .toEqual({ warn: false, reason: 'session-start-pending' });
    }
    // A recheck right after the report still leaves the record time to land.
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: at('17:49:00'), waitingSinceMs, nowMs: at('17:49:05') }))
      .toEqual({ warn: false, reason: 'post-session-start-grace' });
  });

  it('f2eaabca: a prompt stuck in the composer is still reported once SessionStart has come and gone', () => {
    const waitingSinceMs = at('17:46:31');
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: undefined, waitingSinceMs, nowMs: at('17:47:31') }).warn)
      .toBe(false);
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: at('17:49:09'), waitingSinceMs, nowMs: at('17:49:31') }))
      .toEqual({ warn: true, reason: 'record-missing-after-session-start' });
  });

  it('a mid-session turn waits at least the minimum budget, regardless of PTY activity', () => {
    const sessionStartAtMs = at('10:00:00');
    const waitingSinceMs = at('12:00:00');
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs, waitingSinceMs, nowMs: at('12:00:20') }))
      .toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs, waitingSinceMs, nowMs: at('12:00:40') }).warn).toBe(true);
  });

  it('warns eventually when the SessionStart hook never reports', () => {
    const waitingSinceMs = at('12:00:00');
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: undefined, waitingSinceMs, nowMs: at('12:09:59') }).warn).toBe(false);
    expect(decideSessionStartGatedSubmitWarning({ sessionStartAtMs: undefined, waitingSinceMs, nowMs: at('12:10:00') }))
      .toEqual({ warn: true, reason: 'session-start-never-reported' });
  });
});

describe('shouldWaitThroughBusyTurn', () => {
  const base = {
    busy: true,
    diagnosisReason: 'unknown' as const,
    waitsSoFar: 0,
  };

  it('extends the wait while the CLI is positively mid-turn', () => {
    expect(shouldWaitThroughBusyTurn(base)).toBe(true);
  });

  it('does not extend without positive busy evidence', () => {
    expect(shouldWaitThroughBusyTurn({ ...base, busy: false })).toBe(false);
  });

  // 关卡屏幕说明 CLI 停在提问/菜单上，不是在执行；此时继续等只会把真问题藏起来。
  it('never extends over a login gate or an interactive menu', () => {
    expect(shouldWaitThroughBusyTurn({ ...base, diagnosisReason: 'logged_out' })).toBe(false);
    expect(shouldWaitThroughBusyTurn({ ...base, diagnosisReason: 'interactive_menu' })).toBe(false);
  });

  it('never extends over a recognised session writer lock', () => {
    expect(shouldWaitThroughBusyTurn({
      busy: true, diagnosisReason: 'session_locked', waitsSoFar: 0,
    })).toBe(false);
  });

  it('never extends over a locally rejected unknown command', () => {
    expect(shouldWaitThroughBusyTurn({
      busy: true, diagnosisReason: 'unknown_command', waitsSoFar: 0,
    })).toBe(false);
  });

  it('still extends when a draft is parked, because that alone proves nothing either way', () => {
    expect(shouldWaitThroughBusyTurn({ ...base, diagnosisReason: 'draft_parked' })).toBe(true);
  });

  // 有界：永不结束的 CLI 不能把告警永久静音。
  it('is bounded by maxWaits', () => {
    expect(shouldWaitThroughBusyTurn({ ...base, waitsSoFar: 11, maxWaits: 12 })).toBe(true);
    expect(shouldWaitThroughBusyTurn({ ...base, waitsSoFar: 12, maxWaits: 12 })).toBe(false);
    expect(shouldWaitThroughBusyTurn({ ...base, waitsSoFar: 99 })).toBe(false);
  });

  it('recognizes expanded hook-mode opening context blocks parked in Claude composer and keeps scrolled tail match', () => {
    const rule = '─'.repeat(50);
    const screen = [
      'Claude Code',
      rule,
      '❯ <chat_context_policy>policy</chat_context_policy>',
      '  帮我查一下接口延迟',
      rule,
    ].join('\n');
    const diagnosis = diagnoseSubmitFailure({
      cliId: 'claude-code',
      screenText: screen,
      nowMs: NOW,
    });
    expect(diagnosis.reason).toBe('draft_parked');
    expect(diagnosis.matched).toBe('draft_parked:claude_composer');

    const fullHookOpening = `${'很长的开场消息内容'.repeat(20)}\n\n<botmux_skills mode="priority">- deploy-service-alpha</botmux_skills>`;
    const scrolledScreen = [
      '─── ↑ 12 more ───',
      '  <botmux_skills mode="priority">- deploy-service-alpha</botmux_skills>',
      rule,
    ].join('\n');
    expect(claudeComposerHoldsInput(scrolledScreen, fullHookOpening)).toBe(true);

    // Plain single-line bare hook draft (no XML tags) + the complete invisible
    // character class Claude removes, including U+2060–U+2064.
    const zwsp = String.fromCharCode(0x200B);
    const zwj = String.fromCharCode(0x200D);
    const bareHookInput = `${zwsp}👨${zwj}👩 排查\u2061登录\u2062接口\u2063超时\u2064`;
    const plainScreen = [
      rule,
      '❯ 👨👩 排查登录接口超时',
      rule,
    ].join('\n');
    expect(claudeComposerHoldsInput(plainScreen, bareHookInput)).toBe(true);
    const bareDiag = diagnoseSubmitFailure({
      cliId: 'claude-code',
      screenText: plainScreen,
      submittedInput: bareHookInput,
      nowMs: NOW,
    });
    expect(bareDiag.reason).toBe('draft_parked');
    expect(bareDiag.matched).toBe('draft_parked:claude_composer_input');
  });
});

describe('programStatusRulesOutPtyActivity', () => {
  const write = 1_000_000;
  const base = {
    provesSubmitStart: true,
    reportedThisSpawn: true,
    heldBusyNow: false,
    lastBusyAtMs: write - 60_000,
    sinceMs: write,
  };

  it('rules out repaint activity when no busy report followed the write (2026-12-14 swallowed paste)', () => {
    expect(programStatusRulesOutPtyActivity(base)).toBe(true);
    // The diagnosis then has no activity to report: the input is unconfirmed, not "still running".
    expect(diagnoseSubmitFailure({
      lastActivityAtMs: programStatusRulesOutPtyActivity(base) ? 0 : write + 30_000,
      nowMs: write + 35_000,
    }).reason).toBe('unknown');
  });

  it('keeps activity evidence once the CLI reported busy after the write', () => {
    expect(programStatusRulesOutPtyActivity({ ...base, lastBusyAtMs: write + 200 })).toBe(false);
  });

  it('keeps activity evidence while a busy report from before the write is still held (type-ahead)', () => {
    expect(programStatusRulesOutPtyActivity({ ...base, heldBusyNow: true })).toBe(false);
  });

  it('changes nothing for CLIs without the capability or before any report this spawn', () => {
    expect(programStatusRulesOutPtyActivity({ ...base, provesSubmitStart: false })).toBe(false);
    expect(programStatusRulesOutPtyActivity({ ...base, reportedThisSpawn: false, lastBusyAtMs: 0 })).toBe(false);
  });
});
