/**
 * 会话归属卡（bots.json sessionTag）：provider 解析与超时、卡片形状、回调、触发。
 *
 * Run: bun x vitest run test/session-tag.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: {} })),
}));
vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(),
  updateSessionTag: vi.fn((sessionId: string, mutate: (current: SessionTagState | undefined) => SessionTagState | undefined) => ({
    sessionId, sessionTag: mutate(undefined),
  })),
}));

import { normalizeSessionTagConfig } from '../src/services/session-tag-config-validation.js';
import {
  sessionTagSyncStatus,
  SESSION_TAG_CHILD_ACTION,
  SESSION_TAG_CLEAR_VALUE,
  SESSION_TAG_PICK_ACTION,
  SESSION_TAG_TOGGLE_ACTION,
  type SessionTagState,
} from '../src/services/session-tag-config.js';
import {
  handleSessionTagCardAction,
  clearSessionTag,
  clearSessionTagViaSubmit,
  offerSessionTagOnSpawn,
  resendSessionTagCard,
  resubmitPendingSessionTag,
  resubmitPendingSessionTagsAfterRestore,
  SESSION_TAG_SUBMIT_ATTEMPTS,
  SESSION_TAG_SUBMIT_CONCURRENCY,
  parseSessionTagOptions,
  SESSION_TAG_LIMITS,
  type SessionTagSpawnTarget,
} from '../src/services/session-tag.js';
import { buildSessionTagCard } from '../src/im/lark/card-builder.js';
import { getBot } from '../src/bot-registry.js';
import { runJsonStdinCommand } from '../src/services/hook-runner.js';
import type { Session } from '../src/types.js';

const PROVIDER = {
  title: '选择会话归属',
  note: '不选可留空',
  placeholder: '选一项',
  options: [
    { value: 'recB', text: '通用项目' },
    {
      value: 'recA', text: '核心服务性能优化', recommended: true,
      children: [{ value: 'recA1', text: '缓存路径' }, { value: 'recA1x', text: '　└ 子任务' }],
    },
  ],
  toggles: [{ key: 'team', text: '团队', default: false }],
};

function baseSession(over: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-1234567890',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    scope: 'thread',
    larkAppId: 'app_1',
    ownerOpenId: 'ou_owner',
    title: '新会话',
    workingDir: '/repo',
    ...over,
  } as Session;
}

function stateFor(over: Partial<SessionTagState> = {}): SessionTagState {
  return {
    nonce: 'n1',
    messageId: 'om_card',
    options: parseSessionTagOptions(JSON.stringify(PROVIDER))!,
    selection: { path: [], toggles: { team: false } },
    seq: 0,
    sentAt: '2026-10-28T00:00:00.000Z',
    ...over,
  };
}

/** body 里所有 select_static / button，按出现顺序。 */
function controls(cardJson: string): any[] {
  const out: any[] = [];
  const walk = (v: any): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if (v.tag === 'select_static' || v.tag === 'button') out.push(v);
    for (const k of ['elements', 'columns']) walk(v[k]);
  };
  walk(JSON.parse(cardJson).body.elements);
  return out;
}

describe('normalizeSessionTagConfig', () => {
  it('requires valid commands only when explicitly enabled and preserves disabled drafts', () => {
    expect(normalizeSessionTagConfig(undefined)).toBeUndefined();
    expect(normalizeSessionTagConfig({ enabled: true, optionsCommand: 'a', submitCommand: ' ' })).toBeUndefined();
    expect(normalizeSessionTagConfig({ enabled: true, optionsCommand: 'a' })).toBeUndefined();
    expect(normalizeSessionTagConfig('python3 x')).toBeUndefined();
    expect(normalizeSessionTagConfig({ optionsCommand: 'a', submitCommand: ' ' }))
      .toEqual({ enabled: false, optionsCommand: 'a', submitCommand: '' });
    expect(normalizeSessionTagConfig({ optionsCommand: ' a ', submitCommand: 'b', timeoutMs: 3000 }))
      .toEqual({ enabled: false, optionsCommand: 'a', submitCommand: 'b', timeoutMs: 3000 });
    expect(normalizeSessionTagConfig({ enabled: true, optionsCommand: 'a', submitCommand: 'b' }))
      .toMatchObject({ enabled: true });
  });
});

describe('parseSessionTagOptions', () => {
  it('accepts the documented shape', () => {
    const parsed = parseSessionTagOptions(JSON.stringify(PROVIDER))!;
    expect(parsed.title).toBe(PROVIDER.title);
    expect(parsed.options.map(o => o.value)).toEqual(['recB', 'recA']);
    expect(parsed.options[1].recommended).toBe(true);
    expect(parsed.options[1].children?.map(c => c.value)).toEqual(['recA1', 'recA1x']);
    expect(parsed.toggles).toEqual([{ key: 'team', text: '团队' }]);
  });

  it('rejects non-JSON, trailing noise and empty option lists', () => {
    expect(parseSessionTagOptions('')).toBeNull();
    expect(parseSessionTagOptions('loading…\n{"options":[]}')).toBeNull();
    expect(parseSessionTagOptions('{"options":[{"value":"a","text":"A"}]} trailing')).toBeNull();
    expect(parseSessionTagOptions('{"options":[]}')).toBeNull();
    expect(parseSessionTagOptions('{"options":[{"value":"a"}]}')).toBeNull();
    expect(parseSessionTagOptions('[1,2]')).toBeNull();
  });

  it('drops invalid, duplicate, over-long-value and clear-sentinel entries', () => {
    const parsed = parseSessionTagOptions(JSON.stringify({
      options: [
        { value: 'a', text: 'A' },
        { value: 'a', text: 'dup' },
        { value: 'x'.repeat(SESSION_TAG_LIMITS.valueChars + 1), text: 'too long' },
        { value: SESSION_TAG_CLEAR_VALUE, text: 'collides with clear' },
        { value: 7, text: 'number' },
        { value: 'b', text: 'B'.repeat(500) },
      ],
      toggles: [{ key: 'k', text: 'K' }, { key: 'k', text: 'dup' }, { text: 'no key' }],
    }))!;
    expect(parsed.options.map(o => o.value)).toEqual(['a', 'b']);
    expect(parsed.options[1].text.length).toBe(SESSION_TAG_LIMITS.textChars);
    expect(parsed.toggles.map(tg => tg.key)).toEqual(['k']);
  });

  it('caps sizes so even a huge provider answer yields a small card', () => {
    const huge = {
      options: Array.from({ length: 500 }, (_, i) => ({
        value: `rec${i}`,
        text: '需'.repeat(200),
        recommended: i === 3,
        children: Array.from({ length: 200 }, (_, j) => ({ value: `rec${i}_${j}`, text: '子'.repeat(200) })),
      })),
    };
    const parsed = parseSessionTagOptions(JSON.stringify(huge))!;
    expect(parsed.options.length).toBe(SESSION_TAG_LIMITS.options);
    const totalChildren = parsed.options.reduce((n, o) => n + (o.children?.length ?? 0), 0);
    expect(totalChildren).toBeLessThanOrEqual(SESSION_TAG_LIMITS.totalChildren);
    const card = buildSessionTagCard({
      sessionId: 's', nonce: 'n', options: parsed,
      selection: { path: ['rec0'], toggles: {} },
    });
    expect(Buffer.byteLength(card)).toBeLessThan(60_000);
  });
});

describe('parseSessionTagOptions: child indentation', () => {
  it('keeps a leading full-width-space indent on children but still folds ordinary whitespace', () => {
    const parsed = parseSessionTagOptions(JSON.stringify({
      options: [{
        value: 'm', text: '  母  需求 ',
        children: [{ value: 'c1', text: '└ 子' }, { value: 'c2', text: '\u3000\u3000└  子子 ' }, { value: 'c3', text: '  \u3000└ 前导半角' }],
      }],
    }))!;
    expect(parsed.options[0].text).toBe('母 需求');
    expect(parsed.options[0].children!.map(c => c.text)).toEqual(['└ 子', '\u3000\u3000└ 子子', '└ 前导半角']);
  });
});

describe('buildSessionTagCard', () => {
  const options = parseSessionTagOptions(JSON.stringify(PROVIDER))!;

  it('lists recommended first with a star and appends clear, without preselecting anything', () => {
    const card = buildSessionTagCard({
      sessionId: 's1', nonce: 'n1', options, selection: { path: [], toggles: { team: false } },
    });
    const parsed = JSON.parse(card);
    expect(parsed.schema).toBe('2.0');
    const [level1, toggle] = controls(card);
    expect(level1.options.map((o: any) => o.value)).toEqual(['recA', 'recB', SESSION_TAG_CLEAR_VALUE]);
    expect(level1.options[0].text.content).toBe(`⭐ ${PROVIDER.options[1]!.text}`);
    // 不预选推荐项：Lark 对「再选当前值」不回调，预选了反而点不中。
    expect(level1.initial_option).toBeUndefined();
    expect(level1.behaviors).toEqual([{ type: 'callback', value: { action: SESSION_TAG_PICK_ACTION, session_id: 's1', nonce: 'n1' } }]);
    expect(toggle.tag).toBe('button');
    expect(card).toContain('未选择');
  });

  it('shows the level-2 select for the picked option and the toggle state', () => {
    const card = buildSessionTagCard({
      sessionId: 's1', nonce: 'n1', options,
      selection: { path: ['recA', 'recA1'], toggles: { team: true } },
    });
    const [level1, level2, toggle] = controls(card);
    expect(level1.initial_option).toBe('recA');
    expect(level2.options.map((o: any) => o.value)).toEqual(['recA1', 'recA1x']);
    expect(level2.initial_option).toBe('recA1');
    expect(level2.behaviors[0].value).toEqual({ action: SESSION_TAG_CHILD_ACTION, session_id: 's1', nonce: 'n1', parent: 'recA' });
    expect(toggle.text.content).toBe('☑ 团队');
    // 按钮带的是点下去之后的目标状态，不是「翻转」。
    expect(toggle.behaviors[0].value).toEqual({ action: SESSION_TAG_TOGGLE_ACTION, session_id: 's1', nonce: 'n1', key: 'team', to: 'off' });
  });

  it('omits the level-2 select when the picked option has no children', () => {
    const card = buildSessionTagCard({
      sessionId: 's', nonce: 'n', options, selection: { path: ['recB'], toggles: { team: false } },
    });
    const selects = controls(card).filter(c => c.tag === 'select_static');
    expect(selects).toHaveLength(1);
    expect(controls(card).find(c => c.tag === 'button').text.content).toBe('☐ 团队');
  });
});

