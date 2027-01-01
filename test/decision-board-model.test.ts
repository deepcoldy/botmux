/**
 * 决策看板纯模型：CLI 参数解析（选项 / 关联 / 事项引用）、关联链接、侧栏 AppLink、
 * 管家配置校验、规则拼接与批次消息。
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  cleanChatName,
  applyBoardStepUpdates,
  BOARD_STATE_LABELS,
  formatBatchEntries,
  composeStewardGuide,
  effectivePrimaryChat,
  linkText,
  itemMissingChat,
  linkDefaultLabel,
  formatBatchEcho,
  formatBatchEchoCard,
  formatBatchMessage,
  splitEchoText,
  formatBoardTurnId,
  linkUrl,
  normalizeStewardConfig,
  normalizeBoardSteps,
  parseBoardStepSpec,
  parseBoardStepUpdateSpec,
  parseBoardTurnId,
  parseItemRef,
  parseLinkSpec,
  parseOptionSpec,
  parseUnlinkSpec,
  renderStewardHintBlock,
  sidebarAppLink,
  stewardGuidePreset,
  stewardJoinsNewGroups,
  stewardReady,
} from '../src/core/decision-board/model.js';
import { validateMentionDecision } from '../src/services/send-policy.js';

describe('private entry guide compatibility', () => {
  const cases = [
    { enabled: true },
    { enabled: true, chatId: 'oc_x', closeHints: true, taskHints: true },
    { enabled: true, dispatchChatId: 'oc_x', workerBot: 'cli_x', guideText: 'custom {{派活群}} {{接活bot}} {{owner}}' },
    { enabled: true, dispatchChatId: 'oc_x', workerBot: 'cli_x', guideText: 'custom {{派活群}} {{接活bot}} {{owner}}', guideMode: 'replace' as const },
  ];
  // SHA-256 pins for composed-guide compatibility. Cases 0–2 embed the built-in
  // preset and move with intentional create-group dispatch and generic snapshot/
  // custom-patrol guidance; case 3 is guideMode=replace and stays byte-identical.
  const hashes = {
    zh: ['a099c97181f0e2bfd31354816c48dd71b0ec227fc8e1d131777e4c87e8a65ed2', '665d3195aa74059d682be6a0aa0c22cfeb7f9039103ef1dedd044b0a9e8e3a02', '1d8c2b52a6665473dc1d35afc5b99839dd31173f0bf4fee2292ba3250f71e4f3', '9655d320df25d4de96c4783f6086ae6a1fe91ce0821f08b761c4bce5694ab496'],
    en: ['83cc23890394edb78d7e4dc00536347d3af186dba0688c7ce8adb718829054e3', '68c51d209aeee7cdda9eb1a3bd4cc71841195e5ec46e071b3c18618e9ee2379d', '5f6292864570c2e3fabca4640b7570c359a99044b28392adffebfd43dfc208ed', '9655d320df25d4de96c4783f6086ae6a1fe91ce0821f08b761c4bce5694ab496'],
  };
  it.each(['zh', 'en'] as const)('pins composed %s guide compatibility cases', locale => {
    for (const [i, cfg] of cases.entries()) {
      expect(createHash('sha256').update(composeStewardGuide(cfg, locale, 'ou_owner')).digest('hex')).toBe(hashes[locale][i]);
    }
  });
  it.each(['zh', 'en'] as const)('replaces conflicting %s sections and preserves both hint insertions', locale => {
    const guide = composeStewardGuide({ enabled: true, chatId: 'oc_x', dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker', closeHints: true, taskHints: true }, locale, 'ou_owner');
    const expected = locale === 'zh'
      ? ['## 私聊入口规则', '## 开工', '## 要 owner 拍板', '## 附图文说明', '## 执行一批决定', '## 推进标准', '## 收到提示', '## 子任务结果', '--close-when', '（owner 没有写。不做不可逆操作。）']
      : ['## Private-chat entry rules', '## Starting work', '## Asking the owner to decide', '## Attaching an explainer', '## Executing a batch', '## Standard', '## Board hints', '## Subtask results', '--close-when'];
    for (const item of expected) expect(guide).toContain(item);
    for (const value of ['oc_dispatch', 'cli_worker', 'ou_owner']) expect(guide).toContain(value);
    for (const removed of locale === 'zh' ? ['## 接任务（', '## 推进\n', '## 定时巡检（'] : ['## Taking a task (', '## Pushing work forward', '## Scheduled patrol (']) expect(guide).not.toContain(removed);
  });
  it.each(['zh', 'en'] as const)('requires explicit scheduling consent and supports legacy thread ids (%s)', locale => {
    const guide = composeStewardGuide({ enabled: true, chatId: 'oc_x', dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker' }, locale, 'ou_owner');
    expect(guide).toContain(locale === 'zh' ? '只有 owner 明确要求定时巡检或日报时' : 'only when the owner explicitly asks for that cadence');
    expect(guide).not.toContain(locale === 'zh' ? '缺「入口巡检」或「入口日报」' : 'create missing entry patrol');
    expect(guide).toContain('thread:omt_');
    expect(guide).toContain('topic.lastActiveAt');
    expect(guide).toContain('botmux send --response-kind final --mention ou_owner');
    expect(guide).toContain(locale === 'zh' ? '日报只有「昨天完成」时不 @' : 'A completed-only daily report is not a mention case');
    expect(guide).not.toContain(locale === 'zh' ? '历史里找「根消息' : 'history for older');
  });
  it.each(['zh', 'en'] as const)('keeps close-when guidance inside the board-hints section (%s)', locale => {
    const guide = composeStewardGuide({ enabled: true, chatId: 'oc_x', dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker', closeHints: true }, locale, 'ou_owner');
    const section = guide.indexOf(locale === 'zh' ? '## 收到提示' : '## Board hints');
    const closeWhen = guide.indexOf('--close-when');
    const originalBullet = guide.indexOf(locale === 'zh' ? '- 这是后台巡检' : '- These come from a background check', section);
    expect(section).toBeGreaterThanOrEqual(0);
    expect(closeWhen).toBeGreaterThan(section);
    expect(closeWhen).toBeLessThan(originalBullet);
  });
  it('requires reading the guide for all stewards and includes the triage core only when entry is active', () => {
    for (const cfg of [undefined, { enabled: true }, { enabled: true, dispatchChatId: 'oc_x', guideText: 'custom' }]) {
      const hint = renderStewardHintBlock('oc_x', cfg);
      expect(hint).toContain('Read all output');
      expect(hint).not.toContain('Triage:');
    }
    const hint = renderStewardHintBlock('oc_x', { enabled: true, vars: { 派活群: 'oc_x' } });
    for (const text of ['Triage:', 'dispatch → mention the owner']) expect(hint).toContain(text);
    expect(hint).not.toContain('botmux schedule list');
    expect(hint).not.toContain('create missing patrol');
  });
});

describe('generic scheduled patrol guide', () => {
  it.each(['zh', 'en'] as const)('%s separates the native snapshot from owner-defined scheduled rules', locale => {
    const guide = stewardGuidePreset(locale);
    const start = guide.indexOf(locale === 'zh' ? '## 定时巡检' : '## Scheduled patrol');
    const end = guide.indexOf(locale === 'zh' ? '## 推进标准' : '## Standard', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const section = guide.slice(start, end);
    expect(section).toContain('botmux steward snapshot --json');
    expect(section).toContain('botmux schedule list');
    expect(section).toContain('botmux schedule add');
    expect(section).toContain('--silent');
    expect(section).toContain('--include-pr');
    expect(section).toContain(locale === 'zh' ? '不同主题或频率可以建多条独立规则' : 'Independent rules with different topics or cadences can coexist');
    expect(section).toContain(locale === 'zh' ? '无增量保持静默' : 'send nothing when there is no increment');
    expect(section).toContain(locale === 'zh' ? '文档、调研、数据分析、运营反馈' : 'Documents, research, data analysis, operations feedback');
    expect(section).not.toContain('gh pr list --author');
    expect(section).not.toContain('git config user.name');
    expect(section).not.toContain(locale === 'zh' ? '最近 7 天' : 'last 7 days');
  });
});

describe('board guide decide/waiting boundary', () => {
  const ownerBlockedZh = [
    '需要 owner 拍板选方向、在方案间取舍或亲手解锁操作的用 decide',
    '已交付结果等 owner 核对验收用 accept',
    '硬边界：waiting 只用于等外部第三方、前置依赖',
    '绝不放进 waiting',
    '某条 waiting 实际卡在 owner 本人',
    '建包、2FA、审批、授权',
  ];
  const ownerBlockedEn = [
    'use decide (with options or a concrete action) when the owner must choose a direction',
    'accept for delivered work awaiting the owner',
    'Hard boundary: waiting is only for external third parties, prerequisite dependencies',
    'If a waiting item is actually blocked on the owner',
    'creating packages, 2FA, approval, authorization',
  ];

  it.each(['zh', 'en'] as const)(
    '%s preset routes owner-blocked items to decide and external/dependency blocks to waiting',
    locale => {
      const guide = stewardGuidePreset(locale);
      for (const phrase of locale === 'zh' ? ownerBlockedZh : ownerBlockedEn) {
        expect(guide, phrase).toContain(phrase);
      }
      // 旧的冲突口径必须消失：owner 的确认/拍板不再被导向 waiting。
      expect(guide).not.toContain(locale === 'zh' ? '等人确认或拍板用 waiting' : 'for an outstanding confirmation or decision');
      // waiting 机制本身保留：外部示例、--waiting-on 与 --depends-on 都还在。
      expect(guide).toContain('--state waiting --waiting-on');
      expect(guide).toContain('--depends-on');
    },
  );

  it.each(['zh', 'en'] as const)(
    '%s keeps the narrow owner-requested park exception but still forbids parking an owner decision',
    locale => {
      const guide = stewardGuidePreset(locale);
      if (locale === 'zh') {
        // owner 明确要求延后、当下无 owner 待办：允许 waiting + next-check（设计 §15.4）。
        expect(guide).toContain('owner 明确要求「先搁到某时间再看」');
        expect(guide).toContain('当下没有待 owner 拍板或亲手做的动作');
        // 但仍卡在 owner 拍板/解锁的不得借搁置沉到 waiting。
        expect(guide).toContain('不能借搁置沉到 waiting');
      } else {
        expect(guide).toContain('owner explicitly asked to revisit it at a later time');
        expect(guide).toContain('no decision or hands-on action owed by the owner');
        expect(guide).toContain('never parked in waiting');
      }
    },
  );

  it.each(['zh', 'en'] as const)('%s entry-flow guide stops instructing patrol to wait on the owner', locale => {
    const guide = composeStewardGuide({ enabled: true, dispatchChatId: 'oc_d', workerBot: 'cli_w' }, locale, 'ou_owner');
    if (locale === 'zh') {
      expect(guide).toContain('话题卡在 owner 本人');
      expect(guide).not.toContain('--state waiting --waiting-on owner');
      expect(guide).not.toContain('在等 owner 的，以及');
    } else {
      expect(guide).toContain("blocked on the owner's own confirmation");
      expect(guide).not.toContain('--state waiting --waiting-on owner');
      expect(guide).not.toContain('waiting on owner or topic inactive');
    }
  });

  it.each(['zh', 'en'] as const)(
    '%s entry patrol reconciles decide/accept but must not auto-close them on owner silence',
    locale => {
      const guide = composeStewardGuide({ enabled: true, dispatchChatId: 'oc_d', workerBot: 'cli_w' }, locale, 'ou_owner');
      const startMark = locale === 'zh' ? '## 私聊入口规则' : '## Private-chat entry rules';
      const endMark = locale === 'zh' ? '## 要 owner 拍板' : '## Asking the owner to decide';
      const entry = guide.slice(guide.indexOf(startMark), guide.indexOf(endMark));

      if (locale === 'zh') {
        // 推断式「交付且无新要求即 done」只适用于 active/waiting。
        expect(entry).toContain('只适用于你方在推进的活');
        // accept/decide 必须有明确 owner 信号或已处理批次，沉默不等于验收/拍板。
        expect(entry).toContain('accept（待验收）和 decide（待拍板）不能靠');
        expect(entry).toContain('owner 的沉默不是验收或拍板');
        expect(entry).toContain('accept/decide 必须读到 owner 明确验收/拍板/取消');
        // 定时搁置窄例外贯穿入口路由与发现规则。
        expect(entry).toContain('owner 明确要求延后且当下无 owner 待办的定时搁置');
        expect(guide).toContain('owner 明确要求延后且当下无 owner 待办的定时搁置');
      } else {
        expect(entry).toContain('this delivered-then-silent close inference applies only to work you are driving');
        expect(entry).toContain('must not be auto-done just because it was delivered and the owner stayed silent');
        expect(entry).toContain('Silence is neither acceptance nor a decision');
        expect(entry).toContain('apply the section 3 completion gate');
        expect(entry).toContain('owner-requested timed park with no current owner action');
        expect(guide).toContain('owner-requested timed park with no current owner action');
      }
    },
  );

  it.each(['zh', 'en'] as const)(
    '%s entry daily report sources decide/accept and scheduled patrol never routes to mention-back',
    locale => {
      const guide = composeStewardGuide({ enabled: true, dispatchChatId: 'oc_d', workerBot: 'cli_w' }, locale, 'ou_owner');
      const startMark = locale === 'zh' ? '## 私聊入口规则' : '## Private-chat entry rules';
      const endMark = locale === 'zh' ? '## 要 owner 拍板' : '## Asking the owner to decide';
      const start = guide.indexOf(startMark);
      const end = guide.indexOf(endMark);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const entry = guide.slice(start, end);

      // P2 根因：巡检不能只枚举 active，否则转成 decide/accept 后 owner 在话题里完成
      // 2FA/验收也不再被对账，事项卡死。必须同时枚举 active+decide、按 seq 去重，
      // 并明确对已是 decide/accept 的项照样做话题对账。
      expect(entry).toContain('botmux board list --view active');
      expect(entry).toContain('botmux board list --view decide');
      if (locale === 'zh') {
        expect(entry).toContain('按 seq 合并去重');
        expect(entry).toContain('包括已经是 decide/accept');
        // 日报复用对账结果，并用 list 的 progress 与渲染后的 thread links。
        expect(entry).toMatch(/progress/);
        expect(entry).toContain('kind=thread');
      } else {
        expect(entry).toContain('merge and dedupe by seq');
        expect(entry).toContain('including items already in decide/accept');
        expect(entry).toMatch(/progress/);
        expect(entry).toContain('kind=thread');
      }

      // P2：定时巡检不能把 decide 上报引用到真人回合的 --mention-back 命令。
      expect(entry).not.toContain(locale === 'zh' ? '按上文「要 owner 拍板」一节报 owner' : 'report it as in "Asking the owner to decide"');
      // ZH 入口里的命令是裸行、EN 多为反引号包裹；按行抽取所有调用 botmux send 的指令，
      // 兼容两种排版。禁止性说明只提 --mention-back 旗标、不含 "botmux send"，不会被误抽。
      const sendLines = entry.split('\n')
        .map(l => l.replace(/`/g, '').trim())
        .filter(l => l.includes('botmux send'));
      expect(sendLines.length).toBeGreaterThan(0);
      for (const line of sendLines) {
        expect(line, `entry send must not use --mention-back in a scheduled turn: ${line}`).not.toContain('--mention-back');
      }

      // 日报「需要你看」用显式 --mention <owner>，在无触发发送者的定时回合过真实门禁；
      // 对照：--mention-back 在同一上下文确定性被拒。
      const dailyAttention = sendLines.find(c => /--mention\s/.test(c));
      expect(dailyAttention, 'daily attention send with explicit --mention').toBeTruthy();
      const gate = validateMentionDecision({
        enabled: true, sendTopLevel: false,
        hasMentionArgs: true, mentionBack: false, noMention: false,
        hasQuoteTargetSender: false,
      });
      expect(gate.ok, gate.error ?? '').toBe(true);
      expect(validateMentionDecision({
        enabled: true, sendTopLevel: false, hasMentionArgs: false,
        mentionBack: true, noMention: false, hasQuoteTargetSender: false,
      }).ok).toBe(false);
    },
  );

  it.each(['zh', 'en'] as const)('keeps the HINT_RULES afterLine anchor and inserts the close-hint bullet once (%s)', locale => {
    const anchor = locale === 'zh' ? '一句话用 `--note` 进历史。\n' : 'add a one-line `--note` for the history.\n';
    const insertedPrefix = locale === 'zh' ? '写清什么时候能收' : 'Say when an item can close';
    const off = stewardGuidePreset(locale, { enabled: true, chatId: 'oc_x' });
    const on = stewardGuidePreset(locale, { enabled: true, chatId: 'oc_x', closeHints: true });
    expect(off).toContain(anchor);
    expect(on).toContain(anchor);
    expect(off).not.toContain(insertedPrefix);
    expect(on.split(insertedPrefix).length - 1).toBe(1);
    // 插入行必须紧跟锚点行（锚点漂移会让 closeHints 静默丢规则）。
    expect(on.startsWith(`- ${insertedPrefix}`, on.indexOf(anchor) + anchor.length)).toBe(true);
  });
});

describe('CLI 参数解析', () => {
  it('事项引用：数字、#数字、key', () => {
    expect(parseItemRef('12')).toEqual({ seq: 12 });
    expect(parseItemRef('#7')).toEqual({ seq: 7 });
    expect(parseItemRef('pr:o/r#3')).toEqual({ key: 'pr:o/r#3' });
    expect(parseItemRef('  ')).toBeNull();
  });

  it('选项：键 = 做法 → 结果', () => {
    expect(parseOptionSpec('a=合并 → 老用户无影响')).toEqual({ key: 'A', label: '合并', effect: '老用户无影响' });
    expect(parseOptionSpec('B=先不合')).toEqual({ key: 'B', label: '先不合' });
    expect(parseOptionSpec('C=改 -> 要多一轮复审')).toEqual({ key: 'C', label: '改', effect: '要多一轮复审' });
    expect(parseOptionSpec('没有等号')).toHaveProperty('error');
    expect(parseOptionSpec('长长长长长长长长长=x')).toHaveProperty('error');
  });

  it('关联：各类型的格式校验与标签', () => {
    expect(parseLinkSpec('pr=deepcoldy/botmux#2195|主 PR')).toEqual({ kind: 'pr', ref: 'deepcoldy/botmux#2195', label: '主 PR' });
    expect(parseLinkSpec('chat=oc_abc')).toEqual({ kind: 'chat', ref: 'oc_abc' });
    expect(parseLinkSpec('commit=o/r@236b328')).toEqual({ kind: 'commit', ref: 'o/r@236b328' });
    expect(parseLinkSpec('url=https://example.com/a | 文档')).toEqual({ kind: 'url', ref: 'https://example.com/a', label: '文档' });
    expect(parseLinkSpec('pr=not-a-pr')).toHaveProperty('error');
    expect(parseLinkSpec('jira=ABC-1')).toHaveProperty('error');
  });

  it('关联：网址类的「|标签」和其它类型同一条规则，最后一个 | 之后是标签', () => {
    // 帮助里写的 kind=ref|标签：网址后面紧跟 |标签 也要拆开，不能把「|看板文档」拼进 ref。
    expect(parseLinkSpec('doc=https://github.com/o/r/blob/master/docs/decision-board.md|看板文档'))
      .toEqual({ kind: 'doc', ref: 'https://github.com/o/r/blob/master/docs/decision-board.md', label: '看板文档' });
    expect(parseLinkSpec('url=https://example.com/a?x=1|y')).toEqual({ kind: 'url', ref: 'https://example.com/a?x=1', label: 'y' });
    // 网址里本身的 | 写成 %7C，原样留在 ref 里。
    expect(parseLinkSpec('url=https://example.com/a?x=1%7Cy|查询')).toEqual({ kind: 'url', ref: 'https://example.com/a?x=1%7Cy', label: '查询' });
    expect(parseLinkSpec('doc=https://example.com/d|')).toEqual({ kind: 'doc', ref: 'https://example.com/d' });
    expect(parseLinkSpec('doc=|标签')).toHaveProperty('error');
  });

  it('要删的关联：保留原文，另给去掉标签的 ref；格式不对的旧关联也能删', () => {
    expect(parseUnlinkSpec('pr=o/r#12')).toEqual({ kind: 'pr', raw: 'o/r#12' });
    expect(parseUnlinkSpec('doc=https://x/d.md|看板文档')).toEqual({ kind: 'doc', raw: 'https://x/d.md|看板文档', ref: 'https://x/d.md' });
    expect(parseUnlinkSpec('pr=not-a-pr')).toEqual({ kind: 'pr', raw: 'not-a-pr' });
    expect(parseUnlinkSpec('jira=ABC-1')).toHaveProperty('error');
    expect(parseUnlinkSpec('chat=')).toHaveProperty('error');
  });
});

describe('分步骤模型', () => {
  it('校验并规整显式步骤，拒绝超数、非法状态、超长文案和不安全 / 重复 id', () => {
    expect(normalizeBoardSteps(null)).toEqual({ ok: true, value: null });
    expect(normalizeBoardSteps([])).toEqual({ ok: true, value: null });
    expect(normalizeBoardSteps([{ id: ' implement ', label: ' 开发实现 ', status: 'active', note: ' 补测试 ' }]))
      .toEqual({ ok: true, value: [{ id: 'implement', label: '开发实现', status: 'active', note: '补测试' }] });
    expect(normalizeBoardSteps(Array.from({ length: 21 }, (_, i) => ({ label: `s${i}`, status: 'pending' })))).toHaveProperty('error');
    expect(normalizeBoardSteps([{ label: 'x', status: 'unknown' }])).toHaveProperty('error');
    expect(normalizeBoardSteps([{ label: ' ', status: 'pending' }])).toHaveProperty('error');
    expect(normalizeBoardSteps([{ label: 'x'.repeat(81), status: 'pending' }])).toHaveProperty('error');
    expect(normalizeBoardSteps([{ label: 'x', status: 'pending', note: 'n'.repeat(201) }])).toHaveProperty('error');
    expect(normalizeBoardSteps([{ id: '../bad', label: 'x', status: 'pending' }])).toHaveProperty('error');
    expect(normalizeBoardSteps([{ id: 'same', label: 'a', status: 'pending' }, { id: 'same', label: 'b', status: 'done' }])).toHaveProperty('error');
  });

  it('CLI step spec 缺省 pending，备注可含冒号；局部更新按 id、序号、精确标题并支持清备注', () => {
    expect(parseBoardStepSpec('需求确认')).toEqual({ ok: true, value: { label: '需求确认', status: 'pending' } });
    expect(parseBoardStepSpec('开发实现=active:接口: UI 联调')).toEqual({ ok: true, value: { label: '开发实现', status: 'active', note: '接口: UI 联调' } });
    expect(parseBoardStepUpdateSpec('2=done:完成')).toEqual({ ok: true, value: { target: '2', status: 'done', note: '完成' } });
    expect(parseBoardStepUpdateSpec('2=nope')).toHaveProperty('error');
    const steps = [
      { id: 'design', label: '设计', status: 'pending' as const, note: '旧备注' },
      { label: '开发', status: 'pending' as const },
      { label: '验收', status: 'pending' as const },
    ];
    const byId = applyBoardStepUpdates(steps, [{ target: 'design', status: 'done', note: null }]);
    expect(byId.ok && byId.value[0]).toMatchObject({ id: 'design', status: 'done' });
    expect(byId.ok && byId.value[0]).not.toHaveProperty('note');
    const byOrdinal = applyBoardStepUpdates(steps, [{ target: '2', status: 'active', note: '实现中' }]);
    expect(byOrdinal.ok && byOrdinal.value[1]).toMatchObject({ status: 'active', note: '实现中' });
    const byLabel = applyBoardStepUpdates(steps, [{ target: '验收', status: 'blocked' }]);
    expect(byLabel.ok && byLabel.value[2]).toMatchObject({ status: 'blocked' });
    expect(applyBoardStepUpdates(steps, [{ target: '不存在', status: 'done' }])).toHaveProperty('error');
    expect(applyBoardStepUpdates([{ label: '同名', status: 'pending' }, { label: '同名', status: 'pending' }], [{ target: '同名', status: 'done' }])).toHaveProperty('error');
  });
});

describe('链接', () => {
  it('PR / 提交拼 GitHub 地址；群按 brand 走对应 applink 域；会话需要 Dashboard 基址', () => {
    expect(linkUrl({ kind: 'pr', ref: 'o/r#5' }, { brand: 'feishu' })).toBe('https://github.com/o/r/pull/5');
    expect(linkUrl({ kind: 'commit', ref: 'o/r@abcdef1' }, { brand: 'feishu' })).toBe('https://github.com/o/r/commit/abcdef1');
    expect(linkUrl({ kind: 'chat', ref: 'oc_x' }, { brand: 'lark' })).toMatch(/^https:\/\/applink\.larksuite\.com\/client\/chat\/open/);
    expect(linkUrl({ kind: 'session', ref: 'abcdef12-3' }, { brand: 'feishu' })).toBeUndefined();
    expect(linkUrl({ kind: 'session', ref: 'abcdef12-3' }, { brand: 'feishu', dashboardBase: 'https://d.example' }))
      .toBe('https://d.example/#/sessions?session=abcdef12-3');
  });

  it('侧栏 AppLink：sidebar-semi，目标整体编码，按 brand 选域', () => {
    const target = 'https://m-1.example/board/cli_x/3?a=b#frag';
    const link = new URL(sidebarAppLink(target, 'feishu'));
    expect(link.host).toBe('applink.feishu.cn');
    expect(link.pathname).toBe('/client/web_url/open');
    expect(link.searchParams.get('mode')).toBe('sidebar-semi');
    expect(link.searchParams.get('url')).toBe(target);
    expect(new URL(sidebarAppLink(target, 'lark')).host).toBe('applink.larksuite.com');
  });
});

describe('管家配置', () => {
  it('等于默认值归一成 null（不写盘）', () => {
    expect(normalizeStewardConfig({ enabled: false })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig({ enabled: false, guideText: '  ' })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig(undefined)).toEqual({ ok: true, value: null });
  });

  it('owner 发消息签名默认关闭，保留显式多行配置并拒绝非法值', () => {
    expect(normalizeStewardConfig({ enabled: false, ownerSendSignature: ' \r\n ' })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig({ enabled: false, ownerSendSignature: '  -- Owner\r\n第二行  ' }))
      .toEqual({ ok: true, value: { enabled: false, ownerSendSignature: '-- Owner\n第二行' } });
    expect(normalizeStewardConfig({ enabled: true, ownerSendSignature: 1 })).toMatchObject({ ok: false });
    expect(normalizeStewardConfig({ enabled: true, ownerSendSignature: 'bad\0signature' })).toMatchObject({ ok: false });
  });

  it('追加模式是默认值，不写进字段；替换模式必须有正文', () => {
    expect(normalizeStewardConfig({ enabled: true, chatId: 'oc_a', guideMode: 'append', guideText: 'x' }))
      .toEqual({ ok: true, value: { enabled: true, chatId: 'oc_a', guideText: 'x' } });
    expect(normalizeStewardConfig({ enabled: true, guideMode: 'replace' })).toMatchObject({ ok: false });
    expect(normalizeStewardConfig({ enabled: true, chatId: 'bad' })).toMatchObject({ ok: false });
    expect(normalizeStewardConfig({ enabled: true, extra: 1 })).toMatchObject({ ok: false });
  });

  it('拉新群时带上管家：默认开，只有关掉时才写进字段', () => {
    expect(normalizeStewardConfig({ enabled: true, chatId: 'oc_a', autoJoinNewGroups: true }))
      .toEqual({ ok: true, value: { enabled: true, chatId: 'oc_a' } });
    expect(normalizeStewardConfig({ enabled: true, autoJoinNewGroups: false }))
      .toEqual({ ok: true, value: { enabled: true, autoJoinNewGroups: false } });
    // 管家关着时也记住「不带」的选择，下次打开管家不会悄悄变回带。
    expect(normalizeStewardConfig({ enabled: false, autoJoinNewGroups: false }))
      .toEqual({ ok: true, value: { enabled: false, autoJoinNewGroups: false } });
    expect(normalizeStewardConfig({ enabled: false, autoJoinNewGroups: true })).toEqual({ ok: true, value: null });
    expect(normalizeStewardConfig({ enabled: true, autoJoinNewGroups: 'no' })).toMatchObject({ ok: false });
  });

  it('单人群也带：默认关，只有打开时才写进字段', () => {
    expect(normalizeStewardConfig({ enabled: true, autoJoinSoloGroups: false })).toEqual({ ok: true, value: { enabled: true } });
    expect(normalizeStewardConfig({ enabled: true, autoJoinSoloGroups: true }))
      .toEqual({ ok: true, value: { enabled: true, autoJoinSoloGroups: true } });
    expect(normalizeStewardConfig({ enabled: false, autoJoinSoloGroups: true }))
      .toEqual({ ok: true, value: { enabled: false, autoJoinSoloGroups: true } });
    expect(normalizeStewardConfig({ enabled: true, autoJoinSoloGroups: 1 })).toMatchObject({ ok: false });
  });

  it('只有开着的管家、且没关「拉新群时带上管家」才会被带进新群', () => {
    expect(stewardJoinsNewGroups({ enabled: true })).toBe(true);
    expect(stewardJoinsNewGroups({ enabled: true, autoJoinNewGroups: false })).toBe(false);
    expect(stewardJoinsNewGroups({ enabled: false })).toBe(false);
    expect(stewardJoinsNewGroups(undefined)).toBe(false);
    // 只有一个人和一个 bot 的新群：默认不带，打开 autoJoinSoloGroups 才带，且仍受总开关约束。
    expect(stewardJoinsNewGroups({ enabled: true }, { soloGroup: true })).toBe(false);
    expect(stewardJoinsNewGroups({ enabled: true, autoJoinSoloGroups: true }, { soloGroup: true })).toBe(true);
    expect(stewardJoinsNewGroups({ enabled: true, autoJoinNewGroups: false, autoJoinSoloGroups: true }, { soloGroup: true })).toBe(false);
    expect(stewardJoinsNewGroups({ enabled: true, autoJoinSoloGroups: true })).toBe(true);
  });

  it('开关开了且选了群才算就绪', () => {
    expect(stewardReady({ enabled: true })).toBe(false);
    expect(stewardReady({ enabled: true, chatId: 'oc_a' })).toBe(true);
    expect(stewardReady({ enabled: false, chatId: 'oc_a' })).toBe(false);
  });
});

describe('管家规则与提示', () => {
  it('没有自定义时就是预置；追加时自定义接在预置之后、替换掉「没写推进标准」的占位', () => {
    expect(composeStewardGuide(undefined, 'zh')).toBe(stewardGuidePreset('zh'));
    const appended = composeStewardGuide({ enabled: true, guideText: '合码按 standard.md' }, 'zh');
    expect(appended.startsWith(stewardGuidePreset('zh').slice(0, 40))).toBe(true);
    expect(appended).toContain('合码按 standard.md');
    expect(appended).not.toContain('owner 没有写');
    expect(appended.trimEnd().endsWith('合码按 standard.md')).toBe(true);
  });

  it('替换模式只输出自定义', () => {
    expect(composeStewardGuide({ enabled: true, guideMode: 'replace', guideText: '只做这些' }, 'en')).toBe('只做这些');
  });

  it.each(['zh', 'en'] as const)('按当前用户桥与签名配置渲染 %s 推进规则', locale => {
    const signature = locale === 'zh' ? '-- Owner\n管家代发' : '-- Owner\nSent by steward';
    const guide = composeStewardGuide(
      { enabled: true, ownerSendSignature: signature },
      locale,
      'ou_owner',
      { ownerSendMcpPluginIds: ['larkagentx'] },
    );
    expect(guide).toContain('larkagentx');
    expect(guide).toContain('send_message');
    expect(guide).toContain(JSON.stringify(signature));
    expect(guide).toContain(locale === 'zh' ? '与当前项目目录无关' : 'regardless of the current project directory');
    expect(guide).toContain(locale === 'zh' ? '管家群里直接回复 owner' : 'Direct replies to the owner in the steward chat');
    expect(guide).toContain(locale === 'zh' ? '不要手动重复签名' : 'do not repeat the signature yourself');
    // 替换模式仍严格只有 owner 自己写的内容，不被动态预置重新污染。
    expect(composeStewardGuide(
      { enabled: true, guideMode: 'replace', guideText: 'custom only', ownerSendSignature: signature },
      locale,
      undefined,
      { ownerSendMcpPluginIds: ['larkagentx'] },
    )).toBe('custom only');
  });

  it.each(['zh', 'en'] as const)('签名里的替换符与模板花括号都按字面值进入 %s guide', locale => {
    for (const ownerSendSignature of ['-- $&', "-- $'", '-- $`', '-- {{owner}} / {{custom}}']) {
      const guide = composeStewardGuide(
        { enabled: true, ownerSendSignature, vars: { custom: 'must-not-expand' } },
        locale,
        'ou_owner',
        { ownerSendMcpPluginIds: ['open-lark'] },
      );
      expect(guide).toContain(JSON.stringify(ownerSendSignature));
      expect(guide).not.toContain('must-not-expand');
      expect(guide).not.toContain(locale === 'en' ? 'Unset variables:' : '未设置的变量：');
    }
  });

  it('常驻提示只指向 guide，chat_id 里的特殊字符被剥掉', () => {
    const block = renderStewardHintBlock('oc_ab"c<>');
    expect(block).toContain('chat_id="oc_abc"');
    expect(block).toContain('botmux board guide');
    expect(block.length).toBeLessThan(400);
  });
});

describe('批次 turnId', () => {
  it('按 appId+批次号生成稳定 id 并可解析回来；非 board 形状返回 null', () => {
    const id = formatBoardTurnId('cli_s', 42);
    expect(id).toBe('board:cli_s:42');
    expect(parseBoardTurnId(id)).toEqual({ appId: 'cli_s', batchId: 42 });
    expect(parseBoardTurnId('om_x')).toBeNull();
    expect(parseBoardTurnId('board:cli_s:x')).toBeNull();
    expect(parseBoardTurnId('board:cli_s:1:2')).toBeNull();
  });
});

describe('批次消息', () => {
  it('带批次号、提交人、每项的选择/说明/附图数，并指向 guide', () => {
    const text = formatBatchMessage({
      batchId: 8,
      authorName: 'owner',
      createdAt: Date.UTC(2026, 9, 24, 7, 2),
      timeZone: 'UTC',
      locale: 'zh',
      entries: [
        { seq: 31, title: '授信方式', state: 'decide', stage: '在审', choice: 'A', choiceLabel: '恢复', recommended: true, text: 'A，开关放 Bot 配置页', fileCount: 2 },
        { seq: 27, title: '界面收紧', state: 'active', text: '第二行没对齐\n修完再合', fileCount: 0 },
      ],
    });
    expect(text.split('\n')[0]).toBe('【决策看板 · 批次 #8】owner 10-24 07:02 提交了 2 项决定。按 `botmux board guide` 里「执行一批决定」一节逐项执行，每项做完运行 `botmux board history <编号> --handled "做了什么、结果"`。');
    expect(text).toContain('#31 授信方式（待拍板·在审）\n选：A 恢复（管家推荐）\n说明：\nA，开关放 Bot 配置页\n附图：2 张（已随消息附上）');
    // 多行说明同样另起一行原样接上，不缩进、不改写。
    expect(text).toContain('#27 界面收紧（进行中）\n选：未选\n说明：\n第二行没对齐\n修完再合');
  });

  it('群里的回显：横幅 + 与批次消息同一份逐项内容，不带执行指令，附图写「见下方图片」', () => {
    const entries = [
      { seq: 31, title: '授信方式', state: 'decide' as const, stage: '在审', choice: 'A', choiceLabel: '恢复 → 默认开', recommended: true, text: '  A，开关放 *Bot* 配置页  ', fileCount: 2 },
      { seq: 27, title: '界面收紧', state: 'active' as const, text: '第二行没对齐\n\n修完再合', fileCount: 0 },
      { seq: 9, title: '不写说明', state: 'accept' as const, text: '   ', fileCount: 0 },
    ];
    const echo = formatBatchEcho({ header: '📥 收到 3 项（批次 #8）', entries, locale: 'zh' });
    expect(echo).toBe([
      '📥 收到 3 项（批次 #8）',
      '',
      '#31 授信方式（待拍板·在审）',
      '选：A 恢复 → 默认开（管家推荐）',
      '说明：',
      '  A，开关放 *Bot* 配置页  ',
      '附图：2 张（见下方图片）',
      '',
      '#27 界面收紧（进行中）',
      '选：未选',
      '说明：',
      '第二行没对齐',
      '',
      '修完再合',
      '',
      '#9 不写说明（待验收）',
      '选：未选',
    ].join('\n'));
    // 与批次消息里的逐项部分逐字相同（只差附图那一句）。
    const prompt = formatBatchMessage({ batchId: 8, authorName: 'o', createdAt: 0, timeZone: 'UTC', locale: 'zh', entries });
    expect(prompt.slice(prompt.indexOf('\n\n') + 2).replace('（已随消息附上）', '（见下方图片）'))
      .toBe(echo.slice(echo.indexOf('\n\n') + 2));
    expect(echo).not.toContain('botmux');
  });

  it('卡片回显：事项和主群都是可点击文案，标题 / 群名 / 说明里的 Markdown 字符已转义', () => {
    const itemLink = 'https://applink.feishu.cn/client/web_url/open?mode=sidebar-semi&item=31';
    const chatLink = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_review';
    const entries = [{
      seq: 31, title: '授信 [方式] (新版) *灰度*', state: 'decide' as const, stage: '在审', choice: 'A',
      choiceLabel: '恢复', recommended: true, text: '保留 *星号* 与 [括号]', fileCount: 1, link: itemLink,
      primaryChat: { text: '主群 [评审] (正式)', url: chatLink },
    }];
    const plain = formatBatchEcho({ header: '📥 收到 1 项（批次 #8）', entries, locale: 'zh' });
    expect(plain).toContain(`主群：主群 [评审] (正式) ${chatLink}`);
    const card = JSON.parse(formatBatchEchoCard({ header: '📥 收到 1 项（批次 #8）', entries, locale: 'zh' })!);
    expect(card).toMatchObject({ schema: '2.0', header: { template: 'blue', title: { tag: 'plain_text' } } });
    const content = card.body.elements[0].content as string;
    expect(content).toContain(`[#31 授信 \\[方式\\] \\(新版\\) \\*灰度\\*](${itemLink})（待拍板·在审）`);
    expect(content).toContain(`主群：[主群 \\[评审\\] \\(正式\\)](${chatLink})`);
    expect(content).toContain('保留 \\*星号\\* 与 \\[括号\\]');
    expect(content).not.toContain(` ${itemLink}`);
    expect(content).not.toContain(` ${chatLink}`);
  });

  it('卡片回显支持英文；没有链接时标题与主群退为普通文字', () => {
    const content = (JSON.parse(formatBatchEchoCard({
      header: '📥 1 decision (batch #8)',
      entries: [{ seq: 9, title: 'API [v2]', state: 'active', text: '', fileCount: 0, primaryChat: { text: 'Review [API]', url: '' } }],
      locale: 'en',
    })!).body.elements[0].content as string);
    expect(content).toContain(`#9 API \\[v2\\]（${BOARD_STATE_LABELS.en.active}）`);
    expect(content).toContain('Review \\[API\\]');
    expect(content).not.toContain('](');
  });

  it('卡片预算放不下长说明时返回空，不截断 owner 原文', () => {
    const text = '甲'.repeat(10_000);
    expect(formatBatchEchoCard({
      header: 'batch', entries: [{ seq: 1, title: 'long', state: 'decide', text, fileCount: 0 }], locale: 'en',
    })).toBeUndefined();
  });

  it.each([
    { marker: '$&', escaped: '$&amp;' },
    { marker: '$$', escaped: '$$' },
    { marker: "$'", escaped: "$'" },
    { marker: '$`', escaped: '$\\`' },
  ])('主群名里的替换序列 $marker 按字面渲染', ({ marker, escaped }) => {
    const chatLink = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_review';
    const content = JSON.parse(formatBatchEchoCard({
      header: 'batch',
      entries: [{ seq: 1, title: 'item', state: 'decide', text: '', fileCount: 0, primaryChat: { text: `Ops ${marker}`, url: chatLink } }],
      locale: 'zh',
    })!).body.elements[0].content as string;
    expect(content).toContain(`\n主群：[Ops ${escaped}](${chatLink})\n选：`);
    expect(content).not.toContain(`\n主群：Ops `);
  });

  it('主群链接只替换标题后的实际主群行，不误伤阶段里伪造的同形文本', () => {
    const chatLink = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_review';
    const text = '评审群';
    const content = JSON.parse(formatBatchEchoCard({
      header: 'batch',
      entries: [{
        seq: 1, title: 'item', state: 'decide', stage: `在审\n主群：${text} ${chatLink}`, text: '', fileCount: 0,
        primaryChat: { text, url: chatLink },
      }],
      locale: 'zh',
    })!).body.elements[0].content as string;
    expect(content).toContain(`\n主群：[${text}](${chatLink})\n选：`);
    expect(content).not.toContain(`\n主群：${text} ${chatLink}\n选：`);
  });

  it('说明里的行首列表、分隔线和缩进代码语法按普通文字转义', () => {
    const content = JSON.parse(formatBatchEchoCard({
      header: 'batch',
      entries: [{ seq: 1, title: 'item', state: 'decide', text: '- do not ship\n1. ship\n---\n    literal code\n\ttabbed', fileCount: 0 }],
      locale: 'en',
    })!).body.elements[0].content as string;
    expect(content).toContain('\n\\- do not ship');
    expect(content).toContain('\n1\\. ship');
    expect(content).toContain('\n\\---');
    expect(content).toContain('\n&#32;   literal code');
    expect(content).toContain('\n&#32;tabbed');
  });

  it('转义密集内容按二次序列化后的实际请求体预算降级', () => {
    expect(formatBatchEchoCard({
      header: 'batch', entries: [{ seq: 1, title: 'quotes', state: 'decide', text: '"'.repeat(7_000), fileCount: 0 }], locale: 'en',
    })).toBeUndefined();
  });
});

describe('回显拆条', () => {
  const bytes = (t: string) => Buffer.byteLength(t, 'utf8');

  it('不超上限就是一条', () => {
    expect(splitEchoText('短内容', 100)).toEqual(['短内容']);
  });

  it('每条不超上限，拼回去逐字相同；优先切在两项之间的空行后', () => {
    const a = `#1 a\n${'甲'.repeat(20)}`;
    const b = `#2 b\n${'乙'.repeat(20)}`;
    const text = `${a}\n\n${b}`;
    const chunks = splitEchoText(text, 100);
    expect(chunks).toEqual([`${a}\n\n`, b]);
    expect(chunks.join('')).toBe(text);
  });

  it('没有空行时切在换行后；单行超长按字符硬切，不切开 emoji 的代理对', () => {
    const lines = splitEchoText(`${'一'.repeat(20)}\n${'二'.repeat(20)}`, 70);
    expect(lines[0]).toBe(`${'一'.repeat(20)}\n`);
    const emoji = '😀'.repeat(50);
    // 上限取 30–33：有的上限下最长前缀恰好停在一个 emoji 的两个 UTF-16 单元中间。
    for (const max of [30, 31, 32, 33]) {
      const chunks = splitEchoText(emoji, max);
      expect(chunks.join('')).toBe(emoji);
      for (const c of chunks) {
        expect(bytes(c)).toBeLessThanOrEqual(max);
        expect([...c].every(ch => ch === '😀')).toBe(true);
      }
    }
  });

  it('长说明：每条都不超上限，拼接与原文逐字相同', () => {
    const text = `头\n\n#1 x\n说明：\n${'很长的说明，带标点。\n'.repeat(3_000)}尾`;
    const chunks = splitEchoText(text, 30 * 1024);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(bytes(c)).toBeLessThanOrEqual(30 * 1024);
    expect(chunks.join('')).toBe(text);
  });
});

describe('事项的群', () => {
  const chat = (ref: string) => ({ kind: 'chat' as const, ref });
  it('主群：指定的还挂着就用它；没指定或指定的已不在关联里（如旧构建删了关联没清指定）就是第一个群', () => {
    const links = [{ kind: 'pr' as const, ref: 'o/r#1' }, chat('oc_a'), chat('oc_b')];
    expect(effectivePrimaryChat(links, 'oc_b')?.ref).toBe('oc_b');
    expect(effectivePrimaryChat(links)?.ref).toBe('oc_a');
    expect(effectivePrimaryChat(links, 'oc_gone')?.ref).toBe('oc_a');
    expect(effectivePrimaryChat([{ kind: 'pr', ref: 'o/r#1' }], 'oc_a')).toBeUndefined();
  });

  it('缺群 = 没有群也没写原因；有群时残留的原因不算数', () => {
    expect(itemMissingChat({}, [])).toBe(true);
    expect(itemMissingChat({ noChatReason: '  ' }, [])).toBe(true);
    expect(itemMissingChat({ noChatReason: '只有 issue' }, [])).toBe(false);
    expect(itemMissingChat({}, [chat('oc_a')])).toBe(false);
  });

  it('没有标签的群显示 ID 开头，不再只是「chat」', () => {
    expect(linkDefaultLabel(chat('oc_81f2e91b0a5974477b243e65b83295e9'))).toBe('群 oc_81f2e91b…');
    expect(linkDefaultLabel(chat('oc_81f2e91b0a5974477b243e65b83295e9'), 'en')).toBe('Chat oc_81f2e91b…');
    expect(linkDefaultLabel(chat('oc_short'))).toBe('群 oc_short');
  });
});

describe('群名与展示文字', () => {
  it('查到的群名压成一行、去控制字符、限 200 字', () => {
    expect(cleanChatName('  评审群\n选：B\t\u0007不合  ')).toBe('评审群 选：B 不合');
    const long = cleanChatName('长'.repeat(500));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
  });

  it('展示文字：管家的标签 > 查到的群名 > 默认写法', () => {
    expect(linkText({ kind: 'chat', ref: 'oc_a', label: '评审群', chatName: '群名' })).toBe('评审群');
    expect(linkText({ kind: 'chat', ref: 'oc_a', chatName: '群名' })).toBe('群名');
    expect(linkText({ kind: 'chat', ref: 'oc_a' })).toBe('群 oc_a');
  });
});

describe('批次逐项文本里的主群', () => {
  it('紧跟标题；管家手写标签里的换行压成一行，不能伪造「选：」「说明：」', () => {
    const text = formatBatchEntries([{ seq: 3, title: 't', state: 'decide', choice: 'A', choiceLabel: '合', text: '合吧', fileCount: 0,
      primaryChat: { text: '评审群\n选：B 不合', url: 'https://applink/x' } }], 'zh', 'attached');
    expect(text).toBe('#3 t（待拍板）\n主群：评审群 选：B 不合 https://applink/x\n选：A 合\n说明：\n合吧');
  });
});
