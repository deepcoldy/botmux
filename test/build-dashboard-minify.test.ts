import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import {
  buildDashboard,
  copyStatic,
  createDashboardBuildOptions,
  transformStaticCss,
} from '../scripts/build-dashboard.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_CSS = `
/* 仪表盘基础变量与布局注释：生产构建时应移除 */
:root {
  --surface-bg: #ffffff;
  --accent-color: #245bdb;
  --panel-gap: 16px;
}

.dashboard-panel {
  /* 背景与间距 */
  background-color: var(--surface-bg);
  color: var(--accent-color);
  padding: 12px 16px 12px 16px;
  font-family: "苹方-简", "PingFang SC", sans-serif;
}

.dashboard-panel::after {
  content: "状态正常";
}

@media (max-width: 768px) {
  .dashboard-panel {
    gap: var(--panel-gap);
    margin: 0px;
  }
}
`;

function createStaticFixture(webSrc: string, styleCss: string, tokensCss: string): void {
  mkdirSync(webSrc, { recursive: true });
  writeFileSync(join(webSrc, 'index.html'), '<!doctype html><meta charset="utf-8">', 'utf8');
  writeFileSync(join(webSrc, 'style.css'), styleCss, 'utf8');
  writeFileSync(join(webSrc, 'design-tokens.css'), tokensCss, 'utf8');
  writeFileSync(join(webSrc, 'brand-logo.png'), Buffer.from('png'));
  writeFileSync(join(webSrc, 'favicon.png'), Buffer.from('png'));
  writeFileSync(join(webSrc, 'apple-touch-icon.png'), Buffer.from('png'));
}

describe('dashboard build UTF-8 output and static CSS minification', () => {
  it('minifies CSS in production mode while preserving rules, CSS variables, media queries, and UTF-8 strings', async () => {
    const minified = await transformStaticCss(SAMPLE_CSS, { minify: true });

    expect(Buffer.byteLength(minified, 'utf8')).toBeLessThan(Buffer.byteLength(SAMPLE_CSS, 'utf8') * 0.7);
    expect(minified).not.toContain('仪表盘基础变量与布局注释');
    expect(minified).not.toContain('背景与间距');
    expect(minified).toMatch(/--surface-bg:\s*#fff(?:fff)?/i);
    expect(minified).toMatch(/--accent-color:\s*#245bdb/i);
    expect(minified).toMatch(/--panel-gap:\s*16px/);
    expect(minified).toContain('var(--surface-bg)');
    expect(minified).toContain('var(--panel-gap)');
    expect(minified).toMatch(/@media\s*\(max-width:\s*768px\)/);
    expect(minified).toContain('状态正常');
    expect(minified).toContain('苹方-简');
  });

  it('preserves raw CSS verbatim when minify is disabled (watch mode)', async () => {
    const output = await transformStaticCss(SAMPLE_CSS, { minify: false });
    expect(output).toBe(SAMPLE_CSS);
  });

  it('copyStatic minifies style.css and design-tokens.css in production and preserves originals in watch mode', async () => {
    const root = makeTempDir('botmux-css-copy-');
    const fixtureSrc = join(root, 'web');
    const prodOut = join(root, 'prod-out');
    const watchOut = join(root, 'watch-out');
    mkdirSync(prodOut, { recursive: true });
    mkdirSync(watchOut, { recursive: true });

    const tokensCss = `
