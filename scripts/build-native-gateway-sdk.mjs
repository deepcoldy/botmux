#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSourceBuildAllowed } from './check-bun-version.mjs';

assertSourceBuildAllowed();

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(repoRoot, 'packages', 'native-gateway-sdk');
const sourceDir = join(packageDir, 'src');
const distDir = join(packageDir, 'dist');
const packageRequire = createRequire(join(packageDir, 'package.json'));
const { build } = packageRequire('esbuild');
const entryNames = ['index', 'protocol', 'client', 'managed-core'];
const entryPoints = Object.fromEntries(entryNames.map(name => [name, join(sourceDir, `${name}.ts`)]));

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
const common = {
  absWorkingDir: repoRoot,
  bundle: true,
  entryPoints,
  legalComments: 'none',
  logLevel: 'warning',
  platform: 'node',
  sourcemap: true,
  target: 'node22',
  treeShaking: true,
};
const [esmResult, cjsResult] = await Promise.all([
  build({ ...common, format: 'esm', metafile: true, outdir: join(distDir, 'esm') }),
  build({
    ...common, format: 'cjs', metafile: true, outdir: join(distDir, 'cjs'),
    outExtension: { '.js': '.cjs' },
  }),
]);
for (const metafile of [esmResult.metafile, cjsResult.metafile]) {
  assertNoBundledThirdPartyModules(metafile);
  assertBundleInputsAllowed(metafile);
}

const tscPath = packageRequire.resolve('typescript/bin/tsc');
const declarations = spawnSync(process.execPath, [tscPath, '-p', join(packageDir, 'tsconfig.build.json')], {
  cwd: repoRoot, encoding: 'utf-8',
});
if (declarations.status !== 0) {
  process.stderr.write(declarations.stdout);
  process.stderr.write(declarations.stderr);
  process.exit(declarations.status ?? 1);
}
await trimDaemonBoundContractDeclarations();
await pruneTypeDeclarations();
await assertTypeBoundary();
await assertExportTargetsExist();
console.log(`[native-gateway-sdk] built ${entryNames.length} exports in ${distDir}`);

function assertNoBundledThirdPartyModules(metafile) {
  const bundled = Object.keys(metafile.inputs).filter(input => input.includes('node_modules/'));
  if (bundled.length) {
    throw new Error(`native-gateway-sdk must have zero bundled third-party runtime modules:\n${bundled.join('\n')}`);
  }
}

function assertBundleInputsAllowed(metafile) {
  // Every main-repo runtime input is an explicit, reviewed portable leaf. Package
  // sources under packages/native-gateway-sdk/src are handled separately by the
  // public-entry and declaration checks.
  const allowedSourceInputs = new Set([
    'src/core/native-gateway-contract.ts',
    'src/core/native-gateway-credential.ts',
    'src/core/runtime-mode.ts',
  ]);
  const packageSourcePrefix = 'packages/native-gateway-sdk/src/';
  const unexpected = Object.keys(metafile.inputs)
    .map(input => input.replaceAll('\\', '/'))
    .filter(input => {
      if (input.includes(packageSourcePrefix)) return false;
      const index = input.indexOf('src/');
      return index >= 0 && !allowedSourceInputs.has(input.slice(index));
    });
  if (unexpected.length) {
    throw new Error(`native-gateway-sdk crossed its daemon-free runtime boundary:\n${unexpected.join('\n')}`);
  }
}

async function trimDaemonBoundContractDeclarations() {
  // These four response shells expose PendingAsk/CoreOnlyProgress/
  // CoreOnlyReminderState, whose declarations in turn name the daemon's entire
  // session/CLI model. The SDK does not export those four shells. Remove their
  // now-unreachable declarations before calculating the public type graph; the
  // canonical runtime implementation and all self-contained wire types remain.
  const omitted = new Set([
    'NativeGatewayAskSnapshot',
    'NativeGatewayAsksResponse',
    'NativeGatewayProgressResponse',
    'NativeGatewayReminderStateResponse',
  ]);
  const heavyModules = new Set([
    './ask-types.js', './core-only-progress.js', './core-only-reminder-state.js',
  ]);
  const file = join(distDir, 'types', 'src', 'core', 'native-gateway-contract.d.ts');
  const ts = packageRequire('typescript');
  const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const statements = source.statements.filter(statement => {
    if (ts.isImportDeclaration(statement)
      && heavyModules.has(statement.moduleSpecifier.getText(source).slice(1, -1))) return false;
    if (ts.isInterfaceDeclaration(statement) && omitted.has(statement.name.text)) return false;
    return true;
  });
  if (statements.length === source.statements.length) {
    throw new Error('native-gateway-sdk declaration trim did not find the daemon-bound contract types');
  }
  const updated = ts.factory.updateSourceFile(source, statements);
  await writeFile(file, ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(updated));
}

