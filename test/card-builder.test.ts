/**
 * Unit tests for card-builder: buildSessionCard, buildStreamingCard,
 * buildRepoSelectCard, getCliDisplayName.
 *
 * These are pure functions — no mocking required.
 *
 * Run:  pnpm vitest run test/card-builder.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildSessionCard,
  buildStreamingCard,
  buildRepoSelectCard,
  REPO_SELECT_CARD_MAX_BYTES,
  buildSessionClosedCard,
  buildRelayPickerCard,
  buildAdoptSelectCard,
  adoptLiveKey,
  buildAdoptBlockedCard,
  buildPrivateSnapshotCard,
  buildConfigCard,
  buildConfigQuotaCard,
  buildForkPanelCard,
  buildTuiPromptFailedCard,
  buildSlashListCard,
  getCliDisplayName,
  frozenIdleLabel,
  buildAdoptEntries,
} from '../src/im/lark/card-builder.js';
import type { RelayPickerEntry } from '../src/im/lark/card-builder.js';
import { excludeOwnedHerdrAdoptTargets, type AdoptableSession } from '../src/core/session-discovery.js';
import type { ZellijAdoptableSession } from '../src/core/zellij-adopt-discovery.js';
import type { OrcaAdoptableSession } from '../src/core/orca-adopt-discovery.js';
import type { ProjectInfo } from '../src/services/project-scanner.js';
import { LOCAL_CLI_IDS } from '../src/services/local-cli-opener.js';
import { globalConfigPath, mergeDashboardConfig } from '../src/global-config.js';
import { resolveCliRuntime } from '../src/adapters/cli/runtime.js';
import { configuredRuntimeDisplayName } from '../src/core/cli-runtime-display.js';
import { LIVE_TITLE_MAX } from '../src/utils/live-title.js';

// The terminal button's URL wrapping now depends on the global dashboard
// setting `openTerminalInFeishu` (read via readGlobalConfig at build time):
// default → direct URL, opt-in → Feishu sidebar wrapper. Isolate HOME to an
// empty temp dir so these tests see the DEFAULT (no config.json → direct),
// independent of whatever the test runner's real ~/.botmux/config.json holds.
let cardTestHome: string;
let platformSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  cardTestHome = mkdtempSync(join(tmpdir(), 'botmux-card-builder-'));
  vi.stubEnv('HOME', cardTestHome);
  platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  mkdirSync(dirname(globalConfigPath()), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cardTestHome, { recursive: true, force: true });
});

// ─── Helpers ──────────────────────────────────────────────────────────────

function parse(json: string): any {
  return JSON.parse(json);
}

function findActions(card: any): any[] {
  const actionEl = card.elements.find((e: any) => e.tag === 'action');
  return actionEl?.actions ?? [];
}

function buttonTexts(actions: any[]): string[] {
  return actions
    .filter((a: any) => a.tag === 'button')
    .map((a: any) => a.text.content);
}

describe('Kimi-compatible CodeM runtime cards', () => {
  it('uses the configured distribution name for waiting, streaming and closed cards', () => {
    const runtime = resolveCliRuntime({
      cliId: 'kimi',
      cliRuntime: { id: 'codem', displayName: 'CodeM', executable: 'codem-wrapper', update: { provider: 'none' } },
    });
    const name = configuredRuntimeDisplayName(runtime);
    const session = parse(buildSessionCard('session', 'root', 'https://terminal.example', 'Review', 'kimi', false, false, 'en', false, name));
    const streaming = parse(buildStreamingCard(
      'session', 'root', 'https://terminal.example', 'Review', '', 'idle', 'kimi',
      'hidden', undefined, undefined, false, false, 'en', undefined, undefined, false, undefined, name,
    ));
    for (const card of [session, streaming]) {
      expect(card.header.title.content).toContain('CodeM');
      expect(card.header.title.content).not.toContain('Kimi');
    }
    const closed = buildSessionClosedCard('session', 'root', 'Review', 'kimi', '/work', null, 'en', name);
    expect(closed).toContain('CodeM');
    expect(closed).not.toContain('Kimi');
    const plain = parse(buildSessionCard('plain', 'root', '', 'Review', 'kimi', false, false, 'en'));
    expect(plain.header.title.content).toContain('Kimi');
  });
});

describe('buildTuiPromptFailedCard', () => {
  it('renders an explicit red terminal state for unconfirmed TUI delivery', () => {
    const card = parse(buildTuiPromptFailedCard('Input was not delivered', 'en'));

    expect(card.header).toMatchObject({
      template: 'red',
      title: { content: 'Failed' },
    });
    expect(card.elements[0].text.content).toBe('Input was not delivered');
  });
});

function allActions(card: any): any[] {
  return card.elements
    .filter((e: any) => e.tag === 'action')
    .flatMap((e: any) => e.actions ?? []);
}

/** Recursively flatten every card node, including column_set grids, action
 *  containers and collapsible panels (the streaming card nests controls in
 *  all three after the keys-panel redesign). */
function walkNodes(nodes: any[]): any[] {
  const out: any[] = [];
  for (const n of nodes ?? []) {
    if (!n || typeof n !== 'object') continue;
    out.push(n);
    if (Array.isArray(n.actions)) out.push(...walkNodes(n.actions));
    if (Array.isArray(n.columns)) out.push(...walkNodes(n.columns.flatMap((c: any) => c.elements ?? [])));
    if (Array.isArray(n.elements)) out.push(...walkNodes(n.elements));
    if (Array.isArray(n.options)) out.push(...n.options);
  }
  return out;
}

function allButtons(card: any): any[] {
  return walkNodes(card.elements).filter((n: any) => n.tag === 'button');
}

/** The streaming card's single collapsible panel holds the low-frequency
 *  controls behind a titled 「更多操作」 header. */
function morePanel(card: any): any {
  return walkNodes(card.elements).find((n: any) => n.tag === 'collapsible_panel');
}

function panelButtons(card: any): any[] {
  const panel = morePanel(card);
  return panel ? walkNodes(panel.elements).filter((n: any) => n.tag === 'button') : [];
}

function findPanelButton(card: any, action: string): any {
  return panelButtons(card).find((b: any) => b.value?.action === action);
}