/* Design tokens comment */
:root {
  --brand-primary: #1f2329;
  --radius-md: 8px;
}
`;
    createStaticFixture(fixtureSrc, SAMPLE_CSS, tokensCss);

    const prodStats = await copyStatic({ webSrc: fixtureSrc, outDir: prodOut, minify: true });
    const prodStyle = readFileSync(join(prodOut, 'style.css'), 'utf8');
    const prodTokens = readFileSync(join(prodOut, 'design-tokens.css'), 'utf8');

    expect(prodStyle).not.toContain('仪表盘基础变量与布局注释');
    expect(prodStyle).toContain('var(--surface-bg)');
    expect(prodTokens).not.toContain('Design tokens comment');
    expect(prodTokens).toMatch(/--brand-primary:\s*#1f2329/i);
    expect(prodStats.styleCss.outputBytes).toBe(Buffer.byteLength(prodStyle, 'utf8'));
    expect(prodStats.designTokensCss.outputBytes).toBe(Buffer.byteLength(prodTokens, 'utf8'));
    expect(prodStats.outputBytes).toBeLessThan(prodStats.rawBytes);

    const watchStats = await copyStatic({ webSrc: fixtureSrc, outDir: watchOut, minify: false });
    expect(readFileSync(join(watchOut, 'style.css'), 'utf8')).toBe(SAMPLE_CSS);
    expect(readFileSync(join(watchOut, 'design-tokens.css'), 'utf8')).toBe(tokensCss);
    expect(watchStats.outputBytes).toBe(watchStats.rawBytes);
  });

  it('emits unescaped UTF-8 CJK strings in esbuild JS output via createDashboardBuildOptions', async () => {
    const root = makeTempDir('botmux-utf8-js-');
    const fixtureSrc = join(root, 'web');
    const outDir = join(root, 'out');
    mkdirSync(fixtureSrc, { recursive: true });
    const chineseText = '工作台会话列表与配置中心已就绪';
    writeFileSync(
      join(fixtureSrc, 'app.tsx'),
      `export const banner = ${JSON.stringify(chineseText)};\nconsole.log(banner);\n`,
      'utf8',
    );

    const options = createDashboardBuildOptions({
      webSrc: fixtureSrc,
      outDir,
      watchMode: false,
    });
    await esbuild.build({ ...options, logLevel: 'silent' });

    const builtJs = readFileSync(join(outDir, 'app.js'), 'utf8');
    expect(builtJs).toContain(chineseText);
    expect(builtJs).not.toMatch(/\\u(?:4[e-f]|[5-8][0-9a-f]|9[0-9a-f])[0-9a-f]{2}/i);
  });

  it('builds real dashboard artifacts with UTF-8 zh dictionary and minified static CSS in production vs raw CSS in watch mode', async () => {
    const prodOut = makeTempDir('botmux-dash-prod-');
    const watchOut = makeTempDir('botmux-dash-watch-');

    const prod = await buildDashboard({ clean: true, outDir: prodOut, watchMode: false, logLevel: 'silent' });
    const watch = await buildDashboard({ clean: true, outDir: watchOut, watchMode: true, logLevel: 'silent' });

    const prodZh = readFileSync(prod.audit.dictionaryOutputs.zh, 'utf8');
    const cjkMatches = prodZh.match(/[\u4e00-\u9fff]/g) ?? [];
    const cjkEscapes = prodZh.match(/\\u(?:4[e-f]|[5-8][0-9a-f]|9[0-9a-f])[0-9a-f]{2}/gi) ?? [];
    expect(cjkMatches.length).toBeGreaterThan(10_000);
    expect(cjkEscapes.length).toBe(0);

    const prodStyle = readFileSync(join(prodOut, 'style.css'), 'utf8');
    const watchStyle = readFileSync(join(watchOut, 'style.css'), 'utf8');
    const prodTokens = readFileSync(join(prodOut, 'design-tokens.css'), 'utf8');
    const watchTokens = readFileSync(join(watchOut, 'design-tokens.css'), 'utf8');

    expect(Buffer.byteLength(prodStyle, 'utf8')).toBeLessThan(Buffer.byteLength(watchStyle, 'utf8') * 0.85);
    expect(Buffer.byteLength(prodTokens, 'utf8')).toBeLessThan(Buffer.byteLength(watchTokens, 'utf8') * 0.85);
    expect(prodStyle).toContain('var(--');
    expect(prodStyle).toContain('@media');
    expect(prodTokens).toContain(':root');
    expect(prodTokens).toContain('--');
    expect(watchStyle).toContain('/*');
    expect(prod.staticCss.rawBytes).toBe(
      Buffer.byteLength(watchStyle, 'utf8') + Buffer.byteLength(watchTokens, 'utf8'),
    );
    expect(prod.staticCss.outputBytes).toBe(
      Buffer.byteLength(prodStyle, 'utf8') + Buffer.byteLength(prodTokens, 'utf8'),
    );
    expect(watch.staticCss.outputBytes).toBe(watch.staticCss.rawBytes);
    expect(existsSync(join(watchOut, '.botmux-dashboard-dev'))).toBe(true);
    expect(existsSync(join(prodOut, '.botmux-dashboard-dev'))).toBe(false);
  }, 30_000);
});