describe('handleSessionTagCardAction', () => {
  let session: Session;
  let run: ReturnType<typeof vi.fn>;
  let persist: ReturnType<typeof vi.fn>;
  let canOperate: ReturnType<typeof vi.fn>;
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };

  beforeEach(() => {
    session = baseSession({ sessionTag: stateFor() });
    run = vi.fn(async () => ({ ok: true }));
    persist = vi.fn();
    canOperate = vi.fn(() => false);
  });
  // 提交通道按会话排队；每个用例结束前让它排空，免得串到下一个用例。
  afterEach(async () => { await flush(); });

  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  }

  function click(value: Record<string, unknown>, extra: { option?: unknown; operator?: string; card?: string } = {}) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', ...value },
      option: extra.option,
      operatorOpenId: extra.operator ?? 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: extra.card ?? 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate,
      getConfig: () => cfg,
      persist,
      run,
      submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
  }

  function lastSubmit(): any {
    const [command, payload, opts] = run.mock.calls.at(-1)!;
    expect(command).toBe('submit');
    expect(opts).toMatchObject({ fireAndForget: true, timeoutMs: 1000 });
    return payload;
  }

  it('level-1 pick submits the path, persists, and re-renders with level 2', () => {
    const res = click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA' });
    expect(lastSubmit()).toMatchObject({
      event: 'submit', session_id: session.sessionId, lark_app_id: 'app_1', chat_id: 'oc_chat',
      root_message_id: 'om_root', scope: 'thread', owner_open_id: 'ou_owner', working_dir: '/repo',
      selection: { path: ['recA'], toggles: { team: false } }, seq: 1,
    });
    expect(persist).toHaveBeenCalledWith(session);
    expect(session.sessionTag!.selection.path).toEqual(['recA']);
    const selects = controls(JSON.stringify(res.card.data)).filter(c => c.tag === 'select_static');
    expect(selects).toHaveLength(2);
  });

  it('level-2 pick submits both levels; a level-2 select from an older parent is refused', () => {
    session.sessionTag = stateFor({ selection: { path: ['recA'], toggles: { team: false } }, seq: 1 });
    click({ action: SESSION_TAG_CHILD_ACTION, parent: 'recA' }, { option: 'recA1x' });
    expect(lastSubmit().selection).toEqual({ path: ['recA', 'recA1x'], toggles: { team: false } });

    run.mockClear();
    const res = click({ action: SESSION_TAG_CHILD_ACTION, parent: 'recB' }, { option: 'recA1' });
    expect(res.toast.type).toBe('warning');
    expect(run).not.toHaveBeenCalled();
  });

  it('toggle sets the state the card asked for and submits the full selection', async () => {
    session.sessionTag = stateFor({ selection: { path: ['recB'], toggles: { team: false } }, seq: 1 });
    click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'on' });
    expect(lastSubmit().selection).toEqual({ path: ['recB'], toggles: { team: true } });
    await flush();
    click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'off' });
    expect(lastSubmit().selection).toEqual({ path: ['recB'], toggles: { team: false } });
    expect(lastSubmit().seq).toBe(3);
  });

  it('two clicks that both saw ☐ end up ☑, and the second one is not a change', async () => {
    session.sessionTag = stateFor({ selection: { path: ['recB'], toggles: { team: false } }, seq: 1 });
    click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'on' });
    click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'on' });
    expect(session.sessionTag!.selection.toggles.team).toBe(true);
    expect(session.sessionTag!.seq).toBe(2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('clear submits an empty path', () => {
    session.sessionTag = stateFor({ selection: { path: ['recA', 'recA1'], toggles: { team: true } }, seq: 2 });
    click({ action: SESSION_TAG_PICK_ACTION }, { option: SESSION_TAG_CLEAR_VALUE });
    expect(lastSubmit().selection).toEqual({ path: [], toggles: { team: true } });
  });

  it('re-picking the current value is not a change', () => {
    session.sessionTag = stateFor({ selection: { path: ['recA'], toggles: { team: false } }, seq: 1 });
    const res = click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA' });
    expect(res.card).toBeDefined();
    expect(run).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('rejects stale nonce, another card id, unknown session and foreign app', () => {
    expect(click({ action: SESSION_TAG_PICK_ACTION, nonce: 'other' }, { option: 'recA' }).toast).toBeDefined();
    expect(click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA', card: 'om_other_card' }).toast).toBeDefined();
    expect(click({ action: SESSION_TAG_PICK_ACTION, session_id: 'nope' }, { option: 'recA' }).toast).toBeDefined();
    session.larkAppId = 'app_2';
    expect(click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA' }).toast).toBeDefined();
    expect(run).not.toHaveBeenCalled();
    expect(session.sessionTag!.selection.path).toEqual([]);
  });

  it('rejects unknown option values', () => {
    expect(click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recZ' }).toast.type).toBe('warning');
    expect(click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'nope', to: 'on' }).toast.type).toBe('warning');
    // 没带目标状态的开关回调（不是本版卡片发出的）不猜，按失效处理。
    expect(click({ action: SESSION_TAG_TOGGLE_ACTION, key: 'team' }).toast.type).toBe('warning');
    expect(run).not.toHaveBeenCalled();
  });

  it('only the session owner or an operator may change it', () => {
    const denied = click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA', operator: 'ou_stranger' });
    expect(denied.toast.type).toBe('error');
    expect(canOperate).toHaveBeenCalledWith('app_1', 'oc_chat', 'ou_stranger', undefined);
    expect(run).not.toHaveBeenCalled();

    canOperate.mockReturnValue(true);
    click({ action: SESSION_TAG_PICK_ACTION }, { option: 'recA', operator: 'ou_admin' });
    expect(lastSubmit().selection.path).toEqual(['recA']);
  });

  it('forwards the platform operator union_id to canOperate for the team/roster trust leg', () => {
    const unionCanOperate = vi.fn(() => false);
    const res = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA',
      operatorOpenId: 'ou_stranger',
      operatorUnionId: 'on_union_xyz',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: unionCanOperate,
      getConfig: () => cfg,
      persist,
      run,
      submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
    expect(unionCanOperate).toHaveBeenCalledWith('app_1', 'oc_chat', 'ou_stranger', 'on_union_xyz');
    expect(res.toast.type).toBe('error');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('submit queue', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };

  function deferredRun() {
    const waiting: Array<(r: { ok: boolean }) => void> = [];
    const run = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { waiting.push(resolve); }));
    return { run, finish: (ok = true) => waiting.shift()!({ ok }), waiting };
  }

  function clickWith(session: Session, run: any, value: Record<string, unknown>, option?: string) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', ...value },
      option,
      operatorOpenId: 'ou_owner',
      larkAppId: 'app_1',
      cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => cfg,
      persist: vi.fn(),
      run,
      submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
  }

  const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); };

  it('runs one submit at a time per session and only the newest of the waiting ones', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const { run, finish, waiting } = deferredRun();
    clickWith(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
    clickWith(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recB');
    clickWith(session, run, { action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'on' });
    // 卡片状态立即反映最新一次改动，但同一时刻只有一条 submit 在跑。
    expect(session.sessionTag!.seq).toBe(3);
    expect(run).toHaveBeenCalledTimes(1);
    expect((run.mock.calls[0] as any[])[1].seq).toBe(1);

    finish();
    await tick();
    // #2 被 #3 取代，接着跑的是 #3。
    expect(run).toHaveBeenCalledTimes(2);
    expect((run.mock.calls[1] as any[])[1]).toMatchObject({ seq: 3, selection: { path: ['recB'], toggles: { team: true } } });

    finish();
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(waiting).toHaveLength(0);

    // 通道空了以后，下一次改动直接跑。
    clickWith(session, run, { action: SESSION_TAG_PICK_ACTION }, SESSION_TAG_CLEAR_VALUE);
    expect(run).toHaveBeenCalledTimes(3);
    finish();
    await tick();
  });

  it('a failed or crashing submit does not wedge the queue', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    let calls = 0;
    const run = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return { ok: false, error: 'exit 1' };
    });
    clickWith(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
    clickWith(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recB');
    await tick();
    // #1 抛错后不再重试（已被 #2 取代），#2 重试到上限。
    expect(run).toHaveBeenCalledTimes(1 + SESSION_TAG_SUBMIT_ATTEMPTS);
    clickWith(session, run, { action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'on' });
    expect(run).toHaveBeenCalledTimes(2 + SESSION_TAG_SUBMIT_ATTEMPTS);
    await tick();
  });

  it('different sessions do not wait for each other', async () => {
    const a = baseSession({ sessionId: 'sess-aaaaaaaa', sessionTag: stateFor() });
    const b = baseSession({ sessionId: 'sess-bbbbbbbb', sessionTag: stateFor() });
    const { run, finish } = deferredRun();
    clickWith(a, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
    clickWith(b, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
    expect(run).toHaveBeenCalledTimes(2);
    finish(); finish();
    await tick();
  });
});

describe('offerSessionTagOnSpawn', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-session-tag-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function target(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }

  /** 写一个真的 provider 脚本：stdin 落盘，stdout 回固定 JSON。 */
  function providerScript(stdout: string, sleepSec = 0): string {
    const script = join(dir, 'provider.sh');
    const out = join(dir, 'out.json');
    writeFileSync(join(dir, 'answer.json'), stdout);
    writeFileSync(script, `cat > '${out}'\n${sleepSec ? `sleep ${sleepSec}\n` : ''}cat '${join(dir, 'answer.json')}'\n`);
    return `sh ${script}`;
  }

  it('stays opt-in when command paths exist without enabled=true', async () => {
    vi.mocked(getBot).mockReturnValue({ config: { sessionTag: {
      optionsCommand: 'o', submitCommand: 's',
    } } } as never);
    const run = vi.fn(async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }));
    const reply = vi.fn(async () => 'om_disabled');
    await offerSessionTagOnSpawn(target(), {
      resume: false, workingDir: () => '', sessionReply: reply,
    }, { run, persist: vi.fn() });
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    vi.mocked(getBot).mockReturnValue({ config: {} } as never);
  });

  it('fresh spawn: runs options, posts the card in the thread, persists state', async () => {
    const ds = target();
    const reply = vi.fn(async () => 'om_card_new');
    const persist = vi.fn();
    const command = providerScript(JSON.stringify(PROVIDER));
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: command, submitCommand: 'true' }),
      persist,
    });
    const stdin = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    expect(stdin).toMatchObject({ event: 'options', session_id: ds.session.sessionId, working_dir: '/repo', scope: 'thread', title: '新会话' });
    expect(stdin.selection).toBeUndefined();
    expect(reply).toHaveBeenCalledTimes(1);
    const [anchor, content, msgType, appId] = reply.mock.calls[0] as unknown as [string, string, string, string];
    expect([anchor, msgType, appId]).toEqual(['om_root', 'interactive', 'app_1']);
    expect(JSON.parse(content).schema).toBe('2.0');
    expect(ds.session.sessionTag).toMatchObject({ messageId: 'om_card_new', seq: 0, selection: { path: [], toggles: { team: false } } });
    expect(persist).toHaveBeenCalledWith(ds.session);
  });

  it('chat-scope sessions post to the chat', async () => {
    const ds = { ...target({ scope: 'chat' }), scope: 'chat' } as SessionTagSpawnTarget;
    const reply = vi.fn(async () => 'om_x');
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: 'o', submitCommand: 's' }),
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: vi.fn(),
    });
    expect((reply.mock.calls[0] as unknown[])[0]).toBe('oc_chat');
  });

  it('does nothing on resume, without config, or when a card was already sent', async () => {
    const run = vi.fn(async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }));
    const reply = vi.fn(async () => 'om');
    const cfg = { optionsCommand: 'o', submitCommand: 's' };
    await offerSessionTagOnSpawn(target(), { resume: true, workingDir: () => '', sessionReply: reply }, { getConfig: () => cfg, run, persist: vi.fn() });
    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: reply }, { getConfig: () => undefined, run, persist: vi.fn() });
    await offerSessionTagOnSpawn(target({ sessionTag: stateFor() }), { resume: false, workingDir: () => '', sessionReply: reply }, { getConfig: () => cfg, run, persist: vi.fn() });
    // 没有发起人（bot 派发 / 别的 bot 的会话）：没人来选，不发卡。
    await offerSessionTagOnSpawn(target({ ownerOpenId: undefined }), { resume: false, workingDir: () => '', sessionReply: reply }, { getConfig: () => cfg, run, persist: vi.fn() });
    expect(run).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it('concurrent spawns of one session send one card', async () => {
    const ds = target();
    const reply = vi.fn(async () => 'om');
    const deps = {
      getConfig: () => ({ optionsCommand: 'o', submitCommand: 's' }),
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: vi.fn(),
    };
    await Promise.all([
      offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, deps),
      offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, deps),
    ]);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('timeout, failing command and invalid JSON send no card and never throw', async () => {
    const reply = vi.fn(async () => 'om');
    const persist = vi.fn();
    const slow = providerScript(JSON.stringify(PROVIDER), 5);
    const started = Date.now();
    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: slow, submitCommand: 's', timeoutMs: 200 }), persist,
    });
    expect(Date.now() - started).toBeLessThan(3_000);

    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: `sh -c 'exit 3'`, submitCommand: 's' }), persist,
    });
    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: providerScript('not json'), submitCommand: 's' }), persist,
    });
    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => ({ optionsCommand: '/nonexistent/provider', submitCommand: 's' }), persist,
    });
    const rejecting = vi.fn(async () => { throw new Error('lark down'); });
    await offerSessionTagOnSpawn(target(), { resume: false, workingDir: () => '', sessionReply: rejecting }, {
      getConfig: () => ({ optionsCommand: 'o', submitCommand: 's' }),
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }), persist,
    });
    expect(reply).not.toHaveBeenCalled();
    // 只有 sessionReply 抛错的那一个会话留下草稿（卡可能已发出）；其余失败都在发卡前，不落草稿。
    const withDraft = persist.mock.calls.map(([sess]) => sess as Session).filter(sess => sess.sessionTag);
    expect(new Set(withDraft).size).toBe(1);
    expect(withDraft[0].sessionTag).toMatchObject({ messageId: '', seq: 0 });
  });
});

