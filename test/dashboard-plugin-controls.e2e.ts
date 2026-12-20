import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 非文本断言：真实 Dashboard CSS 在浏览器中渲染插件与宿主控件，验证样式边界和导航状态。

// Count dark glyph pixels inside the native date/time picker indicator zone.
// The UA paints that indicator from color-scheme: under the inherited dark
// scheme on a white plugin control it is white-on-white (0 dark pixels); the
// light scheme paints a dark glyph. Decode the element screenshot in-page so
// the test needs no extra PNG dependency, and composite over white because
// rounded corners are transparent.
async function indicatorDarkPixels(page: Page, locator: Locator): Promise<number> {
  const png = await locator.screenshot();
  return await page.evaluate(async (dataUrl: string) => {
    const img = new Image();
    img.src = `data:image/png;base64,${dataUrl}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    const { width: w, height: h } = canvas;
    const data = ctx.getImageData(0, 0, w, h).data;
    // The indicator occupies the right ~18% of the control; keep clear of the
    // right border and the rounded corner pixels.
    const x0 = Math.floor(w * 0.82);
    const x1 = w - Math.max(3, Math.round(w * 0.03));
    const y0 = Math.floor(h * 0.18);
    const y1 = Math.ceil(h * 0.82);
    let dark = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * w + x) * 4;
        const luminance = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
        if (luminance < 150) dark += 1;
      }
    }
    return dark;
  }, png.toString('base64'));
}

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
              <input id="plugin-date" type="date" value="2026-12-20">
              <input id="plugin-clock" type="time" value="10:00">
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

      for (const id of ['#plugin', '#plugin-multiple', '#plugin-date', '#plugin-clock', '#plugin-time', '#plugin-text']) {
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

      // The host color-scheme must not leak into the plugin boundary: in dark
      // and 2077 hosts the inherited dark scheme paints the native date/time
      // indicators white, which disappears on the plugin's white controls.
      await page.mouse.move(0, 0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (const id of ['#plugin-date', '#plugin-clock', '#plugin-time']) {
        const darkPixels = await indicatorDarkPixels(page, page.locator(id));
        expect(darkPixels, `${id} native indicator should be a visible dark glyph`).toBeGreaterThanOrEqual(15);
      }
      const pluginRoot = page.locator('[data-plugin-dashboard-root]');
      await expect.poll(() => pluginRoot.evaluate(el => getComputedStyle(el).colorScheme)).toBe('light');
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
