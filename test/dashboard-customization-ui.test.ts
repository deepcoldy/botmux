/**
 * Customization center workbench: scenario activity, collapsed alternatives,
 * live drafts, cross-stage search, and the pre-existing Skill editor flows.
 */
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { CustomizationPage } from '../src/dashboard/web/customization-page.js';
import { scenarioPatchForFragment } from '../src/dashboard/web/customization-scenario.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';

vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => false) }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const zh = (factory: string, override: string | null = null) => ({
  locales: { zh: { factory, override }, en: { factory, override: null } },
});

const snapshot = {
  enabled: true,
  stages: [
    { id: 'new', label: '会话开始', blurb: 'BLURB-NEW' },
    { id: 'followup', label: '每条新消息', blurb: 'BLURB-FOLLOWUP' },
    { id: 'send', label: '发送之后', blurb: 'BLURB-SEND' },
  ],
  blocks: [
    { id: 'routing_system', label: '系统提示路径 · 路由规则', hint: 'HINT-ROUTING' },
    { id: 'attachments', label: '<attachments> 附件查看提示', hint: 'HINT-ATTACH' },
    { id: 'followup', label: '<botmux_reminder> Per-Turn 系统提醒' },
    { id: 'send_feedback', label: 'send 成功后的终端回显' },
  ],
  fragments: [
    { key: 'ai.routing.intro', block: 'routing_system', stage: 'new', label: '开场说明', kind: 'editable', ...zh('FACTORY-INTRO') },
    { key: 'ai.routing.intro_transcript', block: 'routing_system', stage: 'new', label: '开场说明（transcript）', kind: 'editable', ...zh('FACTORY-TRANSCRIPT') },
    {
      key: 'ai.routing.no_visible_output_ok', block: 'routing_system', stage: 'new',
      label: '防重发提示', kind: 'conditional', gate: 'dashboard.noVisibleOutputHint',
      gateLabel: 'GATE-NOOUTPUT', conditionForced: null, ...zh('FACTORY-COND'),
    },
    {
      key: 'ai.attach.hint', block: 'attachments', stage: 'new', stages: ['followup'],
      label: '附件查看提示', kind: 'editable', gateLabel: 'GATE-ATTACH', ...zh('FACTORY-ATTACH'),
    },
    { key: 'ai.followup.reminder', block: 'followup', stage: 'followup', label: 'Per-Turn 系统提醒（默认内联版）', kind: 'editable', ...zh('FACTORY-REMINDER') },
    { key: 'ai.send.after_success_hint', block: 'send_feedback', stage: 'send', label: 'send 成功回执', kind: 'editable', ...zh('FACTORY-SEND') },
  ],
  skills: [
    { name: 'botmux-send', description: 'send skill', factory: 'SKILL-BODY', override: null, disabled: false },
  ],
  history: [],
};

type Stage = 'new' | 'followup' | 'send';
let previewRequests: Array<{ stage: Stage; scenario: any; draftOverrides: Record<string, string | null>; draftConditions: Record<string, boolean | null> }> = [];
let pendingConditionSave: Promise<Response> | null = null;

function fragmentText(key: string, drafts: Record<string, string | null>): string {
  const fragment = snapshot.fragments.find(item => item.key === key)!;
  const draft = drafts[key];
  if (typeof draft === 'string') return draft;
  if (draft === null) return fragment.locales.zh.factory;
  return fragment.locales.zh.override ?? fragment.locales.zh.factory;
}