describe('review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0)); };

  function deps(session: Session, over: Partial<Parameters<typeof handleSessionTagCardAction>[1]> = {}) {
    return {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => cfg,
      persist: vi.fn(),
      ...over,
    };
  }

  function clickOn(session: Session, d: Parameters<typeof handleSessionTagCardAction>[1], value: Record<string, unknown>, option?: string, card = 'om_card') {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag?.nonce ?? 'n1', ...value },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: card,
    }, d);
  }

  function currentLine(card: any): string {
    const cardJson = typeof card === 'string' ? card : JSON.stringify(card);
    const md = JSON.parse(cardJson).body.elements.filter((e: any) => e.tag === 'markdown');
    return md.at(-1).content as string;
  }

  // P1-1：超时的 submit 必须真的结束（退出或被 SIGKILL）后，下一条才开始。
  describe('submit lane × timed-out command', () => {
    let dir = '';
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-session-tag-lane-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('starts the next submit only after the timed-out one is gone', async () => {
      const script = join(dir, 'submit.sh');
      const log = join(dir, 'log');
      // seq 1：记下 pid、忽略 SIGTERM、睡 2s 再写；seq 2：开头看 seq 1 还活不活着。
      writeFileSync(script, [
        'p=$(cat)',
        'case "$p" in',
        `  *'"seq":1'*) echo $$ > '${dir}/pid1'; trap '' TERM; sleep 2; echo late1 >> '${log}' ;;`,
        `  *) if kill -0 "$(cat '${dir}/pid1')" 2>/dev/null; then echo overlap >> '${log}'; else echo clean >> '${log}'; fi ;;`,
        'esac',
      ].join('\n'));
      const session = baseSession({ sessionTag: stateFor() });
      const d = deps(session, {
        getConfig: () => ({ optionsCommand: 'o', submitCommand: `sh ${script}`, timeoutMs: 200 }),
        run: runJsonStdinCommand,
        submitEnv: { sleep: async () => {}, patchCard: async () => {} },
      });
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      await new Promise(r => setTimeout(r, 50));
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recB');
      await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2), { timeout: 5_000 });
      await new Promise(r => setTimeout(r, 2_200));
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['clean']);
    });
  });

  // P1-2：排队中的改动在重启后不丢。
  describe('resubmit after restart', () => {
    it('a spawn (resume or not) resubmits when seq is ahead of submittedSeq, then records delivery', async () => {
      const ds = { session: baseSession({ sessionTag: stateFor({ selection: { path: ['recB'], toggles: { team: false } }, seq: 2, submittedSeq: 1 }) }), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
      const run = vi.fn(async () => ({ ok: true }));
      const persist = vi.fn();
      const reply = vi.fn(async () => 'om');
      await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: reply }, {
        getConfig: () => cfg, persist, submitEnv: { run, sleep: async () => {}, patchCard: async () => {} },
      });
      await tick();
      expect(reply).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      expect((run.mock.calls[0] as any[])[1]).toMatchObject({ event: 'submit', seq: 2, selection: { path: ['recB'] } });
      expect(ds.session.sessionTag!.submittedSeq).toBe(2);
      expect(persist).toHaveBeenCalledWith(ds.session);

      // 已送达就不再补交。
      await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: reply }, {
        getConfig: () => cfg, persist, submitEnv: { run, sleep: async () => {}, patchCard: async () => {} },
      });
      await tick();
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('an older state without submittedSeq counts as undelivered; the same seq is never queued twice', async () => {
      const session = baseSession({ sessionTag: stateFor({ selection: { path: ['recA'], toggles: {} }, seq: 1 }) });
      let release: () => void = () => {};
      const run = vi.fn(() => new Promise<{ ok: boolean }>(r => { release = () => r({ ok: true }); }));
      const env = { getConfig: () => cfg, run, sleep: async () => {}, patchCard: async () => {}, persist: vi.fn(), findLive: () => session };
      expect(resubmitPendingSessionTag(session, env)).toBe(true);
      resubmitPendingSessionTag(session, env);
      resubmitPendingSessionTagsAfterRestore(new Map([['k', { session, larkAppId: 'app_1' }]]), 'app_1');
      expect(run).toHaveBeenCalledTimes(1);
      release();
      await tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect(session.sessionTag!.submittedSeq).toBe(1);
    });

    it('restore only touches sessions of the restored bot', async () => {
      const mine = baseSession({ sessionId: 'sess-mine-0000', sessionTag: stateFor({ seq: 1 }) });
      const other = baseSession({ sessionId: 'sess-other-000', larkAppId: 'app_2', sessionTag: stateFor({ seq: 1 }) });
      const run = vi.fn(async () => ({ ok: true }));
      resubmitPendingSessionTagsAfterRestore(
        new Map([['a', { session: mine, larkAppId: 'app_1' }], ['b', { session: other, larkAppId: 'app_2' }]]), 'app_1',
        { getConfig: () => cfg, run, sleep: async () => {}, patchCard: async () => {}, persist: vi.fn() },
      );
      await tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect((run.mock.calls[0] as any[])[1].session_id).toBe('sess-mine-0000');
    });
  });

  // P1-3：失败要看得见，且有限次重试。
  describe('sync status on the card', () => {
    it('shows 同步中 right after a change, retries with backoff, then patches the card to 已同步', async () => {
      const session = baseSession({ sessionTag: stateFor() });
      const results = [{ ok: false, error: 'lark 502' }, { ok: true }];
      const run = vi.fn(async () => results.shift()!);
      const sleep = vi.fn(async () => {});
      const patchCard = vi.fn(async () => {});
      const res = clickOn(session, deps(session, { run, submitEnv: { sleep, patchCard } }), { action: SESSION_TAG_PICK_ACTION }, 'recA');
      expect(currentLine(res.card.data)).toContain('同步中');
      await tick();
      expect(run).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(session.sessionTag).toMatchObject({ seq: 1, submittedSeq: 1 });
      expect(patchCard).toHaveBeenCalledTimes(1);
      const [appId, messageId, cardJson] = patchCard.mock.calls[0] as unknown as [string, string, string];
      expect([appId, messageId]).toEqual(['app_1', 'om_card']);
      expect(currentLine(cardJson)).toContain('已同步');
    });

    it('gives up after the bounded attempts, records failedSeq and patches the card to 同步失败', async () => {
      const session = baseSession({ sessionTag: stateFor() });
      const run = vi.fn(async () => ({ ok: false, error: 'exit 1' }));
      const sleep = vi.fn(async () => {});
      const patchCard = vi.fn(async () => {});
      clickOn(session, deps(session, { run, submitEnv: { sleep, patchCard } }), { action: SESSION_TAG_PICK_ACTION }, 'recA');
      await tick();
      expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS);
      expect(sleep).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS - 1);
      expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1 });
      expect(session.sessionTag!.submittedSeq).toBeUndefined();
      expect(currentLine((patchCard.mock.calls.at(-1) as unknown as string[])[2])).toContain('同步失败');
      // 失败的改动在下次重启 / spawn 时仍算没送达。
      const again = vi.fn(async () => ({ ok: true }));
      expect(resubmitPendingSessionTag(session, { getConfig: () => cfg, run: again, sleep, patchCard, persist: vi.fn(), findLive: () => session })).toBe(true);
      await tick();
      expect(session.sessionTag!.failedSeq).toBeUndefined();
      expect(session.sessionTag!.submittedSeq).toBe(1);
    });

    it('does not retry a submit whose process group survived SIGKILL', async () => {
      const session = baseSession({ sessionTag: stateFor() });
      const run = vi.fn(async () => ({
        ok: false,
        timedOut: true,
        processGroupStillAlive: true,
        error: 'hook timed out; process group still alive after SIGKILL',
      }));
      const sleep = vi.fn(async () => {});
      const patchCard = vi.fn(async () => {});
      clickOn(session, deps(session, { run, submitEnv: { sleep, patchCard } }), { action: SESSION_TAG_PICK_ACTION }, 'recA');
      await tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1 });
      expect(currentLine((patchCard.mock.calls.at(-1) as unknown as string[])[2])).toContain('同步失败');
    });

    it('does not start a queued newer submit when the old process group survived SIGKILL', async () => {
      // R4 lane-overlap regression (review 6171720193): seq=1 is in flight;
      // a second click queues seq=2 as lane.pending; seq=1 then reports its group
      // survived SIGKILL. The lane must stop instead of racing the surviving group
      // by launching seq=2, and the latest seq must not be marked delivered.
      const session = baseSession({ sessionTag: stateFor() });
      let releaseFirst: (result: unknown) => void = () => {};
      const run = vi.fn(() => new Promise(resolve => { releaseFirst = resolve; }));
      const sleep = vi.fn(async () => {});
      const patchCard = vi.fn(async () => {});
      const persist = vi.fn();
      const d = deps(session, { run, persist, submitEnv: { sleep, patchCard } });
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recB');
      expect(run).toHaveBeenCalledTimes(1);
      expect(session.sessionTag).toMatchObject({ seq: 2 });

      releaseFirst({
        ok: false,
        timedOut: true,
        processGroupStillAlive: true,
        error: 'hook timed out; process group still alive after SIGKILL',
      });
      await tick();

      // The queued seq=2 submit never started: only the old job's single attempt ran.
      expect(run).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      // The latest selection is settled as failed/needs-recovery, not delivered.
      expect(session.sessionTag).toMatchObject({ seq: 2, failedSeq: 2 });
      expect(session.sessionTag!.submittedSeq).toBeUndefined();
      expect(currentLine((patchCard.mock.calls.at(-1) as unknown as string[])[2])).toContain('同步失败');
    });

    it('drains a click queued while the group-alive failure card patch is in flight', async () => {
      // P2 regression (PR #4482 review 6172044257): the stop branch settles seq1
      // as failed; a second click landing in that window enqueues seq2 and must
      // not be dropped. Card PATCHes are now serialized in their own lane, so the
      // click can land after the degraded submit lane has already detached. The
      // session quarantine gate is what keeps it from racing the surviving group:
      // the new lane waits for group exit and, when the group is still alive,
      // fails seq2 without a provider run. The newer selection is never lost.
      const session = baseSession({ sessionId: 'sess-r7-drain', sessionTag: stateFor() });
      let releaseRun!: (value: unknown) => void;
      const runPending = new Promise<unknown>(resolve => { releaseRun = resolve; });
      const submitSeqCalls: number[] = [];
      const run = vi.fn((_command: string, payload: { seq?: number }) => {
        submitSeqCalls.push(payload.seq ?? -1);
        return runPending;
      });
      let releasePatch!: () => void;
      const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
      const patchCard = vi.fn(() => patchGate);
      const sleep = vi.fn(async () => {});
      const persisted: Array<Record<string, unknown>> = [];
      const persist = vi.fn((s: Session) => { persisted.push(JSON.parse(JSON.stringify(s.sessionTag))); });
      const waitGroupGone = vi.fn(async () => false);
      const d = deps(session, { run, persist, submitEnv: { sleep, patchCard, waitGroupGone } });

      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      releaseRun({
        ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: 4242, error: 'group alive',
      });
      // The lane settles seq1 failed and enqueues its card PATCH.
      await vi.waitFor(() => expect(patchCard).toHaveBeenCalled());
      // Second click arrives while the failure card patch is still pending.
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recB');
      expect(session.sessionTag).toMatchObject({ seq: 2 });
      releasePatch();
      await vi.waitFor(() => expect(session.sessionTag).toMatchObject({ seq: 2, failedSeq: 2 }));
      await tick();

      expect(waitGroupGone).toHaveBeenCalledWith(4242);
      expect(run).toHaveBeenCalledOnce();
      expect(submitSeqCalls).toEqual([1]);
      expect(session.sessionTag!.submittedSeq).toBeUndefined();
      expect(persisted.at(-1)).toMatchObject({ seq: 2, failedSeq: 2 });
      expect(currentLine((patchCard.mock.calls.at(-1) as unknown as string[])[2])).toContain('同步失败');
    });

    it('a superseded submit is neither retried nor shown as failed', async () => {
      const session = baseSession({ sessionTag: stateFor() });
      let first = true;
      let release: () => void = () => {};
      const run = vi.fn(() => {
        if (first) { first = false; return new Promise<{ ok: boolean }>(r => { release = () => r({ ok: false }); }); }
        return Promise.resolve({ ok: true });
      });
      const patchCard = vi.fn(async () => {});
      const persist = vi.fn();
      const d = deps(session, { run, persist, submitEnv: { sleep: async () => {}, patchCard } });
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      clickOn(session, d, { action: SESSION_TAG_PICK_ACTION }, 'recB');
      expect(persist).toHaveBeenCalledTimes(2);
      release();
      await tick();
      expect(run).toHaveBeenCalledTimes(2);
      // 被取代的 #1 不落任何结论（不多写一次整行），只有 #2 的成功落盘。
      expect(persist).toHaveBeenCalledTimes(3);
      expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2 });
      expect(session.sessionTag!.failedSeq).toBeUndefined();
      expect(patchCard).toHaveBeenCalledTimes(1);
    });

    it('a removed config marks the change failed instead of leaving it 同步中', () => {
      const session = baseSession({ sessionTag: stateFor() });
      const run = vi.fn(async () => ({ ok: true }));
      const res = clickOn(session, deps(session, { getConfig: () => undefined, run }), { action: SESSION_TAG_PICK_ACTION }, 'recA');
      expect(run).not.toHaveBeenCalled();
      expect(session.sessionTag!.failedSeq).toBe(1);
      expect(currentLine(res.card.data)).toContain('同步失败');
    });
  });

  // P2-2：发卡前就落草稿、发卡前判会话是否已换 / 已关。
  describe('card send window', () => {
    function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
      return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    }
    const providerRun = async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) });

    it('a click that lands before the message id is recorded is accepted and kept', async () => {
      const ds = spawnTarget();
      const run = vi.fn(async () => ({ ok: true }));
      let clickResult: any;
      const reply = vi.fn(async () => {
        // 卡片已在 Lark 上、sessionReply 还没返回时用户就点了。
        clickResult = clickOn(ds.session, deps(ds.session, { run, submitEnv: { sleep: async () => {}, patchCard: async () => {} } }),
          { action: SESSION_TAG_PICK_ACTION }, 'recA', 'om_card_new');
        return 'om_card_new';
      });
      await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, {
        getConfig: () => cfg, run: providerRun, persist: vi.fn(),
      });
      expect(clickResult.card).toBeDefined();
      expect(ds.session.sessionTag).toMatchObject({ messageId: 'om_card_new', seq: 1, selection: { path: ['recA'] } });
      await tick();
    });

    it('does not send the card when the session was replaced or closed while options loaded', async () => {
      const reply = vi.fn(async () => 'om');
      const replaced = spawnTarget();
      await offerSessionTagOnSpawn(replaced, { resume: false, workingDir: () => '', sessionReply: reply }, {
        getConfig: () => cfg, persist: vi.fn(),
        run: async () => { replaced.session = baseSession({ sessionId: 'sess-other-000' }); return providerRun(); },
      });
      const closed = spawnTarget();
      await offerSessionTagOnSpawn(closed, { resume: false, workingDir: () => '', sessionReply: reply }, {
        getConfig: () => cfg, persist: vi.fn(),
        run: async () => { closed.session.status = 'closed'; return providerRun(); },
      });
      expect(reply).not.toHaveBeenCalled();
      expect(closed.session.sessionTag).toBeUndefined();
    });

    it('a send that definitely failed (no message id) leaves no draft; a send that threw keeps it', async () => {
      const noId = spawnTarget();
      const persist = vi.fn();
      await offerSessionTagOnSpawn(noId, { resume: false, workingDir: () => '', sessionReply: async () => '' }, {
        getConfig: () => cfg, run: providerRun, persist,
      });
      expect(noId.session.sessionTag).toBeUndefined();
      expect(persist).toHaveBeenCalledTimes(2);

      const threw = spawnTarget();
      await offerSessionTagOnSpawn(threw, { resume: false, workingDir: () => '', sessionReply: async () => { throw new Error('ack lost'); } }, {
        getConfig: () => cfg, run: providerRun, persist: vi.fn(),
      });
      expect(threw.session.sessionTag).toMatchObject({ messageId: '', seq: 0 });
      // 卡其实发出去了：点击照样认得。
      const run = vi.fn(async () => ({ ok: true }));
      const res = handleSessionTagCardAction({
        value: { session_id: threw.session.sessionId, nonce: threw.session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
        option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_posted',
      }, { activeSessions: new Map([['k', threw]]), canOperate: () => false, getConfig: () => cfg, persist: vi.fn(), run, submitEnv: { sleep: async () => {}, patchCard: async () => {} } });
      expect(res.card).toBeDefined();
      await tick();
    });
  });
});

