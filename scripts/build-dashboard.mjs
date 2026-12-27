#!/usr/bin/env node
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync, watch } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { assertSourceBuildAllowed } from './check-bun-version.mjs';

assertSourceBuildAllowed();

const require = createRequire(import.meta.url);

const defaultWebSrc = 'src/dashboard/web';
const defaultOutDir = 'dist/dashboard-web';
const defaultWatchMode = process.argv.includes('--watch') || process.argv.includes('-w') || process.env.BOTMUX_DASHBOARD_WATCH === '1';

async function ensureDevReloadMarkers(outDir = defaultOutDir) {
  await mkdir(outDir, { recursive: true });
  const devMarker = join(outDir, '.botmux-dashboard-dev');
  const reloadMarker = join(outDir, '.botmux-dashboard-reload');
  await writeFile(devMarker, `pid=${process.pid}\n`);
  if (!existsSync(reloadMarker)) {
    await writeFile(reloadMarker, `${Date.now()}\n`);
  }
}

async function bumpDevReload(outDir = defaultOutDir) {
  await ensureDevReloadMarkers(outDir);
  await writeFile(join(outDir, '.botmux-dashboard-reload'), `${Date.now()}\n`);
}

async function copyIfExists(from, to, options = {}) {
  if (!existsSync(from)) return;
  await cp(from, to, options);
}

export async function transformStaticCss(css, { minify = true } = {}) {
  if (!minify) return css;
  const result = await esbuild.transform(css, {
    loader: 'css',
    minify: true,
    charset: 'utf8',
  });
  return result.code;
}

export async function copyStaticCss(from, to, { minify = true } = {}) {
  const raw = await readFile(from, 'utf8');
  const output = await transformStaticCss(raw, { minify });
  await writeFile(to, output, 'utf8');
  return {
    rawBytes: Buffer.byteLength(raw, 'utf8'),
    outputBytes: Buffer.byteLength(output, 'utf8'),
  };
}

export async function copyStatic({
  webSrc = defaultWebSrc,
  outDir = defaultOutDir,
  minify = !defaultWatchMode,
} = {}) {
  const [, styleCssStats, tokensCssStats] = await Promise.all([
    cp(join(webSrc, 'index.html'), join(outDir, 'index.html')),
    copyStaticCss(join(webSrc, 'style.css'), join(outDir, 'style.css'), { minify }),
    copyStaticCss(join(webSrc, 'design-tokens.css'), join(outDir, 'design-tokens.css'), { minify }),
    // 「终端」页的 xterm 样式：页面懒加载时以 /assets/xterm.css 挂进来（JS 走 esbuild 分包）。
    cp(require.resolve('@xterm/xterm/css/xterm.css'), join(outDir, 'xterm.css')),
    cp(join(webSrc, 'brand-logo.png'), join(outDir, 'brand-logo.png')),
    cp(join(webSrc, 'favicon.png'), join(outDir, 'favicon.png')),
    cp(join(webSrc, 'apple-touch-icon.png'), join(outDir, 'apple-touch-icon.png')),
    copyIfExists(join(webSrc, 'skins'), join(outDir, 'skins'), { recursive: true }),
  ]);
  return {
    styleCss: styleCssStats,
    designTokensCss: tokensCssStats,
    rawBytes: styleCssStats.rawBytes + tokensCssStats.rawBytes,
    outputBytes: styleCssStats.outputBytes + tokensCssStats.outputBytes,
  };
}

const posix = value => value.replaceAll('\\', '/');
const canonicalPath = value => posix(resolve(value));

export function createDashboardBuildOptions({
  webSrc = defaultWebSrc,
  outDir = defaultOutDir,
  watchMode = defaultWatchMode,
  logLevel = 'info',
} = {}) {
  return {
    entryPoints: { app: join(webSrc, 'app.tsx') },
    bundle: true,
    outdir: outDir,
    platform: 'browser',
    format: 'esm',
    splitting: true,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: 'assets/[name]-[hash]',
    charset: 'utf8',
    minify: !watchMode,
    sourcemap: watchMode ? 'inline' : false,
    target: 'es2022',
    metafile: true,
    logLevel,
  };
}