function previewFor(input: { stage: Stage; scenario: any; draftOverrides?: Record<string, string | null>; draftConditions?: Record<string, boolean | null> }) {
  const { stage, scenario } = input;
  const drafts = input.draftOverrides ?? {};
  const conditions = input.draftConditions ?? {};
  const belongs = (key: string) => {
    const fragment = snapshot.fragments.find(item => item.key === key)!;
    return fragment.stage === stage || ((fragment as any).stages ?? []).includes(stage);
  };
  const active = (key: string): boolean => {
    if (scenario.promptInjection === 'none') return false;
    switch (key) {
      case 'ai.routing.intro': return stage === 'new' && scenario.cliId === 'claude-code' && scenario.replyDelivery === 'send';
      case 'ai.routing.intro_transcript': return stage === 'new' && scenario.cliId === 'claude-code' && scenario.replyDelivery === 'transcript';
      case 'ai.routing.no_visible_output_ok': return stage === 'new' && (conditions[key] ?? scenario.noVisibleOutputHint) === true;
      case 'ai.attach.hint': return belongs(key) && scenario.attachments === true;
      case 'ai.followup.reminder': return stage === 'followup' && scenario.replyDelivery === 'send';
      case 'ai.send.after_success_hint': return stage === 'send' && scenario.replyDelivery === 'send';
      default: return false;
    }
  };
  const activeKeys = snapshot.fragments.map(fragment => fragment.key).filter(key => belongs(key) && active(key));
  const inactiveReasons = Object.fromEntries(snapshot.fragments.map(fragment => fragment.key).filter(key => belongs(key) && !active(key)).map(key => [key,
    key === 'ai.routing.intro_transcript' ? '当前为标准 send 模式，此为 transcript 版' : `TEST-INACTIVE:${key}`]));
  const text = activeKeys.map(key => fragmentText(key, drafts)).join('\n\n');
  return {
    ok: true, stage, locale: 'zh', scenario, hookMode: stage === 'followup', pathSummary: `PATH:${stage}:${scenario.cliId}:${scenario.replyDelivery}`,
    activeKeys, inactiveReasons,
    channels: text ? [{
      id: `${stage}-preview`, label: `${stage} 最终文本`, channelKind: stage === 'new' ? 'system-prompt' : stage === 'followup' ? 'hook-additional-context' : 'terminal-echo',
      text, charCount: text.length, estTokens: Math.ceil(text.length / 4), fragmentKeys: activeKeys,
    }] : [],
  };
}

function collectText(node: any): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (node.type === 'style') return '';
  if (node.children) return node.children.map(collectText).join(' ');
  return '';
}

let renderer: TestRenderer.ReactTestRenderer;

beforeEach(() => {
  previewRequests = [];
  pendingConditionSave = null;
  globalThis.fetch = vi.fn(async (url: any, init?: any) => {
    const path = String(url);
    if (path === '/api/customization/condition' && pendingConditionSave) return pendingConditionSave;
    if (path === '/api/bots') return new Response(JSON.stringify({ bots: [{
      larkAppId: 'cli_real', botName: 'Real Bot', cliId: 'codex', replyDelivery: 'transcript', promptInjection: 'none',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] }, larkToolBinding: true, summaryMemory: true, summaryMemoryPath: 'BOT.md',
    }] }));
    if (path === '/api/customization/preview') {
      const body = JSON.parse(init.body);
      previewRequests.push(body);
      return new Response(JSON.stringify(previewFor(body)));
    }
    return new Response(JSON.stringify(path.endsWith('/api/customization') ? snapshot : { ok: true, snapshot }));
  }) as any;
});
afterEach(() => {
  void act(() => { renderer?.unmount(); });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  });
}

async function mount() {
  await act(async () => { renderer = TestRenderer.create(createElement(CustomizationPage)); });
  await flush();
  return renderer;
}

async function settlePreview() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 230)); });
  await flush();
}

function text(): string {
  return collectText(renderer.toJSON());
}
function findTab(label: string) {
  return renderer.root.findAllByType('button').find(button => collectText(button).includes(label))!;
}
function row(key: string) {
  return renderer.root.findByProps({ 'data-fragment-key': key });
}
async function openInactive() {
  await act(async () => { renderer.root.findByProps({ className: 'cz-inactive-toggle' }).props.onClick(); });
}

async function openSkillEditor() {
  vi.stubGlobal('window', { setTimeout: () => 0 });
  await mount();
  await act(async () => { findTab('内置 Skill').props.onClick(); });
  await act(async () => { renderer.root.findByProps({ className: 'cz-skill-head' }).props.onClick(); });
  return () => renderer.root.findByType('textarea');
}

