import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 非文本断言：真实 Dashboard CSS 在浏览器中渲染插件与宿主控件，验证样式边界和导航状态。
describe('Dashboard contributed plugin presentation', () => {
  let browser: Browser;
  const css = ['style.css', 'design-tokens.css']
    .map(file => readFileSync(`src/dashboard/web/${file}`, 'utf8')).join('\n');

  beforeAll(async () => {
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({ executablePath });
  });
  afterAll(async () => { await browser?.close(); });

  it.each(['light', 'dark', 'cyber'])('keeps plugin controls readable and navigation states visible in %s', async theme => {
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    try {
      await page.setContent(`<style>${css}</style>
        <nav class="sidebar-nav">
          <a id="builtin" href="#/plugins">Plugins</a>
          <a id="plugin-nav" class="sidebar-plugin-item" href="#/plugins/example">Example</a>
        </nav>
        <section class="page">
          <select id="host"><option>Host</option></select>
          <div data-plugin-dashboard-root>
            <style>
              .example-plugin { color: #172033; background: #f6f8fb; padding: 20px; }
              .example-plugin select, .example-plugin input, .example-plugin textarea {
                background: white; color: #172033; border: 1px solid #d5dce7; border-radius: 7px; padding: 7px 10px;
              }
            </style>
            <div class="example-plugin">
              <select id="plugin"><option value="all">All</option><option value="tracker">Tracker</option></select>
              <select id="plugin-multiple" multiple><option>Tracker</option><option>Slardar</option></select>
              <input id="plugin-time" type="datetime-local" value="2026-12-20T10:00">
              <textarea id="plugin-text">Query</textarea>
            </div>
          </div>
        </section>`);
      await page.evaluate(theme => {
        document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
        document.documentElement.dataset.skin = theme === 'cyber' ? 'cyber' : 'default';
      }, theme);
      const color = (id: string) => page.locator(id).evaluate(el => getComputedStyle(el).color);
      await page.mouse.move(600, 600);
      await expect.poll(async () => await color('#plugin-nav') === await color('#builtin')).toBe(true);
      await page.evaluate(() => document.querySelectorAll('.sidebar-nav a').forEach(el => el.classList.add('active')));
      await expect.poll(async () => await color('#plugin-nav') === await color('#builtin')).toBe(true);

      for (const id of ['#plugin', '#plugin-multiple', '#plugin-time', '#plugin-text']) {
        const control = page.locator(id);
        const presentation = () => control.evaluate(el => {
          const style = getComputedStyle(el);
          return { background: style.backgroundColor, color: style.color, radius: style.borderRadius };
        });
        const expected = { background: 'rgb(255, 255, 255)', color: 'rgb(23, 32, 51)', radius: '7px' };
        expect(await presentation()).toEqual(expected);
        await control.hover();
        expect(await presentation()).toEqual(expected);
        await control.focus();
        expect(await presentation()).toEqual(expected);
      }
      await page.locator('#plugin').selectOption('tracker');
      expect(await page.locator('#plugin').inputValue()).toBe('tracker');
      const host = await page.locator('#host').evaluate(el => {
        const reference = document.createElement('span');
        reference.style.background = 'var(--surface)';
        document.body.append(reference);
        const result = [getComputedStyle(el).backgroundColor, getComputedStyle(reference).backgroundColor];
        reference.remove();
        return result;
      });
      expect(host[0]).toBe(host[1]);
    } finally { await page.close(); }
  });
});