describe('second-round review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };
  const providerRun = async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) });
  const noWait = { sleep: async () => {}, patchCard: async () => {} };

  function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }
  function clickDuringSend(ds: SessionTagSpawnTarget, run: any, submitEnv: any, cardMessageId: string | undefined = 'om_new') {
    return handleSessionTagCardAction({
      value: { session_id: ds.session.sessionId, nonce: ds.session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId,
    }, { activeSessions: new Map([['k', ds]]), canOperate: () => false, getConfig: () => cfg, persist: vi.fn(), run, submitEnv });
  }
  function lastMarkdown(cardJson: string): string {
    return JSON.parse(cardJson).body.elements.filter((e: any) => e.tag === 'markdown').at(-1).content;
  }

  // P2-1：点击发生在 sessionReply 期间、提交在 messageId 落盘前就成功了 → 落盘后补刷一次卡片。
  it('re-patches the card once the message id is known when a click already happened', async () => {
    const ds = spawnTarget();
    const patchCard = vi.fn(async () => {});
    const run = vi.fn(async () => ({ ok: true }));
    const reply = vi.fn(async () => {
      // 回调没带卡片 id，提交在 sessionReply 返回前就结束了——那时无卡可刷。
      clickDuringSend(ds, run, { ...noWait, patchCard }, undefined);
      await tick();
      return 'om_new';
    });
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(), submitEnv: { patchCard },
    });
    expect(ds.session.sessionTag).toMatchObject({ messageId: 'om_new', seq: 1, submittedSeq: 1 });
    expect(patchCard).toHaveBeenCalledTimes(1);
    const [appId, messageId, cardJson] = patchCard.mock.calls[0] as unknown as [string, string, string];
    expect([appId, messageId]).toEqual(['app_1', 'om_new']);
    expect(lastMarkdown(cardJson)).toContain('已同步');
  });

  it('does not patch right after sending when nobody clicked yet', async () => {
    const ds = spawnTarget();
    const patchCard = vi.fn(async () => {});
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: async () => 'om_new' }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(), submitEnv: { patchCard },
    });
    expect(patchCard).not.toHaveBeenCalled();
  });

  // P2-2：sessionReply 抛错但用户已经点过 → 选择保留。
  it('keeps the pick when sessionReply throws after a click', async () => {
    const ds = spawnTarget();
    const run = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, {
      resume: false, workingDir: () => '',
      sessionReply: async () => { clickDuringSend(ds, run, noWait); throw new Error('ack lost'); },
    }, { getConfig: () => cfg, run: providerRun, persist: vi.fn() });
    await tick();
    expect(ds.session.sessionTag).toMatchObject({ seq: 1, selection: { path: ['recA'] }, submittedSeq: 1 });
  });

  // P2-3：草稿已落盘、卡没发出去就崩了 → 下次 spawn（含 resume）重新发卡。
  it('treats a stale draft as no card sent, even on resume', async () => {
    const ds = spawnTarget({ sessionTag: stateFor({ messageId: '', seq: 0, nonce: 'old' }) });
    const reply = vi.fn(async () => 'om_fresh');
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(),
    });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionTag!.messageId).toBe('om_fresh');
    expect(ds.session.sessionTag!.nonce).not.toBe('old');

    // A normal completed initial card does not need replacement; a clicked
    // draft left without a message id does, because its replacement failed.
    const clicked = spawnTarget({ sessionTag: stateFor({ messageId: '', seq: 1, submittedSeq: 1 }) });
    const sent = spawnTarget({ sessionTag: stateFor({ seq: 0 }) });
    const reply2 = vi.fn(async () => 'om');
    for (const t of [clicked, sent]) {
      await offerSessionTagOnSpawn(t, { resume: true, workingDir: () => '', sessionReply: reply2 }, {
        getConfig: () => cfg, run: providerRun, persist: vi.fn(), submitEnv: { patchCard: async () => {} },
      });
    }
    expect(reply2).toHaveBeenCalledTimes(1);
    expect(clicked.session.sessionTag).toMatchObject({ messageId: 'om', seq: 1 });
    expect(sent.session.sessionTag).toMatchObject({ messageId: 'om_card', seq: 0 });
  });

  it('a second spawn while the card is still being sent does not take the live draft for a stale one', async () => {
    const ds = spawnTarget();
    const opts = (reply: any) => [{ resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(),
    }] as const;
    const second = vi.fn(async () => 'om_second');
    const first = vi.fn(async () => {
      await offerSessionTagOnSpawn(ds, ...opts(second));
      return 'om_first';
    });
    await offerSessionTagOnSpawn(ds, ...opts(first));
    expect(second).not.toHaveBeenCalled();
    expect(ds.session.sessionTag!.messageId).toBe('om_first');
  });

  // P2-4：补交有全局并发上限。
  it('caps concurrent submits across sessions', async () => {
    const waiting: Array<() => void> = [];
    const run = vi.fn(() => new Promise<{ ok: boolean }>(r => waiting.push(() => r({ ok: true }))));
    const map = new Map<string, { session: Session; larkAppId: string }>();
    for (let i = 0; i < SESSION_TAG_SUBMIT_CONCURRENCY + 3; i++) {
      const session = baseSession({ sessionId: `sess-cap-${i}`, sessionTag: stateFor({ seq: 1 }) });
      map.set(session.sessionId, { session, larkAppId: 'app_1' });
    }
    resubmitPendingSessionTagsAfterRestore(map, 'app_1', { getConfig: () => cfg, run, ...noWait, persist: vi.fn() });
    await tick();
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_CONCURRENCY);
    waiting.shift()!();
    await tick();
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_CONCURRENCY + 1);
    while (waiting.length) { waiting.shift()!(); await tick(); }
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_CONCURRENCY + 3);
    expect([...map.values()].every(v => v.session.sessionTag!.submittedSeq === 1)).toBe(true);
  });

  // P2-5：退避等待可被新改动打断。
  it('a newer change cuts the backoff short', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const run = vi.fn(async (_c: string, payload: any) => ({ ok: payload.seq === 2 }));
    const sleep = vi.fn(() => new Promise<void>(() => {})); // 永不结束的退避
    const d = { activeSessions: new Map([['k', { session }]]), canOperate: () => false, getConfig: () => cfg, persist: vi.fn(), run, submitEnv: { sleep, patchCard: async () => {} } };
    const click = (option: string) => handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, d);
    click('recA');
    await tick();
    expect(sleep).toHaveBeenCalledTimes(1);
    click('recB');
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2 });
  });

  // P2-6：提交结束时写回的是当时的活会话对象，而不是补交时拿到的旧对象。
  it('a resubmit started on spawn records delivery on the swapped-in session object', async () => {
    const ds = spawnTarget({ sessionTag: stateFor({ seq: 2, submittedSeq: 1 }) });
    const original = ds.session;
    let release: () => void = () => {};
    const run = vi.fn(() => new Promise<{ ok: boolean }>(r => { release = () => r({ ok: true }); }));
    const persist = vi.fn();
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist, submitEnv: { run, ...noWait },
    });
    // principal-lane hydrate 之类把 ds.session 换成了新对象。
    ds.session = { ...original, sessionTag: { ...original.sessionTag! } } as Session;
    release();
    await tick();
    expect(ds.session.sessionTag!.submittedSeq).toBe(2);
    expect(original.sessionTag!.submittedSeq).toBe(1);
    expect(persist).toHaveBeenCalledWith(ds.session);
    expect(persist).not.toHaveBeenCalledWith(original);
  });

  it('restore resubmits record delivery on the object currently in activeSessions', async () => {
    const first = baseSession({ sessionTag: stateFor({ seq: 1 }) });
    const map = new Map([['k', { session: first, larkAppId: 'app_1' }]]);
    let release: () => void = () => {};
    const run = vi.fn(() => new Promise<{ ok: boolean }>(r => { release = () => r({ ok: true }); }));
    resubmitPendingSessionTagsAfterRestore(map, 'app_1', { getConfig: () => cfg, run, ...noWait, persist: vi.fn() });
    const swapped = { ...first, sessionTag: { ...first.sessionTag! } } as Session;
    map.set('k', { session: swapped, larkAppId: 'app_1' });
    release();
    await tick();
    expect(swapped.sessionTag!.submittedSeq).toBe(1);
    expect(first.sessionTag!.submittedSeq).toBeUndefined();
  });
});

describe('third-round review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };
  const providerRun = async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) });
  const noWait = { sleep: async () => {}, patchCard: async () => {} };
  function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }
  function clickOn(session: Session, run: any, value: Record<string, unknown>, option?: string, extra: Record<string, unknown> = {}) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, ...value },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card', ...extra,
    } as any, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false, getConfig: () => cfg,
      persist: vi.fn(), run, submitEnv: noWait, ...(extra.deps as object ?? {}),
    });
  }

  // 1：发卡期间 ds.session 被换成从库里重读的新对象。
  it('writes the message id to the swapped-in object that holds the draft, so the next spawn sends no second card', async () => {
    const ds = spawnTarget();
    const original = ds.session;
    const persist = vi.fn();
    const reply = vi.fn(async () => {
      ds.session = JSON.parse(JSON.stringify(original)) as Session; // hydrate：库里那行的新副本
      return 'om_sent';
    });
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist,
    });
    expect(ds.session).not.toBe(original);
    expect(ds.session.sessionTag!.messageId).toBe('om_sent');
    expect(persist).toHaveBeenLastCalledWith(ds.session);

    const again = vi.fn(async () => 'om_dup');
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: again }, {
      getConfig: () => cfg, run: providerRun, persist,
    });
    expect(again).not.toHaveBeenCalled();
  });

  // 2：等名额期间被取代的提交不跑；点击优先于补交积压。
  describe('slot queue', () => {
    function blockers(n: number) {
      const release: Array<() => void> = [];
      const run = vi.fn(() => new Promise<{ ok: boolean }>(r => release.push(() => r({ ok: true }))));
      const map = new Map<string, { session: Session; larkAppId: string }>();
      for (let i = 0; i < n; i++) {
        const session = baseSession({ sessionId: `sess-block-${i}`, sessionTag: stateFor({ seq: 1 }) });
        map.set(session.sessionId, { session, larkAppId: 'app_1' });
      }
      resubmitPendingSessionTagsAfterRestore(map, 'app_1', { getConfig: () => cfg, run, ...noWait, persist: vi.fn() });
      return { run, release, map };
    }

    it('a job superseded while waiting for a slot is skipped and gives the slot away', async () => {
      const b = blockers(SESSION_TAG_SUBMIT_CONCURRENCY);
      expect(b.run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_CONCURRENCY);
      const session = baseSession({ sessionTag: stateFor() });
      const run = vi.fn(async () => ({ ok: true }));
      clickOn(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      clickOn(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recB');
      expect(run).not.toHaveBeenCalled();
      b.release.shift()!();
      await tick();
      expect(run.mock.calls.map(c => (c as any[])[1].seq)).toEqual([2]);
      expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2 });
      while (b.release.length) { b.release.shift()!(); await tick(); }
    });

    it('a click waiting for a slot goes before the restore backlog', async () => {
      const b = blockers(SESSION_TAG_SUBMIT_CONCURRENCY + 3); // 3 条补交在排队
      const session = baseSession({ sessionTag: stateFor() });
      const run = vi.fn(async () => ({ ok: true }));
      clickOn(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recA');
      b.release.shift()!();
      await tick();
      // 让出来的名额先给点击，之后才轮到排队的补交。
      expect(run).toHaveBeenCalledTimes(1);
      expect(b.run.mock.calls.length).toBeGreaterThan(SESSION_TAG_SUBMIT_CONCURRENCY);
      expect(run.mock.invocationCallOrder[0]).toBeLessThan(b.run.mock.invocationCallOrder[SESSION_TAG_SUBMIT_CONCURRENCY]);
      while (b.release.length || b.run.mock.calls.length < SESSION_TAG_SUBMIT_CONCURRENCY + 3) {
        b.release.shift()?.();
        await tick();
      }
      while (b.release.length) { b.release.shift()!(); await tick(); }
    });
  });

  // 3：卡片 id 还没落盘时，回调带来的卡片 id 被记下来。
  it('a click on a card whose id is not recorded yet stores the id from the callback', async () => {
    const session = baseSession({ sessionTag: stateFor({ messageId: '' }) });
    const patchCard = vi.fn(async () => {});
    const run = vi.fn(async () => ({ ok: true }));
    clickOn(session, run, { action: SESSION_TAG_PICK_ACTION }, 'recA', { cardMessageId: 'om_from_cb', deps: { submitEnv: { ...noWait, patchCard } } });
    expect(session.sessionTag!.messageId).toBe('om_from_cb');
    await tick();
    expect((patchCard.mock.calls[0] as unknown as string[])[1]).toBe('om_from_cb');

    // 不构成改动的点击也会把 id 记下并落盘。
    const idle = baseSession({ sessionTag: stateFor({ messageId: '' }) });
    const persist = vi.fn();
    clickOn(idle, run, { action: SESSION_TAG_TOGGLE_ACTION, key: 'team', to: 'off' }, undefined, { cardMessageId: 'om_idle', deps: { persist } });
    expect(idle.sessionTag).toMatchObject({ messageId: 'om_idle', seq: 0 });
    expect(persist).toHaveBeenCalledWith(idle);
  });

  it('does not patch again after sending when the click already recorded this card id', async () => {
    const ds = spawnTarget();
    const patchCard = vi.fn(async () => {});
    const run = vi.fn(async () => ({ ok: true }));
    const reply = vi.fn(async () => {
      handleSessionTagCardAction({
        value: { session_id: ds.session.sessionId, nonce: ds.session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
        option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_new',
      }, { activeSessions: new Map([['k', ds]]), canOperate: () => false, getConfig: () => cfg, persist: vi.fn(), run, submitEnv: { ...noWait, patchCard } });
      await tick();
      return 'om_new';
    });
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(), submitEnv: { patchCard },
    });
    // 提交通道已经用回调记下的 id 刷过一次，发卡收尾不再重复刷。
    expect(patchCard).toHaveBeenCalledTimes(1);
  });

  // 4：残留草稿在 options 失败时保留，下次 spawn 还能重试。
  it('keeps a stale draft when optionsCommand fails on the retry', async () => {
    const ds = spawnTarget({ sessionTag: stateFor({ messageId: '', seq: 0, nonce: 'stale' }) });
    const reply = vi.fn(async () => 'om');
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: async () => ({ ok: false, error: 'exit 1' }), persist: vi.fn(),
    });
    expect(reply).not.toHaveBeenCalled();
    expect(ds.session.sessionTag).toMatchObject({ nonce: 'stale', messageId: '', seq: 0 });

    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '', sessionReply: reply }, {
      getConfig: () => cfg, run: providerRun, persist: vi.fn(),
    });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionTag!.nonce).not.toBe('stale');
  });
});