describe('buildAdoptSelectCard (V2 picker)', () => {
  // Helper: flatten the V2 card body to the markdown text of each session card.
  const cardTexts = (card: any): string[] =>
    (card.body?.elements ?? [])
      .filter((e: any) => e.tag === 'interactive_container')
      .map((e: any) => (e.elements ?? []).map((x: any) => x.content ?? '').join('\n'));

  it('uses Card JSON 2.0 fill width instead of the legacy wide-screen field', () => {
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en'));
    expect(card.schema).toBe('2.0');
    expect(card.config).toEqual({ update_multi: true, width_mode: 'fill' });
  });

  it('pins every picker callback to the exact source session when supplied', () => {
    const session = {
      source: 'herdr' as const,
      herdrSessionName: 'collie', herdrPaneId: 'w3:p1', cliId: 'pi' as const,
      cwd: '/Users/test/botmux', paneCols: 200, paneRows: 50,
    };
    const card = parse(buildAdoptSelectCard(
      [session], 'om_root', 'en', [], { selectedKey: adoptLiveKey(session) },
      'ou_me', 20, 'claude-code', undefined, 'sess-lane',
    ));
    const values = walkNodes(card.body.elements)
      .flatMap(node => (node.behaviors ?? []).map((behavior: any) => behavior.value));
    expect(values.length).toBeGreaterThan(0);
    expect(values.every(value => value.source_session_id === 'sess-lane')).toBe(true);
  });

  it('renders a live session as a card showing CLI / source / path / target, not a dropdown option', () => {
    const card = parse(buildAdoptSelectCard([{
      source: 'herdr',
      herdrSessionName: 'collie',
      herdrPaneId: 'w3:p1',
      cliId: 'pi',
      cwd: '/Users/test/botmux',
      paneCols: 200,
      paneRows: 50,
    }], 'om_root', 'en'));
    // No legacy dropdown any more.
    const hasSelectStatic = JSON.stringify(card).includes('select_static');
    expect(hasSelectStatic).toBe(false);
    const texts = cardTexts(card);
    expect(texts.length).toBe(1);
    expect(texts[0]).toContain('Pi');          // CLI name
    expect(texts[0]).toContain('Source: 🟢 Running');
    expect(texts[0]).toContain('collie:w3:p1'); // live target label
    expect(texts[0]).not.toContain('Session ID:');
  });

  it('uses an Orca session title as the heading while keeping its handle internal', () => {
    const card = parse(buildAdoptSelectCard([{
      source: 'orca',
      orcaInstance: 'server',
      orcaTerminalHandle: 'term_ea5b26db-18f8-4f88-a7f9-4af1fbe9c02f',
      orcaPtyId: 'serve-1',
      orcaIncarnationId: 'inc_1',
      orcaExecutionHostId: 'local',
      orcaWorktreeId: 'repo::/work',
      orcaAgentIdentity: 'claude',
      orcaTerminalTitle: '修复登录问题',
      cliId: 'claude-code',
      cwd: '/Users/test/botmux-adopt-orca',
      paneCols: 100,
      paneRows: 40,
      paneSizeVerified: true,
    }], 'om_root', 'zh'));
    const [text] = cardTexts(card);
    expect(text).toContain('**修复登录问题**');
    expect(text).toContain('来源: 🟢 运行中 · Orca（实验性）');
    expect(text).not.toContain('位置:');
    expect(text).not.toContain('term_ea5b26db');
    const container = card.body.elements.find((e: any) => e.tag === 'interactive_container');
    expect(container.behaviors[0].value.entry_key)
      .toBe('live:orca:term_ea5b26db-18f8-4f88-a7f9-4af1fbe9c02f');
  });

  it('keeps underscores literal inside path and target code spans', () => {
    const cwd = '/data00/home/test/governance_group_perception_faas-feat-aime-proxy';
    const card = parse(buildAdoptSelectCard([{
      source: 'tmux', tmuxTarget: 'a_b:0.0', cliPid: 42, cliId: 'traex', cwd,
      paneCols: 100, paneRows: 40,
    }], 'om_root', 'zh'));
    const [text] = cardTexts(card);
    expect(text).toContain(`路径: \`${cwd}\``);
    expect(text).toContain('位置: `a_b:0.0`');
    expect(text.split('\n').find(line => line.startsWith('路径:'))).not.toContain('\\_');
    expect(text.split('\n').find(line => line.startsWith('位置:'))).not.toContain('\\_');
  });

  it('does not expose an Orca handle when the terminal has no readable title', () => {
    const card = parse(buildAdoptSelectCard([{
      source: 'orca',
      orcaInstance: 'relay',
      orcaTerminalHandle: 'term_internal_uuid',
      orcaPtyId: 'ssh:h@@pty:1',
      orcaIncarnationId: 'inc_1',
      orcaWorktreeId: 'repo::/work',
      orcaAgentIdentity: 'claude',
      cliId: 'claude-code',
      cwd: '/Users/test/botmux-adopt-orca',
      paneCols: 100,
      paneRows: 40,
      paneSizeVerified: true,
    }], 'om_root', 'zh'));
    const [text] = cardTexts(card);
    expect(text).not.toContain('位置:');
    expect(text).not.toContain('term_internal_uuid');
  });

  it('renders a native title for a live TraeX session instead of the project directory', () => {
    const card = parse(buildAdoptSelectCard([{
      source: 'tmux',
      tmuxTarget: 'traex:0.0',
      cliPid: 42,
      cliId: 'traex',
      sessionId: 'traex-session-id',
      title: 'Investigate rollout title metadata',
      cwd: '/Users/test/project-dir',
      paneCols: 120,
      paneRows: 40,
    }], 'om_root', 'en'));

    const texts = cardTexts(card);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('Investigate rollout title metadata');
    expect(texts[0]).not.toMatch(/^\*\*project-dir\*\*/);
  });

  it('renders a resume (history) session card with a hidden session id and a resume: key', () => {
    const card = parse(buildAdoptSelectCard(
      [],
      'om_root',
      'en',
      [{ cliSessionId: 'codex-rollout-abc123', cwd: '/Users/test/proj', title: 'fix the thing', lastActivityAt: 1_700_000_000_000 }],
    ));
    const texts = cardTexts(card);
    expect(texts.length).toBe(1);
    expect(texts[0]).toContain('Source: 🕘 History');
    expect(texts[0]).not.toContain('codex-rollout-abc123');
    // The selectable container carries a resume: entry_key.
    const container = card.body.elements.find((e: any) => e.tag === 'interactive_container');
    expect(container.behaviors[0].value.entry_key).toBe('resume:codex-rollout-abc123');
  });

  it('distinguishes otherwise identical history candidates without showing their session ids', () => {
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en', [
      { cliSessionId: 'hidden-one', cwd: '/work/proj', title: 'same task', lastActivityAt: 1 },
      { cliSessionId: 'hidden-two', cwd: '/work/proj', title: 'same task', lastActivityAt: 1 },
    ]));
    const texts = cardTexts(card);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('Candidate: #1');
    expect(texts[1]).toContain('Candidate: #2');
    expect(JSON.stringify(texts)).not.toContain('hidden-one');
    expect(JSON.stringify(texts)).not.toContain('hidden-two');
  });

  it('uses a configured runtime name for both live and resume rows', () => {
    const live = {
      source: 'tmux' as const,
      tmuxTarget: 'dev:0.0',
      cliPid: 42,
      cliId: 'codex' as const,
      cwd: '/work/live',
      paneCols: 80,
      paneRows: 24,
    };
    const resume = [{ cliSessionId: 'resume-1', cwd: '/work/resume', title: 'old task', lastActivityAt: 1 }];
    const card = parse(buildAdoptSelectCard(
      [live], 'om_root', 'en', resume, undefined, undefined, undefined,
      'codex', 'Vendor Codex',
    ));

    const texts = cardTexts(card);
    expect(texts).toHaveLength(2);
    expect(texts.every(text => text.includes('Vendor Codex'))).toBe(true);
    expect(texts.every(text => !text.includes('CLI: Codex\n'))).toBe(true);
  });

  it('shows the confirm button only after an entry is selected', () => {
    const entry = { cliSessionId: 'sess-xyz', cwd: '/w', title: 't', lastActivityAt: 1 };
    const unselected = parse(buildAdoptSelectCard([], 'om_root', 'en', [entry]));
    const hasConfirmBefore = JSON.stringify(unselected).includes('adopt_confirm');
    expect(hasConfirmBefore).toBe(false);
    const selected = parse(buildAdoptSelectCard([], 'om_root', 'en', [entry], { selectedKey: 'resume:sess-xyz' }));
    const hasConfirmAfter = JSON.stringify(selected).includes('adopt_confirm');
    expect(hasConfirmAfter).toBe(true);
  });

  it('filters entries by the search query (matches title / cwd / session id)', () => {
    const resumable = [
      { cliSessionId: 'aaa', cwd: '/home/alpha', title: 'fix login', lastActivityAt: 3 },
      { cliSessionId: 'bbb', cwd: '/home/beta', title: 'add cache', lastActivityAt: 2 },
    ];
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, { searchQuery: 'beta' }));
    const containers = card.body.elements.filter((e: any) => e.tag === 'interactive_container');
    expect(containers.length).toBe(1);
    expect(containers[0].behaviors[0].value.entry_key).toBe('resume:bbb');
  });

  it('paginates at 5 per page and renders a paginator when there are more', () => {
    const resumable = Array.from({ length: 7 }, (_, i) => ({
      cliSessionId: `s${i}`, cwd: `/w${i}`, title: `t${i}`, lastActivityAt: i,
    }));
    const page0 = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, { page: 0 }));
    const containers0 = page0.body.elements.filter((e: any) => e.tag === 'interactive_container');
    expect(containers0.length).toBe(5);
    // A paginator (column_set with adopt_page callbacks) is present.
    const hasPager = JSON.stringify(page0).includes('adopt_page');
    expect(hasPager).toBe(true);
    // Page 1 shows the remaining 2.
    const page1 = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, { page: 1 }));
    const containers1 = page1.body.elements.filter((e: any) => e.tag === 'interactive_container');
    expect(containers1.length).toBe(2);
  });

  it('shows a truncation hint when the resume list hit the cap', () => {
    const resumable = Array.from({ length: 20 }, (_, i) => ({
      cliSessionId: `s${i}`, cwd: `/w${i}`, title: `t${i}`, lastActivityAt: i,
    }));
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, undefined, undefined, 20));
    // The truncation copy mentions the cap number.
    const text = JSON.stringify(card);
    expect(text).toContain('20');
    expect(text.toLowerCase()).toContain('search'); // en copy points at search
  });

  it('escapes the echoed search query in the no-match message (defuses ![](url) image injection)', () => {
    // A malicious query rendered raw into a markdown element would fetch an
    // external image (tracking beacon / SSRF). The no-match copy must escape it.
    // Needs ≥1 entry that DOESN'T match, so we reach the empty_filtered branch
    // (an entirely empty list short-circuits to card.adopt.empty first).
    const resumable = [{ cliSessionId: 'aaa', cwd: '/home/proj', title: 'unrelated', lastActivityAt: 1 }];
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, { searchQuery: '![x](http://evil/beacon)' }));
    const md = (card.body.elements ?? [])
      .filter((e: any) => e.tag === 'markdown')
      .map((e: any) => e.content).join('\n');
    // The image/link brackets are backslash-escaped, so Lark parses them as
    // literal text rather than an <img> / <a> — the external fetch never fires.
    // Escaped form is "!\[x\](…)"; the unescaped "![x](" must NOT survive.
    expect(md).toContain('\\[x\\]');
    expect(md).not.toContain('![x](');
  });

  it('offers a clear-search button on no match that re-fires adopt_search', () => {
    const resumable = [{ cliSessionId: 'aaa', cwd: '/home/proj', title: 'unrelated', lastActivityAt: 1 }];
    const card = parse(buildAdoptSelectCard([], 'om_root', 'en', resumable, { searchQuery: 'ja' }));
    const buttons = (card.body.elements ?? []).filter((e: any) => e.tag === 'button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].behaviors[0].value.action).toBe('adopt_search');
    expect(buttons[0].behaviors[0].value.selected).toBe('');
  });

  const herdrLive = (extra: Partial<AdoptableSession> = {}): AdoptableSession => ({
    source: 'herdr',
    herdrSessionName: 'collie',
    herdrPaneId: 'w3:p1',
    cliId: 'claude-code',
    cwd: '/work/demo',
    paneCols: 200,
    paneRows: 50,
    ...extra,
  });

  it('heads a titled live herdr entry with its escaped title, keeping the path and location lines', () => {
    const titled = cardTexts(parse(buildAdoptSelectCard(
      [herdrLive({ title: 'fix *login* _page_ [demo]' })], 'om_root', 'en',
    )))[0]!.split('\n');
    const untitled = cardTexts(parse(buildAdoptSelectCard([herdrLive()], 'om_root', 'en')))[0]!.split('\n');
    expect(titled[0]).toBe('**fix \\*login\\* \\_page\\_ \\[demo\\]**');
    expect(titled).toContain('Path: `/work/demo`');
    expect(titled).toContain('Location: `collie:w3:p1`');
    // Everything below the heading is identical to the untitled entry.
    expect(titled.slice(1)).toEqual(untitled.slice(1));
  });

  it('falls back to the cwd basename for a live herdr entry without a title', () => {
    const texts = cardTexts(parse(buildAdoptSelectCard([herdrLive()], 'om_root', 'en')));
    expect(texts[0]!.split('\n')[0]).toBe('**demo**');
  });

  it('matches a titled live entry by a title fragment and still by its directory name', () => {
    const titled = herdrLive({ title: '修复登录页样式' });
    const other = herdrLive({ herdrPaneId: 'w3:p2', cwd: '/work/other' });
    const keysFor = (searchQuery: string) => parse(buildAdoptSelectCard([titled, other], 'om_root', 'en', [], { searchQuery }))
      .body.elements
      .filter((e: any) => e.tag === 'interactive_container')
      .map((e: any) => e.behaviors[0].value.entry_key);
    expect(keysFor('登录页')).toEqual([adoptLiveKey(titled)]);
    expect(keysFor('demo')).toEqual([adoptLiveKey(titled)]);
  });

  it('keeps tmux and zellij live entries titled by directory name', () => {
    const tmux: AdoptableSession = {
      source: 'tmux', tmuxTarget: 'dev:0.0', cliPid: 42, cliId: 'codex', cwd: '/work/alpha', paneCols: 80, paneRows: 24,
    };
    const zellij: ZellijAdoptableSession = {
      zellijSession: 'mywork', zellijPaneId: 'terminal_1', cliPid: 7, cliId: 'codex',
      cwd: '/work/beta', paneCols: 80, paneRows: 24,
    };
    const texts = cardTexts(parse(buildAdoptSelectCard([tmux, zellij], 'om_root', 'en')));
    expect(texts).toEqual([
      ['**alpha**', 'Source: 🟢 Running', 'CLI: Codex', 'Path: `/work/alpha`', 'Location: `dev:0.0`', 'Uptime: unknown'].join('\n'),
      ['**beta**', 'Source: 🟢 Running', 'CLI: Codex', 'Path: `/work/beta`', 'Location: `mywork/terminal_1`', 'Uptime: unknown'].join('\n'),
    ]);
  });

  it('titles a zellij TraeX entry by the native title its discovery resolved', () => {
    // zellij discovery only sets `title` for TraeX, through traexLiveTitle
    // (botmux-origin filtered, cleaned like herdr titles).
    const zellij: ZellijAdoptableSession = {
      zellijSession: 'mywork', zellijPaneId: 'terminal_2', cliPid: 8, cliId: 'traex',
      cwd: '/work/gamma', paneCols: 80, paneRows: 24, title: '回复确认收到',
    };
    const texts = cardTexts(parse(buildAdoptSelectCard([zellij], 'om_root', 'en')));
    expect(texts).toHaveLength(1);
    expect(texts[0]!.split('\n')[0]).toBe('**回复确认收到**');
    expect(texts[0]).toContain('Path: `/work/gamma`');
  });

  describe('live herdr entries named after their tab / workspace', () => {
    /** A herdr entry whose tab the picker's enrichment found (given name 整理笔记). */
    const tabbed = (extra: Partial<AdoptableSession> = {}): AdoptableSession => herdrLive({
      herdrSessionName: 'default',
      herdrPaneId: 'w1:p2',
      herdrTabId: 'w1:t1',
      herdrTabLabel: '整理笔记',
      herdrTabAutoNamed: false,
      ...extra,
    });
    const defaultTab = { herdrTabLabel: '1', herdrTabAutoNamed: true };
    const lines = (sessions: AdoptableSession[], locale: 'zh' | 'en' = 'en', resumable: any[] = []) =>
      cardTexts(parse(buildAdoptSelectCard(sessions, 'om_root', locale, resumable))).map(text => text.split('\n'));
    const titles = (sessions: AdoptableSession[], locale: 'zh' | 'en' = 'en') => lines(sessions, locale).map(l => l[0]);

    it('alone in its tab: pane label > given tab name > native title > default tab name', () => {
      const native = { herdrNativeTitle: '示例标题', title: '示例标题' };
      expect([
        tabbed({ herdrPaneLabel: '修复登录页样式', title: '修复登录页样式', herdrNativeTitle: '示例标题' }),
        tabbed(native),
        tabbed({ ...defaultTab, ...native }),
        // Claude without a usable terminal title: the first prompt stands in for it.
        tabbed({ ...defaultTab, herdrFirstPrompt: '帮我整理示例数据' }),
        tabbed(defaultTab),
      ].map(s => titles([s])[0])).toEqual([
        '**修复登录页样式**',
        '**整理笔记**',
        '**示例标题**',
        '**帮我整理示例数据**',
        '**1**',
      ]);
    });

    it('without complete tab info keeps the pre-change title (discovery title, else directory name)', () => {
      expect(titles([herdrLive({ herdrTabId: 'w1:t1', title: '示例标题', herdrNativeTitle: '示例标题' })])).toEqual(['**示例标题**']);
      expect(titles([herdrLive({ herdrTabId: 'w1:t1', herdrFirstPrompt: '帮我整理示例数据' })])).toEqual(['**demo**']);
      // A label without the default-name verdict is not complete tab info either.
      expect(titles([herdrLive({ herdrTabId: 'w1:t1', herdrTabLabel: '整理笔记' })])).toEqual(['**demo**']);
    });

    it('sharing a tab: <tab> · pane label / native title / untitled, in zh and en, default tab name included', () => {
      const shared = [
        tabbed({ herdrPaneId: 'w1:p1', herdrPaneLabel: '修复登录页样式', title: '修复登录页样式' }),
        tabbed({ herdrPaneId: 'w1:p2', herdrNativeTitle: '示例标题', title: '示例标题' }),
        tabbed({ herdrPaneId: 'w1:p3', herdrFirstPrompt: '帮我整理示例数据' }),
        tabbed({ herdrPaneId: 'w1:p4' }),
      ];
      expect(titles(shared, 'zh')).toEqual([
        '**整理笔记 · 修复登录页样式**',
        '**整理笔记 · 示例标题**',
        '**整理笔记 · 帮我整理示例数据**',
        '**整理笔记 · 新会话**',
      ]);
      expect(titles(shared, 'en')[3]).toBe('**整理笔记 · New session**');
      expect(titles(shared.map(s => ({ ...s, ...defaultTab })), 'en')).toEqual([
        '**1 · 修复登录页样式**',
        '**1 · 示例标题**',
        '**1 · 帮我整理示例数据**',
        '**1 · New session**',
      ]);
    });

    it('groups only by (herdr session, tab id): the same tab id in another session or a missing tab id stays alone', () => {
      const here = tabbed({ herdrPaneId: 'w1:p1' });
      const otherServer = tabbed({ herdrSessionName: 'side', herdrPaneId: 'w1:p1' });
      const noTabId = herdrLive({ herdrSessionName: 'default', herdrPaneId: 'w1:p3', cwd: '/work/other' });
      expect(titles([here, otherServer, noTabId])).toEqual(['**整理笔记**', '**整理笔记**', '**other**']);
    });

    it('counts only the entries the card shows: an excluded owned pane does not make its tab shared', () => {
      const mine = tabbed({ herdrPaneId: 'w1:p1', herdrAgentName: 'demo-agent' });
      const owned = tabbed({ herdrPaneId: 'w1:p2', herdrAgentName: 'botmux-owned' });
      expect(titles([mine, owned])).toEqual(['**整理笔记 · New session**', '**整理笔记 · New session**']);
      const shown = excludeOwnedHerdrAdoptTargets([mine, owned], [{ sessionName: 'default', agentName: 'botmux-owned' }]);
      expect(titles(shown)).toEqual(['**整理笔记**']);
    });

    it('cuts a long shared tab name to 30 code points so the part that tells entries apart survives', () => {
      const longTab = '长'.repeat(80);
      const [a, b] = buildAdoptEntries([
        tabbed({ herdrPaneId: 'w1:p1', herdrTabLabel: longTab, herdrPaneLabel: `😀修复${'页'.repeat(70)}` }),
        tabbed({ herdrPaneId: 'w1:p2', herdrTabLabel: longTab, herdrPaneLabel: `${'x'.repeat(45)}😀😀😀` }),
      ], [], undefined, undefined, 'zh').map(e => e.title);
      expect(a).not.toBe(b);
      for (const title of [a!, b!]) {
        const [prefix] = title.split(' · ');
        expect(Array.from(prefix!).length).toBeLessThanOrEqual(30);
        expect(prefix).toBe(`${'长'.repeat(29)}…`);
        expect(Array.from(title).length).toBeLessThanOrEqual(80);
        expect(title).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
      }
      expect(b).toBe(`${'长'.repeat(29)}… · ${'x'.repeat(45)}😀…`);
    });

    it('puts the workspace name ahead of the location (zh full-width, en half-width brackets), escaped', () => {
      const s = tabbed({ herdrWorkspaceLabel: '示例空间' });
      expect(lines([s], 'zh')[0]).toContain('位置: 示例空间（`default:w1:p2`）');
      expect(lines([s], 'en')[0]).toContain('Location: 示例空间 (`default:w1:p2`)');
      expect(lines([tabbed({ herdrWorkspaceLabel: 'demo*space_[x]' })])[0])
        .toContain('Location: demo\\*space\\_\\[x\\] (`default:w1:p2`)');
    });

    it('keeps the location line unchanged without a workspace name', () => {
      expect(lines([tabbed()])[0]).toContain('Location: `default:w1:p2`');
      expect(lines([tabbed()])[0].slice(1)).toEqual(lines([herdrLive({ herdrSessionName: 'default', herdrPaneId: 'w1:p2' })])[0].slice(1));
    });

    it('finds entries by workspace name and by a tab name the title does not show', () => {
      const named = tabbed({
        herdrPaneId: 'w1:p1', herdrWorkspaceLabel: '示例空间', herdrPaneLabel: '修复登录页样式', title: '修复登录页样式',
      });
      const other = herdrLive({ herdrSessionName: 'default', herdrPaneId: 'w2:p1', cwd: '/work/other' });
      const keysFor = (searchQuery: string) => parse(buildAdoptSelectCard([named, other], 'om_root', 'en', [], { searchQuery }))
        .body.elements
        .filter((e: any) => e.tag === 'interactive_container')
        .map((e: any) => e.behaviors[0].value.entry_key);
      expect(titles([named])).toEqual(['**修复登录页样式**']);
      expect(keysFor('示例空间')).toEqual([adoptLiveKey(named)]);
      expect(keysFor('整理笔记')).toEqual([adoptLiveKey(named)]);
    });

    it('leaves tmux, zellij and history entries byte-identical beside a named herdr entry', () => {
      const tmux: AdoptableSession = {
        source: 'tmux', tmuxTarget: 'dev:0.0', cliPid: 42, cliId: 'codex', cwd: '/work/alpha', paneCols: 80, paneRows: 24,
      };
      const zellij: ZellijAdoptableSession = {
        zellijSession: 'mywork', zellijPaneId: 'terminal_1', cliPid: 7, cliId: 'codex',
        cwd: '/work/beta', paneCols: 80, paneRows: 24,
      };
      const history = [
        { cliSessionId: 'h1', cwd: '/work/gamma', title: '示例会话', lastActivityAt: 1 },
        { cliSessionId: 'h2', cwd: '/work/delta', title: 'old task', lastActivityAt: 2 },
      ];
      const named = tabbed({ herdrWorkspaceLabel: '示例空间', herdrPaneLabel: '修复登录页样式' });
      for (const locale of ['zh', 'en'] as const) {
        const without = lines([tmux, zellij as any], locale, history);
        const withHerdr = lines([named, tmux, zellij as any], locale, history);
        expect(withHerdr).toHaveLength(5);
        expect(withHerdr.slice(1)).toEqual(without);
      }
    });

    it('leaves an Orca entry as it renders alone and keeps it out of herdr tab groups', () => {
      const orca: OrcaAdoptableSession = {
        source: 'orca',
        orcaInstance: 'server',
        orcaTerminalHandle: 'term_demo',
        orcaWorktreeId: 'repo::/work',
        orcaAgentIdentity: 'claude',
        orcaTerminalTitle: '整理示例数据',
        cliId: 'claude-code',
        cwd: '/work/orca',
        paneCols: 100,
        paneRows: 40,
        paneSizeVerified: true,
      };
      const shared = [
        tabbed({ herdrPaneId: 'w1:p1', herdrWorkspaceLabel: '示例空间', herdrPaneLabel: '修复登录页样式' }),
        tabbed({ herdrPaneId: 'w1:p2', herdrWorkspaceLabel: '示例空间' }),
      ];
      // Alone in a tab it was given a name: the tab name, not `<tab> · …`.
      const solo = tabbed({ herdrPaneId: 'w1:p3', herdrTabId: 'w1:t2', herdrTabLabel: '示例分组' });
      const mixed = [shared[0]!, orca as any, shared[1]!, solo];
      const keysFor = (searchQuery: string) => parse(buildAdoptSelectCard(mixed, 'om_root', 'en', [], { searchQuery }))
        .body.elements
        .filter((e: any) => e.tag === 'interactive_container')
        .map((e: any) => e.behaviors[0].value.entry_key);

      for (const locale of ['zh', 'en'] as const) {
        const rendered = lines(mixed, locale);
        expect(rendered[1]).toEqual(lines([orca as any], locale)[0]);
        expect(rendered[1]![0]).toBe('**整理示例数据**');
        expect(rendered[1]!.some(l => l.startsWith(locale === 'zh' ? '位置:' : 'Location:'))).toBe(false);
      }
      const en = lines(mixed, 'en');
      expect([en[0]![0], en[2]![0], en[3]![0]]).toEqual([
        '**整理笔记 · 修复登录页样式**',
        '**整理笔记 · New session**',
        '**示例分组**',
      ]);
      expect(en[0]).toContain('Location: 示例空间 (`default:w1:p1`)');
      // Workspace / tab names find only the herdr entries; the Orca title finds only Orca.
      expect(keysFor('示例空间')).toEqual([adoptLiveKey(shared[0]!), adoptLiveKey(shared[1]!)]);
      expect(keysFor('整理笔记')).toEqual([adoptLiveKey(shared[0]!), adoptLiveKey(shared[1]!)]);
      expect(keysFor('整理示例数据')).toEqual([adoptLiveKey(orca as any)]);
    });

    it('codex (no native title source) alone in its tab: pane label > given tab name > directory name', () => {
      expect([
        tabbed({ cliId: 'codex', herdrPaneLabel: '修复登录页样式', title: '修复登录页样式' }),
        tabbed({ cliId: 'codex' }),
        tabbed({ cliId: 'codex', ...defaultTab }),
      ].map(s => titles([s])[0])).toEqual([
        '**修复登录页样式**',
        '**整理笔记**',
        '**demo**',
      ]);
    });

    it('codex (no native title source) sharing a tab: <tab> · pane label / directory name, in zh and en, default tab name included', () => {
      const shared = [
        tabbed({ cliId: 'codex', herdrPaneId: 'w1:p1', herdrPaneLabel: '修复登录页样式', title: '修复登录页样式' }),
        tabbed({ cliId: 'codex', herdrPaneId: 'w1:p2', cwd: '/work/alpha' }),
        tabbed({ cliId: 'codex', herdrPaneId: 'w1:p3', cwd: '/work/beta' }),
      ];
      const defaultNamed = shared.map(s => ({ ...s, ...defaultTab }));
      for (const locale of ['zh', 'en'] as const) {
        expect(titles(shared, locale)).toEqual([
          '**整理笔记 · 修复登录页样式**',
          '**整理笔记 · alpha**',
          '**整理笔记 · beta**',
        ]);
        expect(titles(defaultNamed, locale)).toEqual([
          '**1 · 修复登录页样式**',
          '**1 · alpha**',
          '**1 · beta**',
        ]);
        for (const title of [...titles(shared, locale), ...titles(defaultNamed, locale)]) {
          expect(title).not.toMatch(/新会话|New session/);
        }
      }
    });

    it('pi (no native title source) gets the directory name too, so it is not a codex special case', () => {
      const pi = (extra: Partial<AdoptableSession> = {}) => tabbed({ cliId: 'pi', ...defaultTab, ...extra });
      expect(titles([pi()])).toEqual(['**demo**']);
      expect(titles([pi({ herdrPaneId: 'w1:p1', cwd: '/work/alpha' }), pi({ herdrPaneId: 'w1:p2', cwd: '/work/beta' })]))
        .toEqual(['**1 · alpha**', '**1 · beta**']);
    });

    it('codex (no native title source) directory name is cleaned and capped like other live titles; one that cleans to nothing keeps the old fallback', () => {
      const codex = (extra: Partial<AdoptableSession>) => tabbed({ cliId: 'codex', ...defaultTab, ...extra });
      // 200 ASCII characters: capped to the same limit as every other live title.
      const longDir = `${'a'.repeat(120)}\n${'b'.repeat(79)}`;
      const [alone] = buildAdoptEntries([codex({ cwd: `/work/${longDir}` })], []).map(e => e.title);
      const [sharing] = buildAdoptEntries([
        codex({ herdrPaneId: 'w1:p1', cwd: `/work/${longDir}` }),
        codex({ herdrPaneId: 'w1:p2' }),
      ], []).map(e => e.title);
      expect(alone!.startsWith('a'.repeat(20))).toBe(true);
      expect(sharing!.startsWith(`1 · ${'a'.repeat(20)}`)).toBe(true);
      for (const title of [alone!, sharing!]) {
        expect(title).not.toMatch(/[\r\n]/);
        expect(Array.from(title).length).toBeLessThanOrEqual(LIVE_TITLE_MAX);
      }
      // A short directory name with a line break: cleaned to one line, not cut.
      const broken = '/work/alpha\nbeta';
      expect(titles([codex({ cwd: broken })])).toEqual(['**alpha beta**']);
      expect(titles([codex({ herdrPaneId: 'w1:p1', cwd: broken }), codex({ herdrPaneId: 'w1:p2' })]))
        .toEqual(['**1 · alpha beta**', '**1 · demo**']);
      // A directory name of only whitespace / control characters.
      const blank = '/work/ \u0007 ';
      expect(titles([codex({ cwd: blank })])).toEqual(['**1**']);
      expect(titles([codex({ herdrPaneId: 'w1:p1', cwd: blank }), codex({ herdrPaneId: 'w1:p2' })]))
        .toEqual(['**1 · New session**', '**1 · demo**']);
    });

    it('keeps traex (native title source) on the default tab name alone and untitled when sharing while it has no title', () => {
      const traex = (extra: Partial<AdoptableSession> = {}) => tabbed({ cliId: 'traex', ...defaultTab, ...extra });
      expect(titles([traex()])).toEqual(['**1**']);
      expect(titles([traex({ herdrPaneId: 'w1:p1', cwd: '/work/alpha' }), traex({ herdrPaneId: 'w1:p2', cwd: '/work/beta' })]))
        .toEqual(['**1 · New session**', '**1 · New session**']);
    });
  });
});

describe('adoptLiveKey (synthetic confirm key)', () => {
  // Regression guard for the confirm-path match. The card-handler confirm path
  // re-discovers live sessions and matches `adoptLiveKey(fresh) === entryKey`,
  // so the key MUST be stable across whatever legitimately shifts between the
  // render snapshot and the click.
  const zellijAt = (cliPid: number) => ({
    zellijSession: 'mywork', zellijPaneId: 'terminal_1', cliPid,
    cliId: 'codex' as const, sessionId: 'sess', cwd: '/w', paneCols: 80, paneRows: 24,
  });

  it('zellij key is pid-AGNOSTIC — same (session,paneId), different pid → SAME key', () => {
    // This is the crux of fix 57dcbebbb: a zellij pane's resolved CLI pid can
    // shift (wrapper⇄native collapse, re-fork) between render and confirm.
    // Baking pid into the key would make the confirm match fail and surface a
    // false "目标已退出". (session, paneId) alone uniquely identifies the pane.
    expect(adoptLiveKey(zellijAt(111))).toBe(adoptLiveKey(zellijAt(222)));
    expect(adoptLiveKey(zellijAt(111))).toBe('live:zellij:mywork/terminal_1');
    expect(adoptLiveKey(zellijAt(111))).not.toContain(':111');
  });

  it('tmux key stays pid-SENSITIVE (adoptTargetKey includes pid; confirm fast-path parses it)', () => {
    const tmuxAt = (cliPid: number) => ({
      source: 'tmux' as const, tmuxTarget: '0:1.0', cliPid,
      cliId: 'claude-code' as const, sessionId: 's', cwd: '/w', paneCols: 80, paneRows: 24,
    });
    expect(adoptLiveKey(tmuxAt(111))).toBe('live:tmux:0:1.0:111');
    expect(adoptLiveKey(tmuxAt(111))).not.toBe(adoptLiveKey(tmuxAt(222)));
  });
});

describe('buildAdoptBlockedCard', () => {
  it('carries a close-session button bound to the session and a repo-select explanation', () => {
    const card = parse(buildAdoptBlockedCard('om_root', 'sess-123', 'codex', 'en'));
    const actions = allActions(card);
    const closeBtn = actions.find((a: any) => a.value?.action === 'close');
    expect(closeBtn).toBeDefined();
    expect(closeBtn.type).toBe('danger');
    expect(closeBtn.value).toMatchObject({ action: 'close', root_id: 'om_root', session_id: 'sess-123', cli_id: 'codex' });
    // Body must explain the refusal (waiting on repo selection) so the tap is understood.
    const body = card.elements.map((e: any) => e.content ?? '').join(' ');
    expect(body.toLowerCase()).toContain('repository');
  });

  it('defaults cli_id to claude-code when unknown', () => {
    const card = parse(buildAdoptBlockedCard('om_root', 'sess-9', undefined, 'en'));
    const closeBtn = allActions(card).find((a: any) => a.value?.action === 'close');
    expect(closeBtn.value.cli_id).toBe('claude-code');
  });
});