function auditDashboardMetafile(metafile, { webSrc = defaultWebSrc, outDir = defaultOutDir } = {}) {
  const outputs = Object.fromEntries(Object.entries(metafile.outputs).map(([path, output]) => [
    canonicalPath(path),
    {
      ...output,
      entryPoint: output.entryPoint ? canonicalPath(output.entryPoint) : undefined,
      inputs: output.inputs
        ? Object.fromEntries(Object.entries(output.inputs).map(([inputPath, info]) => [canonicalPath(inputPath), info]))
        : undefined,
      imports: output.imports?.map(edge => ({
        ...edge,
        path: edge.external ? edge.path : canonicalPath(edge.path),
      })),
    },
  ]));
  const dictionaryEntry = locale => canonicalPath(join(webSrc, `i18n-${locale}.ts`));
  const dictionaryOutputs = {};
  for (const locale of ['zh', 'en']) {
    const matches = Object.entries(outputs).filter(([, output]) => (output.entryPoint ?? '') === dictionaryEntry(locale));
    if (matches.length !== 1) throw new Error(`[dashboard:audit] expected one lazy ${locale} dictionary chunk, found ${matches.length}`);
    dictionaryOutputs[locale] = matches[0][0];
  }

  const eager = new Set();
  const visit = path => {
    if (eager.has(path)) return;
    const output = outputs[path];
    if (!output) return;
    eager.add(path);
    for (const edge of output.imports ?? []) {
      if (!edge.external && edge.kind !== 'dynamic-import') visit(edge.path);
    }
  };
  visit(canonicalPath(join(outDir, 'app.js')));

  for (const [locale, dictionaryPath] of Object.entries(dictionaryOutputs)) {
    if (eager.has(dictionaryPath)) throw new Error(`[dashboard:audit] ${locale} dictionary leaked into the eager graph`);
    const opposite = locale === 'zh' ? 'en' : 'zh';
    const languageGraph = new Set();
    const visitDictionary = path => {
      if (languageGraph.has(path)) return;
      const output = outputs[path];
      if (!output) return;
      languageGraph.add(path);
      if (output.inputs?.[dictionaryEntry(opposite)]) {
        throw new Error(`[dashboard:audit] ${locale} cold-load graph contains the ${opposite} dictionary (${path})`);
      }
      for (const edge of output.imports ?? []) {
        if (!edge.external && edge.kind !== 'dynamic-import') visitDictionary(edge.path);
      }
    };
    visitDictionary(dictionaryPath);
    if (languageGraph.has(dictionaryOutputs[opposite])) {
      throw new Error(`[dashboard:audit] ${locale} cold load imports the ${opposite} dictionary chunk`);
    }
  }
  for (const path of eager) {
    for (const locale of ['zh', 'en']) {
      if (outputs[path].inputs?.[dictionaryEntry(locale)]) {
        throw new Error(`[dashboard:audit] ${locale} dictionary source leaked into eager output ${path}`);
      }
    }
  }
  for (const [path, output] of Object.entries(outputs)) {
    if (output.inputs?.[dictionaryEntry('zh')] && output.inputs?.[dictionaryEntry('en')]) {
      throw new Error(`[dashboard:audit] dictionaries share output ${path}; cold loads would fetch both`);
    }
  }
  const duplicateCss = Object.entries(outputs).filter(([path]) => /(?:^|\/)chunks\/[^/]+\.css$/.test(path));
  if (duplicateCss.length) {
    throw new Error(`[dashboard:audit] duplicate lazy CSS outputs: ${duplicateCss.map(([path]) => path).join(', ')}`);
  }
  return { outputs, eager, dictionaryOutputs };
}

async function measureOutputFiles(root) {
  const files = [];
  const visit = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else files.push({ path, bytes: (await stat(path)).size });
    }
  };
  await visit(root);
  return files;
}