async function pruneTypeDeclarations() {
  const typeRoot = join(distDir, 'types');
  const queue = entryNames.map(name => join(typeRoot, 'packages', 'native-gateway-sdk', 'src', `${name}.d.ts`));
  const reachable = new Set();
  while (queue.length) {
    const declaration = queue.pop();
    if (!declaration || reachable.has(declaration)) continue;
    const content = await readFile(declaration, 'utf-8');
    reachable.add(declaration);
    for (const specifier of relativeDeclarationSpecifiers(content)) {
      const target = resolveDeclarationSpecifier(declaration, specifier);
      if (!target.startsWith(`${typeRoot}${sep}`)) {
        throw new Error(`native-gateway-sdk declaration escapes type root: ${target}`);
      }
      queue.push(target);
    }
  }
  for (const file of await walk(typeRoot)) {
    if (file.endsWith('.d.ts') && !reachable.has(file)) await rm(file);
  }
  await rm(join(distDir, 'native-gateway-sdk.tsbuildinfo'), { force: true });
}

function relativeDeclarationSpecifiers(content) {
  const specifiers = new Set();
  const patterns = [
    /(?:from\s+|import\s*\()\s*['"](\.[^'"]+)['"]/g,
    /^\s*import\s*['"](\.[^'"]+)['"]/gm,
    /<reference\s+path=['"](\.[^'"]+)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) specifiers.add(match[1]);
  }
  return specifiers;
}
function resolveDeclarationSpecifier(importer, specifier) {
  if (specifier.endsWith('.js')) return resolve(dirname(importer), `${specifier.slice(0, -3)}.d.ts`);
  if (specifier.endsWith('.d.ts')) return resolve(dirname(importer), specifier);
  return resolve(dirname(importer), `${specifier}.d.ts`);
}

async function assertTypeBoundary() {
  const typeRoot = join(distDir, 'types');
  // Public wire types intentionally re-export the canonical contract. This list
  // is extended only after reviewing the complete declaration dependency graph;
  // it must never become a wildcard for daemon/session implementation modules.
  const allowedSourceDeclarations = new Set([
    'src/core/native-gateway-contract.d.ts',
    'src/core/native-gateway-credential.d.ts',
    'src/core/runtime-mode.d.ts',
    'src/services/trigger-types.d.ts',
  ]);
  const unexpected = (await walk(typeRoot))
    .filter(file => file.endsWith('.d.ts'))
    .map(file => relative(typeRoot, file).replaceAll('\\', '/'))
    .filter(file => file.startsWith('src/') && !allowedSourceDeclarations.has(file));
  if (unexpected.length) {
    throw new Error(`native-gateway-sdk public declarations need boundary review:\n${unexpected.join('\n')}`);
  }
}

async function assertExportTargetsExist() {
  const packageJson = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf-8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    const value = packageJson[field];
    if (Array.isArray(value) ? value.length : Object.keys(value ?? {}).length) {
      throw new Error(`native-gateway-sdk must not publish ${field}`);
    }
  }
  const targets = [];
  const visit = value => {
    if (typeof value !== 'string') {
      if (value && typeof value === 'object') Object.values(value).forEach(visit);
      return;
    }
    if (value.startsWith('./dist/')) targets.push(value);
  };
  visit(packageJson.exports);
  const files = new Set(await walk(distDir));
  const missing = targets.map(target => resolve(packageDir, target)).filter(target => !files.has(target));
  if (missing.length) throw new Error(`native-gateway-sdk export target(s) missing:\n${missing.join('\n')}`);
}

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files;
}
