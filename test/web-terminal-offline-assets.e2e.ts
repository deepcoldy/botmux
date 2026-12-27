/**
 * 真实 worker 进程 + 真实 Chromium：浏览器访问不了任何外部地址时，Web 终端仍能加载 xterm
 * 组件并渲染 CLI 输出。
 *
 * 复现的是线上现象：浏览器那一侧连不上公共 CDN，`xterm.js` 加载失败，`new Terminal` 抛
 * ReferenceError，终端整页空白。这里把非回环地址的请求全部拦掉，并分别用只读链接
 * （`?viewToken=`）和操作链接（`?token=`）打开——组件请求带不上页面地址里的 capability，
 * worker 必须在鉴权之前认领它们。
 *
 * 需要本机装有 Playwright 的 Chromium（`bun x playwright install chromium`）；CI 不跑 e2e 项目，
 * 手动执行：`bun x vitest run --project e2e test/web-terminal-offline-assets.e2e.ts`。
 */
import { type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

type Ready = Extract<WorkerToDaemon, { type: 'ready' }>;

function waitForReady(child: ChildProcess, logs: string[]): Promise<Ready> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`worker ready timeout\n${logs.join('')}`)), 15_000);
    child.on('message', (raw) => {
      const message = raw as WorkerToDaemon;
      if (message.type === 'ready') {
        clearTimeout(timer);
        resolvePromise(message);
      } else if (message.type === 'error') {
        clearTimeout(timer);
        rejectPromise(new Error(`worker error: ${message.message}\n${logs.join('')}`));
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      rejectPromise(new Error(`worker exited before ready (${code ?? signal})\n${logs.join('')}`));
    });
  });
}