export async function buildDashboard({
  clean = false,
  webSrc = defaultWebSrc,
  outDir = defaultOutDir,
  watchMode = defaultWatchMode,
  logLevel = 'info',
} = {}) {
  if (clean) await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const result = await esbuild.build(createDashboardBuildOptions({ webSrc, outDir, watchMode, logLevel }));
  const audit = auditDashboardMetafile(result.metafile, { webSrc, outDir });
  const staticCss = await copyStatic({ webSrc, outDir, minify: !watchMode });
  const files = await measureOutputFiles(outDir);
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const maxJs = files.filter(file => file.path.endsWith('.js')).sort((a, b) => b.bytes - a.bytes)[0];
  const eagerJsBytes = [...audit.eager]
    .filter(path => path.endsWith('.js'))
    .reduce((sum, path) => sum + (audit.outputs[path].bytes ?? 0), 0);
  const dictionaryBytes = Object.fromEntries(Object.entries(audit.dictionaryOutputs)
    .map(([locale, path]) => [locale, audit.outputs[path].bytes ?? 0]));
  const staticCssSummary = watchMode
    ? `${staticCss.outputBytes.toLocaleString('en-US')} bytes (unminified)`
    : `${staticCss.rawBytes.toLocaleString('en-US')}->${staticCss.outputBytes.toLocaleString('en-US')} bytes `
      + `(-${(staticCss.rawBytes - staticCss.outputBytes).toLocaleString('en-US')})`;
  console.log(`[dashboard:bundle] ${files.length} files/${totalBytes.toLocaleString('en-US')} bytes; `
    + `eager JS ${[...audit.eager].filter(path => path.endsWith('.js')).length}/${eagerJsBytes.toLocaleString('en-US')} bytes; `
    + `max JS ${maxJs?.bytes.toLocaleString('en-US') ?? 0}; lazy zh/en ${dictionaryBytes.zh.toLocaleString('en-US')}/${dictionaryBytes.en.toLocaleString('en-US')}; `
    + `static CSS ${staticCssSummary}; `
    + 'duplicate lazy CSS 0/0 bytes');
  if (watchMode) {
    await bumpDevReload(outDir);
  }
  return { audit, files, totalBytes, eagerJsBytes, dictionaryBytes, staticCss };
}

async function listDirs(root) {
  const out = [root];
  let entries = [];
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    out.push(...await listDirs(join(root, entry.name)));
  }
  return out;
}

async function startWatcher(onChange) {
  const watchers = [];
  for (const dir of await listDirs(defaultWebSrc)) {
    watchers.push(watch(dir, { persistent: true }, (_event, filename) => {
      if (filename && String(filename).startsWith('.')) return;
      onChange();
    }));
  }
  return () => {
    for (const w of watchers) w.close();
  };
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  if (!defaultWatchMode) {
    await buildDashboard({ clean: true });
  } else {
    let timer;
    let building = false;
    let pending = false;

    async function rebuild(reason = 'initial') {
      if (building) {
        pending = true;
        return;
      }
      building = true;
      try {
        const started = Date.now();
        await buildDashboard({ clean: reason === 'initial' });
        console.log(`[dashboard:watch] built ${reason} in ${Date.now() - started}ms`);
      } catch (err) {
        console.error('[dashboard:watch] build failed');
        console.error(err);
      } finally {
        building = false;
        if (pending) {
          pending = false;
          void rebuild('pending-change');
        }
      }
    }

    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void rebuild('change'), 120);
    };

    await rebuild('initial');
    const closeWatchers = await startWatcher(schedule);
    console.log('[dashboard:watch] watching src/dashboard/web');
    const markerTimer = setInterval(() => {
      void ensureDevReloadMarkers(defaultOutDir).catch((err) => {
        console.error('[dashboard:watch] failed to refresh dev marker');
        console.error(err);
      });
    }, 1000);
    markerTimer.unref?.();

    const stop = () => {
      clearInterval(markerTimer);
      closeWatchers();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    await new Promise(() => {});
  }
}
