import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'http://bulk-close.test';

describe('Dashboard bulk session close in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const requests: string[] = [];
  const controlledBodies: Array<Record<string, unknown>> = [];
  let failedReply: 'unavailable' | 'invalid' | 'acknowledged';
  let holdUnsettledReply: Promise<void> | undefined;
  // Stands in for the WeCom controlled-plane generation the server derives live
  // (src/dashboard/wecom/sessions.ts compares body.expectedGeneration to it).
  let controlledGeneration = 'A';

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { store } from './src/dashboard/web/store.ts';
        import { ui } from './src/dashboard/web/ui.ts';
        import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
        import { ConfirmModalRoot } from './src/dashboard/web/confirm-modal.tsx';
        import { ToastStack } from './src/dashboard/web/toast.tsx';
        ui.authed = true;
        localStorage.setItem('botmux.dashboard.sessions.view', 'table');
        store.replaceSessionsSnapshot([
          { sessionId: 'settled', title: 'Release notes', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
          { sessionId: 'unsettled', title: 'Production checklist', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
          { sessionId: 'untouched', title: 'Follow-up work', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture' },
          { sessionId: 'controlled', title: 'Controlled WeCom session', status: 'idle', provider: 'wecom', cliId: 'wecom-gateway', larkAppId: 'cli_fixture', controlGeneration: 'A', capabilities: { close: true } },
          { sessionId: 'caplost', title: 'Capability flip row', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture', capabilities: { close: true } },
          { sessionId: 'lockedout', title: 'Locked out row', status: 'idle', cliId: 'codex', larkAppId: 'cli_fixture', capabilities: { close: false } },
        ]);
        renderSessionsPage(document.getElementById('root'));
        window.observeSessionClose = sessionId => store.applySse('session.update', { sessionId, patch: { status: 'closed' } });
        window.observeSessionPatch = (sessionId, patch) => store.applySse('session.update', { sessionId, patch });
        window.removeSessionRow = sessionId => { store.sessions.delete(sessionId); store.emit(); };
        createRoot(document.getElementById('dialogs')).render(
          createElement('div', null, createElement(ConfirmModalRoot), createElement(ToastStack))
        );
      ` },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', loader: { '.css': 'empty' },
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    await page?.close();
    requests.length = 0;
    controlledBodies.length = 0;
    failedReply = 'unavailable';
    controlledGeneration = 'A';
    page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    await page.route(`${ORIGIN}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><div id="dialogs"></div><script type="module" src="/entry.js"></script>',
      });
      if (path === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (path === '/style.css') {
        // 非文本断言：这两个 CSS 文件只作为浏览器样式夹具原样下发，用例不断言其文本内容。
        const css = ['design-tokens.css', 'style.css'].map(name => readFileSync(`src/dashboard/web/${name}`, 'utf8')).join('\n');
        return route.fulfill({ contentType: 'text/css', body: css });
      }
      if (path.endsWith('/close')) {
        requests.push(path);
        if (path.includes('/controlled/')) {
          const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
          controlledBodies.push(body);
          // Mirror src/dashboard/wecom/sessions.ts:501: a stale expectedGeneration is rejected.
          if (body.expectedGeneration !== controlledGeneration) {
            return route.fulfill({ status: 409, json: { ok: false, error: 'wecom_stale_session_generation' } });
          }
          return route.fulfill({ json: { ok: true } });
        }
        if (path.includes('/unsettled/')) await holdUnsettledReply;
        if (path.includes('/unsettled/') && failedReply === 'unavailable') return route.fulfill({ status: 503, json: { ok: false } });
        if (path.includes('/unsettled/') && failedReply === 'invalid') return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Proxy error</p>' });
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: { ok: true, chats: [], bots: [], failures: [] } });
    });
    await page.goto(`${ORIGIN}/#/sessions`);
  });

  afterAll(async () => { await browser?.close(); });

  const selection = (title: string) => page.getByRole('row').filter({ hasText: title }).getByRole('checkbox');
  async function closeSelection(): Promise<void> {
    await page.locator('#bulk-close').click();
    await page.getByRole('button', { name: '确认', exact: true }).click();
  }

  async function observeClose(sessionId: string): Promise<void> {
    await page.evaluate(sessionId => {
      (window as unknown as { observeSessionClose(id: string): void }).observeSessionClose(sessionId);
    }, sessionId);
  }

  async function observePatch(sessionId: string, patch: Record<string, unknown>): Promise<void> {
    await page.evaluate(({ id, patch }) => {
      (window as unknown as { observeSessionPatch(id: string, patch: Record<string, unknown>): void }).observeSessionPatch(id, patch);
    }, { id: sessionId, patch });
  }

  async function removeSessionRow(sessionId: string): Promise<void> {
    await page.evaluate(id => {
      (window as unknown as { removeSessionRow(id: string): void }).removeSessionRow(id);
    }, sessionId);
  }

  it('keeps a failed close selected so an explicit retry only resends that session', async () => {
    await selection('Release notes').check();
    await selection('Production checklist').check();
    await closeSelection();
    await page.locator('.toast-item-error').waitFor();
    expect(await selection('Release notes').isChecked()).toBe(false);
    expect(await selection('Production checklist').isChecked()).toBe(true);
    expect(await selection('Follow-up work').isChecked()).toBe(false);
    if (process.env.BOTMUX_BULK_CLOSE_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_BULK_CLOSE_SCREENSHOT });
    }
    failedReply = 'acknowledged';
    await closeSelection();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests.filter(path => path.includes('/settled/'))).toHaveLength(1);
    expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(2);
    expect(requests.filter(path => path.includes('/untouched/'))).toHaveLength(0);
  });

  it('selects only the current scope and preserves explicit selections through an empty scope and failed close', async () => {
    await observePatch('settled', { workerPid: 101 });
    await observePatch('unsettled', { status: 'dormant', workerPid: null });
    await page.locator('.sessions-scope-filter .sect-sort-trigger').click();
    await page.getByRole('option', { name: '常驻', exact: true }).click();
    await expect.poll(() => page.locator('#sessions-table tbody tr[data-id]').count()).toBe(1);
    await page.locator('#select-all').check();
    await page.locator('[data-runtime-filter="dormant"]').click();
    await selection('Production checklist').check();
    await page.locator('.sessions-scope-filter .sect-sort-trigger').click();
    await page.getByRole('option', { name: '已关闭', exact: true }).click();
    await page.locator('.sessions-filter-empty').waitFor();
    expect(await page.locator('#bulk-bar').isVisible()).toBe(true);
    await closeSelection();
    await page.locator('.toast-item-error').waitFor();
    expect(requests.sort()).toEqual(['/api/sessions/settled/close', '/api/sessions/unsettled/close']);
    await page.locator('[data-runtime-filter="logical"]').click();
    expect(await selection('Production checklist').isChecked()).toBe(true);
    expect(await selection('Follow-up work').isChecked()).toBe(false);
    failedReply = 'acknowledged';
    await closeSelection();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(2);
  });

  it('keeps an unconfirmed close selected when an intermediary replies with an invalid success body', async () => {
    failedReply = 'invalid';
    await selection('Production checklist').check();
    await closeSelection();
    await page.locator('.toast-item-error').waitFor({ timeout: 3000 });
    expect(await selection('Production checklist').isChecked()).toBe(true);
    expect(requests).toEqual(['/api/sessions/unsettled/close']);
  });

  it('does not post a second close when the selected row closes while confirmation is open', async () => {
    await selection('Release notes').check();
    await selection('Production checklist').check();
    await page.locator('#bulk-close').click();
    await observeClose('unsettled');
    await page.getByRole('button', { name: '确认', exact: true }).click();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests).toEqual(['/api/sessions/settled/close']);
    expect(await page.locator('.toast-item-error').count()).toBe(0);
  });

  it('accepts a live closed update even when the in-flight request fails', async () => {
    let releaseReply!: () => void;
    holdUnsettledReply = new Promise(resolve => { releaseReply = resolve; });
    try {
      await selection('Release notes').check();
      await selection('Production checklist').check();
      await closeSelection();
      await expect.poll(() => requests).toContain('/api/sessions/unsettled/close');
      await observeClose('unsettled');
      releaseReply();
      await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
      expect(await page.locator('.toast-item-error').count()).toBe(0);
    } finally {
      releaseReply();
      holdUnsettledReply = undefined;
    }
  });

  it('sends the confirmed generation for controlled rows and keeps the stale-write fence on retry', async () => {
    await selection('Controlled WeCom session').check();
    await page.locator('#bulk-close').click();
    // The controlled session advances to a new generation while the confirm is open.
    await observePatch('controlled', { controlGeneration: 'B' });
    controlledGeneration = 'B';
    await page.getByRole('button', { name: '确认', exact: true }).click();
    // The request must carry the generation the user confirmed (A), not the live B.
    await expect.poll(() => controlledBodies.length).toBe(1);
    expect(controlledBodies[0]?.expectedGeneration).toBe('A');
    // The fence rejects the stale generation exactly like src/dashboard/wecom/sessions.ts.
    await page.locator('.toast-item-error').waitFor();
    expect(await selection('Controlled WeCom session').isChecked()).toBe(true);
    // A fresh retry snapshots the current generation B; the fence accepts and the row closes.
    await closeSelection();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(controlledBodies.map(body => body.expectedGeneration)).toEqual(['A', 'B']);
    expect(await selection('Controlled WeCom session').isChecked()).toBe(false);
  });

  it('prunes a selection that lost close capability so a failed row stays retryable', async () => {
    await selection('Capability flip row').check();
    await selection('Production checklist').check();
    await page.locator('#bulk-close').click();
    // One selected row loses the server-declared close capability while the confirm is open.
    await observePatch('caplost', { capabilities: { close: false } });
    await page.getByRole('button', { name: '确认', exact: true }).click();
    await page.locator('.toast-item-error').waitFor();
    // The capability-lost row is removed from the close selection; the 503 row stays checked.
    expect(await selection('Capability flip row').isChecked()).toBe(false);
    expect(await selection('Production checklist').isChecked()).toBe(true);
    // The bulk close button must stay rendered for the remaining retryable row.
    await page.locator('#bulk-close').waitFor({ state: 'visible' });
    expect(requests.filter(path => path.includes('/caplost/'))).toHaveLength(0);
    expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(1);
    // Retry resends only the failed row and succeeds.
    failedReply = 'acknowledged';
    await closeSelection();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(2);
    expect(requests.filter(path => path.includes('/caplost/'))).toHaveLength(0);
    expect(await selection('Production checklist').isChecked()).toBe(false);
  });

  it('does not count a selected row that vanished from the store as unconfirmed', async () => {
    await selection('Follow-up work').check();
    await page.locator('#bulk-close').click();
    await removeSessionRow('untouched');
    await page.getByRole('button', { name: '确认', exact: true }).click();
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
    expect(requests).toEqual([]);
    expect(await page.locator('.toast-item-error').count()).toBe(0);
  });

  it('gives an unconfirmed receipt when the only batch row loses close capability before send', async () => {
    await selection('Capability flip row').check();
    await page.locator('#bulk-close').click();
    // The row loses the server-declared close capability while the confirm is open.
    await observePatch('caplost', { capabilities: { close: false } });
    await page.getByRole('button', { name: '确认', exact: true }).click();
    // No close request is sent for the capability-lost row...
    const errorToast = page.locator('.toast-item-error');
    await errorToast.waitFor();
    expect(requests).toEqual([]);
    // ...but the still-open row must get a visible receipt instead of silently completing.
    expect(await errorToast.textContent()).toContain('1/1');
    expect(await selection('Capability flip row').count()).toBe(1);
    // The batch selection is pruned and the bulk bar collapses.
    expect(await selection('Capability flip row').isChecked()).toBe(false);
    await page.locator('#bulk-bar').waitFor({ state: 'hidden' });
  });

  it('keeps a selection added mid-batch that is outside the batch ids', async () => {
    let releaseReply!: () => void;
    holdUnsettledReply = new Promise(resolve => { releaseReply = resolve; });
    try {
      await selection('Release notes').check();
      await selection('Production checklist').check();
      await closeSelection();
      await expect.poll(() => requests).toContain('/api/sessions/unsettled/close');
      // While the batch is in flight, the user selects a different row that does not support close.
      await selection('Locked out row').check();
      releaseReply();
      // The unsettled row answers 503 (failedReply defaults to 'unavailable').
      await page.locator('.toast-item-error').waitFor();
      // The mid-batch out-of-batch selection must survive settlement pruning.
      expect(await selection('Locked out row').isChecked()).toBe(true);
      // The batch's own failed row stays selected; the acknowledged row is removed.
      expect(await selection('Production checklist').isChecked()).toBe(true);
      expect(await selection('Release notes').isChecked()).toBe(false);
      // The newly selected row never entered the batch queue.
      expect(requests.filter(path => path.includes('/lockedout/'))).toHaveLength(0);
      expect(requests.filter(path => path.includes('/settled/'))).toHaveLength(1);
      expect(requests.filter(path => path.includes('/unsettled/'))).toHaveLength(1);

      // R5 regression (review 6160329546): the retained failed batch row B
      // (Production checklist) and the preserved out-of-batch disabled row C
      // (Locked out row, close=false) are both selected after settlement. The
      // bulk-close action must stay available for the closeable subset B;
      // gating the button on EVERY selected row supporting close would hide it
      // and strand B's retry.
      await page.locator('#bulk-close').waitFor({ state: 'visible' });
      expect(await page.locator('#bulk-close').isVisible()).toBe(true);
      // Retry processes only the closeable subset: B is resent and succeeds,
      // while C never receives a close request and stays checked.
      failedReply = 'acknowledged';
      await closeSelection();
      await expect.poll(() => requests.filter(path => path.includes('/unsettled/'))).toHaveLength(2);
      expect(requests.filter(path => path.includes('/lockedout/'))).toHaveLength(0);
      await expect.poll(() => selection('Production checklist').isChecked()).toBe(false);
      expect(await selection('Locked out row').isChecked()).toBe(true);
    } finally {
      releaseReply();
      holdUnsettledReply = undefined;
    }
  });
});
