import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// 非文本断言：真实 HostTerminalView / xterm / ToastStack 在 Chromium 中解析 WS 字节，
// 用浏览器剪贴板验证复制结果；只有传输和拒绝权限的场景用可控替身。
describe('Dashboard host terminal clipboard', () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx',
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { HostTerminalView } from './src/dashboard/web/host-terminal-client.ts';
          import { ToastStack } from './src/dashboard/web/toast.tsx';
          class Socket {
            static OPEN = 1;
            readyState = 1;
            sent = [];
            constructor() { window.socket = this; queueMicrotask(() => this.onopen?.()); }
            send(data) { this.sent.push(data); }
            close() { this.readyState = 3; this.onclose?.(); }
            control(data) { this.onmessage({data: JSON.stringify(data)}); }
            output(data) { this.onmessage({data: new TextEncoder().encode(data).buffer}); }
          }
          window.WebSocket = Socket;
          createRoot(document.getElementById('toasts')).render(<ToastStack />);
          const view = new HostTerminalView({kind: 'shell'}, () => {}, () => {});
          window.view = view;
          view.attach(document.getElementById('terminal'));
          view.setActive(true);
          const info = {id:'test',target:{kind:'shell'},label:'shell',createdAt:0,cols:80,rows:24,clients:1};
          window.info = info;
          view.bind(info);
          window.flush = () => new Promise(resolve => view.term.write('', resolve));
          window.ready = window.flush().then(async () => {
            window.socket.control({t:'role',owner:true});
            await window.flush();
            view.focus();
          });
        `,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const systemChromium = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
      args: ['--no-sandbox'],
    });
  });

  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    page = await context.newPage();
    await page.route('http://localhost/**', route => route.fulfill({
      contentType: 'text/html',
      body: '<div id="terminal" style="width:800px;height:480px"></div><div id="toasts"></div>',
    }));
    await page.goto('http://localhost/');
    await page.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.evaluate(() => (window as any).ready);
    await page.evaluate(() => navigator.clipboard.writeText('original clipboard'));
  });
  afterEach(async () => {
    await page?.evaluate(() => (window as any).view?.dispose()).catch(() => {});
    await context?.close();
  });

  const osc = (text: string, end = '\x07') => `\x1b]52;c;${Buffer.from(text).toString('base64')}${end}`;
  const output = async (text: string) => page.evaluate(async data => {
    (window as any).socket.output(data);
    await (window as any).flush();
  }, text);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  it('copies Unicode and split OSC sequences with BEL and ST terminators', async () => {
    const text = '从 Herdr 复制 🦀\nline two';
    await output(osc(text));
    await expect.poll(clipboard).toBe(text);
    const sequence = osc('second selection', '\x1b\\');
    await output(sequence.slice(0, 12));
    expect(await clipboard()).toBe(text);
    await output(sequence.slice(12));
    await expect.poll(clipboard).toBe('second selection');
  });

  it('does not read, clear or overwrite the clipboard for unsupported payloads', async () => {
    await output('\x1b]52;c;?\x07\x1b]52;c;\x07\x1b]52;c;!!!!\x07\x1b]52;p;YQ==\x07');
    expect(await clipboard()).toBe('original clipboard');
    const replies = await page.evaluate(() => (window as any).socket.sent.filter((s: unknown) =>
      typeof s === 'string' && JSON.parse(s).t === 'reply'));
    expect(replies).toEqual([]);
  });

  it('ignores replayed copies but still processes the following live output', async () => {
    await page.evaluate(() => (window as any).socket.control({ t: 'replay' }));
    await output(osc('historical clipboard'));
    expect(await clipboard()).toBe('original clipboard');
    await output(osc('live clipboard'));
    await expect.poll(clipboard).toBe('live clipboard');
  });

  it('ignores follower, inactive, detached and hidden views', async () => {
    await page.evaluate(async () => {
      (window as any).socket.control({ t: 'role', owner: false });
      await (window as any).flush();
    });
    await output(osc('follower'));
    expect(await clipboard()).toBe('original clipboard');
    await page.evaluate(async () => {
      (window as any).socket.control({ t: 'role', owner: true });
      await (window as any).flush();
      (window as any).view.setActive(false);
    });
    await output(osc('inactive'));
    expect(await clipboard()).toBe('original clipboard');
    await page.evaluate(() => { (window as any).view.setActive(true); (window as any).view.detach(); });
    await output(osc('detached'));
    expect(await clipboard()).toBe('original clipboard');
    await page.evaluate(() => {
      (window as any).view.attach(document.getElementById('terminal'));
      (window as any).view.focus();
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    });
    await output(osc('hidden'));
    expect(await clipboard()).toBe('original clipboard');
  });

  it('offers a copy button on denial without blocking output, and retries inside the click', async () => {
    const text = 'manual 🦀';
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      let count = 0;
      navigator.clipboard.writeText = value => ++count === 1
        ? Promise.reject(new DOMException('Denied', 'NotAllowedError')) : write(value);
    });
    await output(osc(text) + '\r\noutput continues');
    await page.locator('.toast-action').waitFor();
    expect(await page.locator('.toast-message').textContent()).toContain(`${[...text].length}`);
    expect(await clipboard()).toBe('original clipboard');
    expect(await page.evaluate(() => (window as any).view.term.buffer.active.getLine(1).translateToString(true)))
      .toContain('output continues');
    await page.locator('.toast-action').click();
    await expect.poll(clipboard).toBe(text);
    expect(await page.locator('.xterm-helper-textarea').evaluate(el => el === document.activeElement)).toBe(true);
  });

  it('uses a user-gesture legacy copy when the async clipboard API is unavailable', async () => {
    await page.evaluate(() => {
      (window as any).nativeRead = navigator.clipboard.readText.bind(navigator.clipboard);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    });
    await output(osc('legacy clipboard'));
    await page.locator('.toast-action').click();
    await expect.poll(() => page.evaluate(() => (window as any).nativeRead())).toBe('legacy clipboard');
  });

  it('does not report success when both clipboard paths fail', async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
      document.execCommand = () => false;
      window.prompt = (_label, text) => { (window as any).manualText = text; return null; };
    });
    await output(osc('copy manually'));
    await page.locator('.toast-action').click();
    await expect.poll(() => page.evaluate(() => (window as any).manualText)).toBe('copy manually');
    expect(await page.locator('.toast-item-success').count()).toBe(0);
    expect(await clipboard()).toBe('original clipboard');
  });

  it('does not block terminal output while clipboard permission is pending', async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => new Promise(() => {});
    });
    await output(osc('pending') + '\r\nresponsive terminal');
    expect(await page.evaluate(() => (window as any).view.term.buffer.active.getLine(1).translateToString(true)))
      .toContain('responsive terminal');
  });

  it('drops pending permission results after disposal', async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => new Promise((_resolve, reject) => { (window as any).deny = reject; });
    });
    await output(osc('pending'));
    await page.evaluate(() => { (window as any).view.dispose(); (window as any).deny(new Error('denied')); });
    expect(await page.locator('.toast-action').count()).toBe(0);
  });

  it('invalidates old copy buttons after reconnecting', async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
      document.execCommand = () => { (window as any).legacyAttempts = 1; return true; };
    });
    await output(osc('old connection'));
    await page.locator('.toast-action').waitFor();
    await page.evaluate(async () => {
      (window as any).view.bind((window as any).info);
      (window as any).socket.control({ t: 'role', owner: true });
      await (window as any).flush();
    });
    await page.locator('.toast-action').click();
    expect(await page.evaluate(() => (window as any).legacyAttempts)).toBeUndefined();
    expect(await clipboard()).toBe('original clipboard');
  });

  it('ignores old connection bytes still waiting in the parser queue', async () => {
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      (window as any).view.bind((window as any).info);
      (window as any).socket.control({ t: 'role', owner: true });
      await (window as any).flush();
    }, osc('old output'));
    expect(await clipboard()).toBe('original clipboard');
    await output(osc('new output'));
    await expect.poll(clipboard).toBe('new output');
  });

  it('converges to the newest text when an older write finishes last', async () => {
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = text => {
        if (text === 'first') {
          return new Promise((resolve, reject) => {
            (window as any).finishFirst = () => write(text).then(resolve, reject);
          });
        }
        return write(text);
      };
    });
    await output(osc('first'));
    await page.waitForFunction(() => typeof (window as any).finishFirst === 'function');
    await output(osc('second'));
    await expect.poll(clipboard).toBe('second');
    await page.evaluate(() => (window as any).finishFirst());
    await expect.poll(clipboard).toBe('second');
  });

  it('keeps every same-connection manual copy button usable', async () => {
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    });
    await output(osc('first'));
    await page.locator('.toast-action').waitFor();
    await output(osc('second'));
    await expect.poll(() => page.locator('.toast-action').count()).toBe(2);
    await page.locator('.toast-action').first().click();
    await expect.poll(clipboard).toBe('first');
    // Positive control: the newer button still copies its own text too.
    await page.locator('.toast-action').last().click();
    await expect.poll(clipboard).toBe('second');
  });

  it('offers manual copy when clipboard permission stays pending', async () => {
    await page.evaluate(() => {
      (window as any).nativeWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = () => new Promise(() => {});
    });
    await output(osc('pending fallback'));
    await page.locator('.toast-action').waitFor({ timeout: 8_000 });
    expect(await clipboard()).toBe('original clipboard');
    await page.evaluate(() => { navigator.clipboard.writeText = (window as any).nativeWrite; });
    await page.locator('.toast-action').click();
    await expect.poll(clipboard).toBe('pending fallback');
  });
});
