import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { expect as playwrightExpect } from '@playwright/test';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ORIGIN = 'http://unified-composer.test';
const SCREENSHOT_DIR = process.env.BOTMUX_UNIFIED_COMPOSER_SCREENSHOT_DIR
  ?? join(tmpdir(), 'botmux-unified-composer-screenshots');
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG1sAAAAASUVORK5CYII=',
  'base64',
);

const EMOJI_FIXTURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAT3SURBVGiB7ZlLbJRVFMd/Z762M6SFUkqxQCOPtkyrK4OVEGqElZGElkJQCFEjBpWNrnwvxCXRhehC0fhMDAiBKS3oQg1itIRHWl+ETkt5BIo8UkpLh850HsdFK2G+zkzvNzOlLPrfzXfvOef377135vZ8MKlJZSTJViJtr/MCKxAeBJ2PyjzQeSNlzoOeQ+Q8ykngkFQ1+bNRNyMDemr1ciT2POgKYK7D8G6QQ6jrc6lu/CVdhrQMaFfDIsLR90Dr0i1s035yc16Tcl+H00BHBrRzXQnR0LuobkbIcVosdXIiiHyG5X5HKvdcMw0zNqD+DTPRAR9QmzakUSEOk+epl/I9fSbTjQxox5qFxMI/AgszBjQqyElyrHqpbOwaa+qYBtTfUItGfMDMrAGa6RrISqlqOpFqUkoD2rlxGtGbx0EXZR3PREobeZ4VqbaTK2msbnURvbl7wuABhIcIB3eqbk3KmXQAf+sLoI+PF5sDPTHMklgJt5C2100F7QJKxhXNXNewplVI5bf99oEkK6Bv30PwACVE+99KNDBqBbSz/gGisVbAfVfQzBUiL9crC/edv/Ph6BWIxp4xhe/vG+RmfzBtIofxbobCW+wPE22h1SbZQsEIn370Mzs+/IlQMGIKkWn8KLY4A+pfWwV4TTL1Xg+gMUVjSm9vwBQg03jvCONt2VYgYvTXByiakY+4BHEJRTPyTcOyEB/PGHeItX3VLuAp01T9fYNYlov8gvTOe5rx30lV8/r/P8RfiZVSJxfsaYVTnBTOTrxSeudH+yGenxHR3ZCkMmAbvDclqVZA0v9SnyDZDOjliQIxVzxjvAHF2MBQKMJQyPkPWMZ5bIzx30JiZiAYDPPlx4dRVVY/+TBzyorMAe5Q94VeGncfx7JcPLdlOW63QZ/Axmg7xK4/TIvHojECA0F2ft3CqX+6nXADcPKvi+z6poVbgRDRSAzUMNDGaDsDOY0mOTyeXDZuqmV6UT6xaIwD+1o56GvjVmBozNjAQIjmva1839hGLBqjqLiApzc/ittj2qWJZxx9nW5f1W56HxocDLNv5zEuXbwOgNuTS83SchY/soA823YYCkU4cfQMx4+cYSgUBmDu/cWsWV+Dx5NrCI9fqprj7kIJDNR9APqKacZoVDnWcpqWXzuIRWMAeKbkUTJraty8q1f6CQWHwV2Wi2WPealZWo5lOeqtbZOq5jdSGxjuAXUAlpPMvT0Bjv5+mo72f2+D2uWZkkelt5QlyyooKnZ8AYyiVoVUN55LaYDhbfQJ8KLTCgCq0H3hOpe6e7ncfQOXS5g1u5C5ZTOYU1aEpN9O3iFVzS/ZHyY2cHZdKaHgWcCTdrnsKkhOzjyp8F21DyT8p14W7LkMsuOuoJlpeyJ4UvaF8t1vAkfGk8pQx3AXb002mLq16N8wk9hAC0LluKCNKemiwFoiZb6epDPGSqFdaysJD7VMQHO3B8taMlaHOvkWGpGU7+1ErRqUtqzipdaf5OUuNmmvj2kAQKobz1E4uxbYnxW8lMU4QL5nqb2BlXy6A6mq0F73LML7QHHakInVA7yOt+kLETG92qX5ku9iQzEDkW3Apiy8qlXgKwpyXk11WJMps9es/oZaNPoyqisRnN0NlAAiPyDWdvH6fkuXIYsvulfVo9KAaDVQiDId4b4R2CuI9IHeAP7GJT5Z1HQwW7UnNakM9B8rRMuSDgp9tgAAAABJRU5ErkJggg==',
  'base64',
);

