#!/usr/bin/env node
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { build } from 'esbuild';
import { assertSourceBuildAllowed } from './check-bun-version.mjs';

assertSourceBuildAllowed();

const require = createRequire(import.meta.url);

const webSrc = 'src/dashboard/web';
const outDir = 'dist/dashboard-web';
const watchMode = process.argv.includes('--watch') || process.argv.includes('-w') || process.env.BOTMUX_DASHBOARD_WATCH === '1';
const devMarker = join(outDir, '.botmux-dashboard-dev');
const reloadMarker = join(outDir, '.botmux-dashboard-reload');

async function ensureDevReloadMarkers() {
  await mkdir(outDir, { recursive: true });
  await writeFile(devMarker, `pid=${process.pid}\n`);
  if (!existsSync(reloadMarker)) {
    await writeFile(reloadMarker, `${Date.now()}\n`);
  }
}

async function bumpDevReload() {
  await ensureDevReloadMarkers();
  await writeFile(reloadMarker, `${Date.now()}\n`);
}

async function copyIfExists(from, to, options = {}) {
  if (!existsSync(from)) return;
  await cp(from, to, options);
}

async function copyStatic() {
  await Promise.all([
    cp(join(webSrc, 'index.html'), join(outDir, 'index.html')),
    cp(join(webSrc, 'style.css'), join(outDir, 'style.css')),
    cp(join(webSrc, 'design-tokens.css'), join(outDir, 'design-tokens.css')),
    // 「终端」页的 xterm 样式：页面懒加载时以 /assets/xterm.css 挂进来（JS 走 esbuild 分包）。
    cp(require.resolve('@xterm/xterm/css/xterm.css'), join(outDir, 'xterm.css')),
    cp(join(webSrc, 'brand-logo.png'), join(outDir, 'brand-logo.png')),
    cp(join(webSrc, 'favicon.png'), join(outDir, 'favicon.png')),
    cp(join(webSrc, 'apple-touch-icon.png'), join(outDir, 'apple-touch-icon.png')),
    copyIfExists(join(webSrc, 'skins'), join(outDir, 'skins'), { recursive: true }),
  ]);
}

const posix = value => value.replaceAll('\\', '/');

function auditDashboardMetafile(metafile) {
  const outputs = Object.fromEntries(Object.entries(metafile.outputs).map(([path, output]) => [posix(path), output]));
  const dictionaryEntry = locale => posix(join(webSrc, `i18n-${locale}.ts`));
  const dictionaryOutputs = {};
  for (const locale of ['zh', 'en']) {
    const matches = Object.entries(outputs).filter(([, output]) => posix(output.entryPoint ?? '') === dictionaryEntry(locale));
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
      if (!edge.external && edge.kind !== 'dynamic-import') visit(posix(edge.path));
    }
  };
  visit(posix(join(outDir, 'app.js')));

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
        if (!edge.external && edge.kind !== 'dynamic-import') visitDictionary(posix(edge.path));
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

async function buildDashboard({ clean = false } = {}) {
  if (clean) await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const result = await build({
    entryPoints: { app: join(webSrc, 'app.tsx') },
    bundle: true,
    outdir: outDir,
    platform: 'browser',
    format: 'esm',
    splitting: true,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: 'assets/[name]-[hash]',
    minify: !watchMode,
    sourcemap: watchMode ? 'inline' : false,
    target: 'es2022',
    metafile: true,
    logLevel: 'info',
  });
  const audit = auditDashboardMetafile(result.metafile);
  await copyStatic();
  const files = await measureOutputFiles(outDir);
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const maxJs = files.filter(file => file.path.endsWith('.js')).sort((a, b) => b.bytes - a.bytes)[0];
  const eagerJsBytes = [...audit.eager]
    .filter(path => path.endsWith('.js'))
    .reduce((sum, path) => sum + (audit.outputs[path].bytes ?? 0), 0);
  const dictionaryBytes = Object.fromEntries(Object.entries(audit.dictionaryOutputs)
    .map(([locale, path]) => [locale, audit.outputs[path].bytes ?? 0]));
  console.log(`[dashboard:bundle] ${files.length} files/${totalBytes.toLocaleString('en-US')} bytes; `
    + `eager JS ${[...audit.eager].filter(path => path.endsWith('.js')).length}/${eagerJsBytes.toLocaleString('en-US')} bytes; `
    + `max JS ${maxJs?.bytes.toLocaleString('en-US') ?? 0}; lazy zh/en ${dictionaryBytes.zh.toLocaleString('en-US')}/${dictionaryBytes.en.toLocaleString('en-US')}; `
    + 'duplicate lazy CSS 0/0 bytes');
  if (watchMode) {
    await bumpDevReload();
  }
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
  for (const dir of await listDirs(webSrc)) {
    watchers.push(watch(dir, { persistent: true }, (_event, filename) => {
      if (filename && String(filename).startsWith('.')) return;
      onChange();
    }));
  }
  return () => {
    for (const w of watchers) w.close();
  };
}

if (!watchMode) {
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
    void ensureDevReloadMarkers().catch((err) => {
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