describe('customization page scenario workbench', () => {
  it('combines every dimension needed by a conditional branch jump', () => {
    expect(scenarioPatchForFragment('ai.whiteboard.hint_transcript_shell', 'whiteboard_hints')).toEqual({
      cliId: 'codex', envelopeMode: 'inline', replyDelivery: 'transcript', whiteboard: true, promptInjection: 'default',
    });
    expect(scenarioPatchForFragment('xpi.replay.prompt', 'xpi_replay')).toBeNull();
  });

  it('resets zero-injection on every actionable jump so the target can activate', () => {
    // Regression: a jump from promptInjection=none used to keep suppression and
    // the target stayed inactive (Kimi P2-7).
    const patch = scenarioPatchForFragment('ai.routing.intro', 'routing_system');
    expect(patch?.promptInjection).toBe('default');
    // Keys with no dimension rule still offer no jump.
    expect(scenarioPatchForFragment('ai.sender.note', 'senderNote')).toBeNull();
  });

  it('has no legacy per-bot zero-injection picker outside the scenario model', async () => {
    await mount();
    expect(text()).not.toContain('按Bot设置零注入');
    expect(renderer.root.findAll(node => node.props['data-zero-prompt'] !== undefined)).toHaveLength(0);
  });

  it('uses Bot-first dimensions without mixed presets or an internal envelope dropdown', async () => {
    await mount();
    expect(text()).toContain('按 Bot / 运行场景预览');
    expect(text()).toContain('按本机 Bot 查看');
    expect(text()).toContain('更多场景条件（可选）');
    expect(text()).toContain('模拟 Hook 降级为 PTY 内联');
    expect(text()).not.toContain('信封通道');
    expect(renderer.root.findAll(node => node.props['data-scenario-preset'] !== undefined)).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'aria-label': '信封通道' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'aria-label': '目标 CLI' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'aria-label': '聊天场景' })).toBeTruthy();
  });

  it('opens on stage tabs + skills, but only expands fragments active in the current scenario', async () => {
    await mount();
    const rendered = text();
    expect(rendered).toContain('会话开始');
    expect(rendered).toContain('每条新消息');
    expect(rendered).toContain('发送之后');
    expect(rendered).toContain('内置 Skill');
    expect(rendered).toContain('BLURB-NEW');
    expect(rendered.replace(/\s+/g, '')).toContain('当前场景实际注入的片段（1条）');
    expect(rendered).toContain('FACTORY-INTRO');
    expect(rendered).toContain('PATH:new:claude-code:send');
    expect(rendered).not.toContain('FACTORY-TRANSCRIPT');
    expect(rendered).not.toContain('GATE-NOOUTPUT');
    expect(rendered).not.toContain('FACTORY-ATTACH');
    expect(rendered).not.toContain('FACTORY-REMINDER');
    expect(rendered).not.toContain('botmux-send');
  });

  it('keeps mutually-exclusive/conditional branches collapsed with a reason, then jumps to that scenario', async () => {
    await mount();
    await openInactive();
    expect(text()).toContain('当前为标准 send 模式，此为 transcript 版');
    expect(text()).toContain('GATE-NOOUTPUT');
    await act(async () => { row('ai.routing.intro_transcript').findAllByType('button').find(button => collectText(button).includes('切到此场景预览'))!.props.onClick(); });
    await settlePreview();
    expect(previewRequests.at(-1)!.scenario.replyDelivery).toBe('transcript');
    expect(text()).toContain('FACTORY-TRANSCRIPT');
    expect(text()).not.toContain('FACTORY-INTRO');
    expect(row('ai.routing.intro_transcript').props['data-scenario-active']).toBe('true');
  });

  it('exposes the conditional force select inside the inactive drawer', async () => {
    await mount();
    await openInactive();
    const selects = renderer.root.findAllByType('select');
    const condition = selects.find(select => {
      const options = Array.isArray(select.props.children) ? select.props.children : [select.props.children];
      return ['on', 'off', 'default'].every(value => options.map((option: any) => option?.props?.value).includes(value));
    });
    expect(condition).toBeTruthy();
    expect(condition!.props.value).toBe('default');
  });

  it('previews a forced condition while its save is still pending', async () => {
    vi.stubGlobal('window', { setTimeout: () => 0 });
    let resolveSave!: (response: Response) => void;
    pendingConditionSave = new Promise<Response>(resolve => { resolveSave = resolve; });
    await mount();
    await openInactive();
    const select = row('ai.routing.no_visible_output_ok').findByType('select');
    await act(async () => { select.props.onChange({ target: { value: 'on' } }); });
    await settlePreview();
    expect(previewRequests.at(-1)!.draftConditions['ai.routing.no_visible_output_ok']).toBe(true);
    expect(row('ai.routing.no_visible_output_ok').props['data-scenario-active']).toBe('true');
    await act(async () => { resolveSave(new Response(JSON.stringify({ ok: true, snapshot }))); });
    pendingConditionSave = null;
  });

  it('debounces an unsaved text draft into the real preview without saving it', async () => {
    await mount();
    await act(async () => { row('ai.routing.intro').findByProps({ className: 'cz-frag-text' }).props.onClick(); });
    const textarea = row('ai.routing.intro').findByType('textarea');
    await act(async () => { textarea.props.onChange({ target: { value: 'UNSAVED-DRAFT' } }); });
    expect(text()).toContain('含未保存草稿预览');
    await settlePreview();
    expect(previewRequests.at(-1)!.draftOverrides['ai.routing.intro']).toBe('UNSAVED-DRAFT');
    expect(renderer.root.findByProps({ className: 'cz-channel-text' }).props.children).toContain('UNSAVED-DRAFT');
    expect(fetch).not.toHaveBeenCalledWith('/api/customization/prompt', expect.anything());
  });

  it('mirrors placeholder-token insertion into the parent draft so the preview updates', async () => {
    // Regression Kimi P2-8: insertToken only set row-local state, so the live
    // preview kept the old text and the insertion was lost on row unmount.
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const placeholderSnap = {
      ...snapshot,
      fragments: [...snapshot.fragments, {
        key: 'ai.placeholder.demo', block: 'routing_system', stage: 'new', label: '占位片段',
        kind: 'placeholder', placeholders: ['path'], ...zh('FACTORY-PLACEHOLDER {path}'),
      }],
    };
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const path = String(url);
      if (path.includes('/api/customization/preview')) {
        const body = JSON.parse(init.body);
        previewRequests.push(body);
        return new Response(JSON.stringify(previewFor(body)));
      }
      if (path.includes('/api/bots')) return new Response(JSON.stringify({ bots: [] }));
      return new Response(JSON.stringify(path.endsWith('/api/customization') ? placeholderSnap : { ok: true, snapshot: placeholderSnap }));
    }) as any;
    await mount();
    await settlePreview();
    await openInactive();
    const key = 'ai.placeholder.demo';
    await act(async () => { row(key).findByProps({ className: 'cz-frag-text' }).props.onClick(); });
    const tokenButton = row(key).findAllByType('button').find(button => collectText(button).trim() === '{path}')!;
    expect(tokenButton).toBeTruthy();
    await act(async () => { tokenButton.props.onClick(); });
    await settlePreview();
    const draft = previewRequests.at(-1)!.draftOverrides[key] as string;
    expect(draft).toContain('{path}');
    expect(text()).toContain('含未保存草稿预览');
  });

  it('keeps the switch guard after a draft row unmounts via scenario filtering', async () => {
    // Regression Kimi P2-9: unmounting a row cleared its dirty id while the
    // parent still held the draft, so tab switching skipped the discard prompt.
    vi.mocked(confirm).mockClear().mockResolvedValue(false);
    await mount();
    await act(async () => { row('ai.routing.intro').findByProps({ className: 'cz-frag-text' }).props.onClick(); });
    const textarea = row('ai.routing.intro').findByType('textarea');
    await act(async () => { textarea.props.onChange({ target: { value: 'DRAFT-GUARD-X' } }); });
    // Move intro out of the active set (send -> transcript); it leaves the
    // active column and mounts inside the collapsed inactive drawer.
    const delivery = renderer.root.findByProps({ 'aria-label': '回复模式' });
    await act(async () => { delivery.props.onChange({ target: { value: 'transcript' } }); });
    await settlePreview();
    // The row unmounted its editor; the parent draft must still guard navigation.
    await act(async () => { findTab('发送之后').props.onClick(); });
    await flush();
    expect(confirm).toHaveBeenCalled();
  });

  it('applies only the selected real Bot fields to the scenario', async () => {
    await mount();
    const picker = renderer.root.findByProps({ 'aria-label': '按本机 Bot 查看' });
    await act(async () => { picker.props.onChange({ target: { value: 'cli_real' } }); });
    await settlePreview();
    expect(previewRequests.at(-1)!.scenario).toMatchObject({
      cliId: 'codex', replyDelivery: 'transcript', promptInjection: 'none',
      triggerUserAuth: true, larkTool: true, summaryMemory: true, summaryMemoryPath: 'BOT.md',
    });
  });

  it('switches to follow-up without listing inactive cross-stage copies by default', async () => {
    await mount();
    await act(async () => { findTab('每条新消息').props.onClick(); });
    await settlePreview();
    const rendered = text();
    expect(rendered).toContain('BLURB-FOLLOWUP');
    expect(rendered).toContain('FACTORY-REMINDER');
    expect(rendered).not.toContain('FACTORY-ATTACH');
    expect(rendered).not.toContain('FACTORY-INTRO');
  });

  it('marks search hits across stages with the same scenario activity', async () => {
    await mount();
    const search = renderer.root.findAllByType('input').find(input => input.props.type === 'search')!;
    await act(async () => { search.props.onChange({ target: { value: 'FACTORY' } }); });
    await settlePreview();
    expect(new Set(previewRequests.slice(-3).map(request => request.stage))).toEqual(new Set(['new', 'followup', 'send']));
    expect(row('ai.send.after_success_hint').props['data-scenario-active']).toBe('true');
    expect(row('ai.routing.no_visible_output_ok').props['data-scenario-active']).toBe('false');
    expect(text()).toContain('搜索结果');
  });

  it('switches to send and then to the existing Skill tab', async () => {
    await mount();
    await act(async () => { findTab('发送之后').props.onClick(); });
    await settlePreview();
    expect(text()).toContain('FACTORY-SEND');
    expect(text()).not.toContain('FACTORY-REMINDER');
    await act(async () => { findTab('内置 Skill').props.onClick(); });
    expect(text()).toContain('botmux-send');
    expect(text()).toContain('出厂默认');
    expect(text()).not.toContain('BLURB-NEW');
  });
});

