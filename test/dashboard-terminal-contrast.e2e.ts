import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { gunzipSync } from 'node:zlib';
import { buildReplayTerminalSrcdoc } from '../src/dashboard/web/v3-terminal.js';
import { XTERM_VENDOR_ASSET_DATA } from '../src/core/xterm-vendor-assets-data.js';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const samples = ['ANSI black', 'Bold ANSI black', 'Dark truecolor'];
const output = [
  '\x1b[30m', samples[0], '\x1b[0m\r\n',
  '\x1b[1;30m', samples[1], '\x1b[0m\r\n',
  '\x1b[38;2;42;42;42m', samples[2], '\x1b[0m\r\n',
].join('');

async function expectReadableText(page: Page): Promise<void> {
  for (const sample of samples) {
    const cell = page.locator('.xterm-rows span').filter({ hasText: sample }).first();
    await expect.poll(async () => {
      if (!await cell.count()) return 0;
      return cell.evaluate(element => {
        const luminance = (css: string) => {
          const rgb = css.match(/\d+/g)!.slice(0, 3).map(value => {
            const s = Number(value) / 255;
            return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        };
        const fg = luminance(getComputedStyle(element).color);
        const rows = element.closest('.xterm-rows')!;
        const bg = luminance(getComputedStyle(rows).backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      });
    // 高负载 CI 上 Chromium 首帧渲染可能慢于默认约 1s 的 poll 窗口，给到 10s。
    }, { message: sample, timeout: 10_000 }).toBeGreaterThanOrEqual(4.5);
  }
}

describe('Dashboard terminal text contrast', () => {
  let browser: Browser;
  let page: Page;
  let hostTerminalScript: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          import { HostTerminalView } from './src/dashboard/web/host-terminal-client.ts';
          localStorage.setItem('botmux.terminal.renderer', 'dom');
          const view = new HostTerminalView({ kind: 'shell' }, () => {}, () => {});
          view.attach(document.getElementById('terminal'));
          view.setActive(true);
          view.term.write(${JSON.stringify(output)});
        `,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser',
    });
    hostTerminalScript = result.outputFiles[0].text;
    const systemChromium = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
    });
  });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => { page = await browser.newPage(); });
  afterEach(async () => { await page?.close(); });

  it('keeps ANSI and truecolor text readable in the host terminal', async () => {
    await page.route('http://localhost/', route => route.fulfill({
      contentType: 'text/html',
      body: '<div id="terminal" style="width:800px;height:380px"></div>',
    }));
    await page.goto('http://localhost/');
    await page.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
    await page.addScriptTag({ content: hostTerminalScript });
    await expectReadableText(page);
  });

  it('keeps the same text readable in the actual read-only PTY replay document', async () => {
    await page.route('http://localhost/', route => route.fulfill({
      contentType: 'text/html',
      body: buildReplayTerminalSrcdoc('/api/v3/runs/test/nodes/test/pty-log', 'PTY replay'),
    }));
    await page.route('**/api/v3/runs/test/nodes/test/pty-log', route => route.fulfill({
      body: output, contentType: 'application/octet-stream',
      headers: { 'x-botmux-log-bytes': String(Buffer.byteLength(output)), 'x-botmux-served-bytes': String(Buffer.byteLength(output)) },
    }));
    await page.route('**/__botmux/vendor/**', route => {
      const key = new URL(route.request().url()).pathname.split('/__botmux/vendor/')[1];
      const data = XTERM_VENDOR_ASSET_DATA[key];
      return route.fulfill({ body: gunzipSync(Buffer.from(data.gzipBase64, 'base64')),
        contentType: key.endsWith('.css') ? 'text/css' : 'application/javascript' });
    });
    await page.goto('http://localhost/');
    await expectReadableText(page);
    if (process.env.BOTMUX_TERMINAL_EVIDENCE) {
      mkdirSync(process.env.BOTMUX_TERMINAL_EVIDENCE, { recursive: true });
      await page.setViewportSize({ width: 980, height: 160 });
      await page.screenshot({ path: process.env.BOTMUX_TERMINAL_EVIDENCE + '/terminal-replay-shared-contrast.png' });
    }
  });
});
