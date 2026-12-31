import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import type { StreamStatus } from '../src/types.js';
import type { HistoryCardData } from '../src/dashboard/web/session-history/types.js';

// 非文本断言：真实 builder JSON + 生产 FeishuCardRenderer 在 Chromium 中渲染；
// 截图只使用虚构来源、提问与错误码，不含 token、内部域名或内部终端内容。
const css = ['style.css', 'design-tokens.css', 'session-history/session-history.css'].map(file =>
  readFileSyncText(new URL(`../src/dashboard/web/${file}`, import.meta.url))).join('\n');

function readFileSyncText(url: URL): string {
  return readFileSync(url, 'utf8');
}

const OWNER_SSO_URL = 'https://t-m1.example.com/s/sess-owner?twinTurn=om_personal_turn';

function ownerCard(status: StreamStatus, delivery?: { status: 'delivered' | 'failed'; reason?: string }): HistoryCardData {
  const raw = JSON.parse(buildStreamingCard(
    {
      sessionId: 'sess-owner',
      personalSubstituteOwnerDm: {
        chatType: 'group', chatName: 'Example Project Group', senderName: 'Example Sender',
        questionSummary: 'Review the deployment checklist',
      },
    },
    'oc_example_group',
    OWNER_SSO_URL,
    'Example AI Twin',
    '',
    status,
    'claude-code',
    'hidden',
    'owner-card-nonce',
    undefined,
    false,
    false,
    'zh',
    undefined,
    'https://terminal.example/write-secret',
    false,
    undefined,
    undefined,
    undefined,
    delivery ? { ownerDelivery: delivery } : undefined,
  ));
  return {
    schema: '1.0',
    header: { title: raw.header.title.content, template: raw.header.template },
    elements: raw.elements,
  };
}

const cards: Array<{ id: string; title: string; card: HistoryCardData }> = [
  { id: 'om_working', title: '工作中', card: ownerCard('working') },
  { id: 'om_delivered', title: '已以本人身份回复', card: ownerCard('idle', { status: 'delivered' }) },
  { id: 'om_failed', title: '代发失败', card: ownerCard('idle', { status: 'failed', reason: 'delivery_uncertain' }) },
];

let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/personal-owner-dm-card-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="app-root"></div><script>window.__OWNER_DM_CARDS__ = ${JSON.stringify(cards)};</script><script src="/fixture.js"></script></body></html>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executablePath = process.env.BOTMUX_TEST_BROWSER_EXECUTABLE
    ?? ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...(executablePath ? { executablePath } : {}) });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

describe('personal-substitute owner-DM card visual evidence', () => {
  it.each(['light', 'dark'] as const)('renders working, delivered and failed owner cards in %s theme', async theme => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, reducedMotion: 'reduce' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
      await page.goto(origin);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await page.locator('.fh-card').first().waitFor();
      expect(await page.locator('.fh-card').count()).toBe(3);
      const text = await page.locator('main').innerText();
      expect(text).toContain('Example Project Group');
      expect(text).toContain('Example Sender');
      expect(text).toContain('Review the deployment checklist');
      expect(text).toContain('已以本人身份回复');
      expect(text).toContain('代发失败：delivery_uncertain');
      expect(text).not.toContain('write-secret');
      expect(text).not.toContain('terminal.example');
      expect(text).not.toContain('重启');
      expect(text).not.toContain('压缩');
      // The primary terminal control is a direct URL button (no callback),
      // while the suppressed writable URL never reaches the card.
      const workingButtons: any[] = [];
      const collect = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        if ((node as any).tag === 'button') workingButtons.push(node);
        for (const value of Object.values(node as Record<string, unknown>)) {
          if (Array.isArray(value)) value.forEach(collect);
          else if (value && typeof value === 'object') collect(value);
        }
      };
      collect(cards[0]!.card.elements);
      const terminalButton = workingButtons.find(button => button.multi_url);
      expect(terminalButton?.multi_url?.url).toBe(OWNER_SSO_URL);
      expect(terminalButton?.value).toBeUndefined();
      expect(workingButtons[0]?.multi_url?.url).toBe(OWNER_SSO_URL);
      expect(JSON.stringify(cards[0]!.card)).not.toContain('write-secret');
      expect(errors).toEqual([]);

      const output = process.env.BOTMUX_PERSONAL_SUBSTITUTE_SCREENSHOT_DIR;
      if (output) {
        mkdirSync(output, { recursive: true });
        await page.screenshot({
          path: join(output, `owner-dm-working-delivered-failed-${theme}.png`),
          fullPage: true,
          animations: 'disabled',
        });
      }
    } finally {
      await page.close();
    }
  });
});
