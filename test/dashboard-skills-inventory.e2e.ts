import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('skills inventory when a source cannot be read', () => {
  let script: string;
  let browser: Browser;
  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { renderSkillsPage } from './src/dashboard/web/skills-page.tsx';
        import { ui } from './src/dashboard/web/ui.ts';
        ui.setLocale('zh');
        renderSkillsPage(document.querySelector('main'));
      ` }, bundle: true, write: false, platform: 'browser', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  it.each(['skills', 'bots', 'unreadable skill', 'unreadable native group', 'unreadable assignment', 'native null group', 'corrupt bot skills string', 'corrupt bot skills array', 'empty error 500'] as const)('keeps missing %s distinct from a valid empty inventory and recovers on refresh', async missing => {
    const page = await browser.newPage();
    page.setDefaultTimeout(2800);
    const writes: string[] = [];
    let response: 'valid' | 'broken' | 'empty' = 'valid';
    try {
      await page.route('**/*', route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (request.method() !== 'GET') writes.push(path);
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<main></main>' });
        if (path === '/api/' + missing && response === 'broken') {
          return missing === 'skills' ? route.fulfill({ contentType: 'text/html', body: '<html>Unavailable</html>' })
            : route.fulfill({ json: { ok: true } });
        }
        if (response === 'broken') {
          if (path === '/api/skills' && missing === 'unreadable skill') {
            return route.fulfill({ json: { skills: [{ name: 'status-review', description: { unknown: true } }] } });
          }
          if (path === '/api/skills' && missing === 'unreadable native group') {
            return route.fulfill({ json: { skills: [], nativeSkillGroups: [null] } });
          }
          if (path === '/api/bots' && missing === 'unreadable assignment') {
            return route.fulfill({ json: { bots: [{ larkAppId: 'cli_demo', skills: { include: {} } }] } });
          }
          if (path === '/api/skills' && missing === 'native null group') {
            return route.fulfill({ json: { skills: [{ name: 'status-review' }], nativeSkillGroups: null } });
          }
          if (path === '/api/bots' && missing === 'corrupt bot skills string') {
            return route.fulfill({ json: { bots: [{ larkAppId: 'cli_demo', skills: 'corrupt' }] } });
          }
          if (path === '/api/bots' && missing === 'corrupt bot skills array') {
            return route.fulfill({ json: { bots: [{ larkAppId: 'cli_demo', skills: ['skill:status-review'] }] } });
          }
          if (path === '/api/skills' && missing === 'empty error 500') {
            return route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: '' }),
            });
          }
        }
        if (path === '/api/skills') return route.fulfill({ json: {
          skills: response === 'empty' ? [] : [{ name: 'status-review' }],
        } });
        if (path === '/api/bots') return route.fulfill({ json: {
          bots: response === 'empty' ? [] : [{ larkAppId: 'cli_demo', botName: 'sample bot', skills: { include: ['skill:status-review'] } }],
        } });
        if (path === '/api/skill-packs') return route.fulfill({ json: { packs: [] } });
        return route.fulfill({ status: 404 });
      });
      await page.goto('http://skills.test/');
      await page.addScriptTag({ content: script });
      const metrics = page.locator('.skills-metric-strip strong');
      const health = page.locator('.skills-issue-strip [data-action], [data-skills-healthy]');
      await page.locator('[data-skills-healthy]').waitFor();
      expect(await metrics.allTextContents()).toEqual(['1', '0', '1/1', '1']);
      response = 'broken';
      const refresh = page.locator('#skills-refresh');
      await refresh.click();
      await page.locator('.skills-page-stack [role=alert]').waitFor();
      expect(await health.count()).toBe(0);
      expect(await metrics.allTextContents()).toEqual(['—', '—', '—', '—']);
      if (missing === 'skills' && process.env.BOTMUX_SKILLS_INVENTORY_SCREENSHOT) {
        for (const name of ['design-tokens.css', 'style.css']) await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + name, 'utf8') });
        await page.locator('main').screenshot({ path: process.env.BOTMUX_SKILLS_INVENTORY_SCREENSHOT });
      }
      response = 'empty';
      await refresh.click();
      await page.locator('[data-skills-healthy]').waitFor();
      expect(await metrics.allTextContents()).toEqual(['0', '0', '0/0', '0']);
      expect(writes).toEqual([]);
    } finally { await page.close(); }
  });
});
