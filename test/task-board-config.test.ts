import { describe, expect, it } from 'vitest';
import { composeStewardGuide, normalizeStewardConfig, stewardTaskBoardCardOn } from '../src/core/decision-board/model.js';
import { stewardFormFrom, stewardPayload } from '../src/dashboard/web/decision-board-model.js';

describe('task board steward configuration', () => {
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