describe('sessionTag expiry and resend', () => {
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };

  it.each([
    ['fourteen-day edit expiry', Object.assign(new Error('edit window expired'), { code: 230031 })],
    ['withdrawn card', Object.assign(new Error('withdrawn'), { name: 'MessageWithdrawnError' })],
  ])('marks cardExpired after %s instead of retrying a dead card', async (_name, patchError) => {
    const session = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    const persist = vi.fn();
    resubmitPendingSessionTag(session, {
      getConfig: () => cfg,
      findLive: () => session,
      persist,
      run: async () => ({ ok: true }),
      patchCard: async () => { throw patchError; },
      sleep: async () => {},
    });
    await tick();
    expect(session.sessionTag).toMatchObject({ seq: 1, submittedSeq: 1, cardExpired: true });
    expect(persist).toHaveBeenCalledWith(session);
  });

  it('resends from the stored snapshot with a fresh nonce and preserves selection', async () => {
    const original = stateFor({ seq: 2, submittedSeq: 2, cardExpired: true });
    const ds = { session: baseSession({ sessionTag: original }), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const reply = vi.fn(async () => 'om_replacement');
    const persist = vi.fn();
    const result = await resendSessionTagCard(ds, { sessionReply: reply }, {
      persist, submitEnv: { patchCard: async () => {}, sleep: async () => {} },
    });
    expect(result).toMatchObject({ ok: true, messageId: 'om_replacement' });
    expect(ds.session.sessionTag).toMatchObject({
      messageId: 'om_replacement', cardExpired: false, seq: 2, submittedSeq: 2,
      selection: original.selection,
    });
    expect(ds.session.sessionTag!.nonce).not.toBe(original.nonce);
    const sentCard = JSON.parse(String(reply.mock.calls[0]![1]));
    expect(JSON.stringify(sentCard)).toContain(ds.session.sessionTag!.nonce);
    expect(JSON.stringify(sentCard)).not.toContain(`"nonce":"${original.nonce}"`);
  });

});

describe('sessionTag adversarial timing regressions', () => {
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }
  function click(session: Session, option: string, over: Partial<Parameters<typeof handleSessionTagCardAction>[1]> = {}) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false,
      getConfig: () => cfg, persist: vi.fn(), ...over,
    });
  }

  it('records a successful in-flight submit after resend without reviving the old card', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const pending = deferred<{ ok: boolean }>();
    const run = vi.fn(() => pending.promise);
    const persist = vi.fn();
    click(session, 'recA', { run, persist, submitEnv: { sleep: async () => {}, patchCard: async () => {} } });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const oldNonce = session.sessionTag!.nonce;
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    await resendSessionTagCard(ds, { sessionReply: async () => 'om_new' }, {
      persist, submitEnv: { patchCard: async () => {} },
    });
    expect(session.sessionTag!.nonce).not.toBe(oldNonce);
    pending.resolve({ ok: true });
    await tick();
    expect(session.sessionTag).toMatchObject({ seq: 1, submittedSeq: 1, messageId: 'om_new' });
  });

  // R1 回归：resend 轮换 nonce 时旧代际提交仍在途；它结算成功后必须把「已同步」
  // 刷到替换卡（当前 messageId），否则新卡会永久停在「同步中」。
  it('patches the replacement card to the terminal sync state when the old-generation submit settles after resend', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const pending = deferred<{ ok: boolean }>();
    const run = vi.fn(() => pending.promise);
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();
    click(session, 'recA', { run, persist, submitEnv: { sleep: async () => {}, patchCard } });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const oldNonce = session.sessionTag!.nonce;

    const ds = { session, scope: 'thread' as const, chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const resent = await resendSessionTagCard(ds, { sessionReply: async () => 'om_new' }, {
      persist, submitEnv: { patchCard },
    });
    expect(resent.ok).toBe(true);
    expect(session.sessionTag!.nonce).not.toBe(oldNonce);

    pending.resolve({ ok: true });
    await tick();

    const newCardPatches = patchCard.mock.calls
      .filter(call => call[1] === 'om_new')
      .map(call => String(call[2]));
    expect(newCardPatches.length).toBeGreaterThanOrEqual(2);
    expect(newCardPatches.at(-1)).toContain('已同步');
    expect(session.sessionTag).toMatchObject({ seq: 1, submittedSeq: 1, messageId: 'om_new' });
  });

  it('records a failed old-generation submit onto the replacement card after resend', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const pending = deferred<{ ok: boolean }>();
    const run = vi.fn(() => pending.promise);
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();
    click(session, 'recA', {
      run, persist,
      submitEnv: { sleep: async () => {}, patchCard },
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const oldNonce = session.sessionTag!.nonce;

    // 旧代际提交仍在途时 /tag resend：轮换卡片，seq 与选择不变。
    const ds = { session, scope: 'thread' as const, chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const resent = await resendSessionTagCard(ds, { sessionReply: async () => 'om_new2' }, {
      persist, submitEnv: { patchCard },
    });
    expect(resent.ok).toBe(true);
    expect(session.sessionTag!.nonce).not.toBe(oldNonce);
    expect(session.sessionTag!.failedSeq).toBeUndefined();

    // 旧代际提交在 resend 之后才重试用尽：失败终态必须刷到替换卡。
    pending.resolve({ ok: false });
    await tick();

    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS);
    const newCardPatches = patchCard.mock.calls
      .filter(call => call[1] === 'om_new2')
      .map(call => String(call[2]));
    expect(newCardPatches.length).toBeGreaterThanOrEqual(2);
    expect(newCardPatches.at(-1)).toContain('同步失败');
    expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1, messageId: 'om_new2' });
  });

  it('does not call the provider when the durable selection write fails', () => {
    const session = baseSession({ sessionTag: stateFor() });
    const previous = session.sessionTag;
    const run = vi.fn(async () => ({ ok: true }));
    const result = click(session, 'recA', {
      run,
      persist: () => { throw new Error('disk full'); },
    });
    expect(run).not.toHaveBeenCalled();
    expect(session.sessionTag).toBe(previous);
    expect(session.sessionTag).toMatchObject({ seq: 0, selection: { path: [] } });
    expect(result.toast.type).toBe('error');
  });

  it('retries a failed replacement with seq>0 using its stored selection and options', async () => {
    const original = stateFor({ seq: 2, submittedSeq: 2, selection: { path: ['recA'], toggles: {} } });
    const session = baseSession({ sessionTag: original });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const persist = vi.fn();
    const failed = await resendSessionTagCard(ds, {
      sessionReply: async () => { throw new Error('network lost'); },
    }, { persist });
    expect(failed).toMatchObject({ ok: false, reason: 'publish_failed' });
    const failedNonce = session.sessionTag!.nonce;
    const run = vi.fn();
    const reply = vi.fn(async () => 'om_recovered');
    await offerSessionTagOnSpawn(ds, {
      resume: true, workingDir: () => '', sessionReply: reply,
    }, { getConfig: () => cfg, run, persist, submitEnv: { patchCard: async () => {} } });
    expect(reply).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(session.sessionTag).toMatchObject({
      messageId: 'om_recovered', seq: 2, submittedSeq: 2,
      selection: { path: ['recA'] }, options: original.options,
    });
    expect(session.sessionTag!.nonce).not.toBe(failedNonce);
  });

  it('refreshes a replacement card when its submit finished before message id arrived', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const pendingReply = deferred<string>();
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();
    const resending = resendSessionTagCard(ds, { sessionReply: () => pendingReply.promise }, {
      persist, submitEnv: { patchCard },
    });
    const response = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: undefined,
    }, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false,
      getConfig: () => cfg, persist, run: async () => ({ ok: true }),
      submitEnv: { sleep: async () => {}, patchCard },
    });
    expect(response.card).toBeDefined();
    await tick();
    expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2, messageId: '' });
    expect(patchCard).not.toHaveBeenCalled();
    pendingReply.resolve('om_new_after_submit');
    await resending;
    expect(patchCard).toHaveBeenCalledOnce();
    expect(patchCard.mock.calls[0]![1]).toBe('om_new_after_submit');
    expect(String(patchCard.mock.calls[0]![2])).toContain('已同步');
  });

  it('a successful old-generation submit after resend converges the NEW card badge to synced', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const pending = deferred<{ ok: boolean }>();
    const run = vi.fn(() => pending.promise);
    const persist = vi.fn();
    const patchCard = vi.fn(async () => {});
    const actionDeps = {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => cfg,
      persist,
      run,
      submitEnv: { sleep: async () => {}, patchCard },
    };
    // 用户在 N1 卡上点击：seq=1，提交 J1 挂在飞行中（run 由 deferred 门控）。
    const clickRes = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, actionDeps);
    expect(clickRes.card).toBeDefined();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const oldNonce = session.sessionTag!.nonce;

    // J1 未结算时 resend 轮换到 N2 并发出新卡 om_new（/tag resend 或残留草稿补发）。
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const resend = await resendSessionTagCard(ds, { sessionReply: async () => 'om_new' }, {
      persist,
      submitEnv: { patchCard },
    });
    expect(resend).toMatchObject({ ok: true, messageId: 'om_new' });
    expect(session.sessionTag!.nonce).not.toBe(oldNonce);
    // resend 自己的补发渲染发生在 J1 结算前，徽章仍是「同步中」。
    const backfill = patchCard.mock.calls.filter(c => c[1] === 'om_new').at(-1) as unknown as string[];
    expect(String(backfill[2])).toContain('同步中');

    // J1 成功：settle 落 submittedSeq=1 后必须刷新「当前代」的新卡，而不是因 nonce 代际变化跳过 PATCH。
    pending.resolve({ ok: true });
    await tick();
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(1));
    expect(session.sessionTag).toMatchObject({ seq: 1, submittedSeq: 1, messageId: 'om_new' });
    const synced = patchCard.mock.calls.some(c => c[1] === 'om_new' && String(c[2]).includes('已同步'));
    expect(synced).toBe(true);
  });
});