interface SendBody {
  text: string;
  editorType?: string;
  title?: string;
  mentions?: Array<{ id: string; name: string; isAll?: boolean }>;
  emojis?: Array<{ key: string; label: string }>;
  attachments?: Array<{ name: string; inlineId?: string }>;
}

describe('unified history composer in Chromium', () => {
  let browser: Browser;
  let page: Page;
  let bundle: string;
  let sends: SendBody[];
  let sendUrls: string[];
  let memberBodies: Array<Record<string, unknown>>;
  let delayedMemberSessions: Set<string>;
  let memberDelayResolvers: Map<string, () => void>;
  let errors: string[];

  beforeAll(async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import MarkdownIt from 'markdown-it';
          import { UserBridgeComposer } from './src/dashboard/web/session-history/UserBridgeComposer.tsx';
          import { readComposerDocument } from './src/dashboard/web/session-history/composer-document.ts';
          const privateCalls = [];
          window.__privateCalls = privateCalls;
          window.__readComposerDocument = readComposerDocument;
          const md = new MarkdownIt();
          window.__mdCodeRoundTrip = (text) => {
            const tokens = md.parse(text, {});
            const inlineCodes = [];
            const blocks = [];
            for (const token of tokens) {
              if (token.type === 'inline') {
                for (const child of token.children ?? []) {
                  if (child.type === 'code_inline') inlineCodes.push(child.content);
                }
              }
              if (token.type === 'fence' || token.type === 'code_block') {
                blocks.push({ type: token.type, content: token.content });
              }
            }
            return { inlineCodes, blocks };
          };
          const history = {
            view: {
              revision: 'rev-browser', canAgentPublish: true, busy: true,
              active: { question: 'Current background turn', queued: 2, target: 'thread-target', replyDestination: 'thread' },
              turns: [],
            },
            notes: [], sending: false, error: '',
            request: async (...args) => { privateCalls.push(args); return true; },
          };
          function Fixture() {
            const [replyTo, setReplyTo] = useState(null);
            const [optimistic, setOptimistic] = useState(null);
            const [sessionId, setSessionId] = useState('session-browser');
            window.__setComposerSession = setSessionId;
            return <main className="browser-history-modal">
              <header><strong>Session history</strong><span>真人桥接</span></header>
              <section className="browser-message"><b>Assistant bot</b><p>Review the current session and reply when ready.</p>
                <button data-testid="set-quote" onClick={() => setReplyTo({ messageId: 'om_parent', senderName: 'Peer', summary: 'Quoted history message' })}>引用回复</button>
              </section>
              {optimistic && <section className="browser-message" data-testid="optimistic-message">{optimistic.content}</section>}
              <div className="history-modal-footer"><UserBridgeComposer
                sessionId={sessionId} open assistantEnabled assistantOwnerActions assistantHistory={history}
                replyTo={replyTo} onReplyTargetChange={setReplyTo}
                onMessageSent={setOptimistic} refreshDelaysMs={[5000]}
              /></div>
            </main>;
          }
          createRoot(document.getElementById('root')).render(<Fixture />);
        `,
      },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      loader: { '.css': 'empty' },
    });
    bundle = result.outputFiles[0].text;
    const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
      ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox'],
    });
  }, 60_000);

  beforeEach(async () => {
    sends = [];
    sendUrls = [];
    memberBodies = [];
    delayedMemberSessions = new Set();
    memberDelayResolvers = new Map();
    errors = [];
    page = await browser.newPage({ viewport: { width: 1040, height: 760 } });
    page.setDefaultTimeout(5_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route(`${ORIGIN}/**`, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<meta charset="utf-8"><meta name="botmux-csrf" content="browser-csrf"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
        });
      }
      if (url.pathname === '/entry.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle });
      if (url.pathname === '/fixture.css') {
        // 非文本断言：真实组件与设计 token 只作为 Chromium 渲染夹具，本文件不断言其源码文本。
        const css = [
          'src/dashboard/web/design-tokens.css',
          'src/dashboard/web/session-history/UserBridgeComposer.css',
        ].map(file => readFileSync(file, 'utf8')).join('\n');
        return route.fulfill({
          contentType: 'text/css',
          body: `${css}\n`
            + 'body{margin:0;background:var(--bg);font-family:var(--font);color:var(--fg)}'
            + '.browser-history-modal{box-sizing:border-box;width:760px;max-width:calc(100vw - 32px);min-height:560px;margin:24px auto;border:1px solid var(--border);border-radius:16px;background:var(--surface);box-shadow:var(--shadow);overflow:visible}'
            + '.browser-history-modal>header{display:flex;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--border)}'
            + '.browser-history-modal>header span{color:var(--muted);font-size:12px}.browser-message{margin:18px 22px;padding:12px 14px;border-radius:10px;background:var(--surface-muted)}'
            + '.browser-message p{margin:6px 0 10px;color:var(--muted)}.browser-message button{border:0;background:transparent;color:var(--accent);cursor:pointer}'
            + '@media(max-width:600px){.browser-history-modal{margin:10px auto;min-height:520px}}',
        });
      }
      if (url.pathname === '/api/im-user-bridge/status') {
        const statusSession = url.searchParams.get('sessionId') ?? 'session-browser';
        const fullBridge = {
          pluginId: 'bridge-browser', displayName: 'User bridge', platform: 'lark', ready: true, authenticated: true,
          capabilities: ['status', 'send'], user: { id: 'user-browser', name: 'Operator' },
          features: {
            image: true, file: true, quote: true, mentions: true, emojis: true,
            richText: true, postTitle: true, inlineImages: true,
            endpoints: {
              members: '/botmux/im-user-bridge/members', emojis: '/botmux/im-user-bridge/emojis',
              media: '/botmux/im-user-bridge/emoji-media',
            },
          },
        };
        let sessionContext: Record<string, unknown> = {
          supported: true, platform: 'lark', scope: 'chat', chatType: 'group', chatMode: 'group',
          requireMention: true, botName: 'Assistant bot', canSend: true,
        };
        let bridges: unknown[] = [fullBridge];
        if (statusSession === 'session-nomention') {
          sessionContext = { ...sessionContext, requireMention: false };
        } else if (statusSession === 'session-otherbot') {
          sessionContext = { ...sessionContext, requireMention: false };
        } else if (statusSession === 'session-plainpaste') {
          // Mentions supported but richText is not: paste must degrade to plain text.
          bridges = [{ ...fullBridge, features: { mentions: true, endpoints: { members: '/botmux/im-user-bridge/members' } } }];
        }
        return route.fulfill({ json: { ok: true, available: true, bridges, sessionContext } });
      }
      if (url.pathname === '/api/im-user-bridge/members') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        memberBodies.push(body);
        const sessionId = String(body.sessionId ?? '');
        if (delayedMemberSessions.has(sessionId)) {
          await new Promise<void>(resolve => memberDelayResolvers.set(sessionId, resolve));
        }
        const sessionMember = sessionId === 'session-one'
          ? { id: 'ou_old', name: 'Old Session Member', kind: 'user' }
          : sessionId === 'session-two'
            ? { id: 'ou_new', name: 'New Session Member', kind: 'user' }
            : { id: 'ou_two', name: 'Member Two', enName: 'MemberTwo', pinyin: 'membertwo', kind: 'user' };
        return route.fulfill({ json: {
          ok: true,
          members: [
            { id: 'ou_bot', name: 'Assistant bot', kind: 'bot', pinyin: 'assistantbot' },
            { id: 'ou_other_bot', name: 'Other bot', kind: 'bot' },
            { id: 'ou_samename', name: 'Assistant bot', kind: 'user' },
            sessionMember,
            { id: 'ou_three', name: 'Member Three', enName: 'MemberThree', pinyin: 'memberthree', kind: 'user' },
          ],
          supportsMentionAll: true,
        } });
      }
      if (url.pathname === '/api/im-user-bridge/emojis') {
        const emojis = ['smile', 'laugh', 'joy', 'wink', 'thinking', 'thumbsup', 'clap', 'heart', 'party', 'fire', 'rocket', 'eyes']
          .map((name, index) => ({ key: `emoji_${name}.png`, label: `表情${index + 1}` }));
        return route.fulfill({ json: { ok: true, emojis, groups: [{ id: '常用', keys: emojis.map(emoji => emoji.key) }] } });
      }
      if (url.pathname === '/api/im-user-bridge/emoji-media') {
        return route.fulfill({ contentType: 'image/png', body: EMOJI_FIXTURE_PNG, headers: { 'cache-control': 'private, max-age=86400' } });
      }
      if (url.pathname.match(/^\/api\/sessions\/[^/]+\/send-as-user$/)) {
        sends.push(route.request().postDataJSON() as SendBody);
        sendUrls.push(url.pathname);
        return route.fulfill({ json: { ok: true, messageId: `om_browser_${sends.length}`, senderName: 'Operator', sentAt: Date.now() } });
      }
      return route.fulfill({ status: 404, json: { ok: false, code: 'unexpected_route' } });
    });
    await page.goto(ORIGIN);
    await page.getByTestId('user-bridge-input').waitFor();
  });

  afterEach(async () => {
    expect(errors).toEqual([]);
    await page?.close();
  });
  afterAll(async () => { await browser?.close(); });

  async function selectMention(id = 'ou_bot'): Promise<void> {
    await page.getByTestId('toggle-mention').click();
    await page.getByTestId('mention-panel').waitFor();
    await page.getByTestId(`mention-option-${id}`).click();
  }

  it('sends mention pills, native emoji, Post formatting, and inline image anchors in one message', async () => {
    const editor = page.getByTestId('user-bridge-input');
    await editor.fill('Hello ');
    await selectMention();
    await playwrightExpect(editor.locator('.ub-mention-pill')).toHaveText('@Assistant bot');
    await editor.pressSequentially(' please review');

    await page.getByTestId('toggle-emoji').click();
    await page.getByRole('button', { name: '插入表情 表情1', exact: true }).click();
    await playwrightExpect(editor.locator('.ub-emoji-token')).toHaveText('[表情1]');

    await editor.evaluate(element => {
      const textNode = Array.from(element.childNodes).find(node => node.nodeType === Node.TEXT_NODE && node.nodeValue?.includes('please review'));
      if (!textNode) throw new Error('format target missing');
      const offset = textNode.nodeValue!.indexOf('please');
      const range = document.createRange();
      range.setStart(textNode, offset);
      range.setEnd(textNode, offset + 'please'.length);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.getByTestId('toggle-format').click();
    await page.getByTestId('format-bold').click();
    await playwrightExpect(editor.locator('strong, b')).toContainText('please');

    await page.getByTestId('toggle-expanded').click();
    await page.getByTestId('post-title-input').fill('Review update');
    await editor.click();
    await editor.evaluate((element, encoded) => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'diagram.png', { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, PIXEL_PNG.toString('base64'));
    await playwrightExpect(page.getByTestId('user-bridge-attachment')).toHaveCount(1);
    await playwrightExpect(editor.locator('[data-inline-id]')).toHaveCount(1);

    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    const body = sends[0];
    expect(body.editorType).toBe('post');
    expect(body.title).toBe('Review update');
    expect(body.mentions).toContainEqual({ id: 'ou_bot', name: 'Assistant bot' });
    expect(body.emojis).toContainEqual({ key: 'emoji_smile.png', label: '表情1' });
    expect(body.text).toContain('@Assistant bot');
    expect(body.text).toContain('[表情1]');
    expect(body.text).toContain('**please**');
    const inlineId = body.attachments?.[0].inlineId;
    // The composer must emit an RFC-4122 UUIDv4 (the non-secure http test
    // origin exercises the getRandomValues fallback, not crypto.randomUUID).
    expect(inlineId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body.text).toContain(`￼${inlineId}￼`);
    expect(memberBodies[0]).toEqual({ sessionId: 'session-browser', pluginId: 'bridge-browser', limit: 30 });
    await playwrightExpect(page.getByTestId('optimistic-message')).toBeVisible();
  });

  it('deletes a mention atomically, guards IME Enter, and closes Escape layers in order', async () => {
    const editor = page.getByTestId('user-bridge-input');
    await selectMention();
    await playwrightExpect(editor.locator('.ub-mention-pill')).toHaveCount(1);
    await editor.press('Backspace');
    await editor.press('Backspace');
    await playwrightExpect(editor.locator('.ub-mention-pill')).toHaveCount(0);
    await playwrightExpect(editor).not.toContainText('@Assistant');

    await page.getByTestId('quick-mention-bot').click();
    await playwrightExpect(editor.locator('.ub-mention-pill')).toHaveText('@Assistant bot');
    await playwrightExpect(page.getByTestId('mention-panel')).toHaveCount(0);
    await editor.fill('');
    await editor.pressSequentially('@Ass');
    await page.getByTestId('mention-panel').waitFor();
    await page.getByTestId('mention-search').fill('Assistant');
    await page.getByTestId('mention-option-ou_bot').click();
    await playwrightExpect(editor).toHaveText('@Assistant bot ');
    await playwrightExpect(editor).not.toContainText('@Ass@');

    await editor.fill('');
    await page.getByTestId('toggle-mention').click();
    await page.getByTestId('mention-panel').waitFor();
    await editor.evaluate(element => {
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '中' }));
      element.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true,
      }));
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    });
    await playwrightExpect(editor.locator('.ub-mention-pill')).toHaveCount(0);
    expect(sends).toHaveLength(0);
    await editor.press('Escape');

    await page.getByTestId('set-quote').click();
    await page.getByTestId('toggle-expanded').click();
    await page.getByTestId('toggle-emoji').click();
    await editor.press('Escape');
    await playwrightExpect(page.getByTestId('emoji-panel')).toHaveCount(0);
    await playwrightExpect(page.getByTestId('post-title-input')).toBeVisible();
    await editor.press('Escape');
    await playwrightExpect(page.getByTestId('post-title-input')).toHaveCount(0);
    await playwrightExpect(page.getByTestId('user-bridge-reply')).toBeVisible();
    await editor.press('Escape');
    await playwrightExpect(page.getByTestId('user-bridge-reply')).toHaveCount(0);
  });

  it('ignores late member responses from a previous session', async () => {
    delayedMemberSessions.add('session-one');
    await page.evaluate(() => (window as any).__setComposerSession('session-one'));
    await page.getByTestId('user-bridge-input').waitFor();
    await page.getByTestId('toggle-mention').click();
    await expect.poll(() => memberBodies.some(body => body.sessionId === 'session-one')).toBe(true);

    await page.evaluate(() => (window as any).__setComposerSession('session-two'));
    await page.getByTestId('user-bridge-input').waitFor();
    await page.getByTestId('toggle-mention').click();
    await page.getByTestId('mention-option-ou_new').waitFor();
    memberDelayResolvers.get('session-one')?.();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

    await playwrightExpect(page.getByTestId('mention-option-ou_new')).toHaveCount(1);
    await playwrightExpect(page.getByTestId('mention-option-ou_old')).toHaveCount(0);
    await page.getByTestId('mention-option-ou_new').click();
    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    expect(sendUrls[0]).toBe('/api/sessions/session-two/send-as-user');
    expect(sends[0].text).toBe('@New Session Member');
    expect(sends[0].mentions).toEqual([{ id: 'ou_new', name: 'New Session Member' }]);
    expect(memberBodies.map(body => body.sessionId)).toEqual(['session-one', 'session-two']);
  });

  it('preserves both drafts and inline anchors across mode switches', async () => {
    const editor = page.getByTestId('user-bridge-input');
    await editor.fill('Bridge draft');
    await editor.evaluate((element, encoded) => {
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], 'draft.png', { type: 'image/png' }));
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, PIXEL_PNG.toString('base64'));
    await playwrightExpect(editor.locator('[data-inline-id]')).toHaveCount(1);

    await page.getByTestId('mode-assistant').click();
    await playwrightExpect(editor).not.toBeVisible();
    await page.locator('#history-assistant-input').fill('Private draft');
    await page.getByTestId('mode-bridge').click();
    await playwrightExpect(editor).toBeVisible();
    await playwrightExpect(editor).toContainText('Bridge draft');
    await playwrightExpect(editor.locator('[data-inline-id]')).toHaveCount(1);
    await playwrightExpect(page.getByTestId('user-bridge-send')).toBeEnabled();
    await page.getByTestId('mode-assistant').click();
    await playwrightExpect(page.locator('#history-assistant-input')).toHaveValue('Private draft');

    await page.getByTestId('mode-bridge').click();
    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    expect(sends[0].text).toContain('Bridge draft');
    expect(sends[0].attachments?.[0].inlineId).toBeTruthy();
  });

  it('switches private mode in the same shell and captures light/dark visual states', async () => {
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${theme}-compact.png`), fullPage: true });
      await page.getByTestId('toggle-mention').click();
      await page.getByTestId('mention-option-ou_bot').waitFor();
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${theme}-mentions.png`), fullPage: true });
      await page.getByTestId('user-bridge-input').press('Escape');
      await page.getByTestId('toggle-emoji').click();
      await page.getByRole('button', { name: '插入表情 表情1', exact: true }).waitFor();
      await expect.poll(() => page.locator('.ub-emoji-option img').evaluateAll(images => (
        images.length > 0 && images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)
      ))).toBe(true);
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${theme}-emojis.png`), fullPage: true });
      await page.getByTestId('user-bridge-input').press('Escape');
      await page.getByTestId('toggle-expanded').click();
      await page.getByTestId('post-title-input').fill('Session summary');
      await page.getByTestId('user-bridge-input').fill('Formatted **Post** draft');
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${theme}-post.png`), fullPage: true });
      await page.getByTestId('toggle-expanded').click();
      await page.getByTestId('mode-assistant').click();
      await playwrightExpect(page.getByTestId('assistant-editor')).toBeVisible();
      await playwrightExpect(page.getByTestId('user-bridge-input')).not.toBeVisible();
      await page.locator('#history-assistant-input').fill('Private context');
      await page.screenshot({ path: join(SCREENSHOT_DIR, `${theme}-private.png`), fullPage: true });
      await page.getByRole('button', { name: '加入队列', exact: true }).click();
      await page.getByTestId('mode-bridge').click();
      await playwrightExpect(page.getByTestId('private-queue-strip')).toBeVisible();
    }
    const privateCalls = await page.evaluate(() => (window as any).__privateCalls);
    expect(privateCalls.length).toBe(2);
    expect(privateCalls[0][0]).toBe('append');
    expect(privateCalls[0][1].text).toBe('Private context');

    await page.setViewportSize({ width: 390, height: 740 });
    await page.screenshot({ path: join(SCREENSHOT_DIR, 'mobile-compact.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  it('does not enable legacy mentionBot when selecting a human sharing the bot name', async () => {
    await page.evaluate(() => (window as any).__setComposerSession('session-nomention'));
    await page.getByTestId('user-bridge-input').waitFor();
    await page.getByTestId('toggle-mention').click();
    await page.getByTestId('mention-option-ou_samename').waitFor();
    await page.getByTestId('mention-option-ou_samename').click();
    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    expect(sendUrls[0]).toBe('/api/sessions/session-nomention/send-as-user');
    expect(sends[0].mentionBot).toBe(false);
    expect(sends[0].mentions).toContainEqual({ id: 'ou_samename', name: 'Assistant bot' });
    expect(sends[0].mentions).not.toContainEqual(expect.objectContaining({ id: 'ou_bot' }));
  });

  it('pastes plain text only for a mentions-only bridge without richText', async () => {
    await page.evaluate(() => (window as any).__setComposerSession('session-plainpaste'));
    const editor = page.getByTestId('user-bridge-input');
    await editor.waitFor();
    await editor.click();
    await editor.evaluate((element) => {
      const dt = new DataTransfer();
      dt.setData('text/html', '<b>pasted bold</b>');
      dt.setData('text/plain', 'pasted bold');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await playwrightExpect(editor).toHaveText('pasted bold');
    await playwrightExpect(editor.locator('strong, b')).toHaveCount(0);
    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    expect(sends[0].editorType).toBeUndefined();
    expect(sends[0].text).toBe('pasted bold');
    expect(sends[0].text).not.toContain('**');
  });

  it('does not enable the current-bot legacy mention when selecting another bot', async () => {
    await page.evaluate(() => (window as any).__setComposerSession('session-otherbot'));
    await page.getByTestId('user-bridge-input').waitFor();
    await page.getByTestId('toggle-mention').click();
    await page.getByTestId('mention-option-ou_other_bot').waitFor();
    await page.getByTestId('mention-option-ou_other_bot').click();
    await page.getByTestId('user-bridge-send').click();
    await expect.poll(() => sends.length).toBe(1);
    expect(sendUrls[0]).toBe('/api/sessions/session-otherbot/send-as-user');
    expect(sends[0].mentionBot).toBe(false);
    expect(sends[0].mentions).toContainEqual({ id: 'ou_other_bot', name: 'Other bot' });
    expect(sends[0].mentions).not.toContainEqual(expect.objectContaining({ id: 'ou_bot' }));
  });

  it('round-trips code spans and fenced blocks through a real Markdown parser', async () => {
    const result = await page.evaluate(() => {
      const read = (window as any).__readComposerDocument as (root: ParentNode) => { text: string };
      const roundTrip = (window as any).__mdCodeRoundTrip as (text: string) => {
        inlineCodes: string[];
        blocks: Array<{ type: string; content: string }>;
      };
      const bt = String.fromCharCode(96);
      // Note: a whitespace-only code node is intentionally not wrapped by
      // applyMarks (its blank-text guard), so the byte-round-trip cases here
      // are the non-blank edge contents that can arise from a real selection.
      const inlineCases = ['a' + bt + 'b', bt + 'a', 'a' + bt, bt, ' a ', '  a  '];
      const inline = inlineCases.map((input) => {
        const node = document.createElement('div');
        const code = document.createElement('code');
        code.textContent = input;
        node.appendChild(code);
        const wire = read(node).text;
        const parsed = roundTrip(wire);
        return { input, wire, code: parsed.inlineCodes[0] ?? null };
      });
      const blockCode = 'before\n' + bt.repeat(3) + '\nafter';
      const blockNode = document.createElement('div');
      const pre = document.createElement('pre');
      pre.textContent = blockCode;
      blockNode.appendChild(pre);
      const blockWire = read(blockNode).text;
      const blockParsed = roundTrip(blockWire);
      const blankNode = document.createElement('div');
      const blankPre = document.createElement('pre');
      blankPre.textContent = 'a\n\n\nb';
      blankNode.appendChild(blankPre);
      const blankWire = read(blankNode).text;
      const blankParsed = roundTrip(blankWire);
      // Mixed document: an inline code whose delimiter is three backticks sits
      // in its own paragraph right before a <pre> with blank lines. The
      // normalizer must not mistake the inline fence for a block fence.
      const mixedNode = document.createElement('div');
      const mixedP = document.createElement('p');
      const mixedCode = document.createElement('code');
      mixedCode.textContent = 'a' + bt.repeat(2) + 'b';
      mixedP.appendChild(mixedCode);
      const mixedPre = document.createElement('pre');
      mixedPre.textContent = 'x\n\n\ny';
      mixedNode.appendChild(mixedP);
      mixedNode.appendChild(mixedPre);
      const mixedWire = read(mixedNode).text;
      const mixedParsed = roundTrip(mixedWire);
      return {
        inline, blockWire, blocks: blockParsed.blocks,
        blankBlocks: blankParsed.blocks,
        mixed: { wire: mixedWire, inlineCodes: mixedParsed.inlineCodes, blocks: mixedParsed.blocks },
      };
    });
    for (const item of result.inline) {
      expect(item.code, `inline round-trip for ${JSON.stringify(item.input)} wire=${item.wire}`).toBe(item.input);
    }
    expect(result.blockWire).toContain('````');
    const fences = result.blocks.filter(block => block.type === 'fence');
    expect(fences).toHaveLength(1);
    expect(fences[0].content.replace(/\n+$/, '')).toBe('before\n```\nafter');
    const blankFences = result.blankBlocks.filter(block => block.type === 'fence');
    expect(blankFences).toHaveLength(1);
    expect(blankFences[0].content.replace(/\n+$/, '')).toBe('a\n\n\nb');
    expect(result.mixed.inlineCodes).toContain('a``b');
    const mixedFences = result.mixed.blocks.filter(block => block.type === 'fence');
    expect(mixedFences).toHaveLength(1);
    expect(mixedFences[0].content.replace(/\n+$/, '')).toBe('x\n\n\ny');
  });
});