function expectSidebarUrl(actual: string, targetUrl: string): void {
  const u = new URL(actual);
  expect(`${u.origin}${u.pathname}`).toBe('https://applink.feishu.cn/client/web_url/open');
  expect(u.searchParams.get('mode')).toBe('sidebar-semi');
  expect(u.searchParams.get('min_width')).toBe('350');
  expect(u.searchParams.get('width')).toBe('800');
  expect(u.searchParams.get('max_width')).toBe('1200');
  expect(u.searchParams.get('reload')).toBe('false');
  expect(u.searchParams.get('url')).toBe(targetUrl);
}

/** Default mode: the terminal button links straight to the terminal URL on
 *  every platform field (no Feishu sidebar wrapper). */
function expectDirectUrl(actual: string, targetUrl: string): void {
  expect(actual).toBe(targetUrl);
}

/** Opt into the Feishu sidebar wrapper for the current (isolated) HOME. */
function enableOpenTerminalInFeishu(): void {
  mergeDashboardConfig({ openTerminalInFeishu: true });
}

/** Explicitly opt in to native CLI opening for the isolated desktop host. */
function enableLocalCliOpen(): void {
  mergeDashboardConfig({ enableLocalCliOpen: true });
}

// ─── getCliDisplayName ────────────────────────────────────────────────────

describe('getCliDisplayName', () => {
  it('should return "Claude" for claude-code', () => {
    expect(getCliDisplayName('claude-code')).toBe('Claude');
  });

  it('should return "Aiden" for aiden', () => {
    expect(getCliDisplayName('aiden')).toBe('Aiden');
  });

  it('should return "CoCo" for coco', () => {
    expect(getCliDisplayName('coco')).toBe('CoCo');
  });

  it('should return "Codex" for codex', () => {
    expect(getCliDisplayName('codex')).toBe('Codex');
  });

  it('should return "OpenCode" for opencode', () => {
    expect(getCliDisplayName('opencode')).toBe('OpenCode');
  });

  it('should return "MTR" for mtr', () => {
    expect(getCliDisplayName('mtr')).toBe('MTR');
  });

  it('should return "Hermes" for hermes', () => {
    expect(getCliDisplayName('hermes')).toBe('Hermes');
  });

  it('should return "Mira" for mira', () => {
    expect(getCliDisplayName('mira')).toBe('Mira');
  });

  it('should return "Pi" for pi', () => {
    expect(getCliDisplayName('pi')).toBe('Pi');
  });

  it('should return "Kiro" for kiro-cli', () => {
    expect(getCliDisplayName('kiro-cli')).toBe('Kiro');
  });
});

describe('buildSlashListCard', () => {
  it('escapes a runtime display name only in Markdown fields', () => {
    const displayName = 'Forge *Codex* <at id=all></at>';
    const card = parse(buildSlashListCard({
      cliName: displayName,
      builtin: [],
      custom: [],
      discovered: [],
      workingDir: '/workspace',
      mcpServers: [],
      discoverySupported: false,
    }, 'en'));

    expect(card.header.title).toEqual({
      tag: 'plain_text',
      content: `🧩 Slash commands available now (${displayName})`,
    });
    const markdown = card.body.elements
      .filter((element: any) => element.tag === 'markdown')
      .map((element: any) => element.content)
      .join('\n');
    expect(markdown).toContain('Forge \\*Codex\\* \\<at id=all\\>\\</at\\>');
    expect(markdown).not.toContain('<at id=all></at>');
  });

  it('renders discovered commands in an auto-height table', () => {
    const card = parse(buildSlashListCard({
      cliName: 'codex',
      builtin: [],
      custom: [],
      discovered: [{ name: 'review', description: 'review the current diff' }],
      workingDir: '/workspace',
      mcpServers: [],
      discoverySupported: true,
    }, 'en'));

    const table = card.body.elements.find((element: any) => element.tag === 'table');
    expect(table).toBeTruthy();
    expect(table.row_height).toBe('auto');
    expect(table.row_max_height).toBe('300px');
    expect(table.header_style.lines).toBeGreaterThanOrEqual(2);
    expect(table.rows).toEqual([{ cmd: '`review`', desc: 'review the current diff' }]);
  });

  it('renders excluded and disabled passthrough sections only when non-empty', () => {
    const card = parse(buildSlashListCard({
      cliName: 'Antigravity',
      builtin: ['/clear'],
      custom: ['/export'],
      excluded: ['/usage', '/mcp'],
      disabled: ['/compact'],
      discovered: [],
      workingDir: '/workspace',
      mcpServers: [],
      discoverySupported: false,
    }, 'en'));
    const md = card.body.elements
      .filter((element: any) => element.tag === 'markdown')
      .map((element: any) => element.content)
      .join('\n');
    expect(md).toContain('`/usage`  `/mcp`');
    expect(md).toContain('`/compact`');
    expect(md).toContain('disabledPassthroughCommands');
  });
});

describe('buildConfigCard', () => {
  const configData = (quota: number | null) => ({
      larkAppId: 'app_cfg',
      botName: 'Config Bot',
      cliId: 'codex',
      cliOptions: [{ id: 'codex', label: 'Codex' }],
      model: null,
      modelChoices: [],
      lang: null,
      p2pMode: null,
      brandLabel: null,
      defaultWorkingDir: null,
      autoStartPrompt: null,
      customPassthroughCommands: null,
      startupCommands: null,
      teamRole: null,
      quota,
      admins: 1,
      booleans: [
        { key: 'disableStreamingCard', on: false },
        { key: 'silentTurnReactions', on: true },
        { key: 'writableTerminalLinkInCard', on: false },
        { key: 'privateCard', on: false },
        { key: 'autoStartOnGroupJoin', on: false },
        { key: 'autoStartOnNewTopic', on: false },
        { key: 'disableCliBypass', on: false },
        { key: 'restrictGrantCommands', on: false },
        { key: 'p2pOpen', on: true },
      ],
    });

  it('offers the reasoning-effort selector when the bot CLI supports it', () => {
    const without = parse(buildConfigCard(configData(null), 'zh'));
    expect(allActions(without).some((a: any) => a.value?.field === 'reasoningEffort')).toBe(false);

    const card = parse(buildConfigCard({
      ...configData(null), reasoningEfforts: ['low', 'high', 'max'], reasoningEffort: 'max',
    }, 'zh'));
    const select = allActions(card).find((a: any) => a.value?.field === 'reasoningEffort');
    expect(select).toBeTruthy();
    expect(select.value).toMatchObject({ action: 'config_set', field: 'reasoningEffort' });
    // Sentinel first = "clear and follow the CLI/model default".
    expect(select.options.map((o: any) => o.value)).toEqual(['__unset__', 'low', 'high', 'max']);
    expect(select.initial_option).toBe('max');
  });

  it('renders the auto-worktree notice toggle in its workspace section (#4961)', () => {
    const data = {
      ...configData(null),
      booleans: [...configData(null).booleans, { key: 'defaultWorkingDirAutoWorktreeNotify', on: true }],
    };
    const zh = parse(buildConfigCard(data, 'zh'));
    const actions = allActions(zh);
    const btn = actions.find((a: any) => a.value?.action === 'config_toggle'
      && a.value?.field === 'defaultWorkingDirAutoWorktreeNotify');
    expect(btn).toBeTruthy();
    expect(JSON.stringify(btn)).toContain('自动 worktree');
    // Default-on renders active state.
    expect(btn.text?.content ?? JSON.stringify(btn)).toMatch(/🟢/);

    const en = parse(buildConfigCard({
      ...data,
      booleans: [{ key: 'defaultWorkingDirAutoWorktreeNotify', on: false }],
    }, 'en'));
    const enBtn = allActions(en).find((a: any) => a.value?.field === 'defaultWorkingDirAutoWorktreeNotify');
    expect(JSON.stringify(enBtn)).toContain('Auto-worktree');
    expect(JSON.stringify(enBtn)).toMatch(/⚪/);
  });

  it('shows the shared-bot sandbox advice only when the data carries it, as short lines plus a folded CLI list', () => {
    const texts = (card: any) => JSON.stringify(card.elements ?? card.body?.elements ?? card);
    const plain = parse(buildConfigCard(configData(null), 'zh'));
    // CLI display names legitimately appear in the CLI dropdown; the advice
    // block has its own markers that must be absent without sandboxAdvice.
    expect(texts(plain)).not.toContain('建议开启白名单隔离');
    expect(texts(plain)).not.toContain('已验证可用的 CLI');

    const card = (cliSupport: 'verified' | 'unverified' | 'unsupported' | 'wrapper' | 'blocked', cliId: string, reasons: string[] = ['oncall']) =>
      parse(buildConfigCard({ ...configData(null), sandboxAdvice: { reasons, cliSupport, cliId } }, 'zh'));
    const elementsOf = (c: any): any[] => c.elements ?? c.body?.elements ?? [];
    const adviceBlock = (c: any) => elementsOf(c).find((e: any) => e.tag === 'markdown' && String(e.content).includes('建议开启白名单隔离'));
    const fold = (c: any) => elementsOf(c).find((e: any) => e.tag === 'collapsible_panel');

    const verified = card('verified', 'codex', ['oncall', 'allowedUsers']);
    // One fact per line: headline, why, the reasons, where to turn it on, the current CLI.
    expect(String(adviceBlock(verified).content).split('\n')).toEqual([
      '**⚠️ 建议开启白名单隔离**',
      '这个 bot 被多人使用，群成员可以通过 agent 读到本机凭证。',
      '原因：开了 Oncall 值班模式、allowedUsers 有多人',
      '开启：Dashboard → Bot 配置 → 文件沙盒，新会话生效',
      '当前 CLI：Codex，已验证可用',
    ]);
    // The verified list sits in a folded panel, not in the advice text.
    // Literal list, not derived from the table: it must be the matrix result in table order.
    expect(fold(verified).expanded).toBe(false);
    expect(fold(verified).header.title.content).toBe('已验证可用的 CLI（Linux 实测）');
    expect(fold(verified).elements[0].content).toBe('Claude、Codex、Antigravity、OpenCode、Pi、Oh My Pi、Grok Build、Kimi');
    expect(String(adviceBlock(verified).content)).not.toContain('Grok Build');

    // Each support state gets its own CLI line; the dynamic keys resolve to text.
    const cliLine = (c: any) => String(adviceBlock(c).content).split('\n').at(-1);
    expect(cliLine(card('unsupported', 'codex-app'))).toBe('当前 CLI：Codex App，暂不支持白名单隔离，请改用 Codex');
    expect(cliLine(card('unverified', 'relay'))).toBe('当前 CLI：Relay，还没验证过，开启前先在测试会话里试一下');
    expect(cliLine(card('wrapper', 'claude-code'))).toBe('当前 CLI：Claude，通过 wrapper 启动。开启白名单隔离后 wrapper 仍在沙盒内运行；若 wrapper 依赖的路径不在白名单内会明确报错拒绝启动，把这些路径加进沙盒白名单（只读/读写）即可');
    expect(String(adviceBlock(card('verified', 'codex', ['allowedChatGroups'])).content)).toContain('原因：allowedChatGroups 授权了整群发言');
    expect(texts(card('wrapper', 'claude-code'))).not.toContain('card.config.sandbox_advice');

    // A local-but-sandbox-refusing backend (herdr/zellij/zmx/orca): no "turn it
    // on" action line and no verified-list fold — they would brick sessions.
    const backendBlocked = card('blocked', 'claude-code');
    expect(String(adviceBlock(backendBlocked).content).split('\n')).toEqual([
      '**⚠️ 建议开启白名单隔离**',
      '这个 bot 被多人使用，群成员可以通过 agent 读到本机凭证。',
      '原因：开了 Oncall 值班模式',
      '当前会话后端不支持文件沙盒（开启后新会话会起不来）；请先把后端切换为 tmux 或 pty，再回来开启',
    ]);
    expect(fold(backendBlocked)).toBeUndefined();
    expect(String(adviceBlock(backendBlocked).content)).not.toContain('开启：Dashboard');
  });

  it('renders card-behaviour toggles', () => {
    const card = parse(buildConfigCard(configData(null), 'en'));

    const toggle = allActions(card).find((a: any) => a.value?.field === 'silentTurnReactions');
    expect(toggle).toBeTruthy();
    expect(toggle.value.action).toBe('config_toggle');
    expect(toggle.type).toBe('primary');
    expect(toggle.text.content).toContain('Disable status reactions');

    // usageDisplay is an enum (streaming/footer/off), configured via dashboard
    // and `/botconfig set` — like skillInjection it is intentionally NOT a
    // config-card boolean quick-toggle.
    const usageToggle = allActions(card).find(
      (a: any) => a.value?.field === 'usageDisplay' || a.value?.field === 'showUsageInCardFooter',
    );
    expect(usageToggle).toBeFalsy();
  });

  it('renders the p2pOpen quick-toggle in the security section (zh + en)', () => {
    const en = parse(buildConfigCard(configData(null), 'en'));
    const toggle = allActions(en).find((a: any) => a.value?.field === 'p2pOpen');
    expect(toggle).toBeTruthy();
    expect(toggle.value.action).toBe('config_toggle');
    // Fixture has it on → primary + 🟢, same convention as its neighbours.
    expect(toggle.type).toBe('primary');
    expect(toggle.text.content).toBe('🟢 Open DMs');

    const zh = parse(buildConfigCard(configData(null), 'zh'));
    expect(allActions(zh).find((a: any) => a.value?.field === 'p2pOpen').text.content).toBe('🟢 私聊全开');

    // It rides the existing 安全/授权 group — three buttons, no new action row.
    const securityRow = en.elements
      .filter((e: any) => e.tag === 'action')
      .find((e: any) => (e.actions ?? []).some((a: any) => a.value?.field === 'p2pOpen'));
    expect((securityRow.actions ?? []).map((a: any) => a.value?.field))
      .toEqual(['disableCliBypass', 'restrictGrantCommands', 'p2pOpen']);
  });

  it('renders the grantRequestToOwnerDm quick-toggle in the security section with a real label', () => {
    const data = configData(null);
    data.booleans = [...data.booleans, { key: 'grantRequestToOwnerDm', on: false }];
    const en = parse(buildConfigCard(data, 'en'));
    const toggle = allActions(en).find((a: any) => a.value?.field === 'grantRequestToOwnerDm');
    expect(toggle.value.action).toBe('config_toggle');
    expect(toggle.type).toBe('default');
    expect(toggle.text.content).toBe('⚪ Forward requests to owner DM');
    const zh = parse(buildConfigCard(data, 'zh'));
    expect(allActions(zh).find((a: any) => a.value?.field === 'grantRequestToOwnerDm').text.content).toBe('⚪ 申请卡转投私聊');

    const securityRow = en.elements
      .filter((e: any) => e.tag === 'action')
      .find((e: any) => (e.actions ?? []).some((a: any) => a.value?.field === 'grantRequestToOwnerDm'));
    expect((securityRow.actions ?? []).map((a: any) => a.value?.field))
      .toEqual(['disableCliBypass', 'restrictGrantCommands', 'p2pOpen', 'grantRequestToOwnerDm']);
  });

  it('shows the p2pOpen toggle as off when the bot has not opted in', () => {
    const data = configData(null);
    data.booleans = data.booleans.map(b => (b.key === 'p2pOpen' ? { key: 'p2pOpen', on: false } : b));
    const toggle = allActions(parse(buildConfigCard(data, 'en'))).find((a: any) => a.value?.field === 'p2pOpen');
    expect(toggle.type).toBe('default');
    expect(toggle.text.content).toBe('⚪ Open DMs');
  });

  it('describes the built-in grant-card and Oncall quota defaults', () => {
    const card = parse(buildConfigCard(configData(null), 'en'));
    const quotaEdit = allActions(card).find((a: any) => a.value?.action === 'config_quota_open');
    const text = card.elements
      .filter((element: any) => element.tag === 'div')
      .map((element: any) => element.text?.content ?? '')
      .join('\n');

    expect(quotaEdit.text.content).toBe('Set message quota');
    expect(text).toContain('Default: grant card 3 / Oncall unmetered');
    expect(allActions(card).some((a: any) => a.value?.action === 'config_quota')).toBe(false);
  });

  it.each([3, 12, 1000])('shows the arbitrary current quota %i without a fixed-options select', current => {
    const card = parse(buildConfigCard(configData(current), 'en'));
    const text = card.elements
      .filter((element: any) => element.tag === 'div')
      .map((element: any) => element.text?.content ?? '')
      .join('\n');

    expect(text).toContain(`${current} messages per person on grant cards (Oncall unmetered)`);
    expect(allActions(card).some((a: any) => a.value?.action === 'config_quota')).toBe(false);
  });

  it('explains a legacy quota above the supported range without placing it in a select', () => {
    const card = parse(buildConfigCard(configData(5000), 'en'));
    const text = card.elements
      .filter((element: any) => element.tag === 'div')
      .map((element: any) => element.text?.content ?? '')
      .join('\n');

    expect(text).toContain('The quota 5000 exceeds the maximum, so grant cards use 1000');
    expect(allActions(card).some((a: any) => a.value?.action === 'config_quota')).toBe(false);
  });

  it('renders a free-input quota card for the 1–1000 range', () => {
    const card = parse(buildConfigQuotaCard(configData(12), 'en'));
    const form = card.elements.find((element: any) => element.tag === 'form');
    const input = form.elements.find((element: any) => element.tag === 'input');
    const save = form.elements.find((element: any) => element.value?.action === 'config_quota_save');

    expect(input).toMatchObject({ name: 'messageQuota', default_value: '12' });
    expect(input.placeholder.content).toContain('1–1000');
    expect(save.action_type).toBe('form_submit');
  });

  it('leaves the legacy quota input blank while retaining the compatibility explanation', () => {
    const card = parse(buildConfigQuotaCard(configData(5000), 'en'));
    const form = card.elements.find((element: any) => element.tag === 'form');
    const input = form.elements.find((element: any) => element.tag === 'input');
    const text = card.elements
      .filter((element: any) => element.tag === 'div')
      .map((element: any) => element.text?.content ?? '')
      .join('\n');

    expect(input.default_value).toBe('');
    expect(text).toContain('The quota 5000 exceeds the maximum, so grant cards use 1000');
  });
});

describe('buildForkPanelCard', () => {
  it('renders an actionable row for each child and normalizes multiline tasks', () => {
    const card = parse(buildForkPanelCard([
      { instruction: 'investigate\ncleanup', status: 'active', link: 'https://example.test/thread/1' },
      { instruction: 'ship fix', status: 'closed', link: 'https://example.test/thread/2' },
    ], 'en'));
    const table = card.body.elements.find((element: any) => element.tag === 'table');

    expect(table.row_height).toBe('auto');
    expect(table.row_max_height).toBe('300px');
    expect(table.rows).toEqual([
      {
        instruction: 'investigate cleanup',
        status: '🟢 running',
        link: '[open](https://example.test/thread/1)',
      },
      {
        instruction: 'ship fix',
        status: '⚪ closed',
        link: '[open](https://example.test/thread/2)',
      },
    ]);
  });

  it('renders an explicit empty state for /forklist', () => {
    const card = parse(buildForkPanelCard([], 'en'));

    expect(card.body.elements).toEqual([
      {
        tag: 'markdown',
        content: 'This session has no forked tasks yet. Use `/fork <task>` to create one.',
      },
    ]);
  });
});

// ─── buildSessionCard ─────────────────────────────────────────────────────