describe('customization page existing Skill editor behavior', () => {
  it('restores the factory text in an already-default skill editor after a blank save', async () => {
    const skill = snapshot.skills[0];
    const textarea = await openSkillEditor();
    expect(textarea().props.value).toBe(skill.factory);
    await act(async () => { textarea().props.onChange({ target: { value: '' } }); });
    expect(textarea().props.value).toBe('');
    const save = renderer.root.findByProps({ className: 'cz-skill-body' }).findByType('button');
    await act(async () => { save.props.onClick(); });
    expect(fetch).toHaveBeenCalledWith('/api/customization/skill', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ name: skill.name, body: '' }),
    }));
    expect(textarea().props.value).toBe(skill.factory);
  });

  it('makes the skill editor read-only only while a body save is pending', async () => {
    let resolveSave!: (response: Response) => void;
    const pendingSave = new Promise<Response>(resolve => { resolveSave = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/customization/skill' ? pendingSave : new Response(JSON.stringify(snapshot))));
    const textarea = await openSkillEditor();
    expect(textarea().props.readOnly).not.toBe(true);
    await act(async () => { textarea().props.onChange({ target: { value: '' } }); });
    const save = renderer.root.findByProps({ className: 'cz-skill-body' }).findByType('button');
    await act(async () => { save.props.onClick(); });
    expect(textarea().props.readOnly).toBe(true);
    expect(textarea().props.disabled).toBe(false);
    await act(async () => { resolveSave(new Response(JSON.stringify({ ok: true, snapshot }))); });
    expect(textarea().props.readOnly).toBe(false);
  });

  it('preserves an unsaved skill draft when toggling only the disabled flag', async () => {
    const skill = snapshot.skills[0];
    const disabledSnapshot = { ...snapshot, skills: [{ ...skill, disabled: true }] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, json: async () => url === '/api/customization' ? snapshot : { ok: true, snapshot: disabledSnapshot },
    })));
    const textarea = await openSkillEditor();
    const draft = 'unsaved skill body';
    await act(async () => { textarea().props.onChange({ target: { value: draft } }); });
    const toggle = renderer.root.findByProps({ className: 'cz-skill-head' }).findByType('button');
    await act(async () => { toggle.props.onClick({ stopPropagation() {} }); });
    expect(textarea().props.disabled).toBe(true);
    expect(textarea().props.value).toBe(draft);
  });
});
