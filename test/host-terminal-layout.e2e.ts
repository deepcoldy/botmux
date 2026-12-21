import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHostTerminalManager } from '../src/dashboard/host-terminal.js';

const fixturePage = '<div class="app-shell"><header class="topbar">Botmux Dashboard</header>'
  + '<div class="chrome-body"><aside class="sidebar">Terminal</aside>'
  + '<div class="workspace"><main id="root"></main></div></div></div>';

// 非文本断言：在真实 Dashboard 布局中挂载 TerminalPage 和 xterm，检查可见边界。
describe('management terminal layout', () => {
  let browser: Browser;
  let page: Page;
  let script: string;

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx',
        contents: `
          import { renderTerminalPage } from './src/dashboard/web/terminal-page.tsx';
          import { workspace, HostTerminalView } from './src/dashboard/web/host-terminal-client.ts';
          import { ui } from './src/dashboard/web/ui.ts';
          class Socket {
            static OPEN = 1;
            readyState = 1;
            sent = [];
            constructor() { window.socket = this; queueMicrotask(() => this.onopen?.()); }
            send(data) { this.sent.push(data); }
            close() { this.readyState = 3; }
            control(data) { this.onmessage({data: JSON.stringify(data)}); }
            output(data) { this.onmessage({data: new TextEncoder().encode(data).buffer}); }
          }
          if (!window.liveHostTerminal) {
            window.WebSocket = Socket;
            window.fetch = async () => Response.json({terminals: []});
          }
          ui.hostTerminal = true;
          renderTerminalPage(document.getElementById('root'));
          window.workspace = workspace;
          window.createFixedView = async (renderer, opts = {}) => {
            const view = new HostTerminalView({kind:'tmux',session:'bmx-test'}, () => workspace.notifyViewChange(view), () => {});
            view.attach(document.querySelector('.terminal-host'));
            workspace.views.push(view);
            workspace.activate(view.uid);
            view.setRenderer(renderer);
            const info = {id:'native',target:view.target,label:'native',createdAt:0,cols:opts.cols ?? 80,rows:opts.rows ?? 50,clients:1,fixedSize:true};
            view.bind(info);
            await Promise.resolve();
            window.socket.control({t:'hello',terminal:info});
            window.socket.control({t:'role',owner:true});
            window.view = view;
            window.flush = () => new Promise(resolve => view.term.write('',resolve));
            await window.flush();
          };
        `,
      },
      bundle: true, write: false, format: 'iife', platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    script = result.outputFiles[0].text;
    const systemChromium = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
    browser = await chromium.launch({
      executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || systemChromium,
      args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
  });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    page = await browser.newPage();
    await page.route('http://localhost/**', route => route.fulfill({
      contentType: 'text/html',
      body: fixturePage,
    }));
    await page.goto('http://localhost/');
    await mountTerminalPage();
  });

  async function mountTerminalPage(): Promise<void> {
    await page.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
    await page.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
    await page.addScriptTag({ content: script });
    await page.waitForFunction(() => (window as any).workspace.inventoryState === 'ready');
  }
  afterEach(async () => {
    await page?.evaluate(() => (window as any).view?.dispose()).catch(() => {});
    await page?.close();
  });

  it.each([{ width: 1440, height: 900 }, { width: 390, height: 700 }])(
    'uses the full available content area at $width × $height', async size => {
      await page.setViewportSize(size);
      const bounds = await page.evaluate(() => {
        const rect = (selector: string) => {
          const r = document.querySelector(selector)!.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
          terminal: rect('.terminal-page'), topbar: rect('.topbar'),
          body: rect('.chrome-body'), sidebar: rect('.sidebar'),
          host: rect('.terminal-host'), stage: rect('.terminal-stage'),
        };
      });
      expect(bounds.terminal.top).toBeCloseTo(size.width > 980 ? bounds.topbar.bottom : bounds.sidebar.bottom, 0);
      expect(bounds.terminal.bottom).toBeCloseTo(bounds.body.bottom, 0);
      expect(bounds.terminal.right).toBeCloseTo(size.width, 0);
      expect(bounds.terminal.left).toBeCloseTo(size.width > 980 ? bounds.sidebar.right : 0, 0);
      expect(bounds.host).toEqual(bounds.stage);
      if (process.env.BOTMUX_TERMINAL_EVIDENCE) {
        mkdirSync(process.env.BOTMUX_TERMINAL_EVIDENCE, { recursive: true });
        await page.screenshot({ path: `${process.env.BOTMUX_TERMINAL_EVIDENCE}/layout-${size.width}.png` });
      }
    },
  );

  it.skipIf(spawnSync('tmux', ['-V']).status !== 0)('fits a real managed tmux through browser and font changes', async () => {
    const socket = `botmux-terminal-viewport-test-${process.pid}`;
    const target = { kind: 'tmux', session: 'bmx-viewport' } as const;
    const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args]).toString().trim();
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', target.session, '-x', '160', '-y', '50', '/bin/sh');
    const manager = createHostTerminalManager({
      getActiveToken: () => 'terminal-test',
      isLegacyManagementRequest: () => true,
      tmuxArgs: ['-L', socket],
      managedTmuxArgs: ['-L', socket],
      loginShell: '/bin/sh',
    });
    const server = createServer((req, res) => {
      if (manager.handleHttp(req, res, new URL(req.url ?? '/', 'http://localhost'))) return;
      res.setHeader('content-type', 'text/html');
      res.end(fixturePage);
    });
    server.on('upgrade', (req, stream, head) => {
      if (!manager.handleUpgrade(req, stream, head)) stream.destroy();
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      tmux('set-option', '-t', target.session, 'status-right', 'TMUX #{window_width}x#{window_height} | READY');
      tmux('resize-window', '-t', target.session, '-x', '160', '-y', '50');
      await page.setViewportSize({ width: 820, height: 540 });
      await page.addInitScript(() => { (window as any).liveHostTerminal = true; });
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await mountTerminalPage();
      await page.evaluate(value => (window as any).workspace.open(value), target);

      const verifyFit = async () => {
        await expect.poll(async () => {
          const browserGrid = await page.evaluate(() => {
            const view = (window as any).workspace.activeView;
            const { cols, rows } = view.term;
            return { native: { cols, rows }, proposed: view.proposedSize() };
          });
          const [cols, paneRows] = tmux('display-message', '-p', '-t', target.session, '#{pane_width} #{pane_height}').split(' ').map(Number);
          return {
            browserMatches: browserGrid.native.cols === browserGrid.proposed?.cols
              && browserGrid.native.rows === browserGrid.proposed?.rows,
            paneMatches: cols === browserGrid.native.cols && paneRows + 1 === browserGrid.native.rows,
          };
        }).toEqual({ browserMatches: true, paneMatches: true });
        const { cols, rows } = await page.evaluate(() => {
          const { term } = (window as any).workspace.activeView;
          return { cols: term.cols, rows: term.rows };
        });
        // The status bar is positioned by tmux at the very bottom of the new PTY, not by the HTML layout.
        await expect.poll(() => page.evaluate(row => (window as any).workspace.activeView.term.buffer.active
          .getLine(row - 1)?.translateToString(true), rows)).toContain(`TMUX ${cols}x${rows - 1} | READY`);
        return { cols, rows };
      };
      const initial = await verifyFit();
      expect(initial.cols).toBeLessThan(160);
      const evidence = process.env.BOTMUX_TERMINAL_EVIDENCE;
      if (evidence) {
        mkdirSync(evidence, { recursive: true });
        await page.locator('.terminal-page').screenshot({ path: `${evidence}/managed-tmux-compact.png` });
      }
      await page.setViewportSize({ width: 1540, height: 920 });
      const expanded = await verifyFit();
      expect(expanded.cols).toBeGreaterThan(initial.cols);
      expect(expanded.rows).toBeGreaterThan(initial.rows);
      if (evidence) await page.locator('.terminal-page').screenshot({ path: `${evidence}/managed-tmux-expanded.png` });

      await page.evaluate(() => (window as any).workspace.adjustFontSize(4));
      const zoomed = await verifyFit();
      expect(zoomed.cols).toBeLessThan(expanded.cols);
      expect(zoomed.rows).toBeLessThan(expanded.rows);

      // 外部 resize 即使制造滚动条，也只跟随一次，不能触发浏览器把尺寸抢回来。
      tmux('resize-window', '-t', target.session, '-x', '250', '-y', '70');
      await expect.poll(() => page.evaluate(() => (window as any).workspace.activeView.term.cols), { timeout: 6_000 }).toBe(250);
      await page.locator('.terminal-follow-badge').waitFor({ state: 'visible' });
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
      expect(tmux('display-message', '-p', '-t', target.session, '#{window_width}x#{window_height}')).toBe('250x70');

      // 触屏滚动不能在 touchstart 时抢先缩小真实窗口，否则外层溢出会在手势分类前消失。
      const desktopPage = page;
      const touchContext = await browser.newContext({ viewport: { width: 390, height: 700 }, hasTouch: true });
      try {
        page = await touchContext.newPage();
        await page.addInitScript(() => { (window as any).liveHostTerminal = true; });
        await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        await mountTerminalPage();
        await page.evaluate(value => (window as any).workspace.open(value), target);
        await verifyFit();
        tmux('resize-window', '-t', target.session, '-x', '200', '-y', '60');
        await expect.poll(() => page.evaluate(() => (window as any).workspace.activeView.term.rows)).toBe(61);
        await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 400)));
        const before = await page.evaluate(() => {
          const view = (window as any).workspace.activeView;
          return { scrollTop: view.element.scrollTop, overflow: view.element.scrollHeight - view.element.clientHeight };
        });
        expect(before.overflow).toBeGreaterThan(0);
        expect(before.scrollTop).toBeGreaterThan(0);
        const bounds = await page.locator('.host-terminal-view').boundingBox();
        const x = bounds!.x + bounds!.width / 2;
        const y = bounds!.y + bounds!.height / 2;
        const cdp = await touchContext.newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 180)));
        const paneAfterTouchStart = tmux('display-message', '-p', '-t', target.session, '#{pane_width}x#{pane_height}').trim();
        for (let i = 1; i <= 5; i++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + i * 20 }] });
          await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 20)));
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const after = await page.evaluate(() => (window as any).workspace.activeView.element.scrollTop);
        expect(paneAfterTouchStart).toBe('200x60');
        expect(after).toBeLessThan(before.scrollTop);
      } finally {
        await touchContext.close();
        page = desktopPage;
      }
    } finally {
      manager.shutdown();
      await new Promise<void>(resolve => server.close(() => resolve()));
      tmux('kill-server');
    }
  });

  it.each(['dom', 'webgl'])('keeps the selected native model visible in a short %s viewport', async renderer => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(mode => (window as any).createFixedView(mode), renderer);
    const output = '\x1b[2J\x1b[H\x1b[39;1HSelect Model\x1b[41;1HType to search models'
      + '\x1b[43;1H  DeepSeek-V4.1-Flash-1214\x1b[44;1H  GPT-6.2-Astra'
      + '\x1b[47;1H\x1b[7;1m❯ GLM-5.4 (current)                                         \x1b[0m'
      + '\x1b[49;1HEnter confirm | Esc go back\x1b[41;1H';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    const state = await page.evaluate(() => {
      const view = (window as any).view;
      const screen = view.element.querySelector('.xterm-screen').getBoundingClientRect();
      const viewport = view.element.getBoundingClientRect();
      return {
        rows: view.term.rows, renderer: view.renderer,
        scroll: view.element.scrollTop,
        bottom: view.element.scrollHeight - view.element.clientHeight,
        selected: view.term.buffer.active.getLine(46).translateToString(true),
        inverse: view.term.buffer.active.getLine(46).getCell(2).isInverse(),
        selectedBottom: screen.top + screen.height * 47 / view.term.rows,
        viewportTop: viewport.top, viewportBottom: viewport.bottom,
      };
    });
    expect(state.rows).toBe(50);
    expect(state.renderer).toBe(renderer);
    expect(state.selected).toContain('GLM-5.4 (current)');
    expect(state.inverse).toBeTruthy();
    expect(state.bottom).toBeGreaterThan(100);
    expect(state.scroll).toBeCloseTo(state.bottom, 0);
    expect(state.selectedBottom).toBeGreaterThan(state.viewportTop);
    expect(state.selectedBottom).toBeLessThanOrEqual(state.viewportBottom);
    await expect.poll(() => page.locator('.terminal-empty').count()).toBe(0);

    // Reading older output stays under the reader's control; keyboard input returns to the live menu.
    await page.evaluate(() => new Promise<void>(resolve => {
      const element = (window as any).view.element;
      element.addEventListener('scroll', () => resolve(), { once: true });
      element.scrollTop = 0;
    }));
    await page.evaluate(async () => {
      (window as any).socket.output('\x1b[1;1HUpdated');
      await (window as any).flush();
    });
    expect(await page.evaluate(() => (window as any).view.element.scrollTop)).toBe(0);
    await page.evaluate(() => (window as any).view.term.input('\x1b[B', true));
    await expect.poll(() => page.evaluate(() => (window as any).view.element.scrollTop)).toBeGreaterThan(100);
    await page.evaluate(() => (window as any).view.setFontSize(17));
    await page.setViewportSize({ width: 1100, height: 500 });
    await expect.poll(() => page.evaluate(() => {
      const view = (window as any).view;
      return view.element.scrollHeight - view.element.clientHeight - view.element.scrollTop;
    })).toBeLessThanOrEqual(2);
    if (process.env.BOTMUX_TERMINAL_EVIDENCE) {
      mkdirSync(process.env.BOTMUX_TERMINAL_EVIDENCE, { recursive: true });
      await page.screenshot({ path: `${process.env.BOTMUX_TERMINAL_EVIDENCE}/model-selection-${renderer}.png` });
    }
  });

  it('routes a real wheel gesture to the outer grid even in mouse mode', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    // 模型菜单一类全屏 TUI 会打开 ?1002/?1006 鼠标上报：旧实现把 wheel 编码成鼠标帧
    // 发给 PTY 并阻止默认滚动，外层固定网格滚不动。
    const output = '\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H'
      + 'LINE-00\r\n'.repeat(49) + 'LINE-49';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    const before = await page.evaluate(() => {
      const el = (window as any).view.element;
      const r = el.getBoundingClientRect();
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    expect(before.max).toBeGreaterThan(100);
    const binaryBefore = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    await page.mouse.move(before.x, before.y);
    await page.mouse.wheel(0, -300);
    await expect.poll(() => page.evaluate(() => (window as any).view.element.scrollTop)).toBeLessThan(before.top - 100);
    // wheel 被外层消费：不得转成鼠标上报字节发给 PTY。
    const binaryAfter = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    expect(binaryAfter).toBe(binaryBefore);
  });

  it('hands wheel back to the TUI once the outer grid is at the boundary', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    const output = '\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    // 自动跟随到底部。
    await expect.poll(() => page.evaluate(() => {
      const el = (window as any).view.element;
      return el.scrollHeight - el.clientHeight - el.scrollTop;
    })).toBeLessThanOrEqual(2);
    const atBottom = await page.evaluate(() => (window as any).view.element.scrollTop);
    const binaryBefore = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    const box = await page.evaluate(() => { const r = (window as any).view.element.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    // 已在底部继续向下滚：外层无法再动，事件必须交还 xterm/TUI（鼠标模式 → PTY 收到滚轮）。
    await page.mouse.move(box.x, box.y);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(200);
    const binaryAfter = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    const scrollAfter = await page.evaluate(() => (window as any).view.element.scrollTop);
    expect(scrollAfter).toBe(atBottom);
    expect(binaryAfter).toBeGreaterThan(binaryBefore);
  });

  it('does not snap back when a top wheel is synthesized to arrow keys in alternate buffer', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    // 进入备用屏但不开鼠标上报：xterm 会把边界 wheel 合成为 ESC[A。
    const output = '\x1b[?1049h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    await page.evaluate(() => {
      const el = (window as any).view.element;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).view.element.scrollTop)).toBe(0);
    const binaryBefore = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    const box = await page.evaluate(() => { const r = (window as any).view.element.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.move(box.x, box.y);
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({
      top: (window as any).view.element.scrollTop,
      binary: (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length,
    }));
    // 手势合成的方向键不得触发回底；但事件确实交还给了 TUI（有字节）。
    expect(state.binary).toBeGreaterThan(binaryBefore);
    expect(state.top).toBeLessThan(5);
  });

  it('does not swallow Ctrl+wheel (browser zoom / trackpad pinch)', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    const output = '\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
    }, output);
    const prevented = await page.evaluate(() => {
      const el = (window as any).view.element as HTMLElement;
      const ev = new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(prevented).toBe(false);
  });

  it('falls back to touchScroll when a fixed grid does not overflow', async () => {
    // 触摸手势需要 hasTouch 上下文（IS_TOUCH 才会装 touchmove 监听）。
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 1200, height: 1600 } });
    const tpage = await context.newPage();
    try {
      await tpage.route('http://localhost/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<div class="app-shell"><header class="topbar">Botmux Dashboard</header>'
          + '<div class="chrome-body"><aside class="sidebar">Terminal</aside>'
          + '<div class="workspace"><main id="root"></main></div></div></div>',
      }));
      await tpage.goto('http://localhost/');
      await tpage.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await tpage.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
      await tpage.addScriptTag({ content: script });
      await tpage.waitForFunction(() => (window as any).workspace.inventoryState === 'ready');
      await tpage.evaluate(() => (window as any).createFixedView('dom'));
      await tpage.evaluate(async () => {
        (window as any).socket.output('\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(40));
        await (window as any).flush();
      });
      const fits = await tpage.evaluate(() => {
        const el = (window as any).view.element;
        return el.scrollHeight <= el.clientHeight + 2;
      });
      expect(fits).toBe(true);
      const binaryBefore = await tpage.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
      await tpage.evaluate(() => {
        const el = (window as any).view.element as HTMLElement;
        const touch = (y: number) => new Touch({ identifier: 1, target: el, clientX: 600, clientY: y });
        const ev = (type: string, y: number) => new TouchEvent(type, {
          touches: type === 'touchend' ? [] : [touch(y)],
          targetTouches: type === 'touchend' ? [] : [touch(y)],
          changedTouches: [touch(y)], bubbles: true, cancelable: true,
        });
        el.dispatchEvent(ev('touchstart', 900));
        for (let y = 900; y >= 500; y -= 40) el.dispatchEvent(ev('touchmove', y));
        el.dispatchEvent(ev('touchend', 500));
      });
      await tpage.waitForTimeout(200);
      const binaryAfter = await tpage.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
      // 无溢出时外层不消费手势，必须回退 touchScroll → 鼠标模式下向 PTY 发滚轮字节。
      expect(binaryAfter).toBeGreaterThan(binaryBefore);
    } finally {
      await context.close();
    }
  });

  it('keeps the outer position when a top-boundary wheel is handed to the TUI', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    const output = '\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    // 手动回到顶部并同步跟随意图为「在读历史」。
    await page.evaluate(() => {
      const el = (window as any).view.element;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).view.element.scrollTop)).toBe(0);
    const binaryBefore = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    const box = await page.evaluate(() => { const r = (window as any).view.element.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.move(box.x, box.y);
    await page.mouse.wheel(0, -300); // 顶部继续向上：外层无法移动，交还 TUI
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({
      top: (window as any).view.element.scrollTop,
      binary: (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length,
    }));
    // 事件确实到了 TUI（产生鼠标字节），但鼠标滚轮字节不得把外层强制拉回底部。
    expect(state.binary).toBeGreaterThan(binaryBefore);
    expect(state.top).toBeLessThan(5);
  });

  it('blocks Ctrl+wheel from reaching xterm on the real inner target without preventDefault', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    const output = '\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
    }, output);
    const result = await page.evaluate(() => {
      const view = (window as any).view;
      // 用真实内部目标（xterm 挂 wheel 的节点）派发，事件会沿真实捕获/冒泡路径经过外层。
      const target = view.element.querySelector('.xterm-screen') ?? view.element.querySelector('.xterm') ?? view.element;
      const ev = new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented, targetClass: target.className };
    });
    expect(result.prevented).toBe(false);
    // 修饰滚轮不得进入 xterm → 不产生鼠标上报字节。
    await page.waitForTimeout(150);
    const binary = await page.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
    expect(binary).toBe(0);
  });

  it('pans horizontally on a diagonal touch with vertical drift', async () => {
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 1200, height: 1600 } });
    const tpage = await context.newPage();
    try {
      await tpage.route('http://localhost/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<div class="app-shell"><header class="topbar">Botmux Dashboard</header>'
          + '<div class="chrome-body"><aside class="sidebar">Terminal</aside>'
          + '<div class="workspace"><main id="root"></main></div></div></div>',
      }));
      await tpage.goto('http://localhost/');
      await tpage.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await tpage.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
      await tpage.addScriptTag({ content: script });
      await tpage.waitForFunction(() => (window as any).workspace.inventoryState === 'ready');
      await tpage.evaluate(() => (window as any).createFixedView('dom', { cols: 200, rows: 5 }));
      await tpage.evaluate(async () => {
        (window as any).socket.output('\x1b[2J\x1b[H' + 'W'.repeat(199) + '\r\n'.repeat(4));
        await (window as any).flush();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      const geo = await tpage.evaluate(() => {
        const el = (window as any).view.element;
        return { overflowX: el.scrollWidth - el.clientWidth, overflowY: el.scrollHeight - el.clientHeight };
      });
      expect(geo.overflowX).toBeGreaterThan(100);
      // 自然对角手势：横向 -100、纵向 +6 漂移。
      await tpage.evaluate(() => {
        const el = (window as any).view.element as HTMLElement;
        const touch = (x: number, y: number) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
        const ev = (type: string, x: number, y: number) => new TouchEvent(type, {
          touches: type === 'touchend' ? [] : [touch(x, y)],
          targetTouches: type === 'touchend' ? [] : [touch(x, y)],
          changedTouches: [touch(x, y)], bubbles: true, cancelable: true,
        });
        el.dispatchEvent(ev('touchstart', 600, 800));
        el.dispatchEvent(ev('touchmove', 500, 806));
        el.dispatchEvent(ev('touchend', 500, 806));
      });
      await tpage.waitForTimeout(200);
      const left = await tpage.evaluate(() => (window as any).view.element.scrollLeft);
      expect(left).toBeGreaterThan(50);
    } finally {
      await context.close();
    }
  });

  it('accumulates sub-pixel vertical touch moves into TUI scroll', async () => {
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 1200, height: 1600 } });
    const tpage = await context.newPage();
    try {
      await tpage.route('http://localhost/**', route => route.fulfill({
        contentType: 'text/html',
        body: '<div class="app-shell"><header class="topbar">Botmux Dashboard</header>'
          + '<div class="chrome-body"><aside class="sidebar">Terminal</aside>'
          + '<div class="workspace"><main id="root"></main></div></div></div>',
      }));
      await tpage.goto('http://localhost/');
      await tpage.addStyleTag({ content: readFileSync('src/dashboard/web/style.css', 'utf8') });
      await tpage.addStyleTag({ content: readFileSync('node_modules/@xterm/xterm/css/xterm.css', 'utf8') });
      await tpage.addScriptTag({ content: script });
      await tpage.waitForFunction(() => (window as any).workspace.inventoryState === 'ready');
      await tpage.evaluate(() => (window as any).createFixedView('dom'));
      await tpage.evaluate(async () => {
        // 无鼠标上报的备用屏：回退路径会用方向键；关键是小数位移要能累计成一次滚动。
        (window as any).socket.output('\x1b[?1049h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(40));
        await (window as any).flush();
      });
      const binaryBefore = await tpage.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
      await tpage.evaluate(() => {
        const el = (window as any).view.element as HTMLElement;
        const touch = (y: number) => new Touch({ identifier: 1, target: el, clientX: 600, clientY: y });
        const ev = (type: string, y: number) => new TouchEvent(type, {
          touches: type === 'touchend' ? [] : [touch(y)],
          targetTouches: type === 'touchend' ? [] : [touch(y)],
          changedTouches: [touch(y)], bubbles: true, cancelable: true,
        });
        el.dispatchEvent(ev('touchstart', 900));
        // 200 次、每次 0.5px：合计 100px，旧实现因阈值前推进基准而全部丢弃。
        for (let i = 1; i <= 200; i++) el.dispatchEvent(ev('touchmove', 900 - i * 0.5));
        el.dispatchEvent(ev('touchend', 800));
      });
      await tpage.waitForTimeout(250);
      const binaryAfter = await tpage.evaluate(() => (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length);
      expect(binaryAfter).toBeGreaterThan(binaryBefore);
    } finally {
      await context.close();
    }
  });

  it('keeps reading position after a real mouse click in mouse-tracking mode', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    const output = '\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    await page.evaluate(() => {
      const el = (window as any).view.element;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect.poll(() => page.evaluate(() => (window as any).view.element.scrollTop)).toBe(0);
    const box = await page.evaluate(() => { const r = (window as any).view.element.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(250);
    const state = await page.evaluate(() => ({
      top: (window as any).view.element.scrollTop,
      binary: (window as any).socket.sent.filter((d: unknown) => typeof d !== 'string').length,
    }));
    // 点击确实编码成鼠标字节发给 TUI，但不得把外层拉回底部。
    expect(state.binary).toBeGreaterThan(0);
    expect(state.top).toBeLessThan(5);
  });

  it('keeps reading position after any-event mouse move', async () => {
    await page.setViewportSize({ width: 1200, height: 420 });
    await page.evaluate(() => (window as any).createFixedView('dom'));
    // ?1003 any-event tracking：移动也会上报 SGR 鼠标字节。
    const output = '\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H' + 'LINE\r\n'.repeat(49) + 'LAST';
    await page.evaluate(async data => {
      (window as any).socket.output(data);
      await (window as any).flush();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, output);
    await page.evaluate(() => {
      const el = (window as any).view.element;
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    const box = await page.evaluate(() => { const r = (window as any).view.element.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.move(box.x - 120, box.y);
    await page.mouse.move(box.x, box.y);
    await page.waitForTimeout(250);
    const top = await page.evaluate(() => (window as any).view.element.scrollTop);
    expect(top).toBeLessThan(5);
  });
});