describe('buildSessionCard', () => {
  const SID = 'sess-001';
  const ROOT = 'om_root';
  const URL = 'https://example.com/terminal';
  const TITLE = 'My Session';

  it('should return valid JSON', () => {
    const json = buildSessionCard(SID, ROOT, URL, TITLE);
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('should have wide_screen_mode config', () => {
    const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
    expect(card.config.wide_screen_mode).toBe(true);
  });

  it('adds native busy confirmation to the close button while idle close stays one-click', () => {
    const idleClose = findActions(parse(buildSessionCard(SID, ROOT, URL, TITLE)))
      .find((action: any) => action.value?.action === 'close');
    expect(idleClose.value.confirm_busy).toBeUndefined();
    expect(idleClose.confirm).toBeUndefined();

    const busy = { mainTurn: true, queuedInput: true, backgroundTasks: 2 };
    const busyClose = findActions(parse(buildSessionCard(
      SID, ROOT, URL, TITLE, 'claude-code', false, false, 'zh', false,
      undefined, undefined, undefined, busy,
    ))).find((action: any) => action.value?.action === 'close');
    expect(busyClose.value.confirm_busy).toBe('1');
    expect(busyClose.confirm).toBeDefined();
  });

  it('should set blue header template with escaped title', () => {
    const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
    expect(card.header.template).toBe('blue');
    expect(card.header.title.tag).toBe('plain_text');
    expect(card.header.title.content).toContain(TITLE);
  });

  it('renders a plain_text title literally (no markdown backslashes) and strips <at> tags', () => {
    // plain_text header is not markdown: markdown specials pass through as-is,
    // and mention markup is stripped so no raw <at id=...></at> can leak.
    const card = parse(buildSessionCard(SID, ROOT, URL, 'Fix *bold* <at id=ou_x></at> [link]'));
    expect(card.header.title.content).toContain('*bold*');
    expect(card.header.title.content).toContain('[link]');
    expect(card.header.title.content).not.toContain('\\');
    expect(card.header.title.content).not.toContain('<at');
    expect(card.header.title.content).not.toContain('ou_x');
  });

  it.each(['codex', 'antigravity'] as const)('offers restart and disconnect for managed %s clients', cli => {
    for (const card of [
      buildSessionCard(SID, ROOT, URL, TITLE, cli, true, 'shared-client'),
      buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle', cli, 'hidden', 'nonce', undefined, 'shared-client'),
    ]) {
      expect(card).toContain('"action":"restart"');
      expect(card).toContain('"action":"disconnect"');
      expect(card).not.toContain('"action":"close"');
    }
  });

  it('should default to "Claude" display name when cliId is omitted', () => {
    // The cliName is used in the restart button text; without showManageButtons
    // we won't see it, but with showManageButtons we can verify it.
    const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, true));
    const actions = findActions(card);
    const restartBtn = actions.find((a: any) => a.value?.action === 'restart');
    expect(restartBtn.text.content).toContain('Claude');
  });

  // ── Group card (showManageButtons = false / undefined) ─────────────────

  describe('group card (showManageButtons=false)', () => {
    it('keeps native CLI opening hidden by default', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, 'en'));
      const actions = findActions(card);
      expect(actions.some((a: any) => a.value?.action === 'open_local_cli')).toBe(false);
    });

    it('keeps native CLI opening hidden on Linux even when explicitly enabled', () => {
      enableLocalCliOpen();
      platformSpy.mockReturnValue('linux');
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, 'en'));
      const actions = findActions(card);
      expect(actions.some((a: any) => a.value?.action === 'open_local_cli')).toBe(false);
    });

    it('should have terminal button with primary type and multi_url', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      const terminalBtn = actions[0];
      expect(terminalBtn.type).toBe('primary');
      expect(terminalBtn.text.content).toContain('打开 Web 终端');
      expectDirectUrl(terminalBtn.multi_url.url, URL);
      expectDirectUrl(terminalBtn.multi_url.pc_url, URL);
      expect(terminalBtn.multi_url.android_url).toBe(URL);
      expect(terminalBtn.multi_url.ios_url).toBe(URL);
    });

    it('wraps the terminal link in the Feishu sidebar when openTerminalInFeishu is on', () => {
      enableOpenTerminalInFeishu();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const terminalBtn = findActions(card)[0];
      expectSidebarUrl(terminalBtn.multi_url.url, URL);
      expectSidebarUrl(terminalBtn.multi_url.pc_url, URL);
      // mobile fields stay direct in both modes
      expect(terminalBtn.multi_url.android_url).toBe(URL);
      expect(terminalBtn.multi_url.ios_url).toBe(URL);
    });

    it('should include "get write link" button', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      const linkBtn = actions.find((a: any) => a.value?.action === 'get_write_link');
      expect(linkBtn).toBeDefined();
      expect(linkBtn.text.content).toContain('获取操作链接');
      expect(linkBtn.value.root_id).toBe(ROOT);
      expect(linkBtn.value.session_id).toBe(SID);
    });

    it('keeps native attach and close but hides Web Terminal controls without a URL', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, '', TITLE, 'codex', false, false, 'en', true));
      const actions = findActions(card);

      expect(actions.some((a: any) => a.multi_url)).toBe(false);
      expect(actions.some((a: any) => a.value?.action === 'get_write_link')).toBe(false);
      expect(actions.some((a: any) => a.value?.action === 'open_local_cli')).toBe(true);
      expect(actions.some((a: any) => a.value?.action === 'close')).toBe(true);
    });

    it('includes Open Codex beside Web Terminal for codex sessions only', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, 'en', true));
      const actions = findActions(card);
      expect(actions[0].text.content).toBe('🖥️ Open Web Terminal');
      expect(actions[1].text.content).toBe('Open Codex');
      expect(actions[1].value).toMatchObject({
        action: 'open_local_cli',
        root_id: ROOT,
        session_id: SID,
        cli_id: 'codex',
      });
    });

    it('uses a configured runtime name in the header and local-open button', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(
        SID, ROOT, URL, TITLE, 'codex', false, false, 'en', true, 'Vendor Codex',
      ));
      expect(card.header.title.content).toContain('Vendor Codex');
      expect(buttonTexts(findActions(card))).toContain('💻 Open Vendor Codex');
    });

    it('includes Open TRAE beside Web Terminal for traex sessions', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'traex', false, false, 'en', true));
      const actions = findActions(card);
      expect(buttonTexts(actions)).toContain('Open TRAE');
      expect(actions.find((a: any) => a.text.content === 'Open TRAE')?.value.action).toBe('open_local_cli');
    });

    it('shows native CLI opening only when local CLI readiness is true', () => {
      enableLocalCliOpen();
      const notReady = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, 'en', false));
      const ready = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, 'en', true));

      expect(findActions(notReady).some((a: any) => a.value?.action === 'open_local_cli')).toBe(false);
      expect(findActions(ready).some((a: any) => a.value?.action === 'open_local_cli')).toBe(true);
    });

    it('includes a local-CLI open button for every adapter with a portable resume command', () => {
      enableLocalCliOpen();
      for (const cli of LOCAL_CLI_IDS) {
        const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, cli, false, false, undefined, true));
        const actions = findActions(card);
        expect(actions.find((a: any) => a.value?.action === 'open_local_cli')?.value.cli_id).toBe(cli);
      }
    });

    it('can include local attach buttons for non-resume CLIs when mode-aware readiness is true', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'mimocode', false, false, 'en', true));
      const actions = findActions(card);
      const btn = actions.find((a: any) => a.value?.action === 'open_local_cli');
      expect(btn?.value.cli_id).toBe('mimocode');
      expect(btn?.text.content).toBe('💻 Open MiMoCode');
    });

    it('does not include local-CLI open buttons when precise local resume is unavailable', () => {
      enableLocalCliOpen();
      for (const cli of ['codex-app', 'mimocode', 'mira', 'mir', undefined] as const) {
        const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, cli));
        const actions = findActions(card);
        expect(actions.some((a: any) => a.value?.action === 'open_local_cli')).toBe(false);
      }
    });

    it('should NOT include restart button', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      const restartBtn = actions.find((a: any) => a.value?.action === 'restart');
      expect(restartBtn).toBeUndefined();
    });

    it('should include close button with danger type', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeDefined();
      expect(closeBtn.type).toBe('danger');
      expect(closeBtn.text.content).toContain('关闭会话');
      expect(closeBtn.value.root_id).toBe(ROOT);
      expect(closeBtn.value.session_id).toBe(SID);
    });

    it('should have exactly 3 buttons (terminal, get_write_link, close)', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      expect(actions).toHaveLength(3);
    });

    it('should have exactly 4 buttons for codex (terminal, Open Codex, get_write_link, close)', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', false, false, undefined, true));
      const actions = findActions(card);
      expect(actions).toHaveLength(4);
      expect(actions.map((a: any) => a.value?.action ?? 'url')).toEqual(['url', 'open_local_cli', 'get_write_link', 'close']);
    });
  });

  // ── DM card (showManageButtons = true) ─────────────────────────────────

  describe('DM card (showManageButtons=true)', () => {
    it('should label terminal button as "打开可操作 Web 终端"', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, true));
      const actions = findActions(card);
      expect(actions[0].text.content).toContain('打开可操作 Web 终端');
    });

    it('should include restart button with CLI display name', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'opencode', true));
      const actions = findActions(card);
      const restartBtn = actions.find((a: any) => a.value?.action === 'restart');
      expect(restartBtn).toBeDefined();
      expect(restartBtn.text.content).toContain('OpenCode');
      expect(restartBtn.value.root_id).toBe(ROOT);
      expect(restartBtn.value.session_id).toBe(SID);
    });

    it('should omit restart for Riff management cards', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'riff', true));
      const actions = findActions(card);

      expect(actions.find((a: any) => a.value?.action === 'restart')).toBeUndefined();
      expect(actions.map((a: any) => a.value?.action ?? 'url')).toEqual(['url', 'close']);
    });

    it('should NOT include "get write link" button', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, true));
      const actions = findActions(card);
      const linkBtn = actions.find((a: any) => a.value?.action === 'get_write_link');
      expect(linkBtn).toBeUndefined();
    });

    it('should include close button', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, true));
      const actions = findActions(card);
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeDefined();
    });

    it('should have exactly 3 buttons (terminal, restart, close)', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, true));
      const actions = findActions(card);
      expect(actions).toHaveLength(3);
    });

    it('does not include Open Codex in codex DM management cards', () => {
      enableLocalCliOpen();
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'codex', true, false, 'en'));
      const actions = findActions(card);
      expect(actions.map((a: any) => a.value?.action ?? 'url')).toEqual(['url', 'restart', 'close']);
      expect(actions.some((a: any) => a.value?.action === 'open_local_cli')).toBe(false);
    });
  });

  // ── Adopt session (adoptMode = true) ──────────────────────────────────
  // Live failure reported by user: the FIRST card after /adopt showed
  // "❌ 关闭会话" + action=close, which would tear down the user's CLI
  // (botmux never owned it in adopt mode). Must instead show "⏏ 断开"
  // + action=disconnect, which only kills the bridge worker.
  describe('adopt session (adoptMode=true)', () => {
    it('group adopt card uses "⏏ 断开" + action=disconnect, not "关闭会话" + close', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, undefined, false, true));
      const actions = findActions(card);
      const disconnectBtn = actions.find((a: any) => a.value?.action === 'disconnect');
      expect(disconnectBtn).toBeDefined();
      expect(disconnectBtn.type).toBe('danger');
      expect(disconnectBtn.text.content).toContain('断开');
      // The legacy "❌ 关闭会话" + action=close MUST NOT appear.
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeUndefined();
      expect(JSON.stringify(card)).not.toContain('关闭会话');
    });

    it('DM adopt card (showManage=true + adopt=true) also uses 断开 button', () => {
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'claude-code', true, true));
      const actions = findActions(card);
      const disconnectBtn = actions.find((a: any) => a.value?.action === 'disconnect');
      expect(disconnectBtn).toBeDefined();
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeUndefined();
    });

    it('DM adopt card omits the restart button entirely', () => {
      // Adopt mode never owned the user's CLI — restarting would kill
      // their tmux pane / Claude process. The button must NOT render in
      // the DM management card under adoptMode.
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'claude-code', true, true));
      const actions = findActions(card);
      const restartBtn = actions.find((a: any) => a.value?.action === 'restart');
      expect(restartBtn).toBeUndefined();
      expect(JSON.stringify(card)).not.toContain('重启');
    });

    it('non-adopt DM card still has the restart button (regression)', () => {
      // Behaviour unchanged for non-adopt DMs.
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE, 'claude-code', true));
      const actions = findActions(card);
      const restartBtn = actions.find((a: any) => a.value?.action === 'restart');
      expect(restartBtn).toBeDefined();
    });

    it('non-adopt card retains the original "❌ 关闭会话" button (regression)', () => {
      // Without adoptMode, behaviour must be unchanged.
      const card = parse(buildSessionCard(SID, ROOT, URL, TITLE));
      const actions = findActions(card);
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeDefined();
      expect(closeBtn.text.content).toContain('关闭会话');
    });
  });
});

// ─── buildStreamingCard ───────────────────────────────────────────────────