describe('Web 终端不依赖外部 CDN', () => {
  let root = '';
  let child: ChildProcess | undefined;
  let browser: Browser | undefined;
  let ready: Ready;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-offline-assets-'));
    const dataDir = join(root, 'session');
    const configDir = join(root, '.botmux');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.dashboard-secret'), 'offline-assets-secret', { mode: 0o600 });

    const fakeCli = join(root, 'fake-claude');
    writeFileSync(fakeCli, `#!/usr/bin/env node
process.stdout.write('offline marker line\\r\\nPROMPT> ');
process.stdin.setRawMode?.(true);
process.stdin.resume();
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const logs: string[] = [];
    const sessionId = `offline-assets-${Date.now()}`;
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH: join(root, 'control.ndjson'),
        LARK_APP_ID: 'app_offline_assets',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.stdout?.on('data', (chunk) => logs.push(chunk.toString()));
    child.stderr?.on('data', (chunk) => logs.push(chunk.toString()));

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_offline_assets',
      rootMessageId: 'om_offline_assets',
      workingDir: dataDir,
      cliId: 'claude-code',
      cliPathOverride: fakeCli,
      backendType: 'pty',
      prompt: '',
      larkAppId: 'app_offline_assets',
      larkAppSecret: 'secret',
    };
    child.send(init);
    ready = await waitForReady(child, logs);
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.each(['burst', 'during reset', 'alternate', 'replay', 'new scroll', 'native scroll', 'native scroll to top'] as const)('preserves numbered history across %s', async scenario => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });

    const result = await page.evaluate(async scenario => {
      const { term, ws_ } = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      const send = (data: string) => ws_.onmessage!(new MessageEvent('message', { data }));
      const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + i).join('\r\n');
      const replace = (prefix: string, count: number) => send('\x1b]1989;history;0\x07' + lines(prefix, count));
      const flush = async () => {
        await new Promise<void>(resolve => term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wheel = () => document.getElementById('terminal')!.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      // Pin the row count so the browser's initial resize cannot change the assertions.
      send('\x1b]1989;follower;80;10\x07');
      const replay = scenario === 'replay';
      replace('A', replay ? 2000 : 100);
      await flush();
      wheel();
      term.scrollToLine(replay ? 1850 : 25);
      await flush();
      if (scenario === 'burst') {
        replace('B', 100);
        replace('C', 100);
      } else if (scenario === 'during reset') {
        // Inject a gesture inside the parser after reset, before the first real row.
        let empty = false;
        term.parser.registerOscHandler(1988, () => {
          empty = term.buffer.active.baseY === 0;
          wheel();
          term.scrollLines(-3);
          return true;
        });
        send('\x1b]1989;history;0\x07\x1b]1988;probe\x07' + lines('B', 110));
        await flush();
        if (!empty) throw new Error('gesture missed the empty buffer');
      } else if (scenario === 'native scroll' || scenario === 'native scroll to top') {
        const viewport = document.querySelector<HTMLElement>('.xterm-viewport')!;
        const target = scenario === 'native scroll' ? 22 : 0;
        const rowHeight = viewport.scrollTop / 25;
        replace('B', 100);
        // In the same write drain, before xterm's scheduled geometry refresh.
        const row = await new Promise<number>(resolve => term.write('', () => {
          wheel();
          viewport.scrollTop = target * rowHeight;
          viewport.dispatchEvent(new Event('scroll'));
          resolve(term.buffer.active.viewportY);
        }));
        if (row !== target) throw new Error('native scroll landed on ' + row + ', expected ' + target);
        replace('C', 110);
        send('\r\nlive');
      } else if (scenario === 'new scroll') {
        replace('B', 110);
        wheel();
        term.scrollLines(-3);
      } else if (scenario === 'alternate') {
        send('\x1b[?1049h');
        await flush();
        send('\x1b]1989;history;0\x07\x1b[?1049h\x1b[H\x1b[2Jredraw');
        await flush();
        wheel();
        await flush();
        send('\x1b[?1049l');
      } else {
        for (let i = 0; i < 26; i++) {
          replace('A', 2000);
          if (i % 2) await flush();
        }
        send('\r\nlive');
      }
      await flush();
      const b = term.buffer.active;
      return [b.baseY, b.viewportY, b.getLine(b.viewportY)?.translateToString(true), b.getLine(b.length - 1)?.translateToString(true)];
    }, scenario);
    await page.close();
    expect(result).toEqual({
      burst: [90, 25, 'C25', 'C99'],
      'during reset': [100, 25, 'B25', 'B109'],
      'native scroll': [101, 22, 'C22', 'live'],
      'native scroll to top': [101, 0, 'C0', 'live'],
      'new scroll': [100, 22, 'B22', 'B109'],
      alternate: [90, 25, 'A25', 'A99'],
      replay: [1991, 1850, 'A1850', 'live'],
    }[scenario]);
  }, 30_000);

  it('keeps real xterm history readable and resumes following after a wheel round trip', async () => {
    const page = await browser!.newPage({ viewport: { width: 640, height: 360 } });
    // Control the timing of snapshot replacements while using the shipped xterm and DOM.
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const send = (data: string) => page.evaluate(data => {
      const { ws_ } = window as unknown as { ws_: WebSocket };
      ws_.onmessage!(new MessageEvent('message', { data }));
    }, data);
    const frame = (count: number) => '\x1b]1989;history;0\x07' + 'line\r\n'.repeat(count);
    const viewport = page.locator('.xterm-viewport');
    const gap = () => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await send(frame(150));
    const height = () => viewport.evaluate(el => el.scrollHeight);
    await expect.poll(height).toBeGreaterThan(1000);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await page.mouse.move(240, 150);
    await page.mouse.wheel(0, -160);
    await expect.poll(gap).toBeGreaterThan(50);
    const before = await height();
    await send(frame(200));
    await expect.poll(height).toBeGreaterThan(before);
    await expect.poll(gap).toBeGreaterThan(50);
    await page.mouse.wheel(0, 5000);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    const after = await height();
    await send(frame(250));
    await expect.poll(height).toBeGreaterThan(after);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await page.close();
  }, 30_000);

  it('keeps mobile touch history across reconnects and follows again after returning to the bottom', async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class {
        readyState = 1;
        onopen!: () => void;
        onmessage!: (e: MessageEvent) => void;
        constructor() {
          setTimeout(() => {
            this.onopen();
            this.onmessage(new MessageEvent('message', { data: '{"botmux":"terminal.write","write":true}' }));
            const seed = Array.from({ length: 160 }, (_, i) => 'line' + i).join('\r\n');
            this.onmessage(new MessageEvent('message', { data: '\x1b]1989;history;0\x07' + seed }));
          }, 0);
        }
        send() {}
        close() {}
      } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const viewport = page.locator('.xterm-viewport');
    const height = () => viewport.evaluate(el => el.scrollHeight);
    const gap = () => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const reconnect = async (drift = false) => {
      await page.evaluate(drift => {
        const { ws_, term } = window as unknown as { ws_: WebSocket; term: { scrollLines(n: number): void } };
        if (drift) term.scrollLines(-2);
        ws_.onclose!(new CloseEvent('close', { code: 1006 }));
      }, drift);
      await page.waitForFunction(() => document.getElementById('status')?.textContent === 'connected', undefined, { timeout: 5000 });
      await page.evaluate(() => new Promise<void>(resolve => {
        const { term } = window as unknown as { term: import('@xterm/xterm').Terminal };
        term.write('', () => requestAnimationFrame(() => resolve()));
      }));
      expect(await page.evaluate(() => {
        const { term } = window as unknown as { term: import('@xterm/xterm').Terminal };
        return term.buffer.active.length;
      })).toBe(160);
    };
    const cdp = await page.context().newCDPSession(page);
    const swipe = async (start: number, end: number) => {
      for (const type of ['touchStart', 'touchMove', 'touchEnd'] as const) {
        const y = type === 'touchStart' ? start : end;
        await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: 120, y }] });
      }
    };
    await expect.poll(height).toBeGreaterThan(1000);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await page.touchscreen.tap(120, 200);
    await reconnect(true);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await swipe(200, 380);
    await expect.poll(gap).toBeGreaterThan(80);
    const top = () => page.evaluate(() => {
      const { term } = window as unknown as { term: import('@xterm/xterm').Terminal };
      const b = term.buffer.active;
      return b.getLine(b.viewportY)?.translateToString(true);
    });
    const anchor = await top();
    await reconnect();
    expect(await top()).toBe(anchor);
    for (let i = 0; i < 12 && await gap() > 1; i++) await swipe(630, 80);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await reconnect(true);
    await expect.poll(gap).toBeLessThanOrEqual(1);

    // An inset can change through visual viewport panning alone. Pinch zoom
    // must not be interpreted as a keyboard covering more of the terminal.
    const viewportEvent = (type: string, height: number, offsetTop = 0, scale = 1) =>
      page.evaluate(({ type, height, offsetTop, scale }) => {
        const vv = window.visualViewport!;
        for (const [key, value] of Object.entries({ height, offsetTop, scale })) {
          Object.defineProperty(vv, key, { configurable: true, value });
        }
        vv.dispatchEvent(new Event(type));
      }, { type, height, offsetTop, scale });
    const inset = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--keyboard-inset'));
    const rows = () => page.evaluate(() => (window as unknown as { term: { rows: number } }).term.rows);
    const full = await rows();
    await viewportEvent('resize', 544);
    await expect.poll(rows).toBeLessThan(full);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await viewportEvent('scroll', 544, 50);
    await expect.poll(inset).toBe('250px');
    await viewportEvent('resize', 310, 0, 2);
    await page.waitForTimeout(200);
    expect(await inset()).toBe('250px');
    await viewportEvent('resize', 422, 0, 2);
    await expect.poll(inset).toBe('0px');
    await viewportEvent('resize', 844);
    await expect.poll(rows).toBe(full);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await page.locator('#mobile-input').fill('one\ntwo\nthree\nfour');
    await expect.poll(rows).toBeLessThan(full);
    await expect.poll(gap).toBeLessThanOrEqual(1);

    const hostGap = () => page.locator('#terminal').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const control = (mode: string) => page.evaluate(mode => {
      const { ws_ } = window as unknown as { ws_: WebSocket };
      ws_.onmessage!(new MessageEvent('message', { data: '\x1b]1989;' + mode + '\x07' }));
    }, mode);
    const pin = () => control('follower;160;120');
    await pin();
    await expect.poll(() => page.locator('#terminal').evaluate(el => el.scrollTop)).toBeGreaterThan(100);
    await swipe(200, 300);
    await expect.poll(hostGap).toBeGreaterThan(50);
    await pin();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(await hostGap()).toBeGreaterThan(50);
    await swipe(380, 120);
    await expect.poll(hostGap).toBeLessThanOrEqual(1);
    await control('scaled;180;140');
    expect(await rows()).toBe(140);
    await expect.poll(hostGap).toBeLessThanOrEqual(1);
    await control('owner');
    await expect.poll(rows).toBeLessThan(140);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await page.close();
  }, 30_000);

  it('preserves bracketed paste mode across a history replacement', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as {
        term: import('@xterm/xterm').Terminal;
        ws_: WebSocket;
        pasteData: string[];
      };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const history = Array.from({ length: 100 }, (_, i) => `N${i}`).join('\r\n');
      w.term.onData(data => w.pasteData.push(data));
      send('\x1b[?2004h');
      await flush();
      w.pasteData = [];
      w.term.paste('one\ntwo');
      await wait(100);
      const before = { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] };
      send('\x1b]1989;history;0\x07' + history);
      await flush();
      w.pasteData = [];
      w.term.paste('one\ntwo');
      await wait(100);
      return { before, after: { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] } };
    });
    expect(result.before.mode).toBe(true);
    expect(result.before.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(result.after.mode).toBe(true);
    expect(result.after.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    await page.close();
  }, 30_000);

  it('resumes following after a read-only wheel round trip and snapshot', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?viewToken=${encodeURIComponent(ready.viewToken ?? '')}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const history = (prefix: string, count: number) =>
        '\x1b]1989;history;0\x07' + Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\r\n');
      const viewport = document.querySelector<HTMLElement>('.xterm-viewport')!;
      const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      const wheel = (deltaY: number) =>
        document.getElementById('terminal')!.dispatchEvent(new WheelEvent('wheel', { deltaY, cancelable: true }));
      send('\x1b]1989;follower;80;10\x07');
      await wait(200);
      send(history('A', 100));
      await flush();
      wheel(-120);
      await wait(150);
      wheel(120);
      await wait(300);
      const returned = { y: w.term.buffer.active.viewportY, base: w.term.buffer.active.baseY, gap: gap() };
      send('\r\nLIVE-AFTER-WHEEL');
      await flush();
      await wait(100);
      const live = {
        y: w.term.buffer.active.viewportY,
        base: w.term.buffer.active.baseY,
        gap: gap(),
      };
      send(history('B', 110));
      await flush();
      await wait(200);
      return {
        returned,
        live,
        snapshot: {
          y: w.term.buffer.active.viewportY,
          base: w.term.buffer.active.baseY,
          line: w.term.buffer.active.getLine(w.term.buffer.active.viewportY)?.translateToString(true),
          gap: gap(),
        },
      };
    });
    expect(result.returned.y).toBe(90);
    expect(result.returned.gap).toBeLessThanOrEqual(1);
    expect(result.live).toEqual({ y: 91, base: 91, gap: 0 });
    expect(result.snapshot).toMatchObject({ y: 100, base: 100, line: 'B100', gap: 0 });
    await page.close();
  }, 30_000);

  it('keeps selection-driven history position when live output arrives', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const cdp = await page.context().newCDPSession(page);
    const selected = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      send('\x1b]1989;follower;80;10\x07');
      await wait(200);
      send('\x1b]1989;history;0\x07' + Array.from({ length: 100 }, (_, i) => `S${i}`).join('\r\n'));
      await flush();
      return {
        rect: (() => { const r = document.querySelector('.xterm-screen')!.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })(),
        y: w.term.buffer.active.viewportY,
        base: w.term.buffer.active.baseY,
      };
    });
    const x = selected.rect.x + selected.rect.width / 2;
    const startY = selected.rect.y + selected.rect.height - 60;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: startY, button: 'none' });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y: startY, button: 'left', buttons: 1, clickCount: 1 });
    for (let y = startY; y > selected.rect.y - 250; y -= 20) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await page.waitForTimeout(20);
    }
    await page.waitForTimeout(500);
    const dragged = await page.evaluate(() => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal };
      return { y: w.term.buffer.active.viewportY, base: w.term.buffer.active.baseY, selection: w.term.getSelection() };
    });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y: selected.rect.y - 250, button: 'left', buttons: 0, clickCount: 1 });
    await page.evaluate(() => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      w.ws_.onmessage!(new MessageEvent('message', { data: '\r\nLIVE-ONE' }));
      return new Promise<void>(resolve => w.term.write('', () => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    });
    await page.waitForTimeout(300);
    const afterLive = await page.evaluate(() => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal };
      return { y: w.term.buffer.active.viewportY, base: w.term.buffer.active.baseY };
    });
    expect(dragged.selection.length).toBeGreaterThan(0);
    expect(dragged.y).toBeLessThan(dragged.base);
    expect(afterLive.y).toBe(dragged.y);
    await page.close();
  }, 30_000);

  it('samples bracketed paste mode after a large write backlog', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket; pasteData: string[] };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const history = Array.from({ length: 100 }, (_, i) => `N${i}`).join('\r\n');
      send('B'.repeat(1024 * 1024));
      send('\x1b[?2004h');
      send('\x1b]1989;history;0\x07' + history);
      await flush();
      w.pasteData = [];
      w.term.onData(data => w.pasteData.push(data));
      w.term.paste('one\ntwo');
      await new Promise(resolve => setTimeout(resolve, 100));
      const first = { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] };
      send('\x1b[?2004l');
      await flush();
      send('\x1b]1989;history;0\x07' + history);
      await flush();
      w.pasteData = [];
      w.term.paste('one\ntwo');
      await new Promise(resolve => setTimeout(resolve, 100));
      return { first, second: { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] } };
    });
    expect(result.first.mode).toBe(true);
    expect(result.first.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(result.second.mode).toBe(false);
    expect(result.second.bytes).toEqual(['one\rtwo']);
    await page.close();
  }, 30_000);

  it('parses combined mode parameters and application RIS before snapshots', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket; pasteData: string[] };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const history = '\x1b]1989;history;0\x07' + Array.from({ length: 20 }, (_, i) => `N${i}`).join('\r\n');
      const paste = async () => {
        w.pasteData = [];
        w.term.paste('one\ntwo');
        await new Promise(resolve => setTimeout(resolve, 100));
        return { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] };
      };
      w.term.onData(data => w.pasteData.push(data));
      send('\x1b[?1000;2004h');
      await flush();
      send(history);
      await flush();
      const combinedSet = await paste();
      send('\x1b[?2004;1000l');
      await flush();
      send(history);
      await flush();
      const combinedReset = await paste();
      send('\x1b[?2004h');
      await flush();
      send('\x1bc');
      await flush();
      send(history);
      await flush();
      const applicationRis = await paste();
      send('\x1b[');
      send('\x1b]1989;follower;80;24\x07');
      send('?2004h');
      await flush();
      send(history);
      await flush();
      const splitPrefix = await paste();
      send('\x1b[!p');
      await flush();
      send(history);
      await flush();
      const decstr = await paste();
      return { combinedSet, combinedReset, applicationRis, splitPrefix, decstr };
    });
    expect(result.combinedSet.mode).toBe(true);
    expect(result.combinedSet.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(result.combinedReset.mode).toBe(false);
    expect(result.combinedReset.bytes).toEqual(['one\rtwo']);
    expect(result.applicationRis.mode).toBe(false);
    expect(result.applicationRis.bytes).toEqual(['one\rtwo']);
    expect(result.splitPrefix.mode).toBe(true);
    expect(result.splitPrefix.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(result.decstr.mode).toBe(false);
    expect(result.decstr.bytes).toEqual(['one\rtwo']);
    await page.close();
  }, 30_000);

  it('clears stale CSI tail at RIS history boundaries and consumes restore tail', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket; pasteData: string[] };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const paste = async () => {
        w.pasteData = [];
        w.term.paste('one\ntwo');
        await wait(100);
        return { mode: w.term.modes.bracketedPasteMode, bytes: [...w.pasteData] };
      };
      w.term.onData(data => w.pasteData.push(data));

      // An unfinished CSI prefix from before the snapshot must not combine
      // with literal parameter text in the replacement payload.
      send('\x1b[');
      send('\x1b]1989;history;0\x07?2004h');
      await flush();
      const staleTail = await paste();

      // The synthetic restore sequence completes a payload-ending CSI prefix.
      send('\x1b[?2004h');
      await flush();
      send('\x1b]1989;history;0\x07OLD\x1b[');
      await flush();
      const restored = await paste();
      send('?2004l');
      await flush();
      send('\x1b]1989;history;0\x07NEW');
      await flush();
      const afterLiteralText = await paste();
      return { staleTail, restored, afterLiteralText };
    });
    expect(result.staleTail.mode).toBe(false);
    expect(result.staleTail.bytes).toEqual(['one\rtwo']);
    expect(result.restored.mode).toBe(true);
    expect(result.restored.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    expect(result.afterLiteralText.mode).toBe(true);
    expect(result.afterLiteralText.bytes).toEqual(['\x1b[200~one\rtwo\x1b[201~']);
    await page.close();
  }, 30_000);

  it('history replacement resets buffer mode, presentation state and selection', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const history = (text: string) => '\x1b]1989;history;0\x07' + text;
      send('\x1b[?1049h\x1b[H\x1b[2JALT-SCREEN');
      await flush();
      send(history('NEW-NORMAL'));
      await flush();
      const normal = {
        type: w.term.buffer.active.type,
        text: w.term.buffer.active.getLine(0)?.translateToString(true),
      };
      send('\x1b[?1003h\x1b[?1006h\x1b[?1h\x1b=\x1b[8m\x1b(0q');
      await flush();
      send(history('q x normal'));
      await flush();
      const line = w.term.buffer.active.getLine(0);
      const presentation = {
        mouse: w.term.modes.mouseTrackingMode,
        appCursor: w.term.modes.applicationCursorKeysMode,
        keypad: w.term.modes.applicationKeypadMode,
        invisible: line?.getCell(0)?.isInvisible() ?? -1,
        text: line?.translateToString(true),
      };
      w.term.select(0, 0, 3);
      const selectedBefore = { has: w.term.hasSelection(), text: w.term.getSelection() };
      send(history('NEW0\r\nNEW1'));
      await flush();
      const selectionAfter = { has: w.term.hasSelection(), text: w.term.getSelection() };
      return { normal, presentation, selectedBefore, selectionAfter };
    });
    expect(result.normal).toEqual({ type: 'normal', text: 'NEW-NORMAL' });
    expect(result.presentation.mouse).toBe('none');
    expect(result.presentation.appCursor).toBe(false);
    expect(result.presentation.keypad).toBe(false);
    expect(result.presentation.invisible).toBe(0);
    expect(result.presentation.text).toBe('q x normal');
    expect(result.selectedBefore.has).toBe(true);
    expect(result.selectedBefore.text).toContain('q x');
    expect(result.selectionAfter.has).toBe(false);
    expect(result.selectionAfter.text).toBe('');
    await page.close();
  }, 30_000);

  it('does not let a stale wheel recheck resume follow while whitespace is selected', async () => {
    const page = await browser!.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, 'WebSocket', { value: class { close() {} } });
    });
    await page.goto(`http://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`, { waitUntil: 'domcontentloaded' });
    const result = await page.evaluate(async () => {
      const w = window as unknown as { term: import('@xterm/xterm').Terminal; ws_: WebSocket };
      const send = (data: string) => w.ws_.onmessage!(new MessageEvent('message', { data }));
      const flush = async () => {
        await new Promise<void>(resolve => w.term.write('', resolve));
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      };
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const history = Array.from({ length: 100 }, (_, i) => `S${i}`).join('\r\n');
      send('\x1b]1989;follower;80;10\x07');
      await wait(200);
      send('\x1b]1989;history;0\x07' + history);
      await flush();
      document.getElementById('terminal')!.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, cancelable: true }));
      // Empty cells still count as a selection even though getSelection() is blank.
      w.term.select(70, 95, 10);
      await wait(300);
      w.term.scrollToLine(85);
      const selected = { has: w.term.hasSelection(), text: w.term.getSelection(), y: w.term.buffer.active.viewportY };
      send('\r\nLIVE-ONE');
      await flush();
      await wait(200);
      return { selected, afterLive: { y: w.term.buffer.active.viewportY, base: w.term.buffer.active.baseY } };
    });
    expect(result.selected.has).toBe(true);
    expect(result.selected.text.trim()).toBe('');
    expect(result.selected.y).toBe(85);
    expect(result.afterLive.y).toBe(85);
    expect(result.afterLive.base).toBeGreaterThan(85);
    await page.close();
  }, 30_000);

  it.each([
    ['只读链接', () => `/?viewToken=${encodeURIComponent(ready.viewToken ?? '')}`],
    ['操作链接', () => `/?token=${encodeURIComponent(ready.token)}`],
  ])('%s：外网全断时 xterm 组件从 worker 加载并渲染出 CLI 输出', async (_name, query) => {
    const page = await browser!.newPage();
    const external: string[] = [];
    const vendor: string[] = [];
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1') {
        external.push(url.href);
        return route.abort();
      }
      if (url.pathname.includes('/__botmux/vendor/')) vendor.push(url.pathname);
      return route.continue();
    });
    await page.goto(`http://127.0.0.1:${ready.port}${query()}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const term = (window as unknown as { term?: { buffer: { active: { length: number; getLine(i: number): { translateToString(trim: boolean): string } | undefined } } } }).term;
      if (!term) return false;
      for (let i = 0; i < term.buffer.active.length; i++) {
        if (term.buffer.active.getLine(i)?.translateToString(true).includes('offline marker line')) return true;
      }
      return false;
    }, undefined, { timeout: 15_000 });
    const bootError = await page.evaluate(() => document.getElementById('boot-error')?.classList.contains('show'));
    await page.close();

    expect(external).toEqual([]);
    expect(vendor).toHaveLength(7);
    expect(bootError).toBe(false);
  }, 30_000);
});
