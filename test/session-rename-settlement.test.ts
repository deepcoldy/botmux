import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideSessionRenameSettlement, sessionRenameWriteFailureAction } from '../src/core/session-rename-settlement.js';
import { traexDimSuggestionMasksDraft, traexSessionRenameSurface } from '../src/adapters/cli/traex-footer.js';
import { parseCapturedScreenRows } from '../src/utils/captured-screen-rows.js';
import { codexNativeComposerState, codexSessionRenameSurface, codexNativeFooterRows } from '../src/services/codex-terminal-session.js';
import { detectCodexChoiceModal } from '../src/utils/codex-choice-modal.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { watchNativeSessionIndex } from '../src/services/native-session-index.js';
import { composerTextKey } from '../src/utils/composer-text-key.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';

// Real viewports captured from traecli 0.216.0 and codex-cli 0.167.0 in a
// private tmux pane (paths and the binary location sanitized).
const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/session-rename/${name}`, import.meta.url), 'utf8');
const cursorOf = (name: string): { x: number; y: number } => {
  const [x, y] = fixture(name).trim().split(',').map(Number);
  return { x: x!, y: y! };
};
const TITLE = '[BotMux·Lark] 修复登录页报错';
const COMMAND = `/rename ${TITLE}`;
const NATIVE_ID = '01a2';

type RecordedTerminalItem = [number, 'out' | 'write' | 'key', string];
interface RecordedTerminalSession {
  cli: string;
  version: string;
  scenario: string;
  items: RecordedTerminalItem[];
}

async function renderTraexApproval(): Promise<string> {
  const { recordings } = JSON.parse(readFileSync(
    new URL('./fixtures/program-status/codex-traex-osc7501.json', import.meta.url), 'utf8',
  )) as { recordings: RecordedTerminalSession[] };
  const recording = recordings.find(item => item.cli === 'traex'
    && item.version === '0.214.1' && item.scenario === 'approval-15s');
  if (!recording) throw new Error('missing traex 0.214.1 approval-15s recording');
  const approvalKey = recording.items.find(([, kind, data]) => kind === 'key' && data === 'Enter (approve)');
  if (!approvalKey) throw new Error('missing approval key in recording');
  const renderer = new TerminalRenderer(160, 50);
  try {
    for (const [time, kind, data] of recording.items) {
      if (time >= approvalKey[0]) break;
      if (kind === 'out') await renderer.writeAndFlush(data);
    }
    return renderer.rawSnapshot();
  } finally {
    renderer.dispose();
  }
}

describe('decideSessionRenameSettlement', () => {
  const decide = (over: Partial<Parameters<typeof decideSessionRenameSettlement>[0]>) =>
    decideSessionRenameSettlement({ surface: 'unknown', recorded: false, resubmitted: false, fromPrompt: false, ...over });

  it('keeps the bounded fail-open for a CLI that cannot judge its composer', () => {
    expect(decide({ surface: undefined })).toBe('release');
    expect(decide({ surface: undefined, fromPrompt: true })).toBe('release');
  });

  it('requires this rename\'s durable receipt on both an empty and an unknown surface', () => {
    expect(decide({ surface: 'settled' })).toBe('hold');
    expect(decide({ surface: 'settled', fromPrompt: true })).toBe('hold');
    expect(decide({ surface: 'unknown' })).toBe('hold');
    expect(decide({ surface: 'settled', recorded: true })).toBe('release');
    expect(decide({ surface: 'unknown', recorded: true })).toBe('release');
  });

  it('never lets a receipt override a currently occupied input surface', () => {
    expect(decide({ surface: 'occupied', recorded: false })).toBe('hold');
    expect(decide({ surface: 'occupied', recorded: true })).toBe('hold');
    expect(decide({ surface: 'occupied', recorded: true, fromPrompt: true })).toBe('hold');
  });

  it('submits a command left in the composer once, from the bounded wait only', () => {
    expect(decide({ surface: 'unsubmitted' })).toBe('resubmit');
    expect(decide({ surface: 'unsubmitted', fromPrompt: true })).toBe('hold');
    expect(decide({ surface: 'unsubmitted', resubmitted: true })).toBe('hold');
  });

  it('never lets a durable record override a command still visible in the composer', () => {
    expect(decide({ surface: 'unsubmitted', recorded: true })).toBe('resubmit');
    expect(decide({ surface: 'unsubmitted', recorded: true, resubmitted: true })).toBe('hold');
  });

  it('fails open after the hold cap on every surface except a visible rename command', () => {
    expect(decide({ surface: 'settled', holdExpired: true })).toBe('release_unconfirmed');
    expect(decide({ surface: 'settled', recorded: true, holdExpired: true })).toBe('release');
    expect(decide({ surface: 'occupied', recorded: true, holdExpired: true })).toBe('release');
    expect(decide({ surface: 'unknown', holdExpired: true })).toBe('release_unconfirmed');
    expect(decide({ surface: 'occupied', holdExpired: true })).toBe('release_unconfirmed');
  });

  it('never releases an explicit dialog, draft or paste chip, even at the cap with a receipt', () => {
    expect(decide({ surface: 'blocked' })).toBe('hold');
    expect(decide({ surface: 'blocked', recorded: true })).toBe('hold');
    expect(decide({ surface: 'blocked', recorded: true, holdExpired: true })).toBe('hold');
  });

  it('never turns the hold cap into a late automatic Enter or release of a visible rename command', () => {
    expect(decide({ surface: 'unsubmitted', holdExpired: true })).toBe('hold');
    expect(decide({ surface: 'unsubmitted', recorded: true, holdExpired: true })).toBe('hold');
    expect(decide({ surface: 'unsubmitted', resubmitted: true, holdExpired: true })).toBe('hold');
  });
});

describe('sessionRenameWriteFailureAction', () => {
  it('retries only a structurally proven pre-write refusal', () => {
    expect(sessionRenameWriteFailureAction({ submissionStarted: false })).toBe('retry');
    expect(sessionRenameWriteFailureAction({ submissionStarted: false, recoveryFailureReason: 'web_terminal_input_wire_dirty' })).toBe('retry');
    expect(sessionRenameWriteFailureAction({ submissionStarted: true })).toBe('hold');
    expect(sessionRenameWriteFailureAction(new Error('text or Enter rejected'))).toBe('hold');
    expect(sessionRenameWriteFailureAction(null)).toBe('hold');
  });
});

describe('TRAE native rename surface (0.216.0)', () => {
  it('reads a finished rename as settled', () => {
    expect(traexSessionRenameSurface(fixture('traex-0.216.0-renamed.txt'), '/rename 修复登录页报错')).toBe('settled');
    expect(traexSessionRenameSurface(fixture('traex-0.216.0-rename-resubmitted.txt'), COMMAND)).toBe('settled');
  });

  it('recognises only its own command left in the composer as unsubmitted', () => {
    const screen = fixture('traex-0.216.0-rename-left-in-composer.txt');
    expect(traexSessionRenameSurface(screen, COMMAND)).toBe('unsubmitted');
    expect(traexSessionRenameSurface(screen, '/rename another title')).toBe('blocked');
  });

  it('matches its command when tmux draws the recorded warning emoji as blank cells', () => {
    const screen = fixture('traex-0.216.0-rename-left-in-composer-emoji.txt');
    const command = createTraexAdapter().buildSessionRenameCommand!('[BotMux·Lark] ⚠️ 线上告警 👨‍💻 处理');
    expect(traexSessionRenameSurface(screen, command)).toBe('unsubmitted');
    expect(traexSessionRenameSurface(screen, '/rename [BotMux·Lark] ⚠️ 线上故障 👨‍💻 处理')).toBe('blocked');
  });

  it('does not equate visibly different emoji-only edits', () => {
    expect(composerTextKey('/rename 😀')).not.toBe(composerTextKey('/rename 😎'));
    expect(composerTextKey('/rename 👍🏽')).not.toBe(composerTextKey('/rename 👍🏻'));
    expect(composerTextKey('/rename 👨‍💻')).not.toBe(composerTextKey('/rename 👨💻'));
    const edited = fixture('traex-0.216.0-rename-left-in-composer.txt')
      .replace(`❯ ${COMMAND}`, '❯ /rename 😎');
    expect(traexSessionRenameSurface(edited, '/rename 😀')).toBe('blocked');
  });

  it('treats a dim prompt suggestion as ghost text and a normal-intensity draft as input', () => {
    const suggestion = 'Push the branch and watch CI';
    const plain = fixture('traex-0.216.0-rename-left-in-composer.txt')
      .replace(`❯ ${COMMAND}`, `❯ ${suggestion}`);
    expect(traexSessionRenameSurface(plain, COMMAND)).toBe('blocked');
    const dim = plain.replace(
      `❯ ${suggestion}`,
      `❯ \x1b[2m${suggestion}\x1b[0m`,
    );
    expect(traexDimSuggestionMasksDraft(plain, parseCapturedScreenRows(dim))).toBe(true);
    expect(traexDimSuggestionMasksDraft(plain, parseCapturedScreenRows(plain))).toBe(false);
    const cursorOnSuggestion = plain.replace(
      `❯ ${suggestion}`,
      `❯ \x1b[7mP\x1b[27m\x1b[2mush the branch and watch CI\x1b[0m`,
    );
    expect(traexDimSuggestionMasksDraft(plain, parseCapturedScreenRows(cursorOnSuggestion))).toBe(true);
    const typedIntoSuggestion = plain.replace(
      `❯ ${suggestion}`,
      `❯ \x1b[2mPush\x1b[0m the branch and watch CI`,
    );
    expect(traexDimSuggestionMasksDraft(plain, parseCapturedScreenRows(typedIntoSuggestion))).toBe(false);
  });

  it('does not treat a dim paste chip or a dim model picker as a suggestion', () => {
    const chip = '[Pasted Content 12 chars]';
    const pasted = fixture('traex-0.216.0-rename-left-in-composer.txt')
      .replace(`❯ ${COMMAND}`, `❯ ${chip}`);
    const dimChip = pasted.replace(`❯ ${chip}`, `❯ \x1b[2m${chip}\x1b[0m`);
    expect(traexSessionRenameSurface(pasted, COMMAND)).toBe('blocked');
    expect(traexDimSuggestionMasksDraft(pasted, parseCapturedScreenRows(dimChip))).toBe(false);

    const picker = ['─'.repeat(80), '', '  Select Model and Effort', '',
      '❯  7. GPT-5.6-Sol / Standard', '  2. Other option', '', '  enter confirm  |  esc go back'].join('\n');
    const dimPicker = picker.replace('❯  7. GPT-5.6-Sol / Standard', '\x1b[2m❯  7. GPT-5.6-Sol / Standard\x1b[0m');
    expect(traexSessionRenameSurface(picker, COMMAND)).toBe('blocked');
    expect(traexDimSuggestionMasksDraft(picker, parseCapturedScreenRows(dimPicker))).toBe(false);
  });

  it('does not claim an unrelated collapsed paste from its character count', () => {
    const chip = `[Pasted Content ${Array.from(COMMAND).length} chars]`;
    const foreignDraft = fixture('traex-0.216.0-rename-left-in-composer.txt')
      .replace(`❯ ${COMMAND}`, `❯ ${chip}`);
    expect(traexSessionRenameSurface(foreignDraft, COMMAND)).toBe('blocked');
  });

  it('lets drafts and exact commands outrank busy chrome', () => {
    const busyDraft = fixture('traex-0.216.0-renamed-while-busy.txt')
      .replace('❯ Run /review on my current changes', `❯ ${COMMAND}`);
    expect(traexSessionRenameSurface(busyDraft, COMMAND)).toBe('unsubmitted');
    expect(traexSessionRenameSurface(busyDraft, '/rename another title')).toBe('blocked');
  });

  it('treats model pickers, question pages and real TRAE selection surfaces as hard input owners', async () => {
    const picker = ['─'.repeat(80), '', '  Select Model and Effort', '',
      '❯  7. GPT-5.6-Sol / Standard', '  2. Other option', '', '  enter confirm  |  esc go back'].join('\n');
    expect(traexSessionRenameSurface(picker, COMMAND)).toBe('blocked');
    const question = readFileSync(new URL('./fixtures/traex-question/traex-0.214.1-submit-confirm-160x50.txt', import.meta.url), 'utf8');
    expect(traexSessionRenameSurface(question, COMMAND)).toBe('blocked');

    const approval = await renderTraexApproval();
    expect(approval).toContain('❯ 1. Yes, proceed');
    expect(detectCodexChoiceModal(approval)).toMatchObject({ kind: 'choice-list' });
    expect(traexSessionRenameSurface(approval, COMMAND)).toBe('blocked');

    const folderTrust = readFileSync(
      new URL('./fixtures/stuck-pages/traex-0.213.1-folder-trust.txt', import.meta.url), 'utf8',
    );
    expect(folderTrust).toContain('❯ 1. Yes, continue');
    expect(detectCodexChoiceModal(folderTrust)).toMatchObject({ kind: 'choice-list' });
    expect(traexSessionRenameSurface(folderTrust, COMMAND)).toBe('blocked');
  });

  it('keeps the rename dialog and a busy turn occupied even with a receipt', () => {
    const dialog = traexSessionRenameSurface(fixture('traex-0.216.0-rename-dialog.txt'), COMMAND);
    const busy = traexSessionRenameSurface(fixture('traex-0.216.0-renamed-while-busy.txt'), '/rename 修复登录页报错');
    expect(dialog).toBe('blocked');
    expect(busy).toBe('occupied');
    expect(decideSessionRenameSettlement({ surface: dialog, recorded: true, resubmitted: false, fromPrompt: false })).toBe('hold');
    expect(decideSessionRenameSettlement({ surface: busy, recorded: true, resubmitted: false, fromPrompt: false })).toBe('hold');
  });

  it('keeps an unrecognised empty footer eligible for the receipt fallback', () => {
    const unknown = fixture('traex-0.216.0-rename-resubmitted.txt').replace(
      /  fake-model ·[^\n]+\n  ☢ Full Access[^\n]+/,
      '  fake-model · a status cell from a newer release',
    );
    const surface = traexSessionRenameSurface(unknown, COMMAND);
    expect(surface).toBe('unknown');
    expect(decideSessionRenameSettlement({ surface, recorded: true, resubmitted: false, fromPrompt: false })).toBe('release');
  });

  it('recognises a command after native punctuation rewrites, but not a literal-@ edit', () => {
    const requested = createTraexAdapter().buildSessionRenameCommand!('A、B、C @Bot');
    expect(requested).toBe('/rename A、B、C ＠Bot');
    for (const visible of ['/rename A/B、C ＠Bot', '/rename A/B/C ＠Bot']) {
      const screen = fixture('traex-0.216.0-rename-left-in-composer.txt')
        .replace(`❯ ${COMMAND}`, `❯ ${visible}`);
      expect(traexSessionRenameSurface(screen, requested)).toBe('unsubmitted');
    }
    for (const edited of ['/rename A/B、C @Bot', '/rename A/C、C ＠Bot']) {
      const screen = fixture('traex-0.216.0-rename-left-in-composer.txt')
        .replace(`❯ ${COMMAND}`, `❯ ${edited}`);
      expect(traexSessionRenameSurface(screen, requested)).toBe('blocked');
    }
  });

  it('preserves the readable title at the sender instead of pre-rewriting punctuation', () => {
    expect(createTraexAdapter().buildSessionRenameCommand!('A、B、C @Bot'))
      .toBe('/rename A、B、C ＠Bot');
  });

  it('judges the exact command the adapter types', () => {
    const adapter = createTraexAdapter();
    const command = adapter.buildSessionRenameCommand!(TITLE);
    const left = fixture('traex-0.216.0-rename-left-in-composer.txt');
    expect(adapter.sessionRenameSurface!({ viewport: left }, command)).toBe('unsubmitted');
    expect(adapter.sessionRenameSurface!({ viewport: fixture('traex-0.216.0-rename-resubmitted.txt') }, command)).toBe('settled');
  });
});

describe('Codex native rename surface (0.167.0)', () => {
  const left = fixture('codex-0.167.0-rename-left-in-composer.txt');
  const done = fixture('codex-0.167.0-rename-resubmitted.txt');

  it('judges the composer with the reported cursor', () => {
    expect(codexSessionRenameSurface({ viewport: left, cursor: cursorOf('codex-0.167.0-rename-left-in-composer.cursor') }, COMMAND)).toBe('unsubmitted');
    expect(codexSessionRenameSurface({ viewport: done, cursor: cursorOf('codex-0.167.0-rename-resubmitted.cursor') }, COMMAND)).toBe('settled');
  });

  it('falls back to the live prompt row without a cursor', () => {
    expect(codexSessionRenameSurface({ viewport: left }, COMMAND)).toBe('unsubmitted');
    expect(codexSessionRenameSurface({ viewport: done }, COMMAND)).toBe('settled');
    expect(codexSessionRenameSurface({ viewport: left }, '/rename another title')).toBe('blocked');
  });

  it('keeps busy and native rename-dialog surfaces distinct', () => {
    const busy = done.replace('› Ask Codex to do anything', '  Working… (2s • esc to interrupt)\n\n› Ask Codex to do anything');
    const dialog = ['>_ OpenAI Codex', '', '  Rename thread', '', '› title', '', 'enter submit  |  esc back'].join('\n');
    expect(codexSessionRenameSurface({ viewport: busy }, COMMAND)).toBe('occupied');
    expect(codexSessionRenameSurface({ viewport: dialog }, COMMAND)).toBe('blocked');
  });

  it('accepts a native 0.146.1 hint for the first input box', () => {
    const state = {
      viewport: 'Previous conversation\n› Implement {feature}\n\n  gpt-5.6-sol default · ~/data',
      cursor: { x: 2, y: 1 },
    };
    expect(createCodexAdapter().inputBoxReady!(state)).toBe(true);
  });

  it('settles a recorded rename on a native 0.146.1 hint', () => {
    const state = {
      viewport: 'Previous conversation\n› Implement {feature}\n\n  gpt-5.6-sol default · ~/data',
      cursor: { x: 2, y: 1 },
    };
    expect(codexNativeComposerState(state)).toBe('unknown');
    expect(codexNativeComposerState(state, { allowCodex0146Hints: true })).toBe('empty');
    expect(codexSessionRenameSurface(state, COMMAND)).toBe('settled');
  });

  it('lets exact commands and drafts outrank busy chrome', () => {
    const exact = done.replace('› Ask Codex to do anything', '  Working… (2s • esc to interrupt)\n\n› /rename [BotMux·Lark] 修复登录页报错');
    expect(codexSessionRenameSurface({ viewport: exact }, COMMAND)).toBe('unsubmitted');
    const other = done.replace('› Ask Codex to do anything', '  Working… (2s • esc to interrupt)\n\n› a human draft');
    expect(codexSessionRenameSurface({ viewport: other }, COMMAND)).toBe('blocked');
  });

  it('keeps a pasted TRAE draft blocked even on the provisional resume footer', () => {
    const pasted = readFileSync(new URL('./fixtures/traex-cold-resume/0.216.0-resume-provisional-pasted.txt', import.meta.url), 'utf8');
    expect(traexSessionRenameSurface(pasted, COMMAND)).toBe('blocked');
  });

  it('lets Codex hints and unfamiliar chrome degrade to unknown instead of permanent blocked', () => {
    for (const viewport of [
      '› Implement {feature}\nQueued for capacity\nmodel · /tmp',
      '› Implement\n {feature}\nmodel · /tmp',
      '›\nunknown\nother · weird',
    ]) {
      expect(codexSessionRenameSurface({ viewport, cursor: { x: 2, y: 0 } }, COMMAND), JSON.stringify(viewport)).toBe('unknown');
    }
  });

  it('classifies a footerless non-empty draft as blocked rather than occupied', () => {
    expect(codexSessionRenameSurface({ viewport: '› a human draft', cursor: { x: 13, y: 0 } }, COMMAND)).toBe('blocked');
  });

  it('accepts a bare native prompt with a valid footer and keeps an unfamiliar footer unknown', () => {
    expect(codexSessionRenameSurface({ viewport: '›\nmodel · /tmp', cursor: { x: 2, y: 0 } }, COMMAND)).toBe('settled');
    expect(codexSessionRenameSurface({ viewport: '›\nunknown footer', cursor: { x: 2, y: 0 } }, COMMAND)).toBe('unknown');
    expect(codexNativeFooterRows(['enter to submit / esc to cancel'])).toBeUndefined();
    for (const valid of ['  100% context left', '01a20bdb-47c4-7702-8188-21c3628071d2', '⚠️ 3']) {
      expect(codexNativeFooterRows([valid])).toBe(valid.trim());
    }
  });

  it('rejects a manually typed 0.146.1 hint when the cursor is past Home', () => {
    const state = {
      viewport: 'Previous conversation\n› Implement {feature}\n\n  gpt-5.6-sol default · ~/data',
      cursor: { x: 20, y: 1 },
    };
    expect(createCodexAdapter().inputBoxReady!(state)).toBe(false);
    expect(codexSessionRenameSurface(state, COMMAND)).not.toBe('settled');
  });

  it('detects a choice modal in a tall viewport with hint-only backdrop rows', () => {
    const modal = readFileSync(new URL('./fixtures/codex-choice-modal/tmux-pane-tool-approval-160x30.txt', import.meta.url), 'utf8');
    const tall = `${'context\n'.repeat(40)}${modal}\n? for shortcuts`;
    expect(detectCodexChoiceModal(tall)).toBeDefined();
  });

  it('recognises the same rewritten command in the Codex composer without equating edits', () => {
    const requested = '/rename A、B、C @Bot';
    const rewritten = left.replace(`› ${COMMAND}`, '› /rename A/B、C @Bot');
    expect(codexSessionRenameSurface({ viewport: rewritten }, requested)).toBe('unsubmitted');
    for (const visible of ['/rename A/C、C @Bot', '/rename A/B、C ＠Bot']) {
      const edited = left.replace(`› ${COMMAND}`, `› ${visible}`);
      expect(codexSessionRenameSurface({ viewport: edited }, requested)).toBe('blocked');
    }
  });

  it('is the judge the Codex adapter declares', () => {
    const adapter = createCodexAdapter();
    expect(adapter.sessionRenameSurface!({ viewport: left }, adapter.buildSessionRenameCommand!(TITLE))).toBe('unsubmitted');
  });

  it('accepts Codex 0.174+ bordered composer footers and keeps malformed borders fail-closed', () => {
    const rule = '─'.repeat(80);
    const twoRow = [
      '  >_ OpenAI Codex (v0.174.0)',
      '     ~/orca/workspaces',
      '  permissions: YOLO mode',
      '',
      rule,
      '› Ask Codex to do anything',
      rule,
      '  GPT-6.2-Sol xhigh · Context 100% left · weekly 97% left',
      '  ← for agents · ? for shortcuts                                    ⚠ 3 warnings · f2 to view',
    ].join('\n');
    const oneRow = [
      rule,
      '› Ask Codex to do anything',
      rule,
      '  GPT-6.2-Sol xhigh · Context 100% left · weekly 97% left',
    ].join('\n');
    const adapter = createCodexAdapter();
    expect(adapter.inputBoxReady!({ viewport: twoRow, cursor: { x: 2, y: 5 } })).toBe(true);
    expect(adapter.inputBoxReady!({ viewport: oneRow, cursor: { x: 2, y: 1 } })).toBe(true);
    expect(codexSessionRenameSurface({ viewport: twoRow, cursor: { x: 2, y: 5 } }, COMMAND)).toBe('settled');

    const unsubmittedBordered = twoRow.replace('› Ask Codex to do anything', `› ${COMMAND}`);
    expect(codexSessionRenameSurface({ viewport: unsubmittedBordered, cursor: { x: 2 + COMMAND.length, y: 5 } }, COMMAND)).toBe('unsubmitted');

    const wrappedUnsubmitted = [
      rule,
      '› /rename [BotMux·Lark]',
      '  修复登录页报错',
      rule,
      '  GPT-6.2-Sol xhigh · Context 100% left · weekly 97% left',
    ].join('\n');
    expect(codexSessionRenameSurface({ viewport: wrappedUnsubmitted, cursor: { x: 10, y: 2 } }, COMMAND)).toBe('unsubmitted');

    const borderOnly = [rule, '› Ask Codex to do anything', rule].join('\n');
    const doubleBorder = [rule, '› Ask Codex to do anything', rule, rule, '  GPT-6.2-Sol · ~/data'].join('\n');
    const trailingBorder = [rule, '› Ask Codex to do anything', '  GPT-6.2-Sol · ~/data', rule].join('\n');
    for (const bad of [borderOnly, doubleBorder, trailingBorder]) {
      expect(adapter.inputBoxReady!({ viewport: bad, cursor: { x: 2, y: 1 } })).toBe(false);
    }
  });
});

describe('watchNativeSessionIndex', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const index = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-index-'));
    dirs.push(dir);
    return join(dir, 'session_index.jsonl');
  };
  const record = (name: string, id = NATIVE_ID) => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-11-23T08:50:37Z' })}\n`;

  it('accepts a new non-empty title for the exact live thread without requiring literal text', () => {
    const path = index();
    writeFileSync(path, record(TITLE));
    const recorded = watchNativeSessionIndex(path, 'A、B、C @Bot', () => NATIVE_ID);
    expect(recorded()).toBe(false);
    appendFileSync(path, record('A/B、C ＠Bot', 'another-thread'));
    expect(recorded()).toBe(false);
    appendFileSync(path, record('A/B、C ＠Bot'));
    expect(recorded()).toBe(true);
  });

  it('also accepts later native rewrites or truncation after the live baseline', () => {
    const path = index();
    const recorded = watchNativeSessionIndex(path, 'A、B、C with a longer suffix', () => NATIVE_ID);
    appendFileSync(path, record('A/B/C'));
    expect(recorded()).toBe(true);
  });

  it('does not accept malformed, empty-title, or cross-thread live records', () => {
    const path = index();
    const recorded = watchNativeSessionIndex(path, TITLE, () => NATIVE_ID);
    appendFileSync(path, '{"thread_name": "partial');
    appendFileSync(path, `\n${record('   ')}`);
    appendFileSync(path, record(TITLE, 'another-thread'));
    expect(recorded()).toBe(false);
  });

  it('rejects another thread\'s same-title receipt', () => {
    const path = index();
    const recorded = watchNativeSessionIndex(path, TITLE, () => NATIVE_ID);
    appendFileSync(path, record(TITLE, 'another-thread'));
    expect(recorded()).toBe(false);
    appendFileSync(path, record(TITLE));
    expect(recorded()).toBe(true);
  });

  it('fails closed when the current native thread id is not known', () => {
    const path = index();
    const recorded = watchNativeSessionIndex(path, TITLE, () => undefined);
    appendFileSync(path, record(TITLE));
    expect(recorded()).toBe(false);
  });

  it('accepts a receipt written before native identity became proven on reattach', () => {
    const path = index();
    let nativeId: string | undefined;
    const recorded = watchNativeSessionIndex(path, TITLE, () => nativeId);
    appendFileSync(path, record(TITLE));
    expect(recorded()).toBe(false);
    nativeId = NATIVE_ID;
    expect(recorded()).toBe(true);
  });

  it('matches UUID thread ids case-insensitively', () => {
    const path = index();
    const lower = '01a20bdb-47c4-7702-8188-21c3628071d2';
    const recorded = watchNativeSessionIndex(path, TITLE, () => lower.toUpperCase());
    appendFileSync(path, record(TITLE, lower));
    expect(recorded()).toBe(true);
  });

  it('keeps a reattach receipt across index rotation only for the confirmed thread and watcher', () => {
    const path = index();
    let id = NATIVE_ID;
    const recorded = watchNativeSessionIndex(path, TITLE, () => id, 0);
    writeFileSync(path, record(TITLE));
    expect(recorded()).toBe(true);
    writeFileSync(path, '');
    id = NATIVE_ID.toUpperCase();
    expect(recorded()).toBe(true);
    expect(watchNativeSessionIndex(path, TITLE, () => id, 0)()).toBe(false);
    id = 'another-thread';
    expect(recorded()).toBe(false);
  });

  it('normalizes known input rewrites in a full-history recovery scan', () => {
    const path = index();
    writeFileSync(path, record('A/C、C ＠Bot'));
    const recorded = watchNativeSessionIndex(path, 'A、B、C @Bot', () => NATIVE_ID, 0);
    expect(recorded()).toBe(false);
    appendFileSync(path, record('  A/B、C   ＠Bot  '));
    expect(recorded()).toBe(true);
  });

  it('accepts rewrites of either the first or every ideographic comma in history', () => {
    for (const actual of ['A/B、C', 'A/B/C']) {
      const path = index();
      writeFileSync(path, record(actual));
      expect(watchNativeSessionIndex(path, 'A、B、C', () => NATIVE_ID, 0)()).toBe(true);
    }
  });

  it('never treats an older prefix or truncated title as historical proof', () => {
    const path = index();
    writeFileSync(path, record('A/B'));
    expect(watchNativeSessionIndex(path, 'A、B、C', () => NATIVE_ID, 0)()).toBe(false);
    appendFileSync(path, record('A/B/C'));
    expect(watchNativeSessionIndex(path, 'A、B、C', () => NATIVE_ID, 0)()).toBe(true);
  });

  it('treats an index created after arming as new live records even when the CLI rewrites their title', () => {
    const path = index();
    const recorded = watchNativeSessionIndex(path, 'A、B、C', () => NATIVE_ID);
    expect(recorded()).toBe(false);
    writeFileSync(path, record('A/B、C'));
    expect(recorded()).toBe(true);
  });
});
