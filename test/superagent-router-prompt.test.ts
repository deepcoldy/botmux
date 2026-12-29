import { describe, expect, it } from 'vitest';
import { normalizeSuperAgentConfig } from '../src/core/superagent/model.js';
import { renderSuperAgentRouterContextBlock } from '../src/core/superagent/router.js';

const baseConfig = {
  enabled: true,
  routerSessionMode: 'unified' as const,
  routerHomeChatId: 'oc_home',
  globalScope: 'allowlist' as const,
  includeDm: true,
  defaultWorkerChatId: 'oc_worker_pool',
  maxInlineTickets: 12,
  maxHandbacksPerMessage: 2,
  stickySingleActiveWindowMs: 0,
};

function render(overrides: Record<string, unknown> = {}) {
  const normalized = normalizeSuperAgentConfig({ ...baseConfig, ...overrides });
  if (!normalized.ok || !normalized.value) throw new Error('config invalid');
  return renderSuperAgentRouterContextBlock({
    activeTickets: [],
    recentDoneTickets: [],
    config: normalized.value,
    currentChatId: 'oc_dm_user',
    homeChatId: 'oc_home',
  });
}

describe('superagent router prompt mode', () => {
  it('append 默认保留内置路由提示并追加 routerPrompt', () => {
    const block = render({ routerPrompt: '追加规则：优先原线程' });
    expect(block).toContain('<botmux_superagent_router>');
    expect(block).toContain('路由原则：');
    expect(block).toContain('用户附加路由规则：');
    expect(block).toContain('追加规则：优先原线程');
  });

  it('replace 用 routerPrompt 替换内置静态提示，保留动态上下文与 finalOnly 提醒', () => {
    const block = render({
      routerPrompt: '自定义路由提示：只做最小分流',
      routerPromptMode: 'replace',
      finalOnlyOriginChats: ['oc_dm_user'],
    });
    expect(block).toContain('自定义路由提示：只做最小分流');
    expect(block).not.toContain('路由原则：');
    expect(block).not.toContain('用户附加路由规则：');
    expect(block).toContain('默认子 Thread 承载群：oc_worker_pool');
    expect(block).toContain('当前活跃子工单');
    expect(block).toContain('【当前入口：关键状态通知与整理后的结果】');
  });

  it('replace 但 routerPrompt 缺失时回落内置静态提示', () => {
    const block = renderSuperAgentRouterContextBlock({
      activeTickets: [],
      recentDoneTickets: [],
      config: { ...baseConfig, routerPromptMode: 'replace' } as never,
      currentChatId: 'oc_dm_user',
      homeChatId: 'oc_home',
    });
    expect(block).toContain('路由原则：');
    expect(block).not.toContain('用户附加路由规则：');
  });
});