describe('fourth-round review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }
  function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }
  function click(session: Session, option: string, over: Partial<Parameters<typeof handleSessionTagCardAction>[1]> = {}) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false,
      getConfig: () => cfg, persist: vi.fn(), ...over,
    });
  }

  it('P2-1: an early-returning spawn does not release the in-flight options guard', async () => {
    const ds = spawnTarget();
    const pending = deferred<{ ok: boolean; stdout: string }>();
    const run = vi.fn(() => pending.promise);
    const reply = vi.fn(async () => 'om_once');
    const deps = { getConfig: () => cfg, run, persist: vi.fn() };
    const opts = { resume: false, workingDir: () => '/repo', sessionReply: reply };
    const first = offerSessionTagOnSpawn(ds, opts, deps);
    const second = offerSessionTagOnSpawn(ds, opts, deps);
    const third = offerSessionTagOnSpawn(ds, opts, deps);
    await tick();
    // A still owns the guard; B and C must return without deleting it.
    expect(run).toHaveBeenCalledTimes(1);
    pending.resolve({ ok: true, stdout: JSON.stringify(PROVIDER) });
    await Promise.all([first, second, third]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['~ expansion', '~/repo', '/home/test/repo'],
    ['legit $HOME fallback', '', '/home/test'],
  ])('P2-2: options and submit share the resolved working dir (%s)', async (_name, raw, resolved) => {
    const session = baseSession({ workingDir: raw });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const optionPayloads: any[] = [];
    await offerSessionTagOnSpawn(ds, {
      resume: false, workingDir: () => resolved, sessionReply: async () => 'om_card',
    }, {
      getConfig: () => cfg,
      run: async (_cmd: string, payload: any) => {
        optionPayloads.push(payload);
        return { ok: true, stdout: JSON.stringify(PROVIDER) };
      },
      persist: vi.fn(),
    });
    expect(optionPayloads[0].working_dir).toBe(resolved);

    const submitPayloads: any[] = [];
    const result = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false, getConfig: () => cfg,
      workingDir: () => resolved, persist: vi.fn(),
      run: async (_cmd: string, payload: any) => {
        submitPayloads.push(payload);
        return { ok: true };
      },
      submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
    expect(result.card).toBeDefined();
    await tick();
    expect(submitPayloads).toHaveLength(1);
    expect(submitPayloads[0]).toMatchObject({ event: 'submit', working_dir: resolved });
  });

  it('P2-3: a same-seq in-flight failure after resend lands on the new card', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const pending = deferred<{ ok: boolean }>();
    let calls = 0;
    const run = vi.fn(() => {
      calls++;
      return calls === 1 ? pending.promise : Promise.resolve({ ok: false, error: 'exit 1' });
    });
    const persist = vi.fn();
    const patchCard = vi.fn(async () => {});
    const clickRes = click(session, 'recA', { run, persist, submitEnv: { sleep: async () => {}, patchCard } });
    expect(clickRes.card).toBeDefined();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const resend = await resendSessionTagCard(ds, { sessionReply: async () => 'om_new' }, {
      persist, submitEnv: { patchCard },
    });
    expect(resend).toMatchObject({ ok: true, messageId: 'om_new' });
    pending.resolve({ ok: false, error: 'exit 1' });
    await vi.waitFor(() => expect(session.sessionTag!.failedSeq).toBe(1));
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS);
    expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1, messageId: 'om_new' });
    expect(session.sessionTag!.submittedSeq).toBeUndefined();
    const failurePatch = patchCard.mock.calls.filter(c => c[1] === 'om_new').at(-1) as unknown as string[];
    expect(String(failurePatch[2])).toContain('同步失败');
  });

  it('P2-4: a same-session hydrate during options still sends the first card', async () => {
    const ds = spawnTarget();
    const original = ds.session;
    const reply = vi.fn(async () => 'om_after_hydrate');
    const persist = vi.fn();
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => cfg,
      run: async () => {
        // principal-lane hydrate: same sessionId, fresh object, still active.
        ds.session = { ...original } as Session;
        return { ok: true, stdout: JSON.stringify(PROVIDER) };
      },
      persist,
    });
    expect(reply).toHaveBeenCalledOnce();
    expect(ds.session).not.toBe(original);
    expect(ds.session.sessionTag).toMatchObject({ messageId: 'om_after_hydrate', seq: 0 });
    expect(persist).toHaveBeenCalledWith(ds.session);
  });

  it('P3: retries a transient final card PATCH and converges without replaying submit', async () => {
    const session = baseSession({ sessionTag: stateFor() });
    const run = vi.fn(async () => ({ ok: true }));
    let patchAttempts = 0;
    const patchCard = vi.fn(async () => {
      patchAttempts++;
      if (patchAttempts === 1) throw Object.assign(new Error('temporary 500'), { status: 500 });
    });
    const sleep = vi.fn(async () => {});
    click(session, 'recA', { run, persist: vi.fn(), submitEnv: { sleep, patchCard } });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(1));
    await vi.waitFor(() => expect(patchAttempts).toBe(2));
    expect(run).toHaveBeenCalledOnce();
    expect(session.sessionTag!.cardSyncPending).toBeUndefined();
    expect(String(patchCard.mock.calls.at(-1)![2])).toContain('已同步');
  });

  it('P3: a later spawn repaints a card left pending by exhausted transient PATCH failures', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 1, submittedSeq: 0 }) });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const run = vi.fn(async () => ({ ok: true }));
    const persist = vi.fn();
    const failingPatch = vi.fn(async () => {
      throw Object.assign(new Error('temporary 500'), { status: 500 });
    });
    resubmitPendingSessionTag(session, {
      getConfig: () => cfg, findLive: () => session, persist, run,
      patchCard: failingPatch, sleep: async () => {},
    });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(1));
    expect(session.sessionTag!.cardSyncPending).toBe(true);
    expect(run).toHaveBeenCalledOnce();

    const healthyPatch = vi.fn(async () => {});
    const submitRun = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist,
      submitEnv: { patchCard: healthyPatch, sleep: async () => {}, run: submitRun },
    });
    await vi.waitFor(() => expect(healthyPatch).toHaveBeenCalled());
    await vi.waitFor(() => expect(session.sessionTag!.cardSyncPending).toBeUndefined());
    expect(submitRun).not.toHaveBeenCalled();
    expect(String(healthyPatch.mock.calls.at(-1)![2])).toContain('已同步');
  });
});

describe('fifth-round review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }
  function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }
  function click(session: Session, option: string, over: Partial<Parameters<typeof handleSessionTagCardAction>[1]> = {}) {
    return handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session }]]), canOperate: () => false,
      getConfig: () => cfg, persist: vi.fn(), ...over,
    });
  }
  function currentLine(cardJson: string): string {
    const md = JSON.parse(cardJson).body.elements.filter((e: any) => e.tag === 'markdown');
    return md.at(-1).content as string;
  }
  function temp500(): Error {
    return Object.assign(new Error('temporary 500'), { status: 500 });
  }

  it('R3-P2-A: an older pending refresh cannot overwrite the latest click card', async () => {
    const session = baseSession({
      sessionTag: stateFor({
        seq: 1, submittedSeq: 1, cardSyncPending: true,
        selection: { path: ['recA'], toggles: { team: false } },
      }),
    });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const gate = deferred<void>();
    const patched: string[] = [];
    const patchCard = vi.fn(async (_app: string, _messageId: string, cardJson: string) => {
      patched.push(cardJson);
      if (currentLine(cardJson).includes('核心服务性能优化')) await gate.promise;
    });
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(patchCard).toHaveBeenCalledTimes(1);

    const run = vi.fn(async () => ({ ok: true }));
    click(session, 'recB', { run, persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} } });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));
    // The serial lane must not start the seq2 PATCH while seq1 is still in flight.
    expect(patchCard).toHaveBeenCalledTimes(1);

    gate.resolve();
    await vi.waitFor(() => expect(patchCard.mock.calls.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(currentLine(patched.at(-1)!)).toContain('通用项目'));
    await vi.waitFor(() => expect(session.sessionTag!.cardSyncPending).toBeUndefined());
    expect(session.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2, messageId: 'om_card' });
    expect(currentLine(patched.at(-1)!)).toContain('已同步');
    expect(currentLine(patched.at(-1)!)).not.toContain('核心服务性能优化');
  });

  it('R3-P2-B: an older refresh cannot clear a newer seq pending marker', async () => {
    const session = baseSession({
      sessionTag: stateFor({
        seq: 1, submittedSeq: 1, cardSyncPending: true,
        selection: { path: ['recA'], toggles: { team: false } },
      }),
    });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const gate = deferred<void>();
    const patchCard = vi.fn(async (_app: string, _messageId: string, cardJson: string) => {
      if (currentLine(cardJson).includes('核心服务性能优化')) {
        await gate.promise;
        return;
      }
      throw temp500();
    });
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(patchCard).toHaveBeenCalledTimes(1);

    const run = vi.fn(async () => ({ ok: true }));
    click(session, 'recB', { run, persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} } });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));
    expect(patchCard).toHaveBeenCalledTimes(1);

    gate.resolve();
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledTimes(4)); // seq1 + seq2 × 3 attempts
    await vi.waitFor(() => expect(session.sessionTag!.cardSyncPending).toBe(true));

    const healthyPatch = vi.fn(async () => {});
    const submitRun = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist: vi.fn(),
      submitEnv: { patchCard: healthyPatch, sleep: async () => {}, run: submitRun },
    });
    await vi.waitFor(() => expect(healthyPatch).toHaveBeenCalled());
    await vi.waitFor(() => expect(session.sessionTag!.cardSyncPending).toBeUndefined());
    expect(submitRun).not.toHaveBeenCalled();
    expect(currentLine(healthyPatch.mock.calls.at(-1)![2])).toContain('通用项目');
    expect(currentLine(healthyPatch.mock.calls.at(-1)![2])).toContain('已同步');
  });

  it('R3-P3: first-send follow-up PATCH retries, marks pending, and a spawn repaints', async () => {
    const ds = spawnTarget();
    const patchCard = vi.fn(async () => { throw temp500(); });
    const run = vi.fn(async () => ({ ok: true }));
    const reply = vi.fn(async () => {
      handleSessionTagCardAction({
        value: { session_id: ds.session.sessionId, nonce: ds.session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
        option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: undefined,
      }, {
        activeSessions: new Map([['k', ds]]), canOperate: () => false, getConfig: () => cfg,
        persist: vi.fn(), run, submitEnv: { patchCard, sleep: async () => {} },
      });
      await vi.waitFor(() => expect(ds.session.sessionTag!.submittedSeq).toBe(1));
      return 'om_after_click';
    });
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => cfg, run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} },
    });
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledTimes(3));
    expect(ds.session.sessionTag).toMatchObject({
      seq: 1, submittedSeq: 1, messageId: 'om_after_click', cardSyncPending: true,
    });

    const healthyPatch = vi.fn(async () => {});
    const submitRun = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist: vi.fn(),
      submitEnv: { patchCard: healthyPatch, sleep: async () => {}, run: submitRun },
    });
    await vi.waitFor(() => expect(healthyPatch).toHaveBeenCalled());
    await vi.waitFor(() => expect(ds.session.sessionTag!.cardSyncPending).toBeUndefined());
    expect(submitRun).not.toHaveBeenCalled();
    expect(currentLine(healthyPatch.mock.calls.at(-1)![2])).toContain('已同步');
  });

  it('R3-P3: resend follow-up PATCH retries, marks pending, and a spawn repaints', async () => {
    const session = baseSession({
      sessionTag: stateFor({
        seq: 1, submittedSeq: 1, cardExpired: true,
        selection: { path: ['recA'], toggles: { team: false } },
      }),
    });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const patchCard = vi.fn(async () => { throw temp500(); });
    const run = vi.fn(async () => ({ ok: true }));
    const reply = vi.fn(async () => {
      handleSessionTagCardAction({
        value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
        option: 'recB', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: undefined,
      }, {
        activeSessions: new Map([['k', { session }]]), canOperate: () => false, getConfig: () => cfg,
        persist: vi.fn(), run, submitEnv: { patchCard, sleep: async () => {} },
      });
      await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));
      return 'om_resend_after_click';
    });
    const result = await resendSessionTagCard(ds, { sessionReply: reply }, {
      persist: vi.fn(), submitEnv: { patchCard, sleep: async () => {} },
    });
    expect(result).toMatchObject({ ok: true, messageId: 'om_resend_after_click' });
    await vi.waitFor(() => expect(patchCard).toHaveBeenCalledTimes(3));
    expect(session.sessionTag).toMatchObject({
      seq: 2, submittedSeq: 2, messageId: 'om_resend_after_click', cardSyncPending: true,
    });

    const healthyPatch = vi.fn(async () => {});
    const submitRun = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: vi.fn() }, {
      getConfig: () => cfg, persist: vi.fn(),
      submitEnv: { patchCard: healthyPatch, sleep: async () => {}, run: submitRun },
    });
    await vi.waitFor(() => expect(healthyPatch).toHaveBeenCalled());
    await vi.waitFor(() => expect(session.sessionTag!.cardSyncPending).toBeUndefined());
    expect(submitRun).not.toHaveBeenCalled();
    expect(currentLine(healthyPatch.mock.calls.at(-1)![2])).toContain('通用项目');
    expect(currentLine(healthyPatch.mock.calls.at(-1)![2])).toContain('已同步');
  });
});