describe('buildStreamingCard', () => {
  const SID = 'sess-stream';
  const ROOT = 'om_root_stream';
  const URL = 'https://example.com/term';
  const TITLE = 'Stream Task';
  const CONTENT = '```\n$ npm test\nAll passed\n```';

  it.each([true, false])('keeps the pin and guarded unpin inside More (adopt=%s)', adopted => {
    const modelPin = { model: 'test-pin', setAt: 'pin-revision', source: 'command', active: true };
    const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle', 'codex-app', 'hidden',
      'nonce', undefined, adopted, false, 'zh', undefined, undefined, false, { modelPin } as any));
    const panel = card.elements.find((el: any) => el.tag === 'collapsible_panel'
      && el.elements.some((item: any) => item.text?.content?.includes(modelPin.model)));
    expect(panel.expanded).toBe(false);
    expect(card.elements.filter((el: any) => el !== panel).some((el: any) =>
      el.text?.content?.includes(modelPin.model) || el.actions?.some((a: any) => a.value?.action === 'session_model_unpin'))).toBe(false);
    const unpin = panel.elements.filter((item: any) => item.value?.action === 'session_model_unpin');
    expect(unpin).toHaveLength(adopted ? 0 : 1);
    if (!adopted) expect(unpin[0].value.expected_pin_set_at).toBe(modelPin.setAt);
  });

  it.each([true, false])('creates the More panel from the pin alone when no other controls exist (adopt=%s)', adopted => {
    const modelPin = { model: 'pin-only-model', setAt: 'pin-only-revision', source: 'command', active: true };
    // Positional args through usage(17), then four undefined option slots, then hiddenButtons(22).
    const card = parse(buildStreamingCard(SID, ROOT, '', TITLE, '', 'idle', 'codex-app', 'hidden',
      'nonce', undefined, adopted, false, 'zh', undefined, undefined, false, { modelPin } as any,
      undefined, undefined, undefined, undefined, ['output']));
    const panels = card.elements.filter((el: any) => el.tag === 'collapsible_panel');
    expect(panels).toHaveLength(1);
    const panel = panels[0];
    // No output/local/write-link/effort/advisor controls: the panel holds only the pin notice (+ unpin).
    expect(panel.elements).toHaveLength(adopted ? 1 : 2);
    expect(panel.elements[0].text?.content).toContain(modelPin.model);
    const unpin = panel.elements.filter((item: any) => item.value?.action === 'session_model_unpin');
    expect(unpin).toHaveLength(adopted ? 0 : 1);
  });

  it('should return valid JSON', () => {
    const json = buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working');
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('should have wide_screen_mode config', () => {
    const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working'));
    expect(card.config.wide_screen_mode).toBe(true);
    expect(card.config.update_multi).toBe(true);
  });

  it('marks every callback action with the patchable streaming-card version', () => {
    const card = parse(buildStreamingCard(
      SID, ROOT, URL, TITLE, CONTENT, 'working', 'claude-code', 'screenshot',
    ));
    const callbackActions = allActions(card).filter((action: any) => action.value?.action);
    expect(callbackActions.length).toBeGreaterThan(0);
    for (const action of callbackActions) {
      expect(action.value.stream_card_version).toBe('1');
    }
  });

  describe('busy close confirmation', () => {
    const closeFor = (
      status: Parameters<typeof buildStreamingCard>[5],
      label?: unknown,
      locale?: 'zh' | 'en',
      adoptMode = false,
      foldedLayout = true,
    ) => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', status, 'claude-code', 'hidden',
        undefined, undefined, adoptMode, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, label as any,
        undefined, undefined, false, undefined, false, undefined, foldedLayout,
      ));
      return allButtons(card).find((button: any) => ['close', 'disconnect'].includes(button.value?.action));
    };

    it.each(['idle', 'limited'] as const)('keeps %s close one-click with no native dialog', status => {
      const close = closeFor(status);
      expect(close.value.action).toBe('close');
      expect(close.value.confirm_busy).toBeUndefined();
      expect(close.confirm).toBeUndefined();
    });

    it.each(['starting', 'working', 'analyzing', 'stalled'] as const)(
      'adds native confirmation and the backend marker for %s', status => {
        const close = closeFor(status);
        expect(close.value).toMatchObject({ action: 'close', confirm_busy: '1' });
        expect(close.confirm.title).toEqual({ tag: 'plain_text', content: '确认关闭忙态会话？' });
        expect(close.confirm.text.content).toContain('当前会话正在执行任务');
        expect(close.confirm.text.content).toContain('确认关闭');
      },
    );

    it.each([true, false])('keeps native busy confirmation when foldedLayout=%s', foldedLayout => {
      const close = closeFor('working', undefined, 'zh', false, foldedLayout);
      expect(close.value.confirm_busy).toBe('1');
      expect(close.confirm).toBeDefined();
    });

    it('protects idle cards with live background tasks and includes their count', () => {
      const close = closeFor('idle', { backgroundTasks: 2 });
      expect(close.value.confirm_busy).toBe('1');
      expect(close.confirm.text.content).toContain('仍有 2 个后台子任务运行中');
      expect(close.confirm.text.content).not.toContain('当前会话正在执行任务');
    });

    it('describes simultaneous main-turn and background work in English', () => {
      const close = closeFor('working', { backgroundTasks: 3 }, 'en');
      expect(close.confirm.text.content).toContain('currently running a task');
      expect(close.confirm.text.content).toContain('3 background subtasks');
      expect(close.confirm.title.content).toBe('Close this busy session?');
    });

    it('uses English main-turn copy and treats zero background tasks as no extra reason', () => {
      const close = closeFor('starting', { backgroundTasks: 0 }, 'en');
      expect(close.confirm.text.content).toContain('currently running a task');
      expect(close.confirm.text.content).not.toContain('background subtasks');
    });

    it('also protects a card snapshot that explicitly carries queued input', () => {
      const close = closeFor('idle', { activity: 'working', elapsedSeconds: 1, queuedMessages: 2 });
      expect(close.value.confirm_busy).toBe('1');
      expect(close.confirm.text.content).toContain('仍有排队输入等待执行');
    });

    it('does not put a kill-session dialog on non-destructive adopt disconnect', () => {
      const disconnect = closeFor('working', { backgroundTasks: 2 }, 'zh', true);
      expect(disconnect.value.action).toBe('disconnect');
      expect(disconnect.value.confirm_busy).toBeUndefined();
      expect(disconnect.confirm).toBeUndefined();
    });
  });

  // ── Header / status / template color ───────────────────────────────────

  describe('header status and color', () => {
    it('should show yellow template and "启动中..." for starting status', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'starting'));
      expect(card.header.template).toBe('yellow');
      expect(card.header.title.content).toContain('启动中…');
    });

    it('should show blue template and "工作中" for working status', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working'));
      expect(card.header.template).toBe('blue');
      expect(card.header.title.content).toContain('工作中');
    });

    it('shows a red, neutral no-progress label for stalled turns', () => {
      const zh = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'stalled'));
      expect(zh.header.template).toBe('red');
      expect(zh.header.title.content).toContain('长时间无进展');

      const en = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'stalled', undefined, 'hidden',
        undefined, undefined, false, false, 'en',
      ));
      expect(en.header.template).toBe('red');
      expect(en.header.title.content).toContain('No recent progress');
    });

    it('should show green template and "等待输入" for idle status', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      expect(card.header.template).toBe('green');
      expect(card.header.title.content).toContain('等待输入');
    });

    it('idle + silentIdle flag renders the silent turn terminal receipt', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, true,
      ));
      expect(card.header.template).toBe('green');
      expect(card.header.title.content).toContain('✓ 本轮已结束（AI 判断无需回复） · 等待输入');
    });

    it('silentIdle flag is inert for non-idle statuses (working keeps its label)', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'working', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, true,
      ));
      expect(card.header.title.content).toContain('工作中');
    });

    // transcript 模式：最终回复卡已投递 → idle 卡头展示本轮终态。颜色沿用 idle 的绿色。
    it("idle + 'completed' label renders the completed turn terminal receipt", () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, 'completed',
      ));
      expect(card.header.template).toBe('green');
      expect(card.header.title.content).toContain('✓ 本轮已结束 · 等待输入');
      expect(card.header.title.content).not.toContain('AI 判断无需回复');
    });

    it("idle + 'completed' label renders the completed turn terminal receipt in English", () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        undefined, undefined, undefined, 'completed',
      ));
      expect(card.header.title.content).toContain('✓ Turn ended · Awaiting input');
    });

    it("idle + 'silent' string label equals the legacy boolean flag", () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, 'silent',
      ));
      expect(card.header.title.content).toContain('✓ 本轮已结束（AI 判断无需回复） · 等待输入');
    });

    it("'completed' label is inert for non-idle statuses (working keeps its label)", () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'working', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, 'completed',
      ));
      expect(card.header.title.content).toContain('工作中');
      expect(card.header.title.content).not.toContain('已完成');
    });

    // 主回合已结束、后台子任务仍在跑：working（钉住）与 idle 下卡头一致，且不给「停止」。
    describe('background-wait label', () => {
      const build = (status: 'working' | 'idle' | 'limited', label: unknown, locale?: 'en') => parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', status, 'claude-code', 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, label as any,
      ));

      it('replaces 工作中 / 等待输入 with the running count, in one colour', () => {
        for (const status of ['working', 'idle'] as const) {
          const card = build(status, { backgroundTasks: 2 });
          expect(card.header.title.content).toContain('⏳ 主回合已结束 · 后台子任务运行中（2）');
          expect(card.header.title.content).not.toContain('工作中');
          expect(card.header.title.content).not.toContain('等待输入');
          expect(card.header.template).toBe('wathet');
        }
        expect(build('idle', { backgroundTasks: 1 }, 'en').header.title.content)
          .toContain('⏳ Main turn ended · background tasks running (1)');
      });

      it('offers no stop button: the turn it would interrupt is over', () => {
        const actions = findActions(build('working', { backgroundTasks: 1 }));
        expect(actions.some((a: any) => a.value?.action === 'stop_turn')).toBe(false);
        expect(actions.some((a: any) => a.value?.action === 'close')).toBe(true);
        expect(findActions(build('working', undefined)).some((a: any) => a.value?.action === 'stop_turn')).toBe(true);
      });

      it('is inert for other statuses and for a zero count', () => {
        const limited = build('limited', { backgroundTasks: 3 });
        expect(limited.header.title.content).not.toContain('后台子任务');
        expect(limited.header.template).toBe('red');
        const zero = build('working', { backgroundTasks: 0 });
        expect(zero.header.title.content).toContain('工作中');
        expect(zero.header.template).toBe('blue');
      });

      it('sanitizes untrusted Remote Runner todo text so no tag-like markup reaches the card', () => {
        const card = build('working', {
          todos: {
            total: 3, done: 0, remaining: 3, hasInProgress: true,
            items: [
              { status: 'in_progress', text: '<script>alert(1)</script> <script' },
              { status: 'pending', text: '<at user_id="ou_x">Mention</at> <img src=x onerror=alert(2)' },
              { status: 'pending', text: 'plain todo with <b>bold-ish' },
            ],
          },
        });
        const todoLine = card.elements.find(
          (element: any) => element.tag === 'markdown' && String(element.content).includes('alert(1)'),
        );
        expect(todoLine).toBeTruthy();
        const content = String((todoLine as any).content);
        // Every angle bracket from provider text is removed (complete
        // sanitization, CodeQL js/incomplete-multi-character-sanitization),
        // including malformed/unterminated tags the old regex strip missed.
        expect(content).not.toContain('<script');
        expect(content).not.toContain('</script>');
        expect(content).not.toContain('<img');
        expect(content).not.toContain('<at');
        expect(content).not.toContain('<b>');
        // The at-tag opening is converted to a literal '@'; inner text survives.
        expect(content).toContain('@');
        expect(content).toContain('Mention');
        expect(content).toContain('alert(1)');
        expect(content).toContain('plain todo with');
      });
    });

    // 冻结卡回读：新字段 idleLabel 优先；旧盘只有 silentIdle:true 仍按 silent 渲染。
    it('frozenIdleLabel: idleLabel wins, legacy silentIdle maps to silent, neither → undefined', () => {
      expect(frozenIdleLabel({ idleLabel: 'completed' })).toBe('completed');
      expect(frozenIdleLabel({ idleLabel: 'completed', silentIdle: true })).toBe('completed');
      expect(frozenIdleLabel({ silentIdle: true })).toBe('silent');
      expect(frozenIdleLabel({ silentIdle: false })).toBeUndefined();
      expect(frozenIdleLabel({})).toBeUndefined();

      const completed = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, frozenIdleLabel({ idleLabel: 'completed' }),
      ));
      expect(completed.header.title.content).toContain('✓ 本轮已结束 · 等待输入');

      const legacySilent = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
        undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, undefined, undefined, frozenIdleLabel({ silentIdle: true }),
      ));
      expect(legacySilent.header.title.content).toContain('✓ 本轮已结束（AI 判断无需回复） · 等待输入');
    });

    it('renders usage + runtime as one single-line markdown run (tail-joined, no column_set)', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', 'traex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        {
          context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 },
          tokens: { in: 1_400_000, out: 7_800 },
          model: 'GPT-5.6-Sol',
          reasoningEffort: 'xhigh',
        },
      ));
      // Single markdown element: metrics · runtime, one continuous text run.
      const line = card.elements.find(
        (element: any) => element.tag === 'markdown' && element.content.includes('GPT-5.6-Sol'),
      );
      expect(line).toBeTruthy();
      expect(line.text_size).toBe('notation_small_v2');
      expect(line.content).toContain('Context 80.7K/258.4K (31%) · Total ↑1.4M ↓7.8K · **GPT-5.6-Sol**');
      expect(line.content).toContain('xhigh');
      // metrics and runtime joined by ' · ' in reading order
      expect(line.content.indexOf('Total')).toBeLessThan(line.content.indexOf('GPT-5.6-Sol'));      // Not a two-column layout anymore.
      expect(card.elements.some((element: any) => element.tag === 'column_set'
        && JSON.stringify(element).includes('GPT-5.6-Sol'))).toBe(false);
    });

    it.each([
      { model: 'claude-opus-5-5-high' },
      { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    ])('shows runtime identity without native metrics: $model', runtime => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', 'cursor', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        { context: null, tokens: null, ...runtime },
      ));
      const line = card.elements.find((e: any) => e.tag === 'markdown' && e.content.includes(runtime.model));
      expect(line?.content).toContain(`**${runtime.model}**`);
      if (runtime.reasoningEffort) expect(line.content).toContain('high');
      expect(line.content).not.toMatch(/Context|Total|↑|↓|null|undefined/);
    });

    it('renders metrics alone (no trailing runtime) when there is no model', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', 'traex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        { context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 }, tokens: { in: 1_400_000, out: 7_800 } },
      ));
      const line = card.elements.find(
        (element: any) => element.tag === 'markdown' && element.content.includes('Context'),
      );
      expect(line.content).toContain('Context 80.7K/258.4K (31%) · Total ↑1.4M ↓7.8K');
      expect(line.content).not.toContain('·  ·');
    });

    it('keeps a plain full-width usage markdown when there is no model', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', 'traex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        {
          context: { usedTokens: 80_700, windowTokens: 258_400, percentUsed: 31 },
          tokens: { in: 1_400_000, out: 7_800 },
        },
      ));
      const usage = card.elements.find(
        (element: any) => element.tag === 'markdown' && element.content.includes('Context'),
      );
      expect(usage.content).toContain('Context 80.7K/258.4K (31%) · Total ↑1.4M ↓7.8K');
      expect(usage.text_size).toBe('notation_small_v2');
    });

    it('renders a plain_text title without markdown backslashes and strips <at> mention leaks', () => {
      // plain_text header: NOT markdown, so no backslash-escaping (that leaked as
      // visible '\\<at' before). A title seeded from a message with an @mention
      // must not surface the raw <at id=...></at> tag.
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, 'Fix bug <at id=ou_abc123></at> now', '', 'idle',
      ));
      expect(card.header.title.content).toContain('Fix bug');
      expect(card.header.title.content).toContain('now');
      expect(card.header.title.content).not.toContain('<at');
      expect(card.header.title.content).not.toContain('</at>');
      expect(card.header.title.content).not.toContain('ou_abc123');
      expect(card.header.title.content).not.toContain('\\');
      expect(card.header.title.content).toContain('等待输入');
    });

    // ── Read-only service-tier badge (19th positional arg) ─────────────────
    it('omits the tier badge by default', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', 'codex'));
      expect(card.header.title.content).not.toContain('⚡');
    });

    it('renders the actual tier id after the CLI name (not a hardcoded "Fast")', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'working', 'codex',
        'hidden', undefined, undefined, false, false, undefined, undefined, undefined, false,
        undefined, // 17th arg: usage snapshot
        undefined, // 18th arg: runtimeDisplayName
        '⚡ priority', // 19th arg: serviceTierBadge
      ));
      expect(card.header.title.content).toContain('⚡ priority');
      // Badge sits between the CLI name and the ` · title` separator.
      expect(card.header.title.content).toMatch(/Codex ⚡ priority · /);
      expect(card.header.title.content).not.toContain('Fast');
    });

    it('should show red usage-limit status with retry time', () => {
      const card = parse(buildStreamingCard(
        SID,
        ROOT,
        URL,
        TITLE,
        '',
        'limited',
        'codex',
        'hidden',
        undefined,
        undefined,
        false,
        false,
        undefined,
        {
          limited: true,
          kind: 'usage',
          retryAtMs: new Date(2026, 4, 19, 22, 36).getTime(),
          retryLabel: '10:36 PM',
          retryReady: false,
        },
      ));

      expect(card.header.template).toBe('red');
      expect(card.header.title.content).toContain('限额已达');
      expect(JSON.stringify(card)).toContain('10:36 PM');
      const actions = findActions(card);
      expect(actions.find((a: any) => a.value?.action === 'retry_last_task')).toBeUndefined();
    });

    it('should show retry-ready status and retry button after reset time', () => {
      const card = parse(buildStreamingCard(
        SID,
        ROOT,
        URL,
        TITLE,
        '',
        'limited',
        'codex',
        'hidden',
        'nonce_123',
        undefined,
        false,
        false,
        undefined,
        {
          limited: true,
          kind: 'usage',
          retryAtMs: new Date(2026, 4, 19, 22, 36).getTime(),
          retryLabel: '10:36 PM',
          retryReady: true,
        },
      ));

      expect(card.header.template).toBe('green');
      expect(card.header.title.content).toContain('可重试');
      const actions = findActions(card);
      const retryBtn = actions.find((a: any) => a.value?.action === 'retry_last_task');
      expect(retryBtn).toBeDefined();
      expect(retryBtn.text.content).toContain('重发上一条任务');
      expect(retryBtn.value.root_id).toBe(ROOT);
      expect(retryBtn.value.session_id).toBe(SID);
      expect(retryBtn.value.card_nonce).toBe('nonce_123');
    });
  });

  // ── Hidden display mode ────────────────────────────────────────────────

  describe('hidden display mode', () => {
    it('should NOT include markdown content element', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'hidden'));
      const mdElements = card.elements.filter((e: any) => e.tag === 'markdown');
      expect(mdElements).toHaveLength(0);
    });

    it('should NOT include hr separator before actions', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'hidden'));
      const hrElements = card.elements.filter((e: any) => e.tag === 'hr');
      expect(hrElements).toHaveLength(0);
    });

    it('should show a "显示输出" button inside the more-actions panel', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'hidden'));
      const btn = findPanelButton(card, 'toggle_display');
      expect(btn).toBeDefined();
      expect(btn.text.content).toContain('显示输出');
    });

    it('should default to hidden when displayMode is undefined', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working'));
      const mdElements = card.elements.filter((e: any) => e.tag === 'markdown');
      expect(mdElements).toHaveLength(0);
    });
  });

  // ── Native usage line (Context / Token) ────────────────────────────────

  describe('usage snapshot on the streaming card body', () => {
    const USAGE = {
      context: { usedTokens: 159_816, windowTokens: 258_400, percentUsed: 62 },
      tokens: { in: 3_739_570, out: 23_299 },
    };

    it('renders a grey Context / Token line when a usage snapshot is supplied', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, CONTENT, 'working', 'codex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false, USAGE,
      ));
      const md = card.elements.filter((e: any) => e.tag === 'markdown');
      const usageEl = md.find((e: any) => typeof e.content === 'string' && e.content.includes('Context'));
      expect(usageEl).toBeTruthy();
      expect(usageEl.content).toContain('159.8K/258.4K (62%)');
      expect(usageEl.content).toContain('↑3.7M');
      expect(usageEl.content).toContain('↓23.3K');
      expect(usageEl.content).toContain("color='grey'");
    });

    it('omits the usage line entirely when no snapshot is supplied', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', 'codex', 'hidden'));
      const hasUsage = card.elements.some(
        (e: any) => e.tag === 'markdown' && typeof e.content === 'string'
          && (e.content.includes('Context') || e.content.includes('Tokens')),
      );
      expect(hasUsage).toBe(false);
    });

    it('renders only the present metric (context missing → cumulative token only)', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, CONTENT, 'working', 'codex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        { context: null, tokens: { in: 1_200, out: 3_400 } },
      ));
      const md = card.elements.filter((e: any) => e.tag === 'markdown');
      // Streaming variant labels cumulative token "Total" (en); no 本轮 line
      // here because turnTokens was not supplied.
      const usageEl = md.find((e: any) => typeof e.content === 'string' && e.content.includes('Total'));
      expect(usageEl).toBeTruthy();
      expect(usageEl.content).not.toContain('Context');
      expect(usageEl.content).not.toContain('This turn');
      expect(usageEl.content).toContain('↑1.2K');
    });

    it('renders nothing for a fully-empty snapshot (unsupported CLI)', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, CONTENT, 'working', 'opencode', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, false,
        { context: null, tokens: null },
      ));
      const hasUsage = card.elements.some(
        (e: any) => e.tag === 'markdown' && typeof e.content === 'string'
          && (e.content.includes('Context') || e.content.includes('Tokens')),
      );
      expect(hasUsage).toBe(false);
    });
  });

  // ── Screenshot display mode ────────────────────────────────────────────

  describe('screenshot display mode', () => {
    it('should include screenshot placeholder when no image is available', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'screenshot'));
      const mdElements = card.elements.filter((e: any) => e.tag === 'markdown');
      expect(mdElements).toHaveLength(1);
      expect(mdElements[0].content).toBe('_(等待第一张截图…)_');
    });

    // Positional helper: buildStreamingCard's 23rd argument is screenshotUnavailable.
    const withUnavailable = (imageKey: string | undefined, unavailable: boolean, locale: 'zh' | 'en' = 'zh') =>
      parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, CONTENT, 'working', 'claude-code', 'screenshot',
        'nonce_x', imageKey, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, undefined, undefined, [], unavailable,
      ));

    it('renders an explicit unavailable state instead of waiting when no frame can arrive', () => {
      const card = withUnavailable(undefined, true);
      const md = card.elements.filter((e: any) => e.tag === 'markdown');
      expect(md[0].content).toBe('_(当前没有可用截图，请在会话恢复后刷新。)_');
      expect(card.elements.some((e: any) => e.tag === 'img')).toBe(false);
      expect(withUnavailable(undefined, true, 'en').elements.find((e: any) => e.tag === 'markdown').content)
        .toBe('_(No screenshot is available. Refresh after the session resumes.)_');
    });

    it('keeps the waiting placeholder when a fresh frame is expected (default)', () => {
      const card = withUnavailable(undefined, false);
      expect(card.elements.find((e: any) => e.tag === 'markdown').content).toBe('_(等待第一张截图…)_');
    });

    it('a cached image always wins over the unavailable flag', () => {
      const card = withUnavailable('img_cached', true);
      expect(card.elements[0]).toMatchObject({ tag: 'img', img_key: 'img_cached' });
      expect(card.elements.some((e: any) => e.tag === 'markdown'
        && String(e.content).includes('当前没有可用截图'))).toBe(false);
    });

    it('hidden mode ignores the unavailable flag', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, CONTENT, 'working', 'claude-code', 'hidden',
        'nonce_x', undefined, false, false, 'zh', undefined, undefined, false,
        undefined, undefined, undefined, undefined, undefined, [], true,
      ));
      expect(card.elements.some((e: any) => e.tag === 'markdown'
        && String(e.content).includes('当前没有可用截图'))).toBe(false);
    });

    it('should include hr separator after screenshot output', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'screenshot'));
      expect(card.elements[0].tag).toBe('markdown');
      expect(card.elements[1].tag).toBe('hr');
    });

    it('should show a "隐藏输出" button inside the more-actions panel', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, CONTENT, 'working', undefined, 'screenshot'));
      const btn = findPanelButton(card, 'toggle_display');
      expect(btn).toBeDefined();
      expect(btn.text.content).toContain('隐藏输出');
    });

    it('should include export text and refresh buttons inside the more-actions panel', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', undefined, 'screenshot'));
      expect(findPanelButton(card, 'export_text')).toBeDefined();
      expect(findPanelButton(card, 'refresh_screenshot')).toBeDefined();
    });
  });

  // ── Nonce embedding ────────────────────────────────────────────────────

  describe('cardNonce embedding', () => {
    it('should embed card_nonce on the more-panel display toggle when provided', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', undefined, 'hidden', 'nonce_123'));
      expect(findPanelButton(card, 'toggle_display').value.card_nonce).toBe('nonce_123');
    });

    it('should NOT include card_nonce when not provided', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', undefined, 'hidden'));
      expect(findPanelButton(card, 'toggle_display').value).not.toHaveProperty('card_nonce');
    });

    it('should NOT include card_nonce when undefined is passed explicitly', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', undefined, 'hidden', undefined));
      expect(findPanelButton(card, 'toggle_display').value).not.toHaveProperty('card_nonce');
    });
  });

  // #2062: the idempotent display target exists only for the primary
  // multi-replica control lane; single-replica cards keep the plain payload.
  // The panel toggle button carries target_display_mode directly.
  describe('display toggle target mode', () => {
    afterEach(() => { vi.unstubAllEnvs(); });
    const toggleButton = (mode: 'hidden' | 'screenshot') =>
      findPanelButton(parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'working', undefined, mode)), 'toggle_display');

    it('carries the visible target in primary coordination mode', () => {
      vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
      expect(toggleButton('hidden').value.target_display_mode).toBe('screenshot');
      expect(toggleButton('screenshot').value.target_display_mode).toBe('hidden');
    });

    it('omits it outside primary mode', () => {
      vi.stubEnv('BOTMUX_COORDINATION_MODE', 'disabled');
      expect(toggleButton('hidden').value).not.toHaveProperty('target_display_mode');
      vi.stubEnv('BOTMUX_COORDINATION_MODE', '');
      expect(toggleButton('screenshot').value).not.toHaveProperty('target_display_mode');
    });
  });

  // ── Action buttons ─────────────────────────────────────────────────────

  describe('action buttons', () => {
    it('should include the compact terminal button first in the primary row with multi_url', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      const primary = allActions(card);
      const termBtn = primary[0];
      expect(termBtn).toBeDefined();
      expect(termBtn.multi_url).toBeDefined();
      expect(termBtn.text.content).toBe('🖥️ 终端');
      expectDirectUrl(termBtn.multi_url.url, URL);
      expectDirectUrl(termBtn.multi_url.pc_url, URL);
      expect(termBtn.multi_url.android_url).toBe(URL);
      expect(termBtn.multi_url.ios_url).toBe(URL);
      expect(termBtn.type).toBe('primary');
      // The terminal entry must not be duplicated inside the more-actions panel.
      expect(panelButtons(card).some((a: any) => a.multi_url)).toBe(false);
    });

    it('should include get_write_link button inside the more-actions panel', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      const btn = findPanelButton(card, 'get_write_link');
      expect(btn).toBeDefined();
      expect(btn.value.root_id).toBe(ROOT);
      expect(btn.value.session_id).toBe(SID);
    });

    it('hides Web Terminal controls when the backend has no terminal URL', () => {
      enableLocalCliOpen();
      const card = parse(buildStreamingCard(
        SID, ROOT, '', TITLE, '', 'idle', 'codex', 'hidden',
        undefined, undefined, false, false, 'en', undefined, undefined, true,
      ));

      // No URL button on the primary row; the link/display/local controls all
      // live (or are absent) inside the more-actions panel.
      expect(allButtons(card).some((a: any) => a.multi_url)).toBe(false);
      expect(findPanelButton(card, 'get_write_link')).toBeUndefined();
      // Native local opening (for example `zmx attach`) stays available.
      expect(findPanelButton(card, 'open_local_cli')).toBeDefined();
      expect(findPanelButton(card, 'toggle_display')).toBeDefined();
      expect(allButtons(card).some((a: any) => a.value?.action === 'close')).toBe(true);
    });

    it('should include close button with danger type', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      const actions = findActions(card);
      const closeBtn = actions.find((a: any) => a.value?.action === 'close');
      expect(closeBtn).toBeDefined();
      expect(closeBtn.type).toBe('danger');
    });

    it('hides selected streaming-card controls without affecting the others', () => {
      const card = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'working', 'claude-code', 'hidden',
        undefined, undefined, false, false, 'zh', undefined, undefined, false,
        undefined, undefined, undefined, false, undefined,
        ['terminal', 'writeLink', 'close'],
      ));

      expect(allButtons(card).some((a: any) => a.multi_url)).toBe(false);
      expect(findPanelButton(card, 'get_write_link')).toBeUndefined();
      expect(allButtons(card).some((a: any) => a.value?.action === 'close')).toBe(false);
      expect(findPanelButton(card, 'toggle_display')).toBeDefined();
      expect(allButtons(card).some((a: any) => a.value?.action === 'compact_session')).toBe(true);
      expect(allButtons(card).some((a: any) => a.value?.action === 'stop_turn')).toBe(true);
    });

    it('treats output as one control group and leaves only restart when configurable controls are hidden', () => {
      const screenshot = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'working', 'claude-code', 'screenshot',
        undefined, undefined, false, false, 'zh', undefined, undefined, false,
        undefined, undefined, undefined, false, undefined,
        ['output'],
      ));
      expect(findPanelButton(screenshot, 'toggle_display')).toBeUndefined();
      expect(findPanelButton(screenshot, 'export_text')).toBeUndefined();
      expect(findPanelButton(screenshot, 'refresh_screenshot')).toBeUndefined();
      // The keys toggle is independent of the output group and stays available.
      expect(allActions(screenshot).some((a: any) => a.value?.action === 'toggle_keys_panel')).toBe(true);

      const allHidden = parse(buildStreamingCard(
        SID, ROOT, URL, TITLE, '', 'idle', 'claude-code', 'hidden',
        undefined, undefined, false, false, 'zh', undefined, undefined, false,
        undefined, undefined, undefined, false, undefined,
        ['output', 'terminal', 'writeLink', 'compact', 'stop', 'close'],
      ));
      // Per spec, restart is not controlled by hiddenStreamingCardButtons.
      expect(allActions(allHidden).map((a: any) => a.value?.action ?? 'url')).toEqual(['restart']);
      expect(morePanel(allHidden)).toBeUndefined();
    });

    it('splits idle controls into a primary row and a more-actions panel', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      // Primary row: terminal URL first, then compact, restart, close (idle has no turn to stop).
      // allActions only walks action containers, so panel buttons are excluded.
      expect(allActions(card).map((a: any) => a.value?.action ?? 'url'))
        .toEqual(['url', 'compact_session', 'restart', 'close']);
      // Low-frequency controls move into the titled collapsible panel.
      expect(panelButtons(card).map((b: any) => b.value?.action ?? 'url'))
        .toEqual(['toggle_display', 'get_write_link']);
      expect(morePanel(card).header.title.content).toContain('更多操作');
      expect(morePanel(card).expanded).toBe(false);
    });

    it('should include Open TRAE as a more-actions panel button for traex cards', () => {
      enableLocalCliOpen();
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle', 'traex', 'hidden', undefined, undefined, false, false, 'en', undefined, undefined, true));
      const trae = findPanelButton(card, 'open_local_cli');
      expect(trae).toBeDefined();
      expect(trae.text.content).toBe('Open TRAE');
      expect(trae.value.cli_id).toBe('traex');
    });

    it('shows streaming native CLI opening only when local CLI readiness is true', () => {
      enableLocalCliOpen();
      const notReady = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle', 'codex', 'hidden', undefined, undefined, false, false, 'en', undefined, undefined, false));
      const ready = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle', 'codex', 'hidden', undefined, undefined, false, false, 'en', undefined, undefined, true));

      expect(findPanelButton(notReady, 'open_local_cli')).toBeUndefined();
      expect(findPanelButton(ready, 'open_local_cli')).toBeDefined();
    });
  });

  // ── Writable terminal link (writableTerminalLinkInCard opt-in) ──────────

  describe('writable terminal link', () => {
    const WURL = 'https://example.com/writable?token=secret';

    const buildWithWritable = (locale: 'zh' | 'en' = 'zh') => parse(buildStreamingCard(
      SID, ROOT, URL, TITLE, '', 'idle', undefined, 'hidden',
      undefined, undefined, false, false, locale, undefined, WURL,
    ));

    const allActionButtons = (card: any): any[] =>
      card.elements.filter((e: any) => e.tag === 'action').flatMap((row: any) => row.actions);

    it('renders the writable URL as a primary URL button instead of a raw markdown link', () => {
      const card = buildWithWritable();
      // No markdown element carries the token URL (the previous shape rendered
      // the long URL as a raw markdown link blob).
      const mdLinks = card.elements.filter((e: any) => e.tag === 'markdown');
      expect(mdLinks.every((m: any) => !m.content.includes('?token='))).toBe(true);

      const writableBtn = allActionButtons(card).find((a: any) => a.multi_url?.url.includes('?token='));
      expect(writableBtn).toBeDefined();
      expect(writableBtn.type).toBe('primary');
      expect(writableBtn.text.content).toContain('可操作');
      expectDirectUrl(writableBtn.multi_url.url, WURL);
      expectDirectUrl(writableBtn.multi_url.pc_url, WURL);
      expect(writableBtn.multi_url.android_url).toBe(WURL);
      expect(writableBtn.multi_url.ios_url).toBe(WURL);
    });

    it('keeps the group-visible warning as a note under the button (zh + en)', () => {
      const zh = buildWithWritable('zh');
      const zhNote = zh.elements.find((e: any) => e.tag === 'note');
      expect(zhNote).toBeDefined();
      expect(JSON.stringify(zhNote)).toContain('群内可见');

      const en = buildWithWritable('en');
      const enNote = en.elements.find((e: any) => e.tag === 'note');
      expect(enNote).toBeDefined();
      expect(JSON.stringify(enNote)).toContain('visible to everyone');
    });

    it('omits the writable button and warning when no writable URL is set', () => {
      const card = parse(buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle'));
      expect(allActionButtons(card).some((a: any) => a.multi_url?.url.includes('?token='))).toBe(false);
      expect(card.elements.some((e: any) => e.tag === 'note')).toBe(false);
    });
  });

  // ── CLI display name ───────────────────────────────────────────────────

  it('should default cliId to claude-code', () => {
    // The cliName is used internally; verify it doesn't throw and produces valid output
    const json = buildStreamingCard(SID, ROOT, URL, TITLE, '', 'idle');
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('uses a configured runtime name and escapes it in markdown notices', () => {
    enableLocalCliOpen();
    const card = parse(buildStreamingCard(
      SID, ROOT, URL, TITLE, '', 'limited', 'codex', 'hidden', undefined, undefined,
      false, false, 'en', {
        limited: true,
        kind: 'usage',
        retryAtMs: Date.now() + 60_000,
        retryLabel: 'later',
        retryReady: false,
      }, undefined, true, undefined, 'Vendor [Codex] <at id=ou_fake></at>',
    ));
    expect(card.header.title.content).toContain('Vendor [Codex] <at id=ou_fake></at>');
    expect(panelButtons(card).map((b: any) => b.text.content)).toContain('💻 Open Vendor [Codex] <at id=ou_fake></at>');
    const markdown = card.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(markdown).toContain('Vendor \\[Codex\\] \\<at id=ou\\_fake\\>\\</at\\>');
    expect(markdown).not.toContain('<at id=ou_fake>');
  });
});

// ─── buildRepoSelectCard ──────────────────────────────────────────────────

describe('buildRepoSelectCard', () => {
  const projects: ProjectInfo[] = [
    { name: 'alpha', path: '/home/user/alpha', type: 'repo', branch: 'main' },
    { name: 'beta', path: '/home/user/beta', type: 'worktree', branch: 'feat-x' },
    { name: 'gamma', path: '/home/user/gamma', type: 'repo', branch: 'develop' },
  ];

  // The current-dir text + 「直接开启会话」and the manual input + button are
  // each wrapped in a column_set for same-row layout, so a plain top-level
  // .find() no longer reaches the div / input / button. Walk into column_set
  // columns and form elements to collect every node by tag.
  function deepFind(card: any, tag: string): any[] {
    const out: any[] = [];
    const walk = (els: any[]) => {
      for (const el of els ?? []) {
        if (el?.tag === tag) out.push(el);
        if (Array.isArray(el?.columns)) el.columns.forEach((c: any) => walk(c.elements));
        if (Array.isArray(el?.elements)) walk(el.elements);
        if (Array.isArray(el?.actions)) walk(el.actions);
      }
    };
    walk(card.elements);
    return out;
  }

  it('should return valid JSON', () => {
    const json = buildRepoSelectCard(projects);
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('should have wide_screen_mode config', () => {
    const card = parse(buildRepoSelectCard(projects));
    expect(card.config.wide_screen_mode).toBe(true);
  });

  it('should have blue header with project management title', () => {
    const card = parse(buildRepoSelectCard(projects));
    expect(card.header.template).toBe('blue');
    expect(card.header.title.content).toContain('项目仓库管理');
  });

  // ── Current path display ───────────────────────────────────────────────

  describe('current path display', () => {
    it('should show currentPath when provided', () => {
      const card = parse(buildRepoSelectCard(projects, '/home/user/alpha'));
      const divEl = deepFind(card, 'div')[0];
      expect(divEl.text.content).toContain('/home/user/alpha');
    });

    it('should show "N/A" when currentPath is undefined', () => {
      const card = parse(buildRepoSelectCard(projects));
      const divEl = deepFind(card, 'div')[0];
      expect(divEl.text.content).toContain('N/A');
    });

    it('should escape markdown special chars in currentPath', () => {
      const card = parse(buildRepoSelectCard(projects, '/home/user/[special]'));
      const divEl = deepFind(card, 'div')[0];
      expect(divEl.text.content).toContain('\\[special\\]');
    });

    it('uses the "当前工作目录" label (not "项目")', () => {
      const card = parse(buildRepoSelectCard(projects, '/home/user/alpha'));
      const divEl = deepFind(card, 'div')[0];
      expect(divEl.text.content).toContain('当前工作目录');
      expect(divEl.text.content).not.toContain('当前活跃项目');
    });
  });

  // ── Project options ────────────────────────────────────────────────────

  describe('project options', () => {
    it('should render all projects as select_static options', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options).toHaveLength(3);
    });

    it('should use 1-based numbering in option text', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options[0].text.content).toMatch(/^1\./);
      expect(selectStatic.options[1].text.content).toMatch(/^2\./);
      expect(selectStatic.options[2].text.content).toMatch(/^3\./);
    });

    it('should include project name and branch in option text', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options[0].text.content).toContain('alpha');
      expect(selectStatic.options[0].text.content).toContain('main');
    });

    it('should use path as option value', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options[0].value).toBe('/home/user/alpha');
      expect(selectStatic.options[1].value).toBe('/home/user/beta');
    });

    it('should tag worktree projects with [worktree]', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options[1].text.content).toContain('[worktree]');
      // Non-worktree should NOT have the tag
      expect(selectStatic.options[0].text.content).not.toContain('[worktree]');
    });

    it('should tag current project with "当前"', () => {
      const card = parse(buildRepoSelectCard(projects, '/home/user/alpha'));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options[0].text.content).toContain('当前');
      // Other projects should NOT have the tag
      expect(selectStatic.options[1].text.content).not.toContain('当前');
      expect(selectStatic.options[2].text.content).not.toContain('当前');
    });
  });

  // ── rootMessageId ──────────────────────────────────────────────────────

  describe('rootMessageId', () => {
    it('should embed rootMessageId in select value', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root_123'));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.value.root_id).toBe('om_root_123');
    });

    it('should default rootMessageId to empty string', () => {
      const card = parse(buildRepoSelectCard(projects));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.value.root_id).toBe('');
    });
  });

  // ── Skip repo button ──────────────────────────────────────────────────

  describe('skip repo button', () => {
    it('should include "直接开启会话" button with primary type, paired with the current-dir row', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root'));
      const skipBtn = deepFind(card, 'button').find((b: any) => b.value?.action === 'skip_repo');
      expect(skipBtn).toBeDefined();
      expect(skipBtn.type).toBe('primary');
      expect(skipBtn.text.content).toContain('直接开启会话');
      expect(skipBtn.value.root_id).toBe('om_root');
      // It now lives in the top column_set (next to 当前工作目录), NOT in the
      // switch-dropdown action row.
      const switchRow = card.elements.find((e: any) => e.tag === 'action');
      expect(switchRow.actions.some((a: any) => a.value?.action === 'skip_repo')).toBe(false);
      expect(card.elements[0].tag).toBe('column_set');
      const topButtons = deepFind({ elements: [card.elements[0]] }, 'button');
      expect(topButtons.some((b: any) => b.value?.action === 'skip_repo')).toBe(true);
    });
  });

  // ── Note element ──────────────────────────────────────────────────────

  describe('note element', () => {
    it('should include hint about /repo command', () => {
      const card = parse(buildRepoSelectCard(projects));
      const noteEl = card.elements.find((e: any) => e.tag === 'note');
      expect(noteEl).toBeDefined();
      const noteContent = noteEl.elements[0].content;
      expect(noteContent).toContain('/repo');
    });
  });

  // ── Element structure ─────────────────────────────────────────────────

  describe('element structure', () => {
    it('single mode (default): 6 elements — dir+skip, switch, worktree row, manual form, note', () => {
      const card = parse(buildRepoSelectCard(projects));
      expect(card.elements).toHaveLength(6);
      expect(card.elements[0].tag).toBe('column_set'); // 当前工作目录 + 直接开启会话
      expect(card.elements[1].tag).toBe('hr');
      expect(card.elements[2].tag).toBe('action');     // 选择仓库并切换 dropdown
      expect(card.elements[3].tag).toBe('column_set'); // worktree dropdown + 🔀 多仓库 toggle (one row)
      expect(card.elements[4].tag).toBe('form');       // manual entry
      expect(card.elements[5].tag).toBe('note');
    });

    it('single mode: worktree dropdown weight-fills + toggle button auto-right in ONE column_set (mirrors manual row, no wrap)', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root'));
      const row = card.elements[3];
      expect(row.tag).toBe('column_set');
      expect(row.flex_mode).toBe('none');                       // forces one line on mobile too
      expect(row.columns[0].width).toBe('weighted');            // dropdown fills, like the manual input
      const sel = row.columns[0].elements[0];
      expect(sel.tag).toBe('select_static');
      expect(sel.value.key).toBe('repo_worktree');
      const btnCol = row.columns[row.columns.length - 1];
      expect(btnCol.width).toBe('auto');                        // button hugs the right edge, aligns with 使用此目录
      const toggle = btnCol.elements[0];
      expect(toggle.tag).toBe('button');
      expect(toggle.value.action).toBe('worktree_toggle_mode');
      expect(toggle.value.root_id).toBe('om_root');
    });

    it('multi mode: worktree row becomes the inline multi-select form + a 🔀 单仓库 toggle row', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root', undefined, true));
      const form = card.elements.find((e: any) => e.tag === 'form' && e.name === 'repo_worktree_submit_form');
      expect(form).toBeDefined();
      const sel = deepFind({ elements: [form] }, 'multi_select_static').find((s: any) => s.name === 'repo_worktree_paths');
      expect(sel?.required).toBe(true);
      const branch = deepFind({ elements: [form] }, 'input').find((i: any) => i.name === 'repo_worktree_branch');
      expect(branch).toBeDefined();
      const submit = deepFind({ elements: [form] }, 'button').find((b: any) => b.name === 'repo_worktree_submit');
      expect(submit.value.action).toBe('repo_worktree_submit');
      // No single-select dropdown in multi mode
      expect(deepFind(card, 'select_static').find((s: any) => s.value?.key === 'repo_worktree')).toBeUndefined();
      // a right-aligned toggle row to switch back to single
      const toggleBtn = deepFind(card, 'button').find((b: any) => b.value?.action === 'worktree_toggle_mode');
      expect(toggleBtn).toBeDefined();
    });

    it('mode toggle is omitted with only one main repo (batching one repo is pointless)', () => {
      const single: ProjectInfo[] = [
        { name: 'alpha', path: '/home/user/alpha', type: 'repo', branch: 'main' },
        { name: 'beta', path: '/home/user/beta', type: 'worktree', branch: 'feat-x' },
      ];
      const card = parse(buildRepoSelectCard(single));
      expect(deepFind(card, 'button').find((b: any) => b.value?.action === 'worktree_toggle_mode')).toBeUndefined();
    });

    it('manual-entry form carries an input + form_submit button (same row via column_set)', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root'));
      const form = card.elements.find((e: any) => e.tag === 'form' && e.name === 'repo_manual_form');
      expect(form).toBeDefined();
      // input + button now share a row inside a column_set under the form
      expect(form.elements[0].tag).toBe('column_set');
      const input = deepFind({ elements: [form] }, 'input')[0];
      expect(input.name).toBe('repo_manual_path');
      const btn = deepFind({ elements: [form] }, 'button').find((b: any) => b.name === 'repo_manual_submit');
      expect(btn.action_type).toBe('form_submit');
      expect(btn.value.action).toBe('repo_manual_submit');
      expect(btn.value.root_id).toBe('om_root');
    });

    it('keeps the manual-entry form even when no main repos exist (worktree action omitted)', () => {
      const onlyWorktrees: ProjectInfo[] = [
        { name: 'beta', path: '/home/user/beta', type: 'worktree', branch: 'feat-x' },
      ];
      const card = parse(buildRepoSelectCard(onlyWorktrees));
      // column_set(dir+skip), hr, switch action, form, note — worktree action dropped, form stays
      expect(card.elements.map((e: any) => e.tag)).toEqual(['column_set', 'hr', 'action', 'form', 'note']);
    });
  });

  // ── Worktree-open dropdown ─────────────────────────────────────────────

  describe('worktree-open dropdown (single mode)', () => {
    // Single mode (default): the worktree control is an INSTANT single-select
    // (pick a repo → fires immediately, no submit). Multi mode is reached via the
    // persisted 「切换多仓库选择器」toggle (covered above).
    function worktreeSelect(card: any): any {
      return deepFind(card, 'select_static').find((sel: any) => sel.value?.key === 'repo_worktree');
    }

    it('should list only main repos (no existing worktrees)', () => {
      const card = parse(buildRepoSelectCard(projects));
      const sel = worktreeSelect(card);
      expect(sel.tag).toBe('select_static');
      expect(sel.value.key).toBe('repo_worktree');
      const labels = sel.options.map((o: any) => o.text.content);
      expect(labels).toHaveLength(2);
      expect(labels.join()).toContain('alpha');
      expect(labels.join()).toContain('gamma');
      expect(labels.join()).not.toContain('beta');
    });

    it('fires instantly: carries the repo path as the option value and root_id (no submit button)', () => {
      const card = parse(buildRepoSelectCard(projects, undefined, 'om_root'));
      const sel = worktreeSelect(card);
      expect(sel.options[0].value).toBe('/home/user/alpha');
      expect(sel.value.root_id).toBe('om_root');
      // No worktree form / submit button in single mode.
      expect(card.elements.find((e: any) => e.tag === 'form' && e.name === 'repo_worktree_submit_form')).toBeUndefined();
    });

    it('should be omitted when no main repos exist', () => {
      const onlyWorktrees: ProjectInfo[] = [
        { name: 'beta', path: '/home/user/beta', type: 'worktree', branch: 'feat-x' },
      ];
      const card = parse(buildRepoSelectCard(onlyWorktrees));
      expect(worktreeSelect(card)).toBeUndefined();
    });
  });

  // ── Empty projects list ───────────────────────────────────────────────

  describe('empty projects list', () => {
    it('should render with zero options', () => {
      const card = parse(buildRepoSelectCard([]));
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      const selectStatic = actionEl.actions.find((a: any) => a.tag === 'select_static');
      expect(selectStatic.options).toHaveLength(0);
    });
  });

  // ── Byte budget ────────────────────────────────────────────────────────

  describe('byte budget', () => {
    // A broad scan root (observed live: 1174 projects) serialized past Feishu's
    // ~109 KB card limit, the send threw 230025, and the session was left
    // waiting on a card that was never published.
    function manyProjects(n: number): ProjectInfo[] {
      const out: ProjectInfo[] = [];
      for (let i = 0; i < n; i++) {
        // Repos first, then worktrees — the scanner's own compareProjects order.
        const isRepo = i < 40;
        out.push({
          name: `project-with-a-fairly-long-name-${i}`,
          path: `/root/iserver/some/deep/path/project-with-a-fairly-long-name-${i}`,
          type: isRepo ? 'repo' : 'worktree',
          branch: isRepo ? 'main' : `botmux-wt-feature-branch-${i}`,
        });
      }
      return out;
    }

    function switchOptions(card: any): any[] {
      const actionEl = card.elements.find((e: any) => e.tag === 'action');
      return actionEl.actions.find((a: any) => a.tag === 'select_static').options;
    }

    function noteContents(card: any): string[] {
      return card.elements.filter((e: any) => e.tag === 'note').map((e: any) => e.elements[0].content);
    }

    it('omits recent choices when they would push even the minimum picker over budget', () => {
      const large = manyProjects(4);
      for (const project of large.slice(1)) project.path += '仓'.repeat(9_000);
      const json = buildRepoSelectCard(large, '/repo', 'om_root', 'zh', false, undefined, large.slice(1));
      expect(Buffer.byteLength(json)).toBeLessThanOrEqual(REPO_SELECT_CARD_MAX_BYTES);
      expect(json).toContain(large[0].path);
      expect(json).not.toContain('最近使用');
    });

    it('keeps an oversized scan under the byte budget', () => {
      const json = buildRepoSelectCard(manyProjects(3000), '/root/iserver', 'om_root');
      expect(Buffer.byteLength(json, 'utf-8')).toBeLessThanOrEqual(REPO_SELECT_CARD_MAX_BYTES);
    });

    it('stays under budget in multi-picker mode too', () => {
      const json = buildRepoSelectCard(manyProjects(3000), '/root/iserver', 'om_root', 'zh', true);
      expect(Buffer.byteLength(json, 'utf-8')).toBeLessThanOrEqual(REPO_SELECT_CARD_MAX_BYTES);
    });

    it('truncates the tail rather than the head, so 1-based numbering still matches lastRepoScan', () => {
      const all = manyProjects(3000);
      const options = switchOptions(parse(buildRepoSelectCard(all, '/root/iserver', 'om_root')));
      expect(options.length).toBeGreaterThan(0);
      expect(options.length).toBeLessThan(all.length);
      // Every visible option keeps its index in the FULL list: `/repo <N>`
      // indexes lastRepoScan, which the caller stores unsliced.
      options.forEach((opt: any, i: number) => {
        expect(opt.text.content).toMatch(new RegExp(`^${i + 1}\\.`));
        expect(opt.value).toBe(all[i].path);
      });
    });

    it('drops worktrees before repos (scanner sorts repos first)', () => {
      const options = switchOptions(parse(buildRepoSelectCard(manyProjects(3000), '/root/iserver', 'om_root')));
      const repoLabels = options.filter((o: any) => !o.text.content.includes('[worktree]'));
      expect(repoLabels).toHaveLength(40);
    });

    it('adds a truncation note naming shown/total and the /repo escape hatch', () => {
      const notes = noteContents(parse(buildRepoSelectCard(manyProjects(3000), '/root/iserver', 'om_root')));
      const hint = notes.find(n => n.includes('仅显示前'));
      expect(hint).toBeDefined();
      expect(hint).toContain('共 3000 个');
      expect(hint).toContain('/repo <路径|项目名>');
      // The ordinary usage note survives alongside it.
      expect(notes.some(n => n.includes('/repo <编号>'))).toBe(true);
    });

    it('localizes the truncation note', () => {
      const notes = noteContents(parse(buildRepoSelectCard(manyProjects(3000), '/root/iserver', 'om_root', 'en')));
      expect(notes.some(n => n.includes('lists only the first') && n.includes('of 3000'))).toBe(true);
    });

    it('leaves a normally-sized scan untouched: every project shown, no truncation note', () => {
      const few = manyProjects(30);
      const card = parse(buildRepoSelectCard(few, '/root/iserver', 'om_root'));
      expect(switchOptions(card)).toHaveLength(30);
      expect(noteContents(card).some(n => n.includes('仅显示前'))).toBe(false);
    });

    it('still shows one option when even a single project would exceed the budget', () => {
      const huge: ProjectInfo[] = Array.from({ length: 3 }, (_, i) => ({
        name: 'x'.repeat(REPO_SELECT_CARD_MAX_BYTES),
        path: `/p/${i}`,
        type: 'repo',
        branch: 'main',
      }));
      const options = switchOptions(parse(buildRepoSelectCard(huge, '/root/iserver', 'om_root')));
      expect(options).toHaveLength(1);
    });
  });
});

