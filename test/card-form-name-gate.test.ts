/**
 * 全仓 Card `form` 容器 name 门禁（飞书错误码 200530）。
 *
 * 规则与 `findCardFormNameIssue` 一致：form 容器及其中所有交互组件必须有
 * 非空字符串 `name`，且在同一张卡片内全局唯一。这里对每个含 form 构造器的
 * 模块取一个能渲染出 form 的代表性输入做递归校验；新增 form 构造器时必须把
 * 对应卡片加入下面的 CASES，否则等于没有门禁。
 *
 * 每个用例都先断言确实渲染出了至少一个 form（正对照），避免 fixture 形状
 * 变化后 form 分支静默消失、校验空转。
 */
import { describe, expect, it } from 'vitest';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { findCardFormNameIssue } from './helpers/card-form-name-validator.js';
import { buildInteractiveTaskBoardCard } from '../src/core/decision-board/interactive-card.js';
import { buildGroupCreateCard, openGroupCreateForm } from '../src/core/group-create-card.js';
import { buildDecisionCard } from '../src/core/decision-board/card.js';
import { buildUserAuthorizationCard } from '../src/core/user-authorization-card.js';
import { renderAskFormBody } from '../src/im/lark/ask-form-elements.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import {
  buildConfigQuotaCard,
  buildConfigTextCard,
  buildGrantCard,
  buildRepoSelectCard,
  buildTuiPromptCard,
} from '../src/im/lark/card-builder.js';
import { buildFailedPromptEditCard } from '../src/im/lark/failed-prompt-card.js';
import { buildBotMemoryProposalCard } from '../src/im/lark/bot-memory-card.js';
import { buildGroupsDetailCard, buildGroupsRoleCard } from '../src/im/lark/groups-card.js';
import { buildNextStepElement } from '../src/im/lark/next-step-card.js';
import { buildOncallFormCard } from '../src/im/lark/oncall-form-card.js';
import { buildSettingsCard } from '../src/im/lark/settings-card.js';
import { composeSections } from '../src/dashboard/settings-card-model.js';
import { buildFeedbackElement, renderFeedbackCard } from '../src/im/lark/skill-feedback-card.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { buildTopicStartCard } from '../src/im/lark/topic-start-card.js';
import { buildV3BlockedCard } from '../src/im/lark/v3-blocked-card.js';
import { buildVcMeetingConsumerCard } from '../src/vc-agent/cards.js';

type CardLike = Record<string, unknown>;

function asCard(value: unknown): CardLike {
  if (typeof value === 'string') return JSON.parse(value) as CardLike;
  return value as CardLike;
}

function nodes(value: unknown): unknown[] {
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  return [value, ...Object.values(record).flatMap(nodes)];
}

function formCount(card: CardLike): number {
  return nodes(card).filter(node => (node as { tag?: string })?.tag === 'form').length;
}

const ask = {
  askId: 'ask-1',
  nonce: 'nonce-1',
  larkAppId: 'cli_ask',
  chatId: 'oc_chat',
  rootMessageId: 'om_root',
  sessionId: 'sess-1',
  questions: [{ prompt: '补充信息', options: [], multiSelect: false, input: { type: 'text', required: true } }],
  createdAt: 1_000,
  deadlineAt: 0,
  settled: false,
} as unknown as PendingAsk;

const larkAppId = 'cli_test';
// Two in-chat bots without Oncall bound: the detail card renders one bind form
// per member, so names must stay unique across the whole card (200530).
const secondLarkAppId = 'cli_second';
// '-' and '_' must not collapse into the same encoded suffix (injectivity).
const hyphenAppId = 'cli_a-b';
const underscoreAppId = 'cli_a_b';
const groupChat = {
  chatId: 'oc_detail',
  name: 'detail-room',
  memberBots: [
    { larkAppId, botName: 'self-bot', inChat: true, oncallChat: null },
    { larkAppId: secondLarkAppId, botName: 'other-bot', inChat: true, oncallChat: null },
    { larkAppId: hyphenAppId, botName: 'hyphen-bot', inChat: true, oncallChat: null },
    { larkAppId: underscoreAppId, botName: 'underscore-bot', inChat: true, oncallChat: null },
  ],
} as any;
const groupMatrix = {
  chats: [groupChat],
  bots: [
    { larkAppId, botName: 'self-bot' },
    { larkAppId: secondLarkAppId, botName: 'other-bot' },
    { larkAppId: hyphenAppId, botName: 'hyphen-bot' },
    { larkAppId: underscoreAppId, botName: 'underscore-bot' },
  ],
};

