import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Locator } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const origin = 'http://entry-agents.test';
const clis = [{ id: 'codex', label: 'Codex' }, { id: 'antigravity', label: 'Antigravity' }, { id: 'traex', label: 'TraeX' }];
const template = { id: 'ag_webhook', name: '代码评审', exec: { cliId: 'traex' } };

describe('Dashboard entry Agent settings', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client';
        import { BotDefaultsCard } from './src/dashboard/web/bot-defaults-page.tsx';
        import { ConnectorsPage } from './src/dashboard/web/connectors-page.tsx';
        const root = createRoot(document.querySelector('#root'));
        const bot = { larkAppId: 'cli_demo', botName: '代码助手', cliId: 'codex', online: true };
        const noop = () => {};
        root.render(location.hash === '#/connectors' ? <ConnectorsPage tab="webhooks" />
          : <div className="bot-defaults-page"><BotDefaultsCard bot={bot} bots={[bot]}
              cliState={{ options: ${JSON.stringify(clis)}, ttadkModelDefault: '', ttadkModelSuggestions: [] }}
              activeTab="common" filterQuery="" modifiedOnly={false} brandEnabled={false} onTabChange={noop}
              onLocate={noop} onFilterQuery={noop} onModifiedOnly={noop} onClearFilter={noop} patchBot={noop} /></div>);
      ` }, bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'esm', loader: { '.css': 'empty' },
    });
    script = bundle.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath, headless: true });
  });
  afterAll(async () => { await browser?.close(); });

  it.each([
    ['bot', 'single'], ['connectors', 'single'], ['bot', 'weighted'], ['connectors', 'weighted'],
    ['bot', 'statistics'], ['connectors', 'statistics'], ['bot', 'aliases'], ['connectors', 'aliases'],
  ] as const)('supports %s %s entry settings', async (surface, mode) => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    let saved: unknown = null;
    let aliases: unknown[] = [];
    let agentAliasPath: string | undefined;
    let statsState: 'ready' | 'error' | 'empty' = 'ready';
    const targetPath = surface === 'bot' ? '/api/bots/cli_demo/feishu-mention-agent' : '/api/connectors/hooks';
    const connector = () => ({ id: 'hooks', name: '代码评审 Webhook', enabled: true,
      verify: { type: 'token' }, target: { kind: 'turn', mode: 'dynamic', botId: 'cli_demo', agent: saved, agentAliases: aliases, agentAliasPath },
      promptEnvelope: { sourceName: 'review' } });
    try {
      await page.route(origin + '/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body:
          '<meta charset="utf-8"><link rel="stylesheet" href="/style.css"><main id="root"></main><script type="module" src="/app.js"></script>' });
        if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (path === '/style.css') return route.fulfill({ contentType: 'text/css', body:
          ['design-tokens.css', 'style.css'].map(file => readFileSync(join('src/dashboard/web', file), 'utf8')).join('\n') });
        if (path === targetPath && route.request().method() === 'PUT') {
          const body = route.request().postDataJSON();
          const target = surface === 'bot' ? body : body.target;
          if ('agent' in target) saved = target.agent;
          aliases = target.aliases ?? target.agentAliases ?? aliases;
          agentAliasPath = target.agentAliasPath ?? agentAliasPath;
          return route.fulfill({ json: { ok: true, agent: saved, aliases, connector: connector() } });
        }
        if (path === '/api/bots/cli_demo/entry-agent-stats') {
          if (statsState === 'error') return route.fulfill({ status: 503, json: { error: 'store_unavailable' } });
          const withTemplate = { source: 'webhook', connectorId: 'hooks', agent: { kind: 'template', agentId: template.id },
            cliId: 'traex', model: 'c' };
          return route.fulfill({ json: { rows: statsState === 'empty' ? [] : [
            { ...withTemplate, groupChatId: 'oc_demo', count: 5 },
            { ...withTemplate, groupChatId: 'oc_support', count: 3 },
            { source: 'webhook', connectorId: 'hooks', groupChatId: 'oc_demo', agent: { kind: 'cli', selectionKey: 'codex' }, cliId: 'codex', model: 'a', count: 2 },
            { source: 'feishu-mention', groupChatId: 'oc_demo', agent: { kind: 'cli', selectionKey: 'codex' }, cliId: 'codex', model: 'b', count: 10 },
            { source: 'webhook', connectorId: 'deleted_hook', agent: { kind: 'template', agentId: 'ag_deleted' }, cliId: 'antigravity', model: null, count: 1 },
          ] } });
        }
        if (path === '/api/agents') return route.fulfill({ json: { agents: [template] } });
        if (path === '/api/cli-options') return route.fulfill({ json: { options: clis } });
        if (path === '/api/bots') return route.fulfill({ json: { bots: [{ larkAppId: 'cli_demo', botName: '代码助手' }] } });
        if (path === '/api/groups') return route.fulfill({ json: { chats: [] } });
        if (path === '/api/connectors') return route.fulfill({ json: { connectors: [connector()] } });
        if (path === targetPath) return route.fulfill({ json: { ok: true, agent: saved, aliases } });
        return route.fulfill({ status: 404 });
      });
      const openForm = async () => {
        if (surface === 'connectors') await page.getByRole('button', { name: '编辑', exact: true }).click();
      };
      await page.goto(origin + '/#/' + surface);
      await openForm();
      if (mode === 'statistics') {
        const panel = page.locator('details.entry-stats');
        await panel.locator('summary').click();
        if (surface === 'bot') {
          await panel.getByText('共 21 个新会话').waitFor();
          // Different models on the same CLI and old connector/template IDs remain distinguishable.
          await panel.getByRole('row', { name: 'codex codex a 2 9.5%' }).waitFor();
          await panel.getByRole('row', { name: 'codex codex b 10 47.6%' }).waitFor();
          await panel.getByLabel('任务入口').selectOption({ label: 'deleted_hook' });
          await panel.getByRole('row', { name: 'ag_deleted antigravity CLI 默认 1 100%' }).waitFor();
          await panel.getByLabel('任务入口').selectOption({ label: '代码评审 Webhook' });
        }
        await panel.getByText('共 10 个新会话').waitFor();
        await panel.getByRole('row', { name: '代码评审 traex c 8 80%' }).waitFor();
        await panel.getByRole('row', { name: 'codex codex a 2 20%' }).waitFor();
        if (surface === 'bot' && process.env.BOTMUX_STATS_SCREENSHOTS) {
          await panel.screenshot({ path: join(process.env.BOTMUX_STATS_SCREENSHOTS, 'stats.png'), animations: 'disabled' });
        }
        await panel.getByLabel('飞书群组').selectOption('oc_demo');
        await panel.getByText('共 7 个新会话').waitFor();
        await panel.getByRole('row', { name: '代码评审 traex c 5 71.4%' }).waitFor();
        statsState = 'error';
        await panel.getByRole('button', { name: '刷新' }).click();
        await panel.getByRole('alert').waitFor();
        statsState = 'empty';
        await panel.getByRole('button', { name: '刷新' }).click();
        await panel.getByText('共 0 个新会话').waitFor();
        await panel.getByText('当前范围内暂无命中记录。').waitFor();
        expect(await panel.getByLabel('飞书群组').inputValue()).toBe('oc_demo');
        return;
      }
      const label = surface === 'bot' ? '飞书话题 @ 提问' : 'Webhook Agent';
      const picker = page.getByLabel(label, { exact: true });
      const save = surface === 'bot' ? picker.locator('xpath=ancestor::div[contains(@class,"bd-row")][1]').getByRole('button', { name: '保存', exact: true }) : page.locator('#cn-create');
      async function choose(control: Locator, choice: string) {
        await control.click({ timeout: 5000 });
        await page.getByRole('option', { name: choice, exact: true }).click({ timeout: 5000 });
      }
      if (mode === 'aliases') {
        const editor = page.getByRole('group', { name: '允许点名的模板' });
        await editor.getByRole('button', { name: '添加模板别名' }).click();
        await editor.getByLabel('调用别名').fill('review');
        await editor.getByRole('combobox').selectOption(template.id);
        if (surface === 'connectors') await editor.getByLabel('Webhook JSON 字段路径').fill('routing.team');
        await save.click();
        await expect.poll(() => aliases).toEqual([{ alias: 'review', agentId: template.id }]);
        await page.reload();
        await openForm();
        await editor.getByText(surface === 'bot' ? '/agent_review 任务内容' : '{"routing":{"team":"review"}}', { exact: true }).waitFor();
        if (process.env.BOTMUX_ALIAS_SCREENSHOTS) {
          await editor.screenshot({ path: join(process.env.BOTMUX_ALIAS_SCREENSHOTS, surface + '.png'), animations: 'disabled' });
        }
        await editor.getByRole('button', { name: '移除', exact: true }).click();
        await save.click();
        await expect.poll(() => aliases).toEqual([]);
        return;
      }
      if (mode === 'single') {
        const choice = surface === 'bot' ? 'Codex' : '模板 · 代码评审';
        await picker.click({ timeout: 5000 });
        await page.getByText(choice, { exact: true }).last().click();
        await save.click();
        await expect.poll(() => saved).toEqual(surface === 'bot' ? { kind: 'cli', selectionKey: 'codex' } : { kind: 'template', agentId: template.id });
        await page.reload();
        await openForm();
        await expect.poll(() => picker.textContent()).toContain(choice);
        if (process.env.BOTMUX_ENTRY_AGENT_SCREENSHOTS) {
          if (surface === 'bot') await picker.evaluate(node => node.scrollIntoView({ block: 'center' }));
          await picker.click({ timeout: 5000 });
          await page.getByText('Antigravity', { exact: true }).last().waitFor();
          await page.screenshot({ path: join(process.env.BOTMUX_ENTRY_AGENT_SCREENSHOTS, surface + '.png'), animations: 'disabled' });
        }
        return;
      }

      const defaults = page.getByRole('group', { name: '默认分流' });
      const group = page.getByRole('group', { name: '群组专属分流' });
      const add = (pool: Locator) => pool.getByLabel('添加候选 Agent', { exact: true });
      await choose(picker, '按权重分流');
      await choose(add(defaults), 'Codex');
      await choose(add(defaults), 'Antigravity');
      await defaults.getByRole('spinbutton').first().fill('3');
      await expect.poll(() => defaults.getByText('75%', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: '添加群组规则' }).click();
      await group.getByLabel('飞书群 ID').fill('oc_demo');
      await choose(add(group), 'TraeX');
      const expected = { kind: 'weighted', candidates: [
        { agent: { kind: 'cli', selectionKey: 'codex' }, weight: 3 },
        { agent: { kind: 'cli', selectionKey: 'antigravity' }, weight: 1 },
      ], groups: [{ chatId: 'oc_demo', candidates: [{ agent: { kind: 'cli', selectionKey: 'traex' }, weight: 1 }] }] };
      await save.click();
      await expect.poll(() => saved).toEqual(expected);
      await page.reload();
      await openForm();
      await expect.poll(() => defaults.getByRole('spinbutton').first().inputValue()).toBe('3');
      await expect.poll(() => group.getByLabel('飞书群 ID').inputValue()).toBe('oc_demo');
      if (process.env.BOTMUX_WEIGHTED_AGENT_SCREENSHOTS) {
        const editor = picker.locator('xpath=ancestor::div[contains(@class,"entry-agent-field")][1]');
        await editor.screenshot({ path: join(process.env.BOTMUX_WEIGHTED_AGENT_SCREENSHOTS, surface + '.png'), animations: 'disabled' });
      }
      await defaults.getByRole('spinbutton').first().fill('4');
      await save.click();
      await expect.poll(() => saved).toEqual({ ...expected, candidates: [
        { ...expected.candidates[0], weight: 4 }, expected.candidates[1],
      ] });
      await page.reload();
      await openForm();
      await defaults.getByRole('button', { name: '移除', exact: true }).first().click();
      await group.getByRole('button', { name: '移除群组规则' }).click();
      await defaults.getByLabel('候选 Agent', { exact: true }).click();
      await page.getByRole('option', { name: /模板 · 代码评审/ }).click();
      await save.click();
      await expect.poll(() => saved).toEqual({ kind: 'weighted', candidates: [
        { agent: { kind: 'template', agentId: template.id }, weight: 1 },
      ] });
      // Revert a saved weighted rule to inheritance in both persistence paths.
      await page.reload();
      await openForm();
      await choose(picker, '继承机器人默认 CLI');
      await save.click();
      await expect.poll(() => saved).toBe(null);
    } finally { await page.close(); }
  });
});