// ─── buildSessionClosedCard ─────────────────────────────────────────────────

describe('buildSessionClosedCard', () => {
  function findMarkdownContent(card: any): string {
    const md = card.elements.find((e: any) => e.tag === 'markdown');
    return md?.content ?? '';
  }

  it('embeds the CLI-native resume command in a code block when provided', () => {
    const card = parse(buildSessionClosedCard(
      'sess-1', 'om_root', 'My topic', 'claude-code', '/srv/app',
      'claude --resume cli-99',
    ));
    const md = findMarkdownContent(card);
    expect(md).toContain('claude --resume cli-99');
    // Code-fenced so users can long-press to copy in Lark
    expect(md).toMatch(/```\nclaude --resume cli-99\n```/);
    // Must NOT print the legacy `botmux resume <id>` text — that command
    // re-enables the bridge in botmux but is not the CLI-native resume the
    // user asked for.
    expect(md).not.toContain('botmux resume');
  });

  it('renders the working dir line', () => {
    const card = parse(buildSessionClosedCard(
      'sess-2', 'om_root', '', 'codex', '/proj/x',
      'codex resume cdx-uuid',
    ));
    expect(findMarkdownContent(card)).toContain('/proj/x');
  });

  it('shows a fallback note when the CLI cannot resume from CLI args (e.g. opencode)', () => {
    const card = parse(buildSessionClosedCard(
      'sess-3', 'om_root', 'topic', 'opencode', undefined, null,
    ));
    const md = findMarkdownContent(card);
    expect(md).toContain('不支持');
    expect(md).not.toMatch(/```/);
  });

  it('warns that resume starts a FRESH session when resumeStartsFresh is set', () => {
    // Copilot/Kimi without a persisted cliSessionId: resuming reactivates the
    // topic route, but the next spawn starts a fresh session — the card must
    // not imply history is restored.
    const card = parse(buildSessionClosedCard(
      'sess-fresh', 'om_root', 'topic', 'copilot', undefined, null, 'zh', undefined, true,
    ));
    const md = findMarkdownContent(card);
    expect(md).toContain('新起干净会话');
    expect(md).toContain('重新激活');
    // The generic "可在飞书内 resume" line must NOT appear — it implies the
    // CLI history comes back.
    expect(md).not.toContain('可在飞书内 resume');
    expect(md).not.toMatch(/```/);
  });

  it('does not show the fresh-session warning when a precise resume command exists', () => {
    // resumeStartsFresh is only meaningful in the no-command branch; with a
    // precise command the history really will be restored.
    const card = parse(buildSessionClosedCard(
      'sess-cmd', 'om_root', 'topic', 'cursor', undefined,
      'cursor-agent --resume chat-1', 'zh', undefined, true,
    ));
    const md = findMarkdownContent(card);
    expect(md).toContain('cursor-agent --resume chat-1');
    expect(md).not.toContain('新起干净会话');
  });

  it('emits a Resume button targeting the closed sessionId', () => {
    const card = parse(buildSessionClosedCard(
      'sess-4', 'om_root_X', 'topic', 'claude-code', undefined,
      'claude --resume sess-4',
    ));
    const action = card.elements.find((e: any) => e.tag === 'action');
    const resumeBtn = action.actions.find((a: any) => a.value?.action === 'resume');
    expect(resumeBtn).toBeDefined();
    expect(resumeBtn.value.session_id).toBe('sess-4');
    expect(resumeBtn.value.root_id).toBe('om_root_X');
    expect(resumeBtn.type).toBe('primary');
  });

  it('keeps Resume available for a closed remote session', () => {
    const card = parse(buildSessionClosedCard(
      'sess-remote', 'om_root_remote', 'remote topic', 'remote-runner', '/srv/app',
      null, 'en', 'Remote Runner', false,
    ));
    const action = card.elements.find((element: any) => element.tag === 'action');
    const resumeBtn = action.actions.find((item: any) => item.value?.action === 'resume');
    expect(resumeBtn).toBeDefined();
    expect(resumeBtn.value.session_id).toBe('sess-remote');
    expect(resumeBtn.type).toBe('primary');
  });

  it('escapes a configured runtime name in markdown copy', () => {
    const card = parse(buildSessionClosedCard(
      'sess-5', 'om_root', '', 'codex', undefined, null, 'en',
      'Vendor [Codex] <at id=ou_fake></at>',
    ));
    const md = findMarkdownContent(card);
    expect(md).toContain('Vendor \\[Codex\\] \\<at id=ou\\_fake\\>\\</at\\>');
    expect(md).not.toContain('<at id=ou_fake>');
  });
});

