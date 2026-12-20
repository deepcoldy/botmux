import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ALL_CLI_IDS, createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS } from '../src/core/zero-prompt-support.js';
import { supportsTranscriptReplyDelivery } from '../src/services/structured-bridge-clis.js';

/** Assert a CLI id appears as a standalone list token in localized prose.
 *  Order, punctuation, spacing and conjunctions are copy choices and are not
 *  pinned; a missing id (or an id glued into another token) still fails. */
function expectCliListed(text: string, cliId: string): void {
  const escaped = cliId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const token = new RegExp(`(^|[^A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`);
  expect(token.test(text), `expected CLI id ${cliId} listed in hint: ${text}`).toBe(true);
}

describe('dashboard i18n helpers', () => {
  it('localizes dynamically selected trace labels in Chinese and English', () => {
    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    for (const key of [
      'ocTrace.empty', 'ocTrace.emptyHint', 'ocTrace.off', 'ocTrace.offHint',
      'ocTrace.scope', 'ocTrace.scopeOncallOnly', 'ocTrace.scopeGroupRegex', 'ocTrace.scopeAllChats',
      'ocTrace.scopeHelpOncallOnly', 'ocTrace.scopeHelpGroupRegex', 'ocTrace.scopeHelpAllChats',
      'ocTrace.scopeInvalid', 'ocTrace.includePrivate', 'ocTrace.includePrivateHelp', 'ocTrace.privateChat',
      'ocTrace.mode', 'ocTrace.modeAll', 'ocTrace.modeGeneral', 'ocTrace.modeUnknown',
      'ocTrace.status', 'ocTrace.statusAll', 'ocTrace.statusActive', 'ocTrace.statusClosed', 'ocTrace.statusUnknown',
      'botDefaults.oncallTraceScopeUnconfirmed',
      'ocTrace.skillsAll', 'ocTrace.search',
    ]) {
      expect(zh(key)).not.toBe(key);
      expect(en(key)).not.toBe(key);
      expect(zh(key)).not.toBe(en(key));
    }
    for (const shared of ['ocTrace.modeOncall', 'ocTrace.skill']) {
      expect(zh(shared)).not.toBe(shared);
      expect(en(shared)).not.toBe(shared);
    }
  });

  it('defines every literal tr() key used by the Dashboard UI', () => {
    const root = fileURLToPath(new URL('../src/dashboard/web/', import.meta.url));
    const keys = new Set<string>();
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          visit(path);
        } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
          const source = readFileSync(path, 'utf8');
          for (const match of source.matchAll(/\btr\(\s*['"]([^'"]+)['"]/g)) keys.add(match[1]);
        }
      }
    };
    visit(root);

    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    for (const key of [...keys].sort()) {
      expect(zh(key), `missing zh translation: ${key}`).not.toBe(key);
      expect(en(key), `missing en translation: ${key}`).not.toBe(key);
    }
  });

  // 源码结构护栏(K4)：useMemoryText 在运行时添加 namespace，通用 tr() 字面量扫描
  // 无法看到完整 key；从真实 t() 调用提取 suffix，验证动态 namespace 不失覆盖。
  it('defines every botMemory helper key in both locales', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/dashboard/web/bot-memory-panel.tsx', import.meta.url)), 'utf8');
    const suffixes = new Set<string>();
    for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) suffixes.add(match[1]);
    expect(suffixes.size).toBeGreaterThan(0);

    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    for (const suffix of [...suffixes].sort()) {
      const key = `botMemory.${suffix}`;
      expect(zh(key), `missing zh botMemory translation: ${key}`).not.toBe(key);
      expect(en(key), `missing en botMemory translation: ${key}`).not.toBe(key);
    }
  });

  it('renders English v3 workflow labels with interpolation', () => {
    const t = createDashboardTranslator('en');
    expect(t('nav.workflows')).toBe('Workflows');
    expect(t('workflow.v3.cancel')).toBe('Cancel run');
    expect(t('workflow.v3.cancelConfirm', { runId: 'run-42' })).toBe(
      'Cancel v3 workflow run run-42?\n\nCompleted nodes remain committed; running nodes will be interrupted.',
    );
  });

  it('renders Chinese v3 workflow labels with interpolation', () => {
    const t = createDashboardTranslator('zh');
    expect(t('nav.workflows')).toBe('工作流');
    expect(t('workflow.v3.cancel')).toBe('取消运行');
    expect(t('workflow.v3.cancelConfirm', { runId: 'run-42' })).toBe(
      '确认取消 v3 工作流运行 run-42？\n\n已完成的节点会保留，运行中的节点会被中断。',
    );
  });

  it('renders the memory (PSS) help as three structured lines in both locales', () => {
    const zh = createDashboardTranslator('zh')('monitoring.rssHelp').split('\n');
    const en = createDashboardTranslator('en')('monitoring.rssHelp').split('\n');

    expect(zh).toEqual([
      expect.stringContaining('PSS'),
      expect.stringContaining('拆分'),
      expect.stringContaining('适合'),
    ]);
    expect(en).toEqual([
      expect.stringContaining('PSS'),
      expect.stringContaining('Split'),
      expect.stringContaining('Best for'),
    ]);
  });

  it('renders runtime monitoring labels in both locales', () => {
    const keys = [
      'monitoring.runtimeTitle',
      'monitoring.runtimeSubtitle',
      'monitoring.runtimeHealth',
      'monitoring.runtimeHealthHint',
      'monitoring.resourcePressure',
      'monitoring.resourcePressureHint',
      'monitoring.sessionPressure',
      'monitoring.sessionPressureHint',
      'monitoring.botRuntime',
      'monitoring.botRuntimeHint',
      'monitoring.sampleHealth',
      'monitoring.sampleAge',
      'monitoring.sample.fresh',
      'monitoring.sample.stale',
      'monitoring.sample.unsupported',
      'monitoring.sample.unknown',
      'monitoring.health.ok',
      'monitoring.health.warn',
      'monitoring.health.danger',
      'monitoring.health.unknown',
      'monitoring.daemonHealth',
      'monitoring.sessionHealth',
      'monitoring.offline',
      'monitoring.working',
      'monitoring.starting',
      'monitoring.waiting',
      'monitoring.idle',
      'monitoring.statusDistribution',
      'monitoring.longestRunning',
      'monitoring.longestWaiting',
      'monitoring.unattributedSessions',
      'monitoring.unattributedHint',
      'monitoring.unsupportedKicker',
      'monitoring.unsupportedTitle',
      'monitoring.unsupportedHint',
      'monitoring.unsupportedRuntimeOk',
      'monitoring.unsupportedResourceOnly',
    ];

    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    for (const key of keys) {
      expect(zh(key), key).not.toBe(key);
      expect(en(key), key).not.toBe(key);
    }
    expect(en('monitoring.hostMemory')).toBe('Memory');
    expect(zh('monitoring.unattributedSessions')).toBe('未关联进程');
    expect(zh('monitoring.unattributedHint')).toContain('可靠 PID 关联');
    expect(en('monitoring.unattributedSessions')).toBe('No Linked Process');
    expect(en('monitoring.unattributedHint')).toContain('reliable PID link');
  });

  it('keeps the capability-list hints aligned with the runtime CLI matrices', () => {
    // Expected ids are derived from the runtime capability sources rather than
    // copied from the prose: the reply-delivery universe is the predicate over
    // every known CLI, the scratch subset is the sandbox host-view allowlist,
    // and the read-isolation list is the adapter capability flag.
    const replyDeliveryIds = ALL_CLI_IDS.filter((id) => supportsTranscriptReplyDelivery(id));
    const scratchIds = [...SCRATCH_HOST_VIEW_TRANSCRIPT_CLI_IDS];
    // The adapter flag is set for the whole Claude family (claude-code plus the
    // Seed/Relay Claude forks); the localized hint names that family by its
    // public id `claude-code`, so map the fork ids to the copy token.
    const CLAUDE_FAMILY_COPY_TOKEN: Partial<Record<string, string>> = {
      seed: 'claude-code',
      relay: 'claude-code',
    };
    const readIsolationIds = [
      ...new Set(
        ALL_CLI_IDS
          .filter((id) => createCliAdapterSync(id).supportsReadIsolation === true)
          .map((id) => CLAUDE_FAMILY_COPY_TOKEN[id] ?? id),
      ),
    ];

    for (const locale of ['zh', 'en'] as const) {
      const tr = createDashboardTranslator(locale);
      const replyHint = tr('botDefaults.replyDeliveryUnsupported');
      // The scratch clause starts at the stable sandbox mode name `scratch`;
      // split there so the scratch allowlist is checked against that clause
      // while the main support list is checked against the preceding clause.
      const scratchAnchor = replyHint.toLowerCase().indexOf('scratch');
      expect(scratchAnchor, 'reply hint should mention the scratch clause').toBeGreaterThan(-1);
      const mainClause = replyHint.slice(0, scratchAnchor);
      const scratchClause = replyHint.slice(scratchAnchor);

      for (const id of replyDeliveryIds) expectCliListed(mainClause, id);
      for (const id of scratchIds) expectCliListed(scratchClause, id);

      const isolationHint = tr('botDefaults.sandboxReadIsoOn');
      for (const id of readIsolationIds) expectCliListed(isolationHint, id);
    }
  });
});