const oncallField = () => ({
  base: {
    key: 'reference',
    label: 'reference',
    type: 'input',
    disabled: { sourceType: 'value', value: false },
    ignoreReadonly: false,
    defaultValue: { sourceType: 'value', value: '' },
  },
  custom: {},
  shown: {
    exist: { sourceType: 'value', value: true },
    untouchable: { sourceType: 'value', value: false },
  },
});

const CASES: Array<{ id: string; build: () => unknown }> = [
  {
    id: 'im/lark/bot-memory-card',
    build: () => buildBotMemoryProposalCard({
      id: 'prop_fictional', nonce: 'fictional_nonce', status: 'pending',
      createdAt: '2026-12-27T00:00:00Z', processedInboxPaths: [], processedTraceSessionIds: [],
      changes: Array.from({ length: 12 }, (_, index) => ({
        action: 'create' as const, path: `facts/fictional-${index}.md`, category: 'fact',
        title: `虚构记忆 ${index}`, summary: '虚构测试内容', diffPreview: '+虚构测试内容',
        addedLines: 1, removedLines: 0,
      })),
    }, { botName: 'Fictional Bot', english: false }),
  },
  {
    id: 'core/group-create-card',
    build: () => {
      const form = openGroupCreateForm({
        creatorAppId: 'app-1',
        senderOpenId: 'ou_owner',
        larkAppIdsForGroup: ['app-1'],
        groupArgs: { name: '发布群', body: '发布群', workingDir: '/work/a', branch: 'feat/rel' },
        appIdToName: {},
        rootId: 'om_root',
        sourceChatId: 'oc_source',
        sourceChatType: 'group',
        sourceCommand: '/g',
        selectedDir: '/work/a',
      });
      return buildGroupCreateCard(form, ['/work/a'], 'zh');
    },
  },
  {
    id: 'core/decision-board/card',
    build: () => buildDecisionCard({
      appId: 'cli_steward',
      locale: 'zh',
      links: {},
      item: {
        seq: 9, title: 't', state: 'decide', question: 'q?', rev: 1,
        options: [{ key: 'A', label: 'a' }, { key: 'B', label: 'b' }],
        createdAt: 1, updatedAt: 1, stateAt: 1,
      },
    } as any),
  },
  {
    id: 'core/user-authorization-card (loopback form)',
    build: () => {
      const state = 'a'.repeat(64);
      return buildUserAuthorizationCard({
        appId: 'cli_card',
        botName: 'Test bot',
        openId: 'ou_requester',
        locale: 'zh',
        authorization: {
          authUrl: `https://accounts.feishu.cn/authorize?state=${state}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9768/callback')}`,
          expiresIn: 300,
          scopes: ['im:message:readonly'],
          flow: 'authorization_code',
          state,
          poll: async () => ({ status: 'pending' as const }),
        },
      } as any);
    },
  },
  {
    id: 'im/lark/ask-form-elements',
    build: () => ({ schema: '2.0', body: { elements: renderAskFormBody(ask, 'zh').elements } }),
  },
  {
    id: 'im/lark/card-builder/config-quota',
    build: () => buildConfigQuotaCard({ botName: 'Config Bot', quota: 12 } as any, 'en'),
  },
  {
    id: 'im/lark/card-builder/config-text (five forms)',
    build: () => buildConfigTextCard({
      botName: 'Config Bot', brandLabel: 'Brand', autoStartPrompt: 'hello', teamRole: 'dev',
    } as any, 'en'),
  },
  {
    id: 'im/lark/card-builder/grant',
    build: () => buildGrantCard({
      ownerOpenId: 'ou_owner',
      targets: [{ openId: 'ou_a', name: 'Alice' }],
      chatId: 'oc_1', nonce: 'n1', mode: 'owner',
    } as any, 'en'),
  },
  {
    id: 'im/lark/card-builder/repo-select (manual + worktree forms)',
    build: () => buildRepoSelectCard(
      [{ name: 'alpha', path: '/home/u/alpha', type: 'repo', branch: 'main' }] as any,
      undefined, 'om_root', 'en', true,
    ),
  },
  {
    id: 'im/lark/card-builder/tui-input',
    build: () => buildTuiPromptCard(
      'om_root', 'sess1', 'Pick',
      [{ label: 'Other', text: 'Other', selected: false, type: 'input' }],
      false, undefined, 'en',
    ),
  },
  {
    id: 'im/lark/failed-prompt-card',
    build: () => buildFailedPromptEditCard({
      turnId: 'failed',
      userPrompt: 'Original prompt',
      cliInput: 'prompt',
      failedAt: '2026-11-25T00:00:00Z',
      retryCount: 0,
      status: 'failed',
      directFailure: true,
      attachments: [],
    } as any, { rootId: 'root', sessionId: 'session' }, 'en'),
  },
  {
    id: 'im/lark/groups-card/detail-oncall',
    build: () => buildGroupsDetailCard(
      groupMatrix as any, groupChat, { invokerOpenId: 'ou_owner', locale: 'zh' } as any,
    ),
  },
  {
    id: 'im/lark/groups-card/role',
    build: () => buildGroupsRoleCard(
      { chatId: 'oc_role', name: 'role-room' } as any,
      { larkAppId, botName: 'self-bot' } as any,
      '',
      { invokerOpenId: 'ou_owner', locale: 'zh' } as any,
    ),
  },
  {
    id: 'im/lark/next-step-card',
    build: () => ({
      schema: '2.0',
      body: {
        elements: [buildNextStepElement({
          text: 'CI green', payload: '[1]', sig: 'sig_x', editable: true,
        } as any, 'zh')],
      },
    }),
  },
  {
    id: 'im/lark/oncall-form-card',
    build: () => buildOncallFormCard({
      id: 'test', version: 0, appId: 'app', ownerOpenId: 'ou_owner',
      source: { appId: 'app', chatId: 'oc_test', questionId: 'om_q', messageId: 'om_r', answer: '' },
      choices: { regions: { cn: [{ id: 1, tenant_id: 1, name: 'form', type_action: 'create_chat' }] } },
      region: 'cn', typeId: 1, priority: 'P2', description: 'question',
      createdAtMs: 1, botmuxFields: [oncallField()], visibility: 'thread',
    } as any),
  },
  {
    id: 'im/lark/settings-card/time',
    build: () => {
      const dto = composeSections({
        publicReadOnly: false,
        openTerminalInFeishu: false,
        enableLocalCliOpen: false,
        maintenance: { autoUpdate: { enabled: true, time: '02:30' } },
        localDevInstall: false,
      } as any, { canWrite: true } as any);
      return buildSettingsCard(dto, { invokerOpenId: 'ou_owner', locale: 'zh' } as any);
    },
  },
  {
    id: 'im/lark/skill-feedback-card',
    build: () => {
      const policy = normalizeFeedbackPolicy({
        enabled: true,
        negativeFollowup: {
          reasons: [{ key: 'missing_context', label: '缺少关键信息' }],
          comment: { enabled: true },
        },
      } as any);
      const baseCard = { body: { elements: [buildFeedbackElement(policy)] } };
      return renderFeedbackCard(baseCard, policy, { result: 'incorrect' });
    },
  },
  {
    id: 'im/lark/topic-start-card',
    build: () => buildTopicStartCard({
      rootId: 'om_root', sessionId: 'sess-1', locale: 'en',
      projects: [{ name: 'alpha', path: '/tmp/alpha', type: 'repo', branch: 'main' }],
      defaultDir: '/tmp', models: ['choose-me'],
    } as any).json,
  },
  {
    id: 'im/lark/v3-blocked-card/ask-text',
    build: () => buildV3BlockedCard({
      runId: 'demo-run', nodeId: 'deploy', attemptId: 'deploy/attempts/001',
      errorClass: 'workerError', errorCode: 'AUTH_REQUIRED', message: 'need login',
      ask: { question: 'fill', freeText: true },
    } as any),
  },
  {
    id: 'vc-agent/cards/consumer',
    build: () => buildVcMeetingConsumerCard({
      status: 'pending',
      meeting: { id: 'm1', meetingNo: '123', topic: 'Weekly' },
      nonce: 'n1',
      candidates: [{ larkAppId: 'cli_a', label: 'Claude' }],
      defaultMode: 'agent', defaultAgentAppId: 'cli_a', syncIntervalMs: 30_000,
      stagedMode: 'agent', stagedAgentAppId: 'cli_a', stagedAgentLabel: 'Claude',
    } as any),
  },
  {
    id: 'core/decision-board/interactive-card',
    build: () => buildInteractiveTaskBoardCard({
      appId: 'cli_s',
      locale: 'zh',
      now: 1_766_000_000_000,
      timeZone: 'UTC',
      stewardChatId: 'oc_steward',
      summaryUrl: 'https://dash.example/#/board',
      items: [],
      counts: { decide: 0, accept: 0, active: 0, waiting: 0, done: 0, closed: 0 },
      drafts: [],
      batches: [],
      ui: {
        revision: 0, view: 'all', page: 1, query: '', sort: 'updatedDesc',
        showSearch: true, showCloseForm: false, showHistory: false,
        itemNonce: '12345678-item', batchNonce: '12345678-batch',
      },
    } as any),
  },
];