describe('buildRelayPickerCard', () => {
  // Helpers that walk past the search-form prefix to find session
  // interactive_containers regardless of how the picker layout evolves.
  function containers(card: any): any[] {
    return card.body.elements.filter((e: any) => e.tag === 'interactive_container');
  }
  function searchInput(card: any): any | undefined {
    return card.body.elements.find((e: any) => e.tag === 'input' && e.name === 'search');
  }
  function confirmButton(card: any): any | undefined {
    for (const e of card.body.elements) {
      if (e.tag !== 'column_set') continue;
      const btn = e.columns?.[0]?.elements?.[0];
      if (btn?.tag === 'button' && btn?.behaviors?.[0]?.value?.action === 'relay_confirm') return btn;
    }
    return undefined;
  }

  function fixtureEntries(n: number): RelayPickerEntry[] {
    return Array.from({ length: n }, (_, i) => ({
      sessionId: `sess-${i + 1}`,
      chatLabel: `Chat ${i + 1}`,
      title: `session ${i + 1}`,
      chatMode: 'group' as const,
      lastMessageAt: Date.now() - (i + 1) * 60_000,
    }));
  }

  it('uses Lark v2 schema (schema: 2.0) with a body.elements array', () => {
    const card = parse(buildRelayPickerCard([], 'oc_target', 'om_target_root', 'ou_invoker_test'));
    expect(card.schema).toBe('2.0');
    expect(card.body.elements).toBeDefined();
  });

  it('always renders the search input at the top with auto-submit behavior, even when entry list is empty', () => {
    const card = parse(buildRelayPickerCard([], 'oc_target', 'om_target_root', 'ou_invoker_test'));
    const input = searchInput(card);
    expect(input).toBeDefined();
    // v2 input.behaviors fires on Enter / submit icon click — no separate
    // 搜索 button needed (used to render as "..." in cramped column).
    expect(input.behaviors).toHaveLength(1);
    expect(input.behaviors[0].type).toBe('callback');
    expect(input.behaviors[0].value.action).toBe('relay_search');
    expect(input.behaviors[0].value.target_chat_id).toBe('oc_target');
  });

  it('carries target_scope in interactive values (defaults to chat, thread when passed)', () => {
    // Default → chat-scope (legacy普通群-flat behavior).
    const flat = parse(buildRelayPickerCard(fixtureEntries(1), 'oc_target', 'oc_target', 'ou_invoker_test'));
    expect(searchInput(flat).behaviors[0].value.target_scope).toBe('chat');
    expect(containers(flat)[0].behaviors[0].value.target_scope).toBe('chat');
    // Explicit thread → carried through so the confirm handler routes 话题.
    const topic = parse(buildRelayPickerCard(fixtureEntries(1), 'oc_target', 'om_topic_root', 'ou_invoker_test', undefined, undefined, 'thread'));
    expect(searchInput(topic).behaviors[0].value.target_scope).toBe('thread');
    expect(containers(topic)[0].behaviors[0].value.target_scope).toBe('thread');
    expect(containers(topic)[0].behaviors[0].value.root_id).toBe('om_topic_root');
  });

  it('carries target_chat_type in interactive values (defaults to group, p2p when passed) and swaps DM copy', () => {
    // Default → group (legacy behavior + legacy cards).
    const grp = parse(buildRelayPickerCard(fixtureEntries(1), 'oc_target', 'oc_target', 'ou_invoker_test'));
    expect(searchInput(grp).behaviors[0].value.target_chat_type).toBe('group');
    expect(containers(grp)[0].behaviors[0].value.target_chat_type).toBe('group');
    expect(grp.header.title.content).toMatch(/本群|this group/);
    // p2p → carried through so relay_confirm flips the session chatType; the
    // header + confirm copy switch to the DM variants.
    const dm = parse(buildRelayPickerCard(fixtureEntries(1), 'oc_dm', 'om_dm_root', 'ou_invoker_test', undefined, { selectedSessionId: fixtureEntries(1)[0].sessionId }, 'thread', 'p2p'));
    expect(searchInput(dm).behaviors[0].value.target_chat_type).toBe('p2p');
    expect(containers(dm)[0].behaviors[0].value.target_chat_type).toBe('p2p');
    expect(dm.header.title.content).toMatch(/单聊|DM/);
    const confirmBtn = JSON.stringify(dm.body.elements);
    expect(confirmBtn).toMatch(/接力到本单聊|into this DM/);
  });

  it('carries visibility in interactive values (defaults to public, private when passed)', () => {
    // Default → public (legacy visible-to-all picker).
    const pub = parse(buildRelayPickerCard(fixtureEntries(2), 'oc_target', 'oc_target', 'ou_invoker_test'));
    expect(searchInput(pub).behaviors[0].value.visibility).toBe('public');
    expect(containers(pub)[0].behaviors[0].value.visibility).toBe('public');
    // Explicit private → carried on every interactive value (search / select /
    // page / confirm) so the re-render handler knows to delete+resend an
    // ephemeral card instead of returning a body for in-place patch.
    const priv = parse(buildRelayPickerCard(
      fixtureEntries(2), 'oc_target', 'oc_target', 'ou_invoker_test',
      undefined, { selectedSessionId: 'sess-1' }, 'chat', 'group', 'private',
    ));
    expect(searchInput(priv).behaviors[0].value.visibility).toBe('private');
    expect(containers(priv)[0].behaviors[0].value.visibility).toBe('private');
    expect(confirmButton(priv)?.behaviors?.[0]?.value?.visibility).toBe('private');
  });

  it('renders "no relayable sessions" notice when entries empty (form still shown)', () => {
    const card = parse(buildRelayPickerCard([], 'oc_target', 'om_target_root', 'ou_invoker_test'));
    const md = card.body.elements.find((e: any) => e.tag === 'markdown');
    expect(md.content).toMatch(/没有可接力|No relayable/);
    expect(containers(card)).toHaveLength(0);
  });

  it('paginates: 12 entries renders only the first 5 by default + paginator row', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(12), 'oc_target', 'om_target_root', 'ou_invoker_test'));
    expect(containers(card)).toHaveLength(5);
    expect(containers(card)[0].behaviors[0].value.session_id).toBe('sess-1');
    expect(containers(card)[4].behaviors[0].value.session_id).toBe('sess-5');

    // Paginator column_set with prev/next buttons.
    const paginator = card.body.elements.find((e: any) =>
      e.tag === 'column_set'
      && e.columns?.some((c: any) => c.elements?.[0]?.behaviors?.[0]?.value?.action === 'relay_page'));
    expect(paginator).toBeDefined();
    const prev = paginator.columns[0].elements[0];
    const next = paginator.columns[2].elements[0];
    expect(prev.disabled).toBe(true);  // on page 0
    expect(next.disabled).toBe(false);
    expect(next.behaviors[0].value.page).toBe(1);
  });

  it('jumping to page 2 (0-indexed) shows entries 11–12, next button disabled', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(12), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { page: 2 }));
    const c = containers(card);
    expect(c).toHaveLength(2); // 12 - 10 = 2 on the last page
    expect(c[0].behaviors[0].value.session_id).toBe('sess-11');
    const paginator = card.body.elements.find((e: any) =>
      e.tag === 'column_set'
      && e.columns?.some((cc: any) => cc.elements?.[0]?.behaviors?.[0]?.value?.action === 'relay_page'));
    expect(paginator.columns[2].elements[0].disabled).toBe(true);
  });

  it('hides paginator when entries fit on a single page', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test'));
    const hasPaginator = card.body.elements.some((e: any) =>
      e.tag === 'column_set'
      && e.columns?.some((c: any) => c.elements?.[0]?.behaviors?.[0]?.value?.action === 'relay_page'));
    expect(hasPaginator).toBe(false);
  });

  it('filters by case-insensitive substring match on title / chatLabel / cwd / cliId', () => {
    const entries: RelayPickerEntry[] = [
      { sessionId: 's1', chatLabel: 'Project Alpha', title: 'PR review',  chatMode: 'group', workingDir: '/work/api' },
      { sessionId: 's2', chatLabel: 'Team docs',     title: 'docs sync',  chatMode: 'group', workingDir: '/work/docs' },
      { sessionId: 's3', chatLabel: 'Marketing',     title: 'launch plan', chatMode: 'group', workingDir: '/work/marketing' },
    ];
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: 'docs' }));
    const c = containers(card);
    expect(c).toHaveLength(1);
    expect(c[0].behaviors[0].value.session_id).toBe('s2');
  });

  it('shows "no matches" notice when search filters everything out', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: 'xyz_no_match' }));
    expect(containers(card)).toHaveLength(0);
    const allMd = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(allMd).toMatch(/没有匹配|No sessions match/);
  });

  // Regression: the no-match card used to dead-end — the only way back was to
  // clear the input and submit '', which Lark doesn't fire. A clear-search
  // button re-fires relay_search without input_value, so the handler resolves
  // the query to '' and re-renders the full list.
  it('offers a clear-search button on no match that re-fires relay_search', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: 'ja' }));
    const buttons = card.body.elements.filter((e: any) => e.tag === 'button');
    expect(buttons).toHaveLength(1);
    const v = buttons[0].behaviors[0].value;
    expect(v.action).toBe('relay_search');
    expect(v.target_chat_id).toBe('oc_t');
    expect(v.root_id).toBe('om_r');
    expect(v.invoker_open_id).toBe('ou_invoker_test');
    expect(v.selected).toBe('');
    // Not shown when the search has hits.
    const hit = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: 'session 1' }));
    expect(hit.body.elements.filter((e: any) => e.tag === 'button')).toHaveLength(0);
  });

  it('escapes the echoed search query in the no-match message', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(1), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: '![x](http://evil/b)' }));
    const allMd = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(allMd).toContain('\\[x\\]');
    expect(allMd).not.toContain('![x](');
  });

  // Regression (申晗现场): a p2p entry's chatLabel is the raw DM chatId while
  // the card RENDERS the「单聊」literal — searching by the label the user sees
  // must find the entry, not return「没有匹配」. The DM was also buried on
  // page ~6 of 38 sessions, so search is the only realistic way to reach it.
  it('search by the rendered p2p location label (单聊/私聊/dm) finds DM entries', () => {
    const entries: RelayPickerEntry[] = [
      { sessionId: 's-dm', chatLabel: 'oc_raw_dm_chat_id', title: '看一下Master分支', chatMode: 'p2p', workingDir: '/work/api' },
      { sessionId: 's-grp', chatLabel: 'Project Alpha', title: 'PR review', chatMode: 'group', workingDir: '/work/api' },
    ];
    for (const q of ['单聊', '私聊', 'dm', 'p2p']) {
      const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: q }));
      const c = containers(card);
      expect(c, `query "${q}" should match the DM entry`).toHaveLength(1);
      expect(c[0].behaviors[0].value.session_id).toBe('s-dm');
    }
    // Group entries must NOT gain the aliases — searching 单聊 excludes them.
    const grpOnly = parse(buildRelayPickerCard(entries.slice(1), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { searchQuery: '单聊' }));
    expect(containers(grpOnly)).toHaveLength(0);
  });

  it('selection highlights the chosen card and appends a confirm button', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { selectedSessionId: 'sess-2' }));
    const c = containers(card);
    expect(c[0].background_style).toBe('default');
    expect(c[1].background_style).toBe('laser');
    expect(c[2].background_style).toBe('default');

    const btn = confirmButton(card);
    expect(btn).toBeDefined();
    expect(btn.behaviors[0].value.session_id).toBe('sess-2');
  });

  it('renders a disabled "running" button (no confirm action) when the selected session is mid-turn', () => {
    const entries = fixtureEntries(3);
    entries[1] = { ...entries[1], running: true }; // sess-2 is mid-turn
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test', undefined, { selectedSessionId: 'sess-2' }));

    // No clickable confirm button (it carries no relay_confirm action).
    expect(confirmButton(card)).toBeUndefined();

    // Instead a disabled button with the "running" label exists.
    let disabledBtn: any;
    for (const e of card.body.elements) {
      if (e.tag !== 'column_set') continue;
      const btn = e.columns?.[0]?.elements?.[0];
      if (btn?.tag === 'button' && btn?.disabled === true && !btn?.behaviors) { disabledBtn = btn; break; }
    }
    expect(disabledBtn).toBeDefined();
    expect(disabledBtn.text.content).toMatch(/运行中|running/i);
  });

  it('renders the normal clickable confirm button when the selected session is NOT running', () => {
    const entries = fixtureEntries(3);
    entries[1] = { ...entries[1], running: false };
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test', undefined, { selectedSessionId: 'sess-2' }));
    const btn = confirmButton(card);
    expect(btn).toBeDefined();
    expect(btn.behaviors[0].value.session_id).toBe('sess-2');
  });

  it('falls back to no-confirm state if selectedSessionId is filtered out', () => {
    const card = parse(buildRelayPickerCard(fixtureEntries(3), 'oc_t', 'om_r', 'ou_invoker_test', undefined, { selectedSessionId: 'sess-vanished' }));
    expect(confirmButton(card)).toBeUndefined();
    // Hint markdown should still be there.
    const allMd = card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content).join('\n');
    expect(allMd).toMatch(/点击上方|Tap any/);
  });

  it('container markdown shows title / status / type / location / time on five labelled lines', () => {
    const entries: RelayPickerEntry[] = [
      { sessionId: 'sess-1', chatLabel: 'Project Alpha 讨论群', title: 'fix the deadlock bug', chatMode: 'group', lastMessageAt: Date.now() - 60_000 },
    ];
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test'));
    const md = containers(card)[0].elements[0].content;
    const lines = md.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatch(/^\*\*fix the deadlock bug\*\*$/);
    // Status line — idle by default (no `running` flag on the fixture).
    expect(lines[1]).toMatch(/^(状态|Status): (⚪ 空闲|⚪ Idle)$/);
    expect(lines[2]).toMatch(/^(类型|Type): (普通群|group chat)$/);
    expect(lines[3]).toMatch(/(位置|Where): Project Alpha 讨论群/);
    expect(lines[4]).toMatch(/(活跃|Active): /);
  });

  it('status line shows 运行中 / Running for a session flagged running', () => {
    const entries: RelayPickerEntry[] = [
      { sessionId: 'sess-1', chatLabel: 'Chat', title: 'busy task', chatMode: 'group', running: true },
    ];
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test'));
    const md = containers(card)[0].elements[0].content;
    expect(md).toMatch(/(状态|Status): 🟢 (运行中|Running)/);
  });

  it('uses "单聊" / "direct message" as the location for p2p, ignoring chatLabel', () => {
    const entries: RelayPickerEntry[] = [
      { sessionId: 'sess-p2p', chatLabel: 'some_p2p_chat_id', title: 'private chat', chatMode: 'p2p' },
    ];
    const card = parse(buildRelayPickerCard(entries, 'oc_t', 'om_r', 'ou_invoker_test'));
    const md = containers(card)[0].elements[0].content;
    expect(md).toMatch(/(类型|Type): (单聊|direct message)/);
    expect(md).toMatch(/(位置|Where): (单聊|direct message)/);
    expect(md).not.toContain('some_p2p_chat_id');
  });

  it('embeds invoker_open_id into every interactive button value (owner-only guard)', () => {
    // Card-handler refuses re-renders / confirms when the clicker's open_id
    // disagrees with the invoker_open_id carried in the value. To make that
    // work, every clickable element here must stamp the invoker into its
    // callback `value` — search input, session containers, paginator
    // buttons, confirm button. Skipping any one would leave a click path
    // unprotected.
    const card = parse(buildRelayPickerCard(
      fixtureEntries(12), 'oc_t', 'om_r', 'ou_specific_invoker',
      undefined, { selectedSessionId: 'sess-1' },
    ));

    // Collect every `value` object on any button/container/input by walking
    // the card tree; verify each one carries invoker_open_id.
    const values: any[] = [];
    const walk = (node: any) => {
      if (!node) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (typeof node !== 'object') return;
      if (node.behaviors) for (const b of node.behaviors) if (b.value) values.push(b.value);
      if (node.value && typeof node.value === 'object' && (node.value as any).action) values.push(node.value);
      for (const v of Object.values(node)) walk(v);
    };
    walk(card);
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) {
      expect(v.invoker_open_id).toBe('ou_specific_invoker');
    }
  });
});