describe('fifth-round review regressions (R3 provider boundaries)', () => {
  it('R3-3: rejects prototype-special toggle keys so card snapshot stays consistent', () => {
    const doc = JSON.stringify({
      options: [{ value: 'a', text: 'Alpha' }],
      toggles: [
        { key: '__proto__', text: 'Poison', default: true },
        { key: 'constructor', text: 'Ctor', default: false },
        { key: 'team', text: 'Team', default: true },
      ],
    });
    const parsed = parseSessionTagOptions(doc);
    expect(parsed).not.toBeNull();
    expect(parsed!.toggles.map(t => t.key)).toEqual(['team']);

    const selection = { path: ['a'], toggles: { team: true } };
    const card = buildSessionTagCard({
      sessionId: 'sess-proto', nonce: 'n1', options: parsed!, selection, sync: 'ok',
    }, 'zh');
    expect(card).not.toContain('Poison');
    expect(card).not.toContain('Ctor');
    expect(card).toContain('Team');
    expect(parsed!.toggles.some(t => t.key === '__proto__' || t.key === 'constructor')).toBe(false);
  });

  it('R3-4: a legal max-shape options document larger than the old 64k cap is accepted regardless of stdout chunks', async () => {
    const options: any[] = [];
    for (let i = 0; i < 60; i++) {
      const children = [];
      for (let j = 0; j < 7; j++) {
        children.push({
          value: (`c${i}_${j}_` + 'v'.repeat(64)).slice(0, 64),
          text: (`子项${i}-${j}-` + '文'.repeat(60)).slice(0, 60),
        });
      }
      options.push({
        value: (`o${i}_` + 'v'.repeat(64)).slice(0, 64),
        text: (`一级${i}-` + '文'.repeat(60)).slice(0, 60),
        ...(i === 0 ? { recommended: true } : {}),
        children,
      });
    }
    const doc = JSON.stringify({ title: '大文档', note: 'n'.repeat(200), options, toggles: [] });
    expect(doc.length).toBeGreaterThan(64_000); // would have been truncated by the old cap

    const dir = mkdtempSync(join(tmpdir(), 'botmux-tag-chunk-'));
    try {
      const part1 = join(dir, 'part1.json');
      const part2 = join(dir, 'part2.json');
      const splitAt = 65_000;
      writeFileSync(part1, doc.slice(0, splitAt));
      writeFileSync(part2, doc.slice(splitAt));
      const script = join(dir, 'chunked.sh');
      // Two separate stdout writes (with a delay) force pipe chunk boundaries;
      // the raised bounded capture must still buffer the whole document.
      writeFileSync(script, `cat '${part1}'; sleep 0.05; cat '${part2}'\n`);
      const ds = { session: baseSession({ sessionId: 'sess-chunk' }), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
      const reply = vi.fn(async () => 'om_chunk_card');
      await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '/repo', sessionReply: reply }, {
        getConfig: () => ({ optionsCommand: `sh ${script}`, submitCommand: 'true' }),
        persist: vi.fn(),
      });
      expect(reply).toHaveBeenCalledTimes(1);
      const sentCard = String(reply.mock.calls[0]![1]);
      expect(sentCard).toContain('select_static');
      expect(sentCard).toContain('⭐');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('R4 review regressions', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 0)); };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }
  function spawnTarget(over: Partial<Session> = {}): SessionTagSpawnTarget {
    return { session: baseSession(over), scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
  }

  it('R4-P2-1: a click during a seq0 options retry keeps seq1 and never installs a new draft', async () => {
    const session = baseSession({ sessionTag: stateFor({ messageId: '', seq: 0, nonce: 'old' }) });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    let durable = structuredClone(session.sessionTag!);
    const persist = vi.fn((s: Session) => {
      const next = s.sessionTag;
      if (next && next.seq < durable.seq) throw new Error('durable CAS rejected seq rollback');
      durable = next ? structuredClone(next) : undefined;
    });
    const optionsGate = deferred<{ ok: boolean; stdout: string }>();
    const optionsRun = vi.fn(() => optionsGate.promise);
    const reply = vi.fn(async () => 'om_new_card');
    const offer = offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => cfg, run: optionsRun, persist,
    });
    await vi.waitFor(() => expect(optionsRun).toHaveBeenCalledOnce());

    const submitGate = deferred<{ ok: boolean }>();
    const submitRun = vi.fn(() => submitGate.promise);
    const click = handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'old', action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_visible',
    }, {
      activeSessions: new Map([['k', ds]]), canOperate: () => false, getConfig: () => cfg,
      persist, run: submitRun, submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
    expect(click.card).toBeDefined();
    expect(session.sessionTag).toMatchObject({ seq: 1, messageId: 'om_visible' });
    expect(durable).toMatchObject({ seq: 1, messageId: 'om_visible' });

    optionsGate.resolve({ ok: true, stdout: JSON.stringify(PROVIDER) });
    await offer;
    // The retry must abandon its seq0 draft instead of rolling the live row back.
    expect(reply).not.toHaveBeenCalled();
    expect(session.sessionTag).toMatchObject({ seq: 1, messageId: 'om_visible', nonce: 'old' });
    expect(durable).toMatchObject({ seq: 1, messageId: 'om_visible' });
    expect(persist.mock.calls.every(([s]) => (s as Session).sessionTag?.seq !== 0)).toBe(true);

    submitGate.resolve({ ok: true });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(1));
    expect(durable).toMatchObject({ seq: 1, submittedSeq: 1 });
  });

  it('R4-P2-2: a stale seq>0 respawn resubmits the pending selection after a successful resend', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 2, submittedSeq: 1, messageId: '', nonce: 'old' }) });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const submitRun = vi.fn(async () => ({ ok: true }));
    const reply = vi.fn(async () => 'om_replacement');
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => cfg, persist: vi.fn(),
      submitEnv: { run: submitRun, sleep: async () => {}, patchCard: async () => {} },
    });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));
    expect(submitRun).toHaveBeenCalledOnce();
    expect(submitRun.mock.calls[0]![1]).toMatchObject({ session_id: session.sessionId, seq: 2 });
  });

  it('R4-P2-2: a failed replacement publish still resubmits the pending selection', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 2, submittedSeq: 1, messageId: '', nonce: 'old' }) });
    const ds = { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const submitRun = vi.fn(async () => ({ ok: true }));
    await offerSessionTagOnSpawn(ds, { resume: true, workingDir: () => '/repo', sessionReply: async () => { throw new Error('publish failed'); } }, {
      getConfig: () => cfg, persist: vi.fn(),
      submitEnv: { run: submitRun, sleep: async () => {}, patchCard: async () => {} },
    });
    await vi.waitFor(() => expect(session.sessionTag!.submittedSeq).toBe(2));
    expect(submitRun).toHaveBeenCalledOnce();
    expect(session.sessionTag!.messageId).toBe('');
  });

  it('R4-P2-3: a click promotes the session backlog waiter ahead of earlier backlog jobs', async () => {
    const calls: Array<{ sessionId: string; seq: number; released: boolean; release: () => void }> = [];
    const run = vi.fn((_cmd: string, payload: any) => new Promise<{ ok: boolean }>(resolve => {
      const call = {
        sessionId: String(payload.session_id), seq: Number(payload.seq), released: false,
        release: () => { call.released = true; resolve({ ok: true }); },
      };
      calls.push(call);
    }));
    const sessions = new Map<string, { session: Session; larkAppId: string }>();
    const add = (id: string, seq = 1, submittedSeq = 0) => {
      const session = baseSession({ sessionId: id, sessionTag: stateFor({ seq, submittedSeq }) });
      sessions.set(id, { session, larkAppId: 'app_1' });
      return session;
    };
    for (let i = 0; i < SESSION_TAG_SUBMIT_CONCURRENCY; i++) add(`sess-r4-block-${i}`);
    add('sess-r4-old-a');
    add('sess-r4-old-b');
    const target = add('sess-r4-target');

    resubmitPendingSessionTagsAfterRestore(sessions, 'app_1', {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: async () => {}, persist: vi.fn(),
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_CONCURRENCY));

    const click = handleSessionTagCardAction({
      value: { session_id: target.sessionId, nonce: target.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recB', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, {
      activeSessions: new Map([['k', { session: target }]]), canOperate: () => false,
      getConfig: () => cfg, persist: vi.fn(), run,
      submitEnv: { sleep: async () => {}, patchCard: async () => {} },
    });
    expect(click.card).toBeDefined();
    expect(target.sessionTag!.seq).toBe(2);

    // Free exactly one slot. The promoted waiter must hand it to the click,
    // not to the earlier unrelated backlog jobs.
    calls[0]!.release();
    await vi.waitFor(() => expect(calls).toHaveLength(SESSION_TAG_SUBMIT_CONCURRENCY + 1));
    expect(calls[SESSION_TAG_SUBMIT_CONCURRENCY]).toMatchObject({ sessionId: 'sess-r4-target', seq: 2 });
    expect(calls.some(c => c.sessionId === 'sess-r4-old-a')).toBe(false);

    while (calls.some(c => !c.released)) {
      for (const call of calls) if (!call.released) call.release();
      await tick();
    }
    expect(calls.some(c => c.sessionId === 'sess-r4-old-a')).toBe(true);
    expect(calls.some(c => c.sessionId === 'sess-r4-old-b')).toBe(true);
    expect(calls.filter(c => c.sessionId === 'sess-r4-target').map(c => c.seq)).toEqual([2]);
    expect(target.sessionTag).toMatchObject({ seq: 2, submittedSeq: 2 });

    // No leaked slot: a fresh session must acquire one immediately.
    const after = baseSession({ sessionId: 'sess-r4-after', sessionTag: stateFor({ seq: 1 }) });
    resubmitPendingSessionTag(after, {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: async () => {}, persist: vi.fn(),
      findLive: () => after,
    });
    await vi.waitFor(() => expect(calls.some(c => c.sessionId === 'sess-r4-after')).toBe(true));
    for (const call of calls) if (!call.released) call.release();
  });
});

describe('persistence failure keeps in-memory state consistent with the durable row', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };

  it('clear restores the tag and rethrows when the atomic delete write fails', () => {
    const session = baseSession({ sessionTag: stateFor() });
    expect(() => clearSessionTag(session, () => { throw new Error('disk full'); })).toThrow('disk full');
    expect(session.sessionTag).toMatchObject({ nonce: 'n1', messageId: 'om_card', seq: 0 });
  });

  it('resend rolls the rotated draft back when its persist fails and never sends a card', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 2, submittedSeq: 2 }) });
    const reply = vi.fn(async () => 'om_should_not_send');
    const ds = { session, scope: 'thread' as const, chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const result = await resendSessionTagCard(ds, { sessionReply: reply }, {
      persist: () => { throw new Error('disk full'); },
    });
    expect(result).toEqual({ ok: false, reason: 'publish_failed' });
    expect(reply).not.toHaveBeenCalled();
    expect(session.sessionTag).toMatchObject({ nonce: 'n1', messageId: 'om_card', seq: 2, submittedSeq: 2 });
  });

  it('initial offer rolls the first draft back when persist fails and sends no card', async () => {
    const ds = { session: baseSession(), scope: 'thread' as const, chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget;
    const reply = vi.fn(async () => 'om_card');
    await offerSessionTagOnSpawn(ds, { resume: false, workingDir: () => '/repo', sessionReply: reply }, {
      getConfig: () => cfg,
      run: async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }),
      persist: () => { throw new Error('disk full'); },
    });
    expect(reply).not.toHaveBeenCalled();
    expect(ds.session.sessionTag).toBeUndefined();
  });
});

describe('command /tag clear via durable submit lane (stack P2 fixes)', () => {
  const cfg = { optionsCommand: 'opts-cmd', submitCommand: 'submit-cmd', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };

  it('delivers an empty-path submit and removes the local tag only after success', async () => {
    const session = baseSession({
      sessionTag: stateFor({ seq: 2, submittedSeq: 1, selection: { path: ['proj-a'], toggles: {} }, workingDir: '/snap' }),
    });
    const run = vi.fn(async () => ({ ok: true }));
    const patchCard = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => cfg,
      submitEnv: { run, patchCard, sleep },
    });
    expect(result).toBe('cleared');
    expect(run).toHaveBeenCalledTimes(1);
    const payload = run.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.event).toBe('submit');
    expect(payload.selection).toEqual({ path: [], toggles: {} });
    expect(payload.seq).toBe(3);
    expect(payload.working_dir).toBe('/snap');
    // Local projection removed only after the Provider accepted the empty path.
    expect(session.sessionTag).toBeUndefined();
  });

  it('keeps the empty tombstone and reports failed when the clear submit does not deliver', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 1, selection: { path: ['proj-a'], toggles: {} } }) });
    const run = vi.fn(async () => ({ ok: false, error: 'boom' }));
    const patchCard = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => cfg,
      submitEnv: { run, patchCard, sleep },
    });
    expect(result).toBe('failed');
    expect(session.sessionTag).toBeDefined();
    expect(session.sessionTag!.selection.path).toEqual([]);
    expect(session.sessionTag!.seq).toBe(2);
    expect(session.sessionTag!.failedSeq).toBe(2);
    expect(session.sessionTag!.submittedSeq).toBeUndefined();
    // Bounded retries with the mocked backoff.
    expect(run).toHaveBeenCalledTimes(SESSION_TAG_SUBMIT_ATTEMPTS);
  });

  it('returns missing without a tag and falls back to local delete without config', async () => {
    const empty = baseSession();
    expect(await clearSessionTagViaSubmit(empty, 'app_1', { getConfig: () => cfg })).toBe('missing');
    const tagged = baseSession({ sessionTag: stateFor() });
    expect(await clearSessionTagViaSubmit(tagged, 'app_1', { getConfig: () => undefined })).toBe('cleared');
    expect(tagged.sessionTag).toBeUndefined();
  });

  it('snapshots the spawn-resolved working dir and uses it for the submit payload', async () => {
    // P2-2: options uses the resolver result; the persisted snapshot must be the
    // submit payload source even when the raw session.workingDir is unset.
    const session = baseSession({ workingDir: '' });
    const reply = vi.fn(async () => 'om_card');
    const optionsRun = vi.fn(async () => ({ ok: true, stdout: JSON.stringify(PROVIDER) }));
    await offerSessionTagOnSpawn(
      { session, scope: 'thread', chatId: 'oc_chat', larkAppId: 'app_1' } as SessionTagSpawnTarget,
      { resume: false, workingDir: () => '/resolved/ladder', sessionReply: reply },
      { getConfig: () => ({ optionsCommand: 'o', submitCommand: 's' }), run: optionsRun, persist: vi.fn() },
    );
    expect(session.sessionTag?.workingDir).toBe('/resolved/ladder');

    const submitRun = vi.fn(async () => ({ ok: true }));
    const patchCard = vi.fn(async () => {});
    const d = {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => true,
      getConfig: () => ({ optionsCommand: 'o', submitCommand: 'submit-cmd' }),
      persist: vi.fn(),
      run: submitRun,
      submitEnv: { sleep: async () => {}, patchCard },
    };
    handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, d as never);
    await tick();
    const submitPayload = submitRun.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(submitPayload.event).toBe('submit');
    expect(submitPayload.working_dir).toBe('/resolved/ladder');
  });
});

