import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'http://doc-watches.test';
const REVIEW_BOT = { larkAppId: 'cli_review', botName: 'Review Bot' };
const NOTES_BOT = { larkAppId: 'cli_notes', botName: 'Notes Bot' };

/** 测试侧可控闸门：路由处理器 await 它，测试在确定的时序点 release。 */
function controlledGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

interface RaceControls {
  post: ReturnType<typeof controlledGate>;
  roster: ReturnType<typeof controlledGate>;
  watch: ReturnType<typeof controlledGate>;
  rosterParked: Promise<void>;
  resolveRosterParked: () => void;
  watchParked: Promise<void>;
  resolveWatchParked: () => void;
  staleServed: Promise<void>;
  resolveStaleServed: () => void;
  rosterConsumed: boolean;
  armedWatchCalls: number;
}

describe('document watch refresh in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  let roster: (typeof REVIEW_BOT)[];
  let rosterDown: boolean;
  let invalidRoster: boolean;
  let notesFailure: 'offline' | 'invalid' | 'invalid-entry' | null;
  let rosterReads: number;
  let race: RaceControls | null;
  const watchReads: string[] = [];

  beforeAll(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(), loader: 'tsx',
        contents: "import { renderDocWatchesPage } from './src/dashboard/web/doc-watches-page.tsx'; renderDocWatchesPage(document.getElementById('root'));",
      },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    await page?.close();
    roster = [REVIEW_BOT];
    rosterDown = false;
    invalidRoster = false;
    notesFailure = null;
    rosterReads = 0;
    race = null;
    watchReads.length = 0;
    page = await browser.newPage({ viewport: { width: 1160, height: 900 } });
    await page.route(`${ORIGIN}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/style.css') return route.fulfill({
        contentType: 'text/css', body: ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n'),
      });
      // 竞态用例：登记 POST 挂起，等测试放行，制造「登记进行中又点刷新」的两个重叠 reload。
      if (route.request().method() === 'POST' && path === '/api/doc-watches/cli_review' && race) {
        await race.post.promise;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === '/api/bots') {
        rosterReads += 1;
        // 第一次（旧代次刷新）名册读取停在闸门；第二次（登记后的新代次）直接放行。
        if (race && !race.rosterConsumed) {
          race.rosterConsumed = true;
          race.resolveRosterParked();
          await race.roster.promise;
        }
        if (rosterDown) return route.fulfill({ status: 503, json: { error: 'roster_offline' } });
        return route.fulfill({ json: { ok: true, bots: invalidRoster ? [{ botName: 'Broken roster entry' }] : roster } });
      }
      if (path.startsWith('/api/doc-watches/')) watchReads.push(path);
      if (path === '/api/doc-watches/cli_review') {
        if (race) {
          race.armedWatchCalls += 1;
          if (race.armedWatchCalls === 1) {
            // 新代次 reload：登记已落库，读到包含新监听的结果。
            return route.fulfill({ json: { ok: true, watches: [watch('review', 'Release review'), watch('newdoc', 'Newly added doc')] } });
          }
          // 旧代次 reload：晚到的过期结果，先停在闸门，由测试控制放行时机。
          race.resolveWatchParked();
          await race.watch.promise;
          race.resolveStaleServed();
          return route.fulfill({ json: { ok: true, watches: [watch('review', 'Release review')] } });
        }
        return route.fulfill({ json: { ok: true, watches: [watch('review', 'Release review')] } });
      }
      if (path === '/api/doc-watches/cli_notes') {
        if (notesFailure === 'offline') return route.fulfill({ status: 502, json: { error: 'worker_unavailable' } });
        if (notesFailure === 'invalid') return route.fulfill({ json: { ok: true } });
        if (notesFailure === 'invalid-entry') return route.fulfill({ json: { ok: true, watches: [null] } });
        return route.fulfill({ json: { ok: true, watches: [watch('notes', 'Release notes')] } });
      }
      return route.fulfill({ status: 404, json: { ok: false, error: 'unknown_fixture_path' } });
    });
  });

  afterAll(async () => { await browser?.close(); });

  function watch(id: string, title: string) {
    return { fileToken: id, fileType: 'docx', docTitle: title, commentTriggerMode: 'mention-only', managedBy: 'watch-comment', createdAt: 1700000000000 };
  }

  it('recovers from a roster failure by refreshing instead of reloading the browser', async () => {
    rosterDown = true;
    await page.goto(ORIGIN);
    await page.getByText(/加载失败.*roster_offline/).waitFor();
    rosterDown = false;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('link', { name: 'Release review' }).waitFor({ timeout: 3000 });
    expect(rosterReads).toBe(2);
    expect(await page.getByText(/加载失败.*roster_offline/).count()).toBe(0);
  });

  it('picks up a newly added Bot, then keeps known watches visible if roster refresh fails', async () => {
    await page.goto(ORIGIN);
    await page.getByRole('link', { name: 'Release review' }).waitFor();
    roster = [REVIEW_BOT, NOTES_BOT];
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('link', { name: 'Release notes' }).waitFor({ timeout: 3000 });
    const document = page.getByRole('textbox', { name: '文档链接或 token' });
    const submit = page.getByRole('button', { name: '开始监听', exact: true });
    await document.fill('doc_example_review');
    expect(await submit.isEnabled()).toBe(true);
    rosterDown = true;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByText(/加载失败.*roster_offline/).waitFor();
    expect(await page.getByRole('link', { name: 'Release review' }).isVisible()).toBe(true);
    expect(await page.getByRole('link', { name: 'Release notes' }).isVisible()).toBe(true);
    expect(await submit.isDisabled()).toBe(true);
    if (process.env.BOTMUX_DOC_WATCH_REFRESH_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_DOC_WATCH_REFRESH_SCREENSHOT });
    }
    rosterDown = false;
    await page.getByRole('button', { name: '刷新' }).click();
    await expect.poll(() => submit.isEnabled()).toBe(true);
    expect(await document.inputValue()).toBe('doc_example_review');
  });

  it.each(['offline', 'invalid', 'invalid-entry'] as const)('distinguishes a %s Bot result from an empty watch list', async failure => {
    roster = [NOTES_BOT];
    notesFailure = failure;
    await page.goto(ORIGIN);
    await page.getByText(/部分机器人读取失败/).waitFor();
    expect(await page.getByText(/还没有任何文档监听/).count()).toBe(0);
    notesFailure = null;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('link', { name: 'Release notes' }).waitFor();
  });

  it('rejects an invalid Bot identity and preserves the previously read watch list', async () => {
    await page.goto(ORIGIN);
    await page.getByRole('link', { name: 'Release review' }).waitFor();
    invalidRoster = true;
    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByText(/机器人列表响应无效/).waitFor({ timeout: 3000 });
    expect(await page.getByRole('link', { name: 'Release review' }).isVisible()).toBe(true);
    expect(watchReads).toEqual(['/api/doc-watches/cli_review']);
  });

  it('discards a late older reload so the newest read stays on screen', async () => {
    await page.goto(ORIGIN);
    await page.getByRole('link', { name: 'Release review' }).waitFor();

    let resolveRosterParked!: () => void;
    let resolveWatchParked!: () => void;
    let resolveStaleServed!: () => void;
    race = {
      post: controlledGate(),
      roster: controlledGate(),
      watch: controlledGate(),
      rosterParked: new Promise<void>(resolve => { resolveRosterParked = resolve; }),
      resolveRosterParked: () => resolveRosterParked(),
      watchParked: new Promise<void>(resolve => { resolveWatchParked = resolve; }),
      resolveWatchParked: () => resolveWatchParked(),
      staleServed: new Promise<void>(resolve => { resolveStaleServed = resolve; }),
      resolveStaleServed: () => resolveStaleServed(),
      rosterConsumed: false,
      armedWatchCalls: 0,
    };

    // 登记请求挂起：此时点刷新，产生旧代次 reload（gen=2）。
    const docInput = page.getByRole('textbox', { name: '文档链接或 token' });
    const submit = page.getByRole('button', { name: '开始监听', exact: true });
    await docInput.fill('doc_race_generation');
    await submit.click();
    await page.getByRole('button', { name: '刷新' }).click();
    await race.rosterParked;

    // 放行登记：登记完成后的 reload 是新代次（gen=3），先读到含新监听的结果并上屏。
    race.post.release();
    await page.getByRole('link', { name: 'Newly added doc' }).waitFor({ timeout: 3000 });

    // 放行旧代次的名册与监听读取：它带回的是不含新监听的过期结果。
    race.roster.release();
    await race.watchParked;
    race.watch.release();
    await race.staleServed;
    // 给页面处理过期响应留一个落账窗口；代次守卫生效时旧结果不会覆盖新结果。
    await page.waitForTimeout(500);

    expect(await page.getByRole('link', { name: 'Newly added doc' }).isVisible()).toBe(true);
    expect(await page.getByRole('link', { name: 'Release review' }).isVisible()).toBe(true);
    expect(await docInput.inputValue()).toBe('doc_race_generation');
  });
});
