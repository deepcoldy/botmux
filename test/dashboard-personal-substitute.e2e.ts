import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';

// 非文本断言：真实 SettingsBody + 生产 CSS 在 Chromium 中渲染；只断言几何、
// 控件状态与计算对比度，并将脱敏页面写入显式指定的截图目录。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/dashboard-personal-substitute-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(executablePath ? { executablePath } : {}) });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

describe('personal substitute global settings visual evidence', () => {
  it.each(['light', 'dark'] as const)('renders the complete migration + trigger + duty + safety card in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      // content-visibility intentionally skips offscreen groups in production.
      // Force paint only for the evidence capture so a tall locator screenshot
      // cannot contain placeholder blank bands or omit the offscreen target.
      await page.addStyleTag({ content: '* { content-visibility: visible !important; }' });
      const card = page.locator('#settings-personal-substitute');
      await page.waitForTimeout(250);
      if (await card.count() === 0) {
        throw new Error(`personal card missing; errors=${errors.join('\n')}; body=${(await page.locator('body').textContent())?.slice(0, 1000)}`);
      }
      await card.waitFor({ state: 'visible' });
      await page.locator('[data-testid="personal-substitute-bridge"][data-bridge-state="ready"]').waitFor();
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(() => page.locator('[data-action="toggle-personal-substitute"]').isChecked()).toBe(true);
      await expect.poll(() => page.locator('[data-testid="personal-substitute-custom-prompt"]').inputValue())
        .toBe('仅回答已确认的事实；不确定时明确说明，不替本人作承诺。');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-duty-until"]').inputValue()).not.toBe('');
      await expect.poll(() => page.locator('[data-testid="personal-substitute-legacy-warning"]').isVisible()).toBe(true);

      const audit = await card.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const groups = [...element.querySelectorAll('fieldset[data-group]')].map(group => {
          const box = group.getBoundingClientRect();
          const content = [...group.children].filter(child => child.tagName !== 'LEGEND')
            .map(child => child.getBoundingClientRect().bottom);
          return { name: group.getAttribute('data-group'), height: box.height, slack: box.bottom - Math.max(...content) };
        });
        const help = element.querySelector('.settings-help')!;
        const foreground = getComputedStyle(help).color;
        const background = getComputedStyle(document.body).backgroundColor;
        const channels = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const luminance = (rgb: number[]) => {
          const linear = rgb.map(value => {
            const c = value / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        const a = luminance(channels(foreground));
        const b = luminance(channels(background));
        return {
          width: rect.width,
          scrollWidth: element.scrollWidth,
          groups,
          contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          foreground,
          background,
        };
      });
      expect(audit.scrollWidth).toBeLessThanOrEqual(audit.width + 1);
      expect(audit.groups.map(group => group.name)).toEqual(['target', 'scopes', 'triggers', 'duty', 'safety']);
      for (const group of audit.groups) {
        expect(group.height, `${group.name} height`).toBeLessThan(1_200);
        expect(group.slack, `${group.name} slack`).toBeLessThan(100);
      }
      expect(audit.contrast, `${audit.foreground} on ${audit.background}`).toBeGreaterThanOrEqual(4.5);
      expect(errors).toEqual([]);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        for (const group of ['target', 'scopes', 'triggers', 'duty', 'safety']) {
          await card.locator(`fieldset[data-group="${group}"]`).screenshot({
            path: join(output, `personal-substitute-${group}-${theme}.png`),
          });
        }
      }
    } finally {
      await page.close();
    }
  });
});