// R6（Kimi R5 review 6172001765，方案①）：降级 lane 拆除后，session 级
// quarantine 必须拦住后续人工点击创建的新 lane，直到旧进程组有退出证据。
describe('R6 session quarantine gates post-degradation clicks on group exit', () => {
  const cfg = { optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 1000 };
  const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0)); };
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }

  function currentLine(card: string): string {
    const md = JSON.parse(card).body.elements.filter((e: any) => e.tag === 'markdown');
    return md.at(-1).content as string;
  }

  function setup(waitGroupGone: (pgid: number) => Promise<boolean>, sessionId = 'sess-1234567890') {
    const session = baseSession({ sessionId, sessionTag: stateFor() });
    const first = deferred<{ ok: boolean; timedOut?: boolean; processGroupStillAlive?: boolean; processGroupId?: number }>();
    const secondRun = vi.fn(async () => ({ ok: true }));
    const run = vi.fn((_command: string, payload: { seq?: number }) =>
      (payload.seq === 1 ? first.promise : secondRun()));
    const patchCard = vi.fn(async () => {});
    const persist = vi.fn();
    const deps = {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => false,
      getConfig: () => cfg,
      persist,
      run,
      submitEnv: { sleep: async () => {}, patchCard, waitGroupGone },
    };
    const click = (option: string) => handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, deps);
    return { session, first, run, secondRun, patchCard, waitGroupGone: deps.submitEnv.waitGroupGone, click };
  }

  it('waits for group-exit evidence before starting the post-degradation submit, then delivers it', async () => {
    let releaseWait!: (gone: boolean) => void;
    const groupWait = new Promise<boolean>(r => { releaseWait = r; });
    const ctx = setup(vi.fn(async (_pgid: number) => groupWait));

    ctx.click('recA'); // seq=1 在途
    await vi.waitFor(() => expect(ctx.run).toHaveBeenCalledOnce());
    ctx.click('recB'); // seq=2 排队
    await tick();
    ctx.first.resolve({ ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: 424242 });
    await tick();
    // R5 降级结算完成、lane 拆除；seq=2 标记 failed。
    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.session.sessionTag).toMatchObject({ seq: 2, failedSeq: 2 });

    // 降级结算后的再次点击 → seq=3，新 lane 必须被 quarantine 门拦住。
    ctx.click('recA');
    await tick();
    expect(ctx.session.sessionTag!.seq).toBe(3);
    expect(ctx.waitGroupGone).toHaveBeenCalledWith(424242);
    expect(ctx.secondRun).not.toHaveBeenCalled();

    // 旧组退出证据到达 → 门放行，seq=3 提交启动并成功送达。
    releaseWait(true);
    await tick();
    expect(ctx.secondRun).toHaveBeenCalledOnce();
    expect(ctx.session.sessionTag!.submittedSeq).toBe(3);
  });

  it('fails the new submit without starting it when the quarantined group is still alive', async () => {
    const ctx = setup(vi.fn(async () => false));
    ctx.click('recA');
    await vi.waitFor(() => expect(ctx.run).toHaveBeenCalledOnce());
    ctx.click('recB');
    await tick();
    ctx.first.resolve({ ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: 424243 });
    await tick();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.click('recA'); // seq=3
    await tick();
    expect(ctx.waitGroupGone).toHaveBeenCalledWith(424243);
    expect(ctx.secondRun).not.toHaveBeenCalled();
    expect(ctx.session.sessionTag).toMatchObject({ seq: 3, failedSeq: 3 });
    expect(ctx.session.sessionTag!.submittedSeq).toBeUndefined();
  });

  it('drains a click that lands while the quarantined wait is pending, settling the newest seq failed', async () => {
    let releaseWait!: (gone: boolean) => void;
    let waitCalls = 0;
    const waitGroupGone = vi.fn(async (_pgid: number) => {
      waitCalls += 1;
      if (waitCalls === 1) return new Promise<boolean>(r => { releaseWait = r; });
      return false;
    });
    const ctx = setup(waitGroupGone, 'sess-r6-drain');

    ctx.click('recA'); // seq=1 在途
    await vi.waitFor(() => expect(ctx.run).toHaveBeenCalledOnce());
    ctx.first.resolve({ ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: 4242 });
    await tick();
    // R5 降级结算完成、lane 拆除；quarantine 建立。
    expect(ctx.run).toHaveBeenCalledOnce();
    expect(ctx.session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1 });
    expect(ctx.session.sessionTag!.submittedSeq).toBeUndefined();

    ctx.click('recB'); // seq=2：新 lane 进入 deferred waitGroupGone
    await tick();
    expect(ctx.session.sessionTag!.seq).toBe(2);
    expect(ctx.waitGroupGone).toHaveBeenCalledWith(4242);
    expect(ctx.secondRun).not.toHaveBeenCalled();

    ctx.click('recA'); // seq=3：等待期间进入 lane.pending
    await tick();
    expect(ctx.session.sessionTag!.seq).toBe(3);

    releaseWait(false);
    await tick();

    // 等待超时后不得启动 seq=2/seq=3；最新选择直接 failed 而非停在 pending。
    expect(ctx.run).toHaveBeenCalledOnce();
    expect(ctx.secondRun).not.toHaveBeenCalled();
    expect(ctx.session.sessionTag).toMatchObject({ seq: 3, failedSeq: 3 });
    expect(ctx.session.sessionTag!.submittedSeq).not.toBe(3);
    expect(sessionTagSyncStatus(ctx.session.sessionTag!)).toBe('failed');
    const cardPatches = ctx.patchCard.mock.calls
      .filter(call => call[1] === 'om_card')
      .map(call => String(call[2]));
    expect(currentLine(cardPatches.at(-1))).toContain('同步失败');

    // quarantine 保留：下一次点击仍先等待旧组退出证据。
    ctx.click('recB'); // seq=4
    await tick();
    expect(ctx.waitGroupGone).toHaveBeenCalledTimes(2);
    expect(ctx.waitGroupGone).toHaveBeenLastCalledWith(4242);
    expect(ctx.secondRun).not.toHaveBeenCalled();
    expect(ctx.session.sessionTag!.failedSeq).toBe(4);
  });
});

describe('P2 acceptance matrix: clear durability and workingDir sources', () => {
  const cfg = { optionsCommand: 'opts-cmd', submitCommand: 'submit-cmd', timeoutMs: 1000 };
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)); };

  it('restart/backlog resubmits an empty-path clear tombstone', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 2, submittedSeq: 1, selection: { path: [], toggles: {} } }) });
    const run = vi.fn(async () => ({ ok: true }));
    const ok = resubmitPendingSessionTag(session, {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: vi.fn(async () => {}), persist: vi.fn(),
    });
    expect(ok).toBe(true);
    await tick();
    expect(run).toHaveBeenCalledTimes(1);
    const payload = run.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.selection).toEqual({ path: [], toggles: {} });
    expect(payload.seq).toBe(2);
  });

  it('reports busy while a lane is active for the session', async () => {
    const session = baseSession({ sessionId: 'sess-clear-busy', sessionTag: stateFor({ seq: 1, selection: { path: ['a'], toggles: {} } }) });
    let release!: (v: unknown) => void;
    const run = vi.fn(() => new Promise(resolve => { release = resolve; }));
    const d = {
      activeSessions: new Map([['k', { session }]]), canOperate: () => true, getConfig: () => cfg, persist: vi.fn(),
      run, submitEnv: { sleep: async () => {}, patchCard: vi.fn(async () => {}) },
    };
    handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, d as never);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => cfg, submitEnv: { run: vi.fn(), patchCard: vi.fn(), sleep: async () => {} },
    });
    expect(result).toBe('busy');
    release({ ok: true });
    await tick();
  });

  it('returns failed and rolls the live state back when the clear-seq persist throws', async () => {
    const session = baseSession({ sessionTag: stateFor({ seq: 1, selection: { path: ['proj-a'], toggles: {} } }) });
    const original = session.sessionTag;
    const result = await clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => cfg,
      persist: () => { throw new Error('disk full'); },
      submitEnv: { run: vi.fn(), patchCard: vi.fn(), sleep: async () => {} },
    });
    expect(result).toBe('failed');
    expect(session.sessionTag).toBe(original);
  });

  it('submit payload uses an explicit pinned workingDir when no snapshot exists', async () => {
    const session = baseSession({ workingDir: '/pin/dir', sessionTag: stateFor() });
    const submitRun = vi.fn(async () => ({ ok: true }));
    const patchCard = vi.fn(async () => {});
    const d = {
      activeSessions: new Map([['k', { session }]]), canOperate: () => true, getConfig: () => cfg, persist: vi.fn(),
      run: submitRun, submitEnv: { sleep: async () => {}, patchCard },
    };
    handleSessionTagCardAction({
      value: { session_id: session.sessionId, nonce: 'n1', action: SESSION_TAG_PICK_ACTION },
      option: 'recA', operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, d as never);
    await tick();
    expect((submitRun.mock.calls.at(-1)![1] as Record<string, unknown>).working_dir).toBe('/pin/dir');
  });

  it('restore/backlog falls back to session.workingDir for old states without a snapshot', async () => {
    const session = baseSession({ workingDir: '/restored/cwd', sessionTag: stateFor({ seq: 1, selection: { path: ['a'], toggles: {} } }) });
    const run = vi.fn(async () => ({ ok: true }));
    resubmitPendingSessionTag(session, {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: vi.fn(async () => {}), persist: vi.fn(),
    });
    await tick();
    expect((run.mock.calls[0]![1] as Record<string, unknown>).working_dir).toBe('/restored/cwd');
  });

  it('restore/backlog prefers the persisted workingDir snapshot', async () => {
    const session = baseSession({
      workingDir: '/raw',
      sessionTag: stateFor({ seq: 1, selection: { path: ['a'], toggles: {} }, workingDir: '/snapshot/cwd' }),
    });
    const run = vi.fn(async () => ({ ok: true }));
    resubmitPendingSessionTag(session, {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: vi.fn(async () => {}), persist: vi.fn(),
    });
    await tick();
    expect((run.mock.calls[0]![1] as Record<string, unknown>).working_dir).toBe('/snapshot/cwd');
  });

  it('restore/backlog uses the injected resolver when snapshot and raw workingDir are empty', async () => {
    // P2 boundary (PR #4482 review 6173881101): pre-snapshot states with
    // session.workingDir='' must not send working_dir:'' on restore; the daemon
    // injects the same getSessionWorkingDir layering used by the options payload.
    const session = baseSession({
      workingDir: '',
      sessionTag: stateFor({ seq: 1, selection: { path: ['a'], toggles: {} } }),
    });
    const run = vi.fn(async () => ({ ok: true }));
    resubmitPendingSessionTag(session, {
      getConfig: () => cfg, run, sleep: async () => {}, patchCard: vi.fn(async () => {}), persist: vi.fn(),
      workingDir: () => '/bot/default/ladder',
    });
    await tick();
    expect((run.mock.calls[0]![1] as Record<string, unknown>).working_dir).toBe('/bot/default/ladder');
  });

  it('notifies the running clear when quarantine drain settles a queued click (P3 6174337617)', async () => {
    // Kimi P3 (review 6174337617 @66d2): failDrainQuarantinedLane drains a
    // queued click instead of the lane's running /tag clear job. The clear's
    // onSettled must still fire once, otherwise clearSessionTagViaSubmit waits
    // out the full 240s CLEAR_COMMAND_WAIT_MS. Prescribed sequence: a prior
    // degraded submit seeds the session quarantine -> clear enters a deferred
    // waitGroupGone -> a new card click queues during the wait -> the wait
    // resolves false -> the clear returns 'failed' promptly, no Provider run
    // happens for the clear/queued jobs, and the newest seq is failed.
    const sessionId = 'sess-p3-clear-on-settled';
    const session = baseSession({ sessionId, sessionTag: stateFor() });
    const PGID = 555017;
    const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise(r => setTimeout(r, 0)); };
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(r => { resolve = r; });
      return { promise, resolve };
    }

    // Seed the quarantine entry: the seq=1 card submit's group survives SIGKILL.
    const seedFirst = deferred<{ ok: boolean; timedOut?: boolean; processGroupStillAlive?: boolean; processGroupId?: number }>();
    const seedRun = vi.fn(() => seedFirst.promise);
    const patchCard = vi.fn(async () => {});
    const cardDeps = {
      activeSessions: new Map([['k', { session }]]),
      canOperate: () => true,
      getConfig: () => cfg,
      persist: vi.fn(),
      run: seedRun,
      submitEnv: { sleep: async () => {}, patchCard, waitGroupGone: vi.fn(async () => false) },
    };
    const clickCard = (option: string) => handleSessionTagCardAction({
      value: { session_id: sessionId, nonce: session.sessionTag!.nonce, action: SESSION_TAG_PICK_ACTION },
      option, operatorOpenId: 'ou_owner', larkAppId: 'app_1', cardMessageId: 'om_card',
    }, cardDeps as never);

    clickCard('recA'); // seq=1 seed submit in flight
    await vi.waitFor(() => expect(seedRun).toHaveBeenCalledOnce());
    seedFirst.resolve({ ok: false, timedOut: true, processGroupStillAlive: true, processGroupId: PGID });
    await flush();
    expect(seedRun).toHaveBeenCalledTimes(1);
    expect(session.sessionTag).toMatchObject({ seq: 1, failedSeq: 1 });

    // /tag clear bumps to seq=2 (empty path) and blocks at the quarantine gate.
    let releaseClearWait!: (gone: boolean) => void;
    const clearWait = vi.fn((_pgid: number) => new Promise<boolean>(r => { releaseClearWait = r; }));
    const clearRun = vi.fn(async () => ({ ok: true }));
    const clearPromise = clearSessionTagViaSubmit(session, 'app_1', {
      getConfig: () => cfg,
      persist: vi.fn(),
      submitEnv: { waitGroupGone: clearWait, run: clearRun, patchCard, sleep: async () => {} },
    });
    await vi.waitFor(() => expect(clearWait).toHaveBeenCalledWith(PGID));
    expect(clearRun).not.toHaveBeenCalled();

    // A card click landing during the wait becomes the lane's pending job (seq=3).
    clickCard('recB');
    await flush();
    expect(session.sessionTag!.seq).toBe(3);

    // Group still alive: the drain settles the queued click failed and must
    // notify the running clear exactly once; the command resolves without the
    // 240s cap (Vitest's per-test timeout would otherwise bite).
    releaseClearWait(false);
    const result = await clearPromise;
    expect(result).toBe('failed');
    expect(clearRun).not.toHaveBeenCalled();
    expect(seedRun).toHaveBeenCalledTimes(1);
    expect(session.sessionTag).toMatchObject({ seq: 3, failedSeq: 3 });
    expect(sessionTagSyncStatus(session.sessionTag!)).toBe('failed');
  }, 15_000);
});