// ─── buildPrivateSnapshotCard (private /card ephemeral snapshot) ─────────────

describe('buildPrivateSnapshotCard', () => {
  const build = (over: Partial<{
    imageKey?: string; screen: string; status: any; usageLimit: any; closeBusy: any;
  }> = {}) => parse(buildPrivateSnapshotCard(
    'https://t.example/ro',
    'my session',
    over.status ?? 'idle',
    'claude-code',
    over.imageKey,
    over.screen ?? '',
    'sess-9',
    'om_anchor',
    'zh',
    over.usageLimit,
    undefined,
    over.closeBusy,
  ));

  function allButtons(card: any): any[] {
    return card.elements
      .filter((e: any) => e.tag === 'action')
      .flatMap((e: any) => e.actions ?? []);
  }

  it('keeps the card under the size budget when the screen holds a huge backtick run', () => {
    for (const screen of ['`'.repeat(36_000), 'a\n' + '`'.repeat(200_000) + '\nb']) {
      const json = buildPrivateSnapshotCard(
        'https://t.example/ro', 'my session', 'idle', 'claude-code', undefined, screen,
        'sess-9', 'om_anchor', 'zh',
      );
      expect(Buffer.byteLength(json, 'utf-8')).toBeLessThan(20_000);
    }
  });

  it('still fences output containing a backtick run so it cannot break out of the code block', () => {
    const card = build({ screen: 'x\n```\n# not a heading\n```\ny' });
    const md = card.elements.find((e: any) => e.tag === 'markdown' && e.content.includes('not a heading')).content;
    const fence = md.match(/^`+/)![0];
    expect(fence.length).toBeGreaterThan(3);
    expect(md.endsWith(fence)).toBe(true);
  });

  it('caps a run of exactly 9 backticks at 8 in the body, keeping a length-9 fence that closes', () => {
    const card = build({ screen: 'a\n' + '`'.repeat(9) });
    const md = card.elements.find((e: any) => e.tag === 'markdown' && e.content.startsWith('`')).content;
    const fence = '`'.repeat(9);
    expect(md.startsWith(fence)).toBe(true);
    expect(md.endsWith(fence)).toBe(true);
    // The capped content sits between the two fences; no run of 9+ survives there.
    const body = md.slice(fence.length, md.length - fence.length);
    const maxBodyRun = (body.match(/`+/g) ?? []).reduce((m, r) => Math.max(m, r.length), 0);
    expect(maxBodyRun).toBe(8);
  });

  it('stays bounded when a huge backtick run is the final line and truncation keeps its tail', () => {
    // The run is the LAST line: once truncateContent preserves an oversized
    // line's tail, dropping the cap would keep ~50k ticks and the two
    // maxRun+1 fences would push the card past Feishu's size limit.
    const json = buildPrivateSnapshotCard(
      'https://t.example/ro', 'my session', 'idle', 'claude-code', undefined,
      'a\n' + '`'.repeat(200_000),
      'sess-9', 'om_anchor', 'zh',
    );
    expect(Buffer.byteLength(json, 'utf-8')).toBeLessThan(20_000);
  });

  it('bounds whole card size under Feishu limit when content is densely packed with quotes or backslashes (#2929)', () => {
    // 50,000 quotes or backslashes: before fix, raw byte length was ~50 KB but
    // JSON escaping doubled it to ~100 KB, pushing the whole card to ~101 KB (near the ~109 KB limit).
    // With JSON-escaped budgeting, whole card size stays safely bounded.
    for (const denseChar of ['"', '\\']) {
      const dense = denseChar.repeat(50_000);
      const json = buildPrivateSnapshotCard(
        'https://t.example/ro', 'my session', 'idle', 'claude-code', undefined,
        dense,
        'sess-9', 'om_anchor', 'zh',
      );
      const byteLen = Buffer.byteLength(json, 'utf-8');
      expect(byteLen).toBeLessThanOrEqual(60_000);
    }
  });

  it('does not opt private one-shot snapshots into shared PATCH updates', () => {
    expect(build().config.update_multi).toBeUndefined();
  });

  it('exposes open-terminal link, get_write_link, close for non-Codex/TRAE sessions, with no patch-driven controls', () => {
    const card = build({ screen: 'hello' });
    const btns = allButtons(card);
    const actions = btns.map((b: any) => b.value?.action).filter(Boolean);
    expect(actions.sort()).toEqual(['close', 'get_write_link']);
    // open-terminal is a URL button (no callback action)
    const link = btns.find((b: any) => b.multi_url);
    expectDirectUrl(link.multi_url.url, 'https://t.example/ro');
    expectDirectUrl(link.multi_url.pc_url, 'https://t.example/ro');
    expect(link.multi_url.android_url).toBe('https://t.example/ro');
    expect(link.multi_url.ios_url).toBe('https://t.example/ro');
    // none of the patch-driven / quick-key controls leak in
    for (const bad of ['toggle_display', 'export_text', 'refresh_screenshot', 'term_action']) {
      expect(actions).not.toContain(bad);
    }
  });

  it('does not add Open Codex to private snapshots for codex sessions', () => {
    enableLocalCliOpen();
    const card = parse(buildPrivateSnapshotCard(
      'https://t.example/ro',
      'my session',
      'idle',
      'codex',
      undefined,
      'hello',
      'sess-9',
      'om_anchor',
      'en',
    ));
    const btns = allButtons(card);
    expect(btns.some((b: any) => b.value?.action === 'open_local_cli')).toBe(false);
    expect(btns.map((b: any) => b.value?.action ?? 'url')).toEqual(['url', 'get_write_link', 'close']);
  });

  it('uses a configured runtime name in the private snapshot header', () => {
    const card = parse(buildPrivateSnapshotCard(
      'https://t.example/ro', 'my session', 'idle', 'codex', undefined, 'hello',
      'sess-9', 'om_anchor', 'en', undefined, 'Vendor Codex',
    ));
    expect(card.header.title.content).toContain('Vendor Codex');
  });

  it('keeps the snapshot and close control but hides terminal links when unavailable', () => {
    const card = parse(buildPrivateSnapshotCard(
      '', 'my session', 'idle', 'codex', undefined, 'plain zmx history',
      'sess-9', 'om_anchor', 'en',
    ));
    const btns = allButtons(card);

    expect(btns.map((b: any) => b.value?.action ?? 'url')).toEqual(['close']);
    expect(JSON.stringify(card)).toContain('plain zmx history');
    expect(JSON.stringify(card)).toContain('static snapshot');
    expect(JSON.stringify(card)).not.toContain('Open Web Terminal');
  });

  it('callback buttons carry root_id/session_id/cli_id for handler resolution', () => {
    const card = build({ screen: 'x' });
    const btns = allButtons(card);
    for (const action of ['get_write_link', 'close']) {
      const b = btns.find((x: any) => x.value?.action === action);
      expect(b.value).toMatchObject({ root_id: 'om_anchor', session_id: 'sess-9', cli_id: 'claude-code' });
    }
  });

  it("pins visibility:'private' on callback buttons so close stays ephemeral if privateCard is later turned off", () => {
    const card = build({ screen: 'x' });
    const btns = allButtons(card);
    const closeBtn = btns.find((b: any) => b.value?.action === 'close');
    expect(closeBtn.value.visibility).toBe('private');
  });

  it('uses native confirmation for a busy private snapshot and leaves idle close one-click', () => {
    const idleClose = allButtons(build({ status: 'idle' }))
      .find((button: any) => button.value?.action === 'close');
    expect(idleClose.value.confirm_busy).toBeUndefined();
    expect(idleClose.confirm).toBeUndefined();

    const close = allButtons(build({
      status: 'idle',
      closeBusy: { mainTurn: false, queuedInput: true, backgroundTasks: 2 },
    })).find((button: any) => button.value?.action === 'close');
    expect(close.value).toMatchObject({ confirm_busy: '1', visibility: 'private' });
    expect(close.confirm).toBeDefined();
  });

  it('never embeds a writable terminal link', () => {
    const json = buildPrivateSnapshotCard('https://t.example/ro', 't', 'idle', 'claude-code', undefined, 'tok-bearing-content', 'sess-9', 'om_anchor', 'zh');
    // only the read-only URL appears; no second token-bearing markdown link
    const mdLinks = JSON.parse(json).elements.filter((e: any) => e.tag === 'markdown');
    expect(mdLinks.every((m: any) => !m.content.includes('?token='))).toBe(true);
  });

  it('renders a code-block text fallback when there is no screenshot', () => {
    const card = build({ screen: 'line1\nline2\n$ done' });
    const md = card.elements.find((e: any) => e.tag === 'markdown' && /```/.test(e.content));
    expect(md).toBeDefined();
    expect(md.content).toContain('line1');
    expect(md.content).toContain('$ done');
  });

  it('renders the screenshot (no text block) when an imageKey is present', () => {
    const card = build({ imageKey: 'img_v2_abc', screen: 'should-not-render' });
    const img = card.elements.find((e: any) => e.tag === 'img');
    expect(img.img_key).toBe('img_v2_abc');
    const codeMd = card.elements.find((e: any) => e.tag === 'markdown' && /```/.test(e.content));
    expect(codeMd).toBeUndefined();
  });

  it('omits the body entirely when there is neither screenshot nor screen text', () => {
    const card = build({ screen: '   \n  ' });
    expect(card.elements.find((e: any) => e.tag === 'img')).toBeUndefined();
    expect(card.elements.find((e: any) => e.tag === 'markdown' && /```/.test(e.content))).toBeUndefined();
  });

  it('uses a fence longer than any backtick run in the content', () => {
    const card = build({ screen: 'a\n```\nfenced\n```\nb' });
    const md = card.elements.find((e: any) => e.tag === 'markdown' && /`{4,}/.test(e.content));
    // content has a ``` run → fence must be at least 4 backticks
    expect(md).toBeDefined();
    expect(md.content.startsWith('````')).toBe(true);
  });

  it('marks the header with the private lock glyph and carries the private note', () => {
    const card = build({ screen: 'x' });
    expect(card.header.title.content.startsWith('🔒')).toBe(true);
    const note = card.elements.find((e: any) => e.tag === 'note');
    expect(JSON.stringify(note)).toContain('🔒');
  });
});

describe('terminal-key grid (collapsed by default, toggle-gated)', () => {
  /** The 11 quick-action buttons only make sense with a local terminal. */
  const KEY_LABELS = ['×', '^C', '⇥', '␣', '↵', '←', '↑', '↓', '→'];
  const HALF_LABELS = ['▲', '▼'];

  function cardFor(cliId: 'claude-code' | 'riff' | 'mojo', keysPanelOpen = false): any {
    return parse(buildStreamingCard(
      'sid-1', 'om-1', '', 'title', 'screen', 'idle' as never,
      cliId as never,
      'screenshot' as never,
      undefined, undefined, false, false, undefined, undefined, undefined, false,
      undefined, undefined, undefined, undefined, undefined, [], false, undefined, keysPanelOpen,
    ));
  }

  function renderedKeyLabels(card: any): string[] {
    return allButtons(card)
      .filter((b: any) => b.value?.action === 'term_action')
      .map((b: any) => b.text.content);
  }

  it('hides the grid behind the toggle while collapsed, even for a local CLI', () => {
    const card = cardFor('claude-code');
    expect(renderedKeyLabels(card)).toEqual([]);
    const toggle = allButtons(card).find((b: any) => b.value?.action === 'toggle_keys_panel');
    expect(toggle).toBeDefined();
    expect(toggle.text.content).toContain('终端按键');
  });

  it('renders all 11 keys in three column_set rows sized so labels never ellipsize', () => {
    const card = cardFor('claude-code', true);
    const labels = renderedKeyLabels(card);
    for (const l of [...KEY_LABELS, ...HALF_LABELS]) expect(labels).toContain(l);
    expect(labels).toHaveLength(11);
    // 5 + 4 + 2 weighted rows: no row exceeds five columns, and the long
    // The half-page glyphs each get a half-width column instead of a 1/6 sliver.
    const grids = card.elements.filter((e: any) => e.tag === 'column_set');
    expect(grids).toHaveLength(3);
    expect(grids.map((g: any) => g.columns.length)).toEqual([5, 4, 2]);
    for (const col of grids.flatMap((g: any) => g.columns)) {
      expect(col.width).toBe('weighted');
      expect(col.elements[0].width).toBe('fill');
    }
  });

  it('keeps terminal keys available without a local-state toggle in primary mode', () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    try {
      const card = cardFor('claude-code');
      expect(renderedKeyLabels(card)).toHaveLength(11);
      expect(allButtons(card).some((button: any) => button.value?.action === 'toggle_keys_panel')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  for (const cliId of ['riff', 'mojo'] as const) {
    it(`renders neither toggle nor grid for the remote backend ${cliId}`, () => {
      // A remote backend has no terminal to drive, so these clicks are silently
      // inert. The gate consults the REMOTE_CLI_IDS leaf, so the next remote
      // CLI cannot regress this the same way.
      const collapsed = cardFor(cliId);
      const expanded = cardFor(cliId, true);
      for (const card of [collapsed, expanded]) {
        expect(renderedKeyLabels(card)).toEqual([]);
        expect(allButtons(card).some((b: any) => b.value?.action === 'toggle_keys_panel')).toBe(false);
      }
    });
  }
});

describe('truncateContent single oversized line', () => {
  it('keeps the tail of a newline-free blob within budget', async () => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    const out = truncateContent('a'.repeat(300_000) + 'END', 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out.endsWith('a'.repeat(900) + 'END')).toBe(true);
  });

  it.each(['\n', '\r\n', '\n\n'])('still keeps content when the blob ends with %j', async (eol) => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    const out = truncateContent('a'.repeat(300_000) + 'END' + eol, 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out).toContain('a'.repeat(900) + 'END');
  });

  it('keeps the oversized last line even when short lines precede it', async () => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    const out = truncateContent('head\nmid\n' + 'b'.repeat(5000) + 'END', 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out.endsWith('b'.repeat(900) + 'END')).toBe(true);
    expect(out).not.toContain('head');
  });

  it('does not split multibyte characters when cutting a long line', async () => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    const out = truncateContent('中'.repeat(5000) + '尾', 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out).not.toContain('\uFFFD');
    expect(out.endsWith('尾')).toBe(true);
  });

  it('keeps the whole fitted last non-blank line pushed out by trailing newlines', async () => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    // The 600-byte non-blank line fits within the 970-byte body budget, but the
    // 401 trailing newlines push total size to 1001, so line bisection leaves
    // only blank lines. The line must be kept in full: a negative byte offset
    // (600 - 970) must clamp to 0, not slice off the line's head.
    const out = truncateContent('x'.repeat(600) + '\n'.repeat(401), 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out.split('\n')[1]).toBe('x'.repeat(600));
  });

  it('skips whitespace-only (not just empty) lines when picking the tail line', async () => {
    const { truncateContent } = await import('../src/im/lark/card-builder.js');
    // After split('\n') the final element is spaces, not an empty string. The
    // reverse scan must trim() candidates, otherwise the body is blank again.
    const out = truncateContent('y'.repeat(3000) + '\n   ', 'zh', 1000);
    expect(Buffer.byteLength(out, 'utf-8')).toBeLessThanOrEqual(1000);
    expect(out.split('\n')[1]).toBe('y'.repeat(970));
  });

  it('budget accounts for JSON escape expansion for quote- and backslash-dense input (#2929)', async () => {
    const { truncateContent, jsonEscapedByteLength } = await import('../src/im/lark/card-builder.js');
    const maxBytes = 1000;
    for (const denseChar of ['"', '\\']) {
      const out = truncateContent(denseChar.repeat(5000), 'zh', maxBytes);
      expect(jsonEscapedByteLength(out)).toBeLessThanOrEqual(maxBytes);
    }
  });
});

describe('truncateContent JSON-escape byte budget across lines (#2929)', () => {
  it.each(['"', '\\'])('accounts for escape expansion when line-bisecting %j-dense multi-line input', async (denseChar) => {
    const { truncateContent, jsonEscapedByteLength } = await import('../src/im/lark/card-builder.js');
    const maxBytes = 1000;
    // 20 lines × 80 escape-doubled chars: 1600 raw bytes but ~3200 JSON-escaped.
    // Newlines force the LINE bisection path; the single-line cases above only
    // exercise the single-oversized-line char fallback, so reverting the line
    // predicate to raw byte length survives those but must fail here.
    const content = Array.from({ length: 20 }, () => denseChar.repeat(80)).join('\n');
    const out = truncateContent(content, 'zh', maxBytes);
    expect(jsonEscapedByteLength(out)).toBeLessThanOrEqual(maxBytes);
    // Tail is retained rather than the output collapsing to just the prefix.
    expect(out.endsWith(denseChar)).toBe(true);
  });
});
