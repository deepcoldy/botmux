import { existsSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'http://localhost';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG1sAAAAASUVORK5CYII=';
type Submission = { content: string; images: Array<{ name: string; dataBase64: string }> };

describe('Dashboard create-session composer in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  const submissions: Submission[] = [];

  beforeAll(async () => {
    const result = await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { store } from './src/dashboard/web/store.ts';
        import { ui } from './src/dashboard/web/ui.ts';
        import { renderSessionsPage } from './src/dashboard/web/sessions-page.tsx';
        import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ToastStack } from './src/dashboard/web/toast.tsx';
        ui.authed = true;
        store.replaceSessionsSnapshot([]);
        renderSessionsPage(document.getElementById('root'));
        createRoot(document.getElementById('toast')).render(createElement(ToastStack));
        const pendingReads = [];
        const BrowserFileReader = window.FileReader;
        window.FileReader = class extends BrowserFileReader {
          readAsDataURL(blob) {
            pendingReads.push(fails => fails ? this.dispatchEvent(new ProgressEvent('error')) : super.readAsDataURL(blob));
          }
        };
        window.releasePendingRead = (index, fails) => pendingReads.splice(index, 1)[0](fails);
      ` },
      bundle: true, write: false, loader: { '.css': 'empty' }, platform: 'browser', format: 'esm', target: 'es2022',
    });
    script = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  });

  beforeEach(async () => {
    await page?.close();
    submissions.length = 0;
    page = await browser.newPage({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const bots = [{ larkAppId: 'cli_fixture', botName: 'Fixture bot' }];
    await page.route(`${ORIGIN}/**`, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<link rel="stylesheet" href="/style.css"><div id="root"></div><div id="toast"></div><dialog id="create-session-modal" class="create-session-modal"></dialog><script type="module" src="/entry.js"></script>',
        });
      }
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript', body: script });
      if (url.pathname === '/style.css') {
        // 非文本断言：真实 dashboard CSS 仅作为 Chromium 渲染夹具，本文件断言交互与请求，不断言 CSS 文本。
        const body = ['design-tokens.css', 'style.css'].map(file => readFileSync(`src/dashboard/web/${file}`, 'utf8')).join('\n');
        return route.fulfill({ contentType: 'text/css', body });
      }
      if (url.pathname === '/api/sessions/create') {
        submissions.push(route.request().postDataJSON() as Submission);
        return route.fulfill({ json: { ok: true, spawned: [{ sessionId: 'created-session' }] } });
      }
      return route.fulfill({ json: { ok: true, bots, chats: [], failures: [] } });
    });
    await page.goto(`${ORIGIN}/#/sessions`);
    await page.locator('.create-session-btn').click();
    await page.locator('#create-session-modal textarea').waitFor();
  });

  afterAll(async () => { await browser?.close(); });

  async function paste(...names: string[]): Promise<void> {
    await page.locator('#create-session-modal textarea').evaluate((textarea, { names, encoded }) => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const data = new DataTransfer();
      for (const name of names) data.items.add(new File([bytes], name, { type: 'image/png' }));
      textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, { names, encoded: PNG });
  }

  async function finishRead(index: number, fails = false): Promise<void> {
    await page.evaluate(({ index, fails }) => {
      (window as unknown as { releasePendingRead(index: number, fails: boolean): void }).releasePendingRead(index, fails);
    }, { index, fails });
  }

  async function selectMarker(marker: string, last = false): Promise<void> {
    // Settle the paste caret frame before explicitly selecting the marker.
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await page.locator('#create-session-modal textarea').evaluate((element: HTMLTextAreaElement, { marker, last }) => {
      const start = last ? element.value.lastIndexOf(marker) : element.value.indexOf(marker);
      if (start < 0) throw new Error(`missing marker ${marker}`);
      element.focus();
      element.setSelectionRange(start, start + marker.length);
    }, { marker, last });
  }

  it('keeps later typing and pastes in user order when reads finish in reverse order', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Diagnose the nightly pipeline');
    await textarea.press('End');
    await paste('chart.png');
    await paste('logs.png');
    await textarea.press('End');
    await textarea.pressSequentially(' and keep this diagnostic context');
    await finishRead(1);
    await finishRead(0);
    await expect.poll(() => page.locator('.cs-image-list img').count()).toBe(2);
    expect(await textarea.inputValue()).toContain('and keep this diagnostic context');
    expect(await page.locator('.cs-image-list img').evaluateAll(images => images.map(image => image.getAttribute('alt'))))
      .toEqual(['chart.png', 'logs.png']);
    const markerLabels = await page.locator('.cs-image-list figcaption strong').allTextContents();
    expect(new Set(markerLabels).size).toBe(2);
    for (const marker of markerLabels) expect(await textarea.inputValue()).toContain(marker);
  });

  it('waits for the screenshot before the normal form can send the task', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Diagnose the nightly pipeline');
    await page.getByText('Fixture bot', { exact: true }).first().click();
    await textarea.press('End');
    await paste('chart.png');
    const submit = page.locator('.cs-submit');
    expect(await submit.isDisabled()).toBe(true);
    await page.locator('#cs-form').evaluate((form: HTMLFormElement) => form.requestSubmit());
    expect(submissions).toEqual([]);
    await finishRead(0);
    await expect.poll(() => submit.isEnabled()).toBe(true);
    if (process.env.BOTMUX_CREATE_ATTACHMENTS_SCREENSHOT) {
      await page.screenshot({ path: process.env.BOTMUX_CREATE_ATTACHMENTS_SCREENSHOT });
    }
    await submit.click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0].content).toContain('Diagnose the nightly pipeline');
    expect(submissions[0].images).toEqual([{ name: 'chart.png', mimeType: 'image/png', dataBase64: PNG }]);
  });

  it('ignores a late read failure from a dismissed draft after reopening with another image', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Previous draft');
    await paste('chart.png');
    await page.locator('#cs-cancel').click();
    await textarea.waitFor({ state: 'hidden' });
    await page.locator('.create-session-btn').click();
    await textarea.fill('New task context');
    await paste('chart.png');
    await finishRead(1);
    await page.locator('.cs-image-list img').waitFor();
    await finishRead(0, true);
    expect(await textarea.inputValue()).toBe('New task context [图片 1]');
    expect(await page.locator('.cs-image-list img').count()).toBe(1);
    expect(await page.locator('.toast-item-error').count()).toBe(0);
  });

  it('removes a pending attachment without bringing it back when decoding completes', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep the second PNG');
    await paste('discard.png');
    await paste('keep.png');
    await page.locator('.cs-image-remove').first().click();
    await finishRead(0);
    await finishRead(0);
    await page.locator('.cs-image-list img').waitFor();
    expect(await page.locator('.cs-image-list img').getAttribute('alt')).toBe('keep.png');
    expect(await textarea.inputValue()).toBe('Keep the second PNG [图片 1]');
  });

  it('keeps the other images from the same clipboard and recent typing when one image fails', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep this context');
    await paste('broken.png', 'valid.png');
    await textarea.press('End');
    await textarea.pressSequentially(' and the logs');
    await finishRead(1);
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await page.locator('.cs-image-list img').getAttribute('alt')).toBe('valid.png');
    expect(await textarea.inputValue()).toContain('and the logs');
    expect(await textarea.inputValue()).toContain('[图片 1]');
    expect(await textarea.inputValue()).not.toContain('[图片 2]');
    expect(await page.locator('.cs-submit').isEnabled()).toBe(true);
  });

  it('does not let an already removed image block its siblings or warn when its read fails', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Use the valid screenshot');
    await paste('broken.png', 'valid.png');
    await page.locator('.cs-image-remove').first().click();
    await finishRead(1);
    await page.locator('.cs-image-list img').waitFor();
    expect(await page.locator('.cs-submit').isEnabled()).toBe(true);
    await finishRead(0, true);
    expect(await page.locator('.cs-image-list img').getAttribute('alt')).toBe('valid.png');
    expect(await textarea.inputValue()).toBe('Use the valid screenshot [图片 1]');
    expect(await page.locator('.toast-item-error').count()).toBe(0);
  });

  it('keeps the open bot mention usable when a pending image read fails and removes its marker', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep');
    await textarea.press('End');
    await paste('chart.png');
    await textarea.pressSequentially(' @Fix');
    await page.locator('.cs-mention-menu').waitFor();
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    await expect.poll(() => page.locator('.cs-image-list figure').count()).toBe(0);
    await textarea.press('Enter');
    expect(await textarea.inputValue()).toBe('Keep @Fixture bot ');
  });

  it('maps the caret across an async marker removal so the next typed character lands in place', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep END');
    await textarea.evaluate(el => el.setSelectionRange(4, 4));
    await paste('chart.png');
    await textarea.evaluate(el => {
      const marker = '[图片 1]';
      const caret = el.value.indexOf(marker) + marker.length;
      el.setSelectionRange(caret, caret);
    });
    await textarea.pressSequentially('abc');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    await expect.poll(() => textarea.inputValue()).toBe('Keep abc END');
    await textarea.pressSequentially('X');
    expect(await textarea.inputValue()).toBe('Keep abcX END');
  });

  it('removes the generated marker occurrence, not user-typed text with the same label', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('x[图片 1]y');
    await paste('chart.png');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await textarea.inputValue()).toBe('x[图片 1]y');
    expect(await page.locator('.cs-image-list figure').count()).toBe(0);
  });

  it('keeps text typed immediately before a marker when that image read fails', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep END');
    await textarea.evaluate(el => el.setSelectionRange(4, 4));
    await paste('chart.png');
    await textarea.evaluate(el => {
      const start = el.value.indexOf('[图片 1]');
      el.setSelectionRange(start, start);
    });
    await textarea.pressSequentially('X');
    expect(await textarea.inputValue()).toBe('Keep X[图片 1] END');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    await expect.poll(() => textarea.inputValue()).toBe('Keep X END');
  });

  it('preserves a mention inserted before a marker when that image read fails', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('');
    await paste('chart.png');
    // Let the paste handler's one-shot caret-restore rAF settle before moving
    // the caret to the line start; under load its frame can land late.
    await page.waitForTimeout(150);
    await textarea.evaluate(el => { el.focus(); el.setSelectionRange(0, 0); });
    await textarea.pressSequentially('@Fix');
    await page.locator('.cs-mention-menu').waitFor();
    await textarea.press('Enter');
    await expect.poll(() => textarea.inputValue()).toBe('@Fixture bot [图片 1]');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await textarea.inputValue()).toBe('@Fixture bot');
    expect(await page.locator('.cs-image-list figure').count()).toBe(0);
  });

  it('keeps user replacement text when a replaced marker image read fails', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep');
    await paste('chart.png');
    await textarea.evaluate(el => {
      const marker = '[图片 1]';
      const start = el.value.indexOf(marker);
      el.setSelectionRange(start, start + marker.length);
    });
    await textarea.pressSequentially('hello');
    await expect.poll(() => textarea.inputValue()).toBe('Keep hello');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await textarea.inputValue()).toBe('Keep hello');
    expect(await page.locator('.cs-image-list figure').count()).toBe(0);
  });

  it('leaves the text alone when the user deleted the marker before the read failed', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Keep');
    await paste('chart.png');
    // Select the generated marker and delete it through the browser editing
    // command (CDP Delete-key default action is racy in this headless setup).
    await textarea.evaluate(el => {
      const marker = '[图片 1]';
      const start = el.value.indexOf(marker);
      el.focus();
      el.setSelectionRange(start, start + marker.length);
      document.execCommand('delete');
    });
    await expect.poll(() => textarea.inputValue()).toBe('Keep ');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await textarea.inputValue()).toBe('Keep ');
    expect(await page.locator('.cs-image-list figure').count()).toBe(0);
  });

  it('does not resurrect a manually deleted first marker when removing the second image (S1)', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('A');
    await paste('one.png', 'two.png');
    // Release pending reads in descending index order (the stub splices).
    await finishRead(1);
    await finishRead(0);
    await expect.poll(() => page.locator('.cs-image-list img').count()).toBe(2);
    expect(await textarea.inputValue()).toBe('A [图片 1] [图片 2]');
    // User deletes the first marker text but keeps its attachment chip.
    await textarea.evaluate(el => {
      const marker = '[图片 1]';
      const start = el.value.indexOf(marker);
      el.focus();
      el.setSelectionRange(start, start + marker.length);
      document.execCommand('delete');
    });
    await expect.poll(() => textarea.inputValue()).toBe('A  [图片 2]');
    // Remove the second image via its remove button.
    await page.locator('.cs-image-remove').nth(1).click();
    await expect.poll(() => page.locator('.cs-image-list figure').count()).toBe(1);
    const value = await textarea.inputValue();
    expect(value).not.toContain('[图片 1]');
    expect(value).not.toContain('[图片 2]');
    expect(value).toContain('A');
  });

  it('preserves a user newline before the marker when removing the image (S3)', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Hello\n');
    await paste('chart.png');
    expect(await textarea.inputValue()).toBe('Hello\n[图片 1]');
    await page.locator('.cs-image-remove').first().click();
    await expect.poll(() => page.locator('.cs-image-list figure').count()).toBe(0);
    expect(await textarea.inputValue()).toBe('Hello\n');
  });

  it('does not adopt the only user label after the generated marker was deleted', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('x[图片 1]y');
    await textarea.press('End');
    await paste('broken.png');
    await selectMarker('[图片 1]', true);
    await textarea.evaluate((element: HTMLTextAreaElement) => document.execCommand('delete'));
    expect(await textarea.inputValue()).toBe('x[图片 1]y ');
    await finishRead(0, true);
    await page.locator('.toast-item-error').waitFor();
    expect(await textarea.inputValue()).toBe('x[图片 1]y ');
  });

  it('keeps attachment identity through cut/paste so removing a moved marker cleans it', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('A B');
    await textarea.press('End');
    await paste('one.png');
    await selectMarker('[图片 1]');
    await textarea.press('Control+X');
    await textarea.press('Home');
    await textarea.press('Control+V');
    expect(await textarea.inputValue()).toContain('[图片 1]');
    await page.locator('.cs-image-remove').click();
    expect(await page.locator('.cs-image-list figure').count()).toBe(0);
    expect(await textarea.inputValue()).not.toContain('[图片 1]');
    expect(await textarea.inputValue()).toContain('A B');
  });

  it('renumbers a moved surviving marker when another image is removed', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('A');
    await textarea.press('End');
    await paste('one.png', 'two.png');
    await selectMarker('[图片 2]');
    await textarea.press('Control+X');
    await textarea.press('Home');
    await textarea.press('Control+V');
    await page.locator('.cs-image-remove').first().click();
    expect(await page.locator('.cs-image-list figure').count()).toBe(1);
    expect(await textarea.inputValue()).toContain('[图片 1]');
    expect(await textarea.inputValue()).not.toContain('[图片 2]');
    expect(await page.locator('.cs-image-list figcaption strong').textContent()).toBe('[图片 1]');
  });

  it('preserves pre-existing ASCII spaces at marker boundaries', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('Hello ');
    await textarea.press('End');
    await paste('one.png');
    expect(await textarea.inputValue()).toBe('Hello [图片 1]');
    await page.locator('.cs-image-remove').click();
    expect(await textarea.inputValue()).toBe('Hello ');

    await textarea.fill(' world');
    await textarea.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0));
    await paste('two.png');
    await page.locator('.cs-image-remove').click();
    expect(await textarea.inputValue()).toBe(' world');
  });

  it('uses the caret to disambiguate typing [ immediately before a surviving marker', async () => {
    const textarea = page.locator('#create-session-modal textarea');
    await textarea.fill('A');
    await textarea.press('End');
    await paste('one.png', 'two.png');
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await textarea.evaluate((element: HTMLTextAreaElement) => {
      const start = element.value.indexOf('[图片 2]');
      element.setSelectionRange(start, start);
    });
    await textarea.pressSequentially('[');
    await page.locator('.cs-image-remove').first().click();
    expect(await textarea.inputValue()).toContain('[[图片 1]');
    expect(await textarea.inputValue()).not.toContain('[图片 2]');
  });
});
