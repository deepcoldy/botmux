import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page, type Route } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

let browser: Browser;
let script: string;
beforeAll(async () => {
  const compiled = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { renderTerminalPage } from './src/dashboard/web/terminal-page.tsx';
    import { ui } from './src/dashboard/web/ui.ts';
    ui.hostTerminal = true; ui.setLocale('zh');
    renderTerminalPage(document.querySelector('main'));
  ` }, bundle: true, write: false, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"production"' } });
  script = compiled.outputFiles[0].text;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE ?? ['/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ executablePath });
});
afterAll(async () => { await browser?.close(); });

async function openTerminal(page: Page) {

  const reads: Route[] = [];
  const writes: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.routeWebSocket('**/host-terminal/*/ws', ws => ws.send(Buffer.from('fixture')));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main style="height:80vh"></main>' });
    if (new URL(route.request().url()).pathname.endsWith('/targets')) return route.fulfill({ json: {
      targets: { shell: { name: 'shell' }, tmux: { available: true, sessions: [] }, herdr: { available: false, sessions: [] } },
    } });
    if (new URL(route.request().url()).pathname === '/api/host-terminal') {
      if (route.request().method() === 'GET') { reads.push(route); return; }
      writes.push(route.request().method());
    }
    // #4191 起关闭标签要等 POST /close 返回 {ok:true} 才移除标签；夹具按成功确认。
    if (route.request().method() === 'POST' && new URL(route.request().url()).pathname.endsWith('/close')) {
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://terminal.test/');
  // 非文本断言：实际 Dashboard 样式仅供 Chromium 绘制截图。
  for (const file of ['design-tokens.css','style.css']) await page.addStyleTag({ content: readFileSync('src/dashboard/web/' + file, 'utf8') });
  await page.addScriptTag({ content: script });
  await expect.poll(() => reads.length).toBe(1);
  return { reads, writes, errors };
}

const info = { id: 'existing', label: 'Build monitor', target: { kind: 'tmux', session: 'Build monitor' }, createdAt: 1, cols: 80, rows: 24, clients: 0 };

it.each(['unavailable', 'malformed', 'bad-shape'] as const)('recovers an existing terminal after a %s first inventory without creating one', async fault => {
  const page = await browser.newPage();
  try {
    const { reads, writes, errors } = await openTerminal(page);
    if (fault === 'unavailable') await reads[0].fulfill({ status: 503 });
    else if (fault === 'bad-shape') {
      // HTTP 200 且是合法 JSON，但行结构/目标通不过 readHostTerminalInventory 的校验。
      await reads[0].fulfill({ json: { terminals: [{ id: 'bad-row', target: { kind: 'mystery' } }] } });
    } else await reads[0].fulfill({ contentType: 'text/html', body: '<h1>temporarily offline</h1>' });
    const retry = page.getByRole('button', { name: '重新读取终端' });
    await retry.waitFor({ timeout: 2000 });
    if (process.env.BOTMUX_TERM_READ_SCREENSHOT && fault === 'unavailable') {
      await page.locator('.terminal-page').screenshot({ path: process.env.BOTMUX_TERM_READ_SCREENSHOT });
    }
    await retry.click();
    await expect.poll(() => reads.length).toBe(2);
    await reads[1].fulfill({ json: { terminals: [info] } });
    await page.getByRole('tab', { name: /Build monitor/ }).waitFor();
    expect(await retry.count()).toBe(0);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await page.close(); }
});

it('ignores an older cold inventory after a newer denial and can verify a genuinely empty host', async () => {
  const page = await browser.newPage();
  try {
    const { reads, writes } = await openTerminal(page);
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(2);
    await page.keyboard.press('Escape');
    await reads[1].fulfill({ status: 403 });
    const retry = page.getByRole('button', { name: '重新读取终端' });
    await retry.waitFor();
    const completed = page.waitForEvent('requestfinished', request =>
      request.url().endsWith('/api/host-terminal') && request.method() === 'GET');
    await reads[0].fulfill({ json: { terminals: [info] } });
    await completed;
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await page.getByRole('tab').count()).toBe(0);
    await retry.click();
    await expect.poll(() => reads.length).toBe(3);
    await reads[2].fulfill({ json: { terminals: [] } });
    await page.getByRole('heading', { name: '本机网页终端' }).waitFor();
    expect(writes).toEqual([]);
  } finally { await page.close(); }
});

it('merges a late older cold inventory with terminals after the newer read confirmed empty', async () => {
  const page = await browser.newPage();
  try {
    const { reads, writes } = await openTerminal(page);
    // 打开「连接」选择器会发起第二次冷读 R2；让 R2 先带着空清单成功，页面进入已确认空态。
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(2);
    await page.keyboard.press('Escape');
    await reads[1].fulfill({ json: { terminals: [] } });
    await page.getByRole('heading', { name: '本机网页终端' }).waitFor();
    // 发起更早、到达更晚的 R1 此刻才返回已有终端：请求发起顺序不等于服务端清单生成顺序。
    await reads[0].fulfill({ json: { terminals: [info] } });
    await page.getByRole('tab', { name: /Build monitor/ }).waitFor({ timeout: 5000 });
    expect(await page.getByRole('tab').count()).toBe(1);
    expect(writes).toEqual([]);
  } finally { await page.close(); }
});

it('does not let a stale warm inventory establish tabs after a newer cold read failed', async () => {
  const page = await browser.newPage();
  try {
    const { reads } = await openTerminal(page);
    // R1 冷读接回一个已有终端，页面进入有标签的温态。
    await reads[0].fulfill({ json: { terminals: [info] } });
    await page.getByRole('tab', { name: /Build monitor/ }).waitFor();
    // 打开选择器发起温读 W（发起时已有标签，coldRead=false），响应先挂起。
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(2);
    await page.keyboard.press('Escape');
    // 关掉最后一个标签（tmux 目标不弹确认），页面回到零标签冷页。
    await page.getByRole('tab', { name: /Build monitor/ }).getByRole('button', { name: '关闭' }).click();
    await expect.poll(() => page.getByRole('tab').count()).toBe(0);
    // 再次打开选择器发起更新的冷读 C，C 以 403 失败，页面进入失败态并出现重试。
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(3);
    await page.keyboard.press('Escape');
    await reads[2].fulfill({ status: 403 });
    const retry = page.getByRole('button', { name: '重新读取终端' });
    await retry.waitFor({ timeout: 5000 });
    // 旧温读 W 迟到并带着终端：最新一代已失败，过期响应不得据此重建首批标签。
    await reads[1].fulfill({ json: { terminals: [info] } });
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await page.getByRole('tab').count()).toBe(0);
    expect(await retry.count()).toBe(1);
  } finally { await page.close(); }
});

it('merges new terminals from a stale warm inventory after a newer warm read failed while tabs remain', async () => {
  const page = await browser.newPage();
  try {
    const { reads, writes } = await openTerminal(page);
    // 首次冷读接回已有终端 A，页面保持有标签的温态。
    await reads[0].fulfill({ json: { terminals: [info] } });
    await page.getByRole('tab', { name: /Build monitor/ }).waitFor();
    // 连续两次打开选择器，发起两个并发温读：W1=reads[1]（较旧）、W2=reads[2]（最新）。
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(2);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect.poll(() => reads.length).toBe(3);
    await page.keyboard.press('Escape');
    // 较新的 W2 先返回 503；A 标签仍在，零标签失败块不显示，也没有重试按钮。
    await reads[2].fulfill({ status: 503 });
    await page.waitForTimeout(200);
    expect(await page.getByRole('button', { name: '重新读取终端' }).count()).toBe(0);
    // 较旧的 W1 随后成功返回 [A, B]：A 按 id 去重，新终端 B 必须被合并。
    const infoB = { id: 'second', label: 'Deploy log', target: { kind: 'tmux', session: 'Deploy log' }, createdAt: 2, cols: 80, rows: 24, clients: 0 };
    await reads[1].fulfill({ json: { terminals: [info, infoB] } });
    await page.getByRole('tab', { name: /Deploy log/ }).waitFor({ timeout: 5000 });
    expect(await page.getByRole('tab').count()).toBe(2);
    expect(writes).toEqual([]);
  } finally { await page.close(); }
});
