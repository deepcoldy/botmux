import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {build} from 'esbuild';
import {createServer, type Server} from 'node:http';
import {readFileSync} from 'node:fs';
import {chromium, type Browser, type Page} from 'playwright';

// 非文本断言：用生产 style.css + 真实 Bot 档案头胶囊夹具，断言动作按钮的计算几何。
// 守的是一个真实级联回归：后置的通用 `.page :where(button:not(...))` 与单类
// `.bd-meta-chip-action` 同特异性且更靠后，会用 min-height/padding 把紧凑文字
// 动作撑成 32px 通用按钮；只有把选择器提到 `.bd-meta-chip .bd-meta-chip-action`
// 并显式 min-height:0 才能压过。读 computed style，不读源码文本。
const css = ['style.css', 'design-tokens.css'].map(file =>
  readFileSync(new URL(`../src/dashboard/web/${file}`, import.meta.url), 'utf8')).join('\n');
let server: Server;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/dashboard-meta-chip-browser.tsx'],
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    loader: {'.css': 'empty'}, logLevel: 'silent',
  });
  server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/fixture.js' ? 'application/javascript' : 'text/html');
    res.end(req.url === '/fixture.js'
      ? bundle.outputFiles[0].text
      : `<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><style>${css}</style></head><body><div id="app-root"></div><script src="/fixture.js"></script></body>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  browser = await chromium.launch({headless: true});
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(done => server ? server.close(() => done()) : done());
});

async function openPage(): Promise<Page> {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  await page.goto(origin);
  await page.locator('#case-hosted .bd-meta-chip-action').waitFor();
  return page;
}

describe('dashboard meta chip action geometry', () => {
  it('keeps the chip action compact instead of inheriting the generic .page button size', async () => {
    const page = await openPage();
    try {
      const measure = async (caseId: string) => page.locator(`#${caseId}`).evaluate((root) => {
        const chip = root.querySelector('.bd-meta-chip') as HTMLElement;
        const btn = root.querySelector('.bd-meta-chip-action') as HTMLButtonElement;
        const cs = getComputedStyle(btn);
        return {
          chipHeight: chip.getBoundingClientRect().height,
          btnHeight: btn.getBoundingClientRect().height,
          paddingTop: cs.paddingTop,
          paddingLeft: cs.paddingLeft,
          minHeight: cs.minHeight,
          fontWeight: cs.fontWeight,
        };
      });

      for (const caseId of ['case-hosted', 'case-pending']) {
        const m = await measure(caseId);
        // 紧凑文字动作：约 18–19px 高（10.5px 字 * 1.2 + 上下 3px padding）。
        // 被通用规则撑坏时为 32px、paddingTop 0、minHeight 32px。
        expect(m.btnHeight).toBeLessThan(24);
        expect(m.paddingTop).toBe('3px');
        expect(m.paddingLeft).toBe('7px');
        expect(m.minHeight).toBe('0px');
        expect(m.fontWeight).toBe('800');
        // 胶囊本身维持 24px 档，而不是被 32px 按钮撑到 34px。
        expect(m.chipHeight).toBeLessThanOrEqual(26);
      }
    } finally {
      await page.close();
    }
  });

  it('positive control: the generic .page button rule is active and tall in the same CSS', async () => {
    const page = await openPage();
    try {
      const generic = await page.locator('#case-generic-control button').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {height: r.height, minHeight: getComputedStyle(el).minHeight};
      });
      // 证明不是夹具里根本没有通用按钮规则：普通按钮确实被撑到 ≥30px。
      expect(generic.height).toBeGreaterThanOrEqual(30);
    } finally {
      await page.close();
    }
  });

  it('oncall chip without an action stays at the compact chip height', async () => {
    const page = await openPage();
    try {
      const h = await page.locator('#case-oncall .bd-meta-chip').evaluate(el => el.getBoundingClientRect().height);
      expect(h).toBeLessThanOrEqual(26);
    } finally {
      await page.close();
    }
  });
});