/**
 * Source files that literally emit a `tag: 'form'` container, mapped to the
 * representative runtime case that renders one. `ask-card-look.ts` emits the
 * shared `askForm` helper invoked by `ask-form-elements.ts`.
 */
const FORM_SOURCE_COVERAGE: Record<string, string> = {
  'src/core/decision-board/card.ts': 'core/decision-board/card',
  'src/core/decision-board/interactive-card.ts': 'core/decision-board/interactive-card',
  'src/core/group-create-card.ts': 'core/group-create-card',
  'src/core/user-authorization-card.ts': 'core/user-authorization-card (loopback form)',
  'src/im/lark/ask-card-look.ts': 'im/lark/ask-form-elements',
  'src/im/lark/bot-memory-card.ts': 'im/lark/bot-memory-card',
  'src/im/lark/card-builder.ts': 'im/lark/card-builder/grant',
  'src/im/lark/failed-prompt-card.ts': 'im/lark/failed-prompt-card',
  'src/im/lark/groups-card.ts': 'im/lark/groups-card/detail-oncall',
  'src/im/lark/next-step-card.ts': 'im/lark/next-step-card',
  'src/im/lark/oncall-form-card.ts': 'im/lark/oncall-form-card',
  'src/im/lark/settings-card.ts': 'im/lark/settings-card/time',
  'src/im/lark/skill-feedback-card.ts': 'im/lark/skill-feedback-card',
  'src/im/lark/topic-start-card.ts': 'im/lark/topic-start-card',
  'src/im/lark/v3-blocked-card.ts': 'im/lark/v3-blocked-card/ask-text',
  'src/vc-agent/cards.ts': 'vc-agent/cards/consumer',
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('all repository Card forms satisfy the 200530 name invariant', () => {
  it.each(CASES)('$id', ({ build }) => {
    const card = asCard(build());
    // Positive control: the fixture must actually render a form, otherwise
    // the validator would pass vacuously.
    expect(formCount(card)).toBeGreaterThan(0);
    expect(findCardFormNameIssue(card)).toBeNull();
  });

  // 源码结构护栏(K4)：机器可校验的清单一致性。读源码仅为枚举真正写出
  // `tag: 'form'` 的文件，守的是「新增 form 构造器必须登记并由真实卡片用例覆盖」
  // 这一不变量；行为正确性由上面的运行时用例负责，不比对源码文本。
  it('every source file emitting a form is covered by a runtime case', () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const srcDir = join(repoRoot, 'src');
    const caseIds = new Set(CASES.map(c => c.id));
    const filesWithForm = listSourceFiles(srcDir)
      .filter(file => /tag:\s*['"]form['"]/.test(readFileSync(file, 'utf8')))
      .map(file => relative(repoRoot, file).split(join('/')).join('/'));

    expect(filesWithForm.sort()).toEqual(Object.keys(FORM_SOURCE_COVERAGE).sort());
    for (const source of filesWithForm) {
      expect(caseIds.has(FORM_SOURCE_COVERAGE[source]!), `${source} → unknown case`).toBe(true);
    }
    for (const caseId of Object.values(FORM_SOURCE_COVERAGE)) {
      expect(caseIds.has(caseId), `coverage maps to missing case ${caseId}`).toBe(true);
    }
  });
});
