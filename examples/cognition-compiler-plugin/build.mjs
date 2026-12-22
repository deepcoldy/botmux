#!/usr/bin/env node
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, '../..');
const distDir = join(root, 'dist');
const require = createRequire(import.meta.url);

function loadEsbuild() {
  try {
    return require('esbuild');
  } catch {
    return require(join(repoRoot, 'node_modules', 'esbuild'));
  }
}

const esbuild = loadEsbuild();

rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(distDir, 'service'), { recursive: true });
mkdirSync(join(distDir, 'cli'), { recursive: true });
mkdirSync(join(distDir, 'observations'), { recursive: true });
mkdirSync(join(distDir, 'card-actions'), { recursive: true });

// Keep Node ESM resolution intact even when Botmux copies `dist/` standalone into ~/.botmux/plugins/<id>/dist.
writeFileSync(join(distDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`, 'utf8');

const commonBuildOptions = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  logLevel: 'info',
};

await esbuild.build({
  ...commonBuildOptions,
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: join(distDir, 'service', 'index.js'),
  banner: { js: '#!/usr/bin/env node' },
});
chmodSync(join(distDir, 'service', 'index.js'), 0o755);

await esbuild.build({
  ...commonBuildOptions,
  entryPoints: [join(root, 'src', 'cli.ts')],
  outfile: join(distDir, 'cli', 'index.js'),
  banner: { js: '#!/usr/bin/env node' },
});
chmodSync(join(distDir, 'cli', 'index.js'), 0o755);

// Optional T4 eval module (built only when present in the tree).
const evalTsEntry = join(root, 'eval', 'index.ts');
const evalJsEntry = join(root, 'eval', 'index.js');
let builtEval = false;
if (existsSync(evalTsEntry)) {
  mkdirSync(join(distDir, 'eval'), { recursive: true });
  await esbuild.build({
    ...commonBuildOptions,
    entryPoints: [evalTsEntry],
    outfile: join(distDir, 'eval', 'index.js'),
  });
  builtEval = true;
} else if (existsSync(evalJsEntry)) {
  mkdirSync(join(distDir, 'eval'), { recursive: true });
  copyFileSync(evalJsEntry, join(distDir, 'eval', 'index.js'));
  builtEval = true;
}

// Optional T5 web UI assets (copied only when present).
const webDistIndex = join(root, 'web', 'dist', 'index.html');
const webRootIndex = join(root, 'web', 'index.html');
let copiedWeb = false;
if (existsSync(webDistIndex)) {
  cpSync(join(root, 'web', 'dist'), join(distDir, 'web'), { recursive: true });
  copiedWeb = true;
} else if (existsSync(webRootIndex)) {
  cpSync(join(root, 'web'), join(distDir, 'web'), {
    recursive: true,
    filter: (src) => basename(src) !== 'node_modules' && basename(src) !== '.git',
  });
  copiedWeb = true;
}

// Stock Botmux 3.79.0 convention-scanner allows ONLY the 4 stock observation sources.
// The HTTP handler (POST /observations) also accepts `trace.settled` when PR-A is installed.
const observationsManifest = {
  schemaVersion: 1,
  endpoint: '/observations',
  sources: ['im.message', 'vc.meeting', 'schedule.run', 'trigger.result'],
  includeTextPreview: false,
  maxBatchSize: 16,
};
writeFileSync(
  join(distDir, 'observations', 'index.json'),
  `${JSON.stringify(observationsManifest, null, 2)}\n`,
  'utf8',
);

const cardActionsManifest = {
  schemaVersion: 1,
  microFeedback: true,
  endpoint: '/card-actions',
};
writeFileSync(
  join(distDir, 'card-actions', 'index.json'),
  `${JSON.stringify(cardActionsManifest, null, 2)}\n`,
  'utf8',
);

const cliCommandsManifest = {
  schemaVersion: 1,
  commands: [
    {
      name: 'cognition-compiler',
      description: 'Cognition Compiler CLI (status | compile | lint | loops | eval | export-trace | import-trace)',
    },
    { name: 'cognition-compiler:status', description: 'Show cognition compiler status and wiki health' },
    { name: 'cognition-compiler:compile', description: 'Run a single-writer dual-track wiki compile pass' },
    { name: 'cognition-compiler:lint', description: 'Run deterministic wiki lint gate' },
    { name: 'cognition-compiler:loops', description: 'List tracked OpenLoops' },
    { name: 'cognition-compiler:eval', description: 'Run offline A/B eval benchmark' },
    { name: 'cognition-compiler:export-trace', description: 'Export a redacted TraceBundleV1 file' },
    { name: 'cognition-compiler:import-trace', description: 'Verify and import a TraceBundleV1 file' },
  ],
};
writeFileSync(
  join(distDir, 'cli', 'commands.json'),
  `${JSON.stringify(cliCommandsManifest, null, 2)}\n`,
  'utf8',
);

console.log(
  JSON.stringify({
    ok: true,
    pluginId: 'cognition-compiler',
    distDir,
    evalBundled: builtEval,
    webCopied: copiedWeb,
  }),
);
