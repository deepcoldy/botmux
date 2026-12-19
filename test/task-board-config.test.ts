import { describe, expect, it } from 'vitest';
import { composeStewardGuide, normalizeStewardConfig, stewardTaskBoardCardOn } from '../src/core/decision-board/model.js';
import { BOARD_CARD_TIP_MAX_LENGTH, normalizeBoardCardConfig, resolveBoardCardConfig } from '../src/core/decision-board/task-board-config.js';
import { stewardFormFrom, stewardPayload } from '../src/dashboard/web/decision-board-model.js';

describe('task board steward configuration', () => {
  it.each([undefined, null, {}])('keeps existing steward settings with default card settings %j', boardCard => {
    const steward = { enabled: true, chatId: 'oc_s', dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker',
      taskBoardCard: true, guideMode: 'replace' as const, guideText: 'Keep my rules',
      autoJoinNewGroups: false, autoJoinSoloGroups: true, decisionCards: false, closeHints: true,
      taskHints: true, vars: { custom: 'kept' } };
    expect(normalizeStewardConfig({ ...steward, boardCard })).toEqual({ ok: true, value: steward });
  });
  it('defaults old configs to compact and derives table-only defaults without writing them', () => {
    expect(normalizeStewardConfig({ boardCard: {} })).toEqual({ ok: true, value: null });
    expect(resolveBoardCardConfig()).toMatchObject({ layout: 'compact', groupBy: 'state', threadJumpMode: 'top', showStats: false });
    expect(resolveBoardCardConfig()).not.toHaveProperty('collapseSubtasks');
    expect(normalizeBoardCardConfig({ collapseSubtasks: false })).toEqual({ ok: true });
    expect(normalizeBoardCardConfig({ groupBy: 'stateAndOriginThread', collapseSubtasks: false })).toEqual({
      ok: true, value: { groupBy: 'stateAndOriginThread' },
    });
    expect(normalizeBoardCardConfig({ groupBy: 'stateAndOriginThread', collapseSubtasks: true })).toEqual({
      ok: true, value: { groupBy: 'stateAndOriginThread', collapseSubtasks: true },
    });
    expect(resolveBoardCardConfig({ groupBy: 'stateAndOriginThread', collapseSubtasks: true })).toMatchObject({ groupBy: 'stateAndOriginThread' });
    expect(resolveBoardCardConfig({ groupBy: 'stateAndOriginThread', collapseSubtasks: true })).not.toHaveProperty('collapseSubtasks');
    expect(normalizeStewardConfig({ enabled: true, boardCard: { groupBy: 'originThread', collapseSubtasks: false } })).toEqual({
      ok: true, value: { enabled: true, boardCard: { groupBy: 'originThread' } },
    });
    const legacyTrue = { enabled: true, boardCard: { groupBy: 'originThread' as const, collapseSubtasks: true } };
    expect(normalizeStewardConfig(legacyTrue)).toEqual({ ok: true, value: legacyTrue });
    expect(stewardPayload(stewardFormFrom(legacyTrue))).toEqual(legacyTrue);
    expect(stewardPayload(stewardFormFrom({ ...legacyTrue, boardCard: { ...legacyTrue.boardCard, collapseSubtasks: false } })))
      .toEqual({ ...legacyTrue, boardCard: { ...legacyTrue.boardCard, collapseSubtasks: false } });
    expect(normalizeStewardConfig({ boardCard: { layout: 'table' } })).toEqual({
      ok: true, value: { enabled: false, boardCard: { layout: 'table' } },
    });
    expect(resolveBoardCardConfig({ layout: 'table' })).toMatchObject({
      groupBy: 'state', threadJumpMode: 'latest', collapsedStates: ['active', 'waiting'], sort: 'updatedDesc', showStats: true,
    });
    expect(resolveBoardCardConfig({ layout: 'table', groupBy: 'originThread', collapsedStates: [], showStats: false, threadJumpMode: 'top' })).toMatchObject({
      groupBy: 'originThread', collapsedStates: [], showStats: false, threadJumpMode: 'top',
    });
    expect(normalizeBoardCardConfig({ layout: 'table', groupBy: 'originThread' })).toEqual({
      ok: true, value: { layout: 'table', groupBy: 'originThread' },
    });
    expect(normalizeBoardCardConfig({ layout: 'table', groupBy: 'stateAndOriginThread' })).toEqual({
      ok: true, value: { layout: 'table', groupBy: 'stateAndOriginThread' },
    });
    expect(resolveBoardCardConfig({ layout: 'table', groupBy: 'stateAndOriginThread' })).toMatchObject({
      layout: 'table', groupBy: 'stateAndOriginThread',
    });
    expect(normalizeBoardCardConfig({ groupBy: 'state' })).toEqual({
      ok: true, value: { groupBy: 'state' },
    });
  });
  it('trims tips and omits blank tips, including an otherwise empty card config', () => {
    expect(normalizeBoardCardConfig({ headerTip: ' \n ', footerTip: '\t' })).toEqual({ ok: true });
    expect(normalizeStewardConfig({ enabled: true, boardCard: { headerTip: ' ' } })).toEqual({ ok: true, value: { enabled: true } });
    expect(normalizeBoardCardConfig({ layout: 'table', headerTip: ' header \n', footerTip: ' ' })).toEqual({ ok: true, value: { layout: 'table', headerTip: 'header' } });
  });
  // 对象行：Bun 的 it.each 会把数组行展开成位置参数，空数组行会让回调收到零参并按 done 回调等待超时；
  // 用 { boardCard } 行既保留空数组覆盖，又对 Node/Bun 双引擎稳定。
  it.each([
    { boardCard: true }, { boardCard: [] }, { boardCard: { groupBy: 'chat' } }, { boardCard: { groupBy: 1 } },
    { boardCard: { collapseSubtasks: 'true' } }, { boardCard: { collapseSubtasks: 1 } },
    { boardCard: { columns: [] } }, { boardCard: { columns: ['task', 'task'] } }, { boardCard: { columns: ['cost'] } },
    { boardCard: { collapsedStates: ['done'] } }, { boardCard: { sort: 'priority' } }, { boardCard: { threadJumpMode: 0 } },
    { boardCard: { showAll: 'false' } }, { boardCard: { headerTip: '字'.repeat(BOARD_CARD_TIP_MAX_LENGTH + 1) } }, { boardCard: { extra: true } },
  ])('rejects invalid card settings %j', ({ boardCard }) => {
    expect(normalizeStewardConfig({ boardCard })).toMatchObject({ ok: false, reason: expect.stringContaining('steward.boardCard') });
  });
  it('stores the opt-in only when true and requires an enabled steward with chat', () => {
    expect(normalizeStewardConfig({ taskBoardCard: false })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig({ taskBoardCard: null })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig({ taskBoardCard: true })).toEqual({ ok: true, value: { enabled: false, taskBoardCard: true } });
    expect(normalizeStewardConfig({ taskBoardCard: 'true' }).ok).toBe(false);
    expect(stewardTaskBoardCardOn({ enabled: true, chatId: 'oc_1', taskBoardCard: true })).toBe(true);
    expect(stewardTaskBoardCardOn({ enabled: false, chatId: 'oc_1', taskBoardCard: true })).toBe(false);
    expect(stewardTaskBoardCardOn({ enabled: true, taskBoardCard: true })).toBe(false);
    expect(stewardTaskBoardCardOn({ enabled: true, chatId: 'oc_1' })).toBe(false);
  });
  it('validates variables and drops an empty object', () => {
    const valid = { enabled: true, vars: { 派活群: 'oc_group', key_2: 'value\nnext' } };
    expect(normalizeStewardConfig(valid)).toEqual({ ok: true, value: valid });
    expect(normalizeStewardConfig({ vars: {} })).toEqual({ ok: true, value: null });
    for (const vars of [null, [], { 'bad-key': 'v' }, { '': 'v' }, { ['x'.repeat(33)]: 'v' }, { x: 'a'.repeat(2001) }, { x: 4 }, Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v']))]) {
      const result = normalizeStewardConfig({ vars });
      expect(result.ok, JSON.stringify(vars)).toBe(false);
      if (!result.ok) expect(result.reason).toBeTruthy();
    }
  });
  it('interpolates once, preserves unknown placeholders and names them', () => {
    const result = composeStewardGuide({ enabled: true, guideMode: 'replace', guideText: '{{群}} {{空}} {{未知}} {{未知}}', vars: { 群: '{{空}}', 空: '' } }, 'zh');
    expect(result).toBe('{{空}}  {{未知}} {{未知}}\n未设置的变量：未知，先问 owner');
    expect(composeStewardGuide({ enabled: true, guideMode: 'replace', guideText: '{{x}}', vars: { x: 'ok' } }, 'en')).toBe('ok');
  });
  it('leaves non-variable template syntax unchanged without adding a warning', () => {
    const helm = '{{ .Values.x }}';
    const append = composeStewardGuide({ enabled: true, guideText: helm }, 'zh');
    expect(append).toContain(helm);
    expect(append).not.toContain('未设置的变量');
    const tooLong = `{{${'x'.repeat(33)}}}`;
    expect(composeStewardGuide({ enabled: true, guideMode: 'replace', guideText: `${helm} ${tooLong}` }, 'zh')).toBe(`${helm} ${tooLong}`);
    expect(composeStewardGuide({ enabled: true, guideMode: 'replace', guideText: `${helm} {{变量_1}}` }, 'zh')).toBe(`${helm} {{变量_1}}\n未设置的变量：变量_1，先问 owner`);
  });
  it('round trips variables and the hidden task board switch through dashboard payload', () => {
    const config = { enabled: true, chatId: 'oc_1', taskBoardCard: true, vars: { 群: 'oc_2', bot: 'a\nb' } };
    expect(stewardPayload(stewardFormFrom(config))).toEqual(config);
    expect(normalizeStewardConfig(stewardPayload(stewardFormFrom(config)))).toEqual({ ok: true, value: config });
  });
});

describe('steward entry fields and automatic variables', () => {
  it('validates optional fields and round trips through the Dashboard form', () => {
    const config = { enabled: true, taskBoardCard: true, dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker' };
    expect(normalizeStewardConfig(config)).toEqual({ ok: true, value: config });
    expect(stewardPayload(stewardFormFrom(config))).toEqual(config);
    expect(normalizeStewardConfig({ enabled: true, dispatchChatId: '', workerBot: '' })).toEqual({ ok: true, value: { enabled: true } });
    for (const input of [{ dispatchChatId: 'group' }, { dispatchChatId: 1 }, { workerBot: 'ou_worker' }, { workerBot: 1 }]) {
      expect(normalizeStewardConfig(input).ok).toBe(false);
    }
  });
  it('uses fixed sources over vars, falls back to vars and reports missing values', () => {
    const cfg = { enabled: true, guideMode: 'replace' as const, guideText: '{{派活群}} {{接活bot}} {{owner}}', dispatchChatId: 'oc_real', workerBot: 'cli_real', vars: { 派活群: 'oc_old', 接活bot: 'cli_old', owner: 'ou_old' } };
    expect(composeStewardGuide(cfg, 'zh', 'ou_real')).toBe('oc_real cli_real ou_real');
    expect(composeStewardGuide({ ...cfg, dispatchChatId: undefined, workerBot: undefined }, 'zh')).toBe('oc_old cli_old ou_old');
    expect(composeStewardGuide({ ...cfg, dispatchChatId: undefined, workerBot: undefined, vars: undefined }, 'zh')).toContain('未设置的变量：派活群、接活bot、owner');
    const unchanged = { enabled: true, guideMode: 'replace' as const, guideText: '普通规则 {{custom}}', vars: { custom: '保留' } };
    expect(composeStewardGuide(unchanged, 'zh', 'ou_real')).toBe('普通规则 保留');
  });
});

describe('default guide consumes the dispatch entry config', () => {
  const entryCfg = { enabled: true, taskBoardCard: true, dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker' };
  it.each([['zh', 'ou_owner'], ['en', 'ou_owner']] as const)(
    'puts the dispatch group, worker app id and owner open id into the default %s preset when no custom rules exist',
    (locale, owner) => {
      const guide = composeStewardGuide(entryCfg, locale, owner);
      expect(guide).toContain('oc_dispatch');
      expect(guide).toContain('cli_worker');
      expect(guide).toContain('ou_owner');
      expect(guide).not.toContain('{{派活群}}');
      expect(guide).not.toContain('{{接活bot}}');
      expect(guide).not.toContain('未设置的变量：派活群');
      expect(guide).not.toContain('Unset variables:');
      expect(guide).toContain(locale === 'zh' ? '私聊入口规则' : 'Private-chat entry rules');
      const protocolSteps = [
        'botmux dispatch --chat-id oc_dispatch --bot-app cli_worker',
        'botmux send --chat-id oc_dispatch --into',
        '--key topic:',
        '--link "thread=oc_dispatch/',
      ];
      for (const step of protocolSteps) expect(guide).toContain(step);
      for (let index = 1; index < protocolSteps.length; index++) {
        expect(guide.indexOf(protocolSteps[index]!), protocolSteps[index]).toBeGreaterThan(guide.indexOf(protocolSteps[index - 1]!));
      }
    },
  );
  it('does not add the entry section to stewards without entry config (existing guides stay unchanged)', () => {
    const zh = composeStewardGuide({ enabled: true, taskBoardCard: true }, 'zh', 'ou_owner');
    expect(zh).not.toContain('私聊入口规则');
    expect(zh).not.toContain('oc_dispatch');
    const en = composeStewardGuide({ enabled: true }, 'en', 'ou_owner');
    expect(en).not.toContain('Private-chat entry rules');
  });
  it('gates the entry section on matching vars too and substitutes their values', () => {
    const guide = composeStewardGuide({ enabled: true, vars: { 派活群: 'oc_v', 接活bot: 'cli_v' } }, 'zh');
    expect(guide).toContain('私聊入口规则');
    expect(guide).toContain('oc_v');
    expect(guide).toContain('cli_v');
  });
  it('does not inject the system entry section when custom guide text owns the rules', () => {
    const guide = composeStewardGuide({ ...entryCfg, guideText: '我的自定义规则 {{派活群}}' }, 'zh', 'ou_owner');
    expect(guide).not.toContain('私聊入口规则');
    expect(guide).toContain('我的自定义规则 oc_dispatch');
  });
});
