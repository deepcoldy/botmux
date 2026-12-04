import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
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

  it.each(['bot', 'connectors'] as const)('restores the saved entry Agent after reload on %s', async surface => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    let saved: unknown = null;
    const targetPath = surface === 'bot' ? '/api/bots/cli_demo/feishu-mention-agent' : '/api/connectors/hooks';
    const connector = () => ({ id: 'hooks', name: '代码评审 Webhook', enabled: true,
      verify: { type: 'token' }, target: { kind: 'turn', mode: 'dynamic', botId: 'cli_demo', agent: saved },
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
          saved = surface === 'bot' ? body.agent : body.target.agent;
          return route.fulfill({ json: { ok: true, agent: saved, connector: connector() } });
        }
        if (path === '/api/agents') return route.fulfill({ json: { agents: [template] } });
        if (path === '/api/cli-options') return route.fulfill({ json: { options: clis } });
        if (path === '/api/bots') return route.fulfill({ json: { bots: [{ larkAppId: 'cli_demo', botName: '代码助手' }] } });
        if (path === '/api/groups') return route.fulfill({ json: { chats: [] } });
        if (path === '/api/connectors') return route.fulfill({ json: { connectors: [connector()] } });
        if (path === targetPath) return route.fulfill({ json: { ok: true, agent: saved } });
        return route.fulfill({ status: 404 });
      });
      const openForm = async () => {
        if (surface === 'connectors') await page.getByRole('button', { name: '编辑', exact: true }).click();
      };
      await page.goto(origin + '/#/' + surface);
      await openForm();
      const label = surface === 'bot' ? '飞书话题 @ 提问' : 'Webhook Agent';
      const picker = page.getByLabel(label, { exact: true });
      await picker.click({ timeout: 5000 });
      const choice = surface === 'bot' ? 'Codex' : '模板 · 代码评审';
      await page.getByText(choice, { exact: true }).last().click();
      const save = surface === 'bot' ? picker.locator('xpath=ancestor::div[contains(@class,"bd-row")][1]').getByRole('button', { name: '保存', exact: true }) : page.locator('#cn-create');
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
    } finally { await page.close(); }
  });
});
