#!/usr/bin/env node

/**
 * Keep private deployment hostnames out of the public repository and package.
 * Riff is a documented, intentional public integration; every other
 * Other corporate deployment hostnames must be supplied at runtime instead
 * of committed.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const roots = ['src', 'test', 'scripts', 'docs', 'docs-site', '.github'];
const rootFiles = ['README.md', 'README.en.md', 'package.json'];
const textExtensions = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml',
  '.html', '.css', '.sh', '.kdl',
]);
const allowedHosts = new Set([
  // Empty by design: no corporate deployment host should appear in the public
  // tree. Repo specs are host-agnostic and install sources live in internal
  // docs — so any bytedance.net / byted.org hit here is a regression to fix,
  // not to allowlist. Add an entry only for a deliberately public integration.
]);
// Require at least one label so bare corporate TLD mentions in assertions/comments
// do not trip the gate; catch accidental private subdomains under either suffix.
const hostnamePattern = /\b(?:[a-z0-9-]+\.)+(?:bytedance\.net|byted\.org)\b/gi;
// Exact audited bytedcli API contracts and their evidence. Never a host-wide
// exemption: the same hostname in any other file still fails this gate.
const reviewedBytedcliHosts = new Map([
  ['src/core/bytedcli-business-command-seed.json', ['slardar.bytedance.net', 'bits.bytedance.net']],
  ['src/core/bytedcli-api-command-seed.json', ['bits.bytedance.net', 'kibana-bytees.bytedance.net', 'selfdo.bytedance.net', 'cloud.bytedance.net', 'eops.bytedance.net']],
  ['test/bytedcli-business-command-catalog.test.ts', ['slardar.bytedance.net', 'bits.bytedance.net']],
  ['test/bytedcli-exec-client.test.ts', ['slardar.bytedance.net']],
  ['test/bytedcli-skill-api.test.ts', ['slardar.bytedance.net']],
  ['test/bytedcli-skill-api-transport.test.ts', ['bits.bytedance.net']],
  ['test/bytedcli-configured-skill-api.test.ts', ['selfdo.bytedance.net', 'cloud.bytedance.net']],
  ['test/bytedcli-registry-control.test.ts', ['slardar.bytedance.net']],
  ['test/bytedcli-broker-acceptance.test.ts', ['slardar.bytedance.net']],
  ['docs/bytedcli-business-command-catalog.md', ['slardar.bytedance.net']],
]);
const allowedHostSuffixes = [];
const generatedDirectories = new Set(['node_modules', 'dist', 'doc_build']);
const selfPath = fileURLToPath(import.meta.url);

function* walk(path) {
  const stats = statSync(path);
  if (stats.isFile()) {
    yield path;
    return;
  }
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (generatedDirectories.has(entry.name) || entry.name === '.git') continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) yield* walk(child);
    else if (entry.isFile() && textExtensions.has(extname(entry.name))) yield child;
  }
}

const files = [
  ...rootFiles.map(file => join(repoRoot, file)),
  ...roots.flatMap(root => [...walk(join(repoRoot, root))]),
].filter(file => resolve(file) !== selfPath);
const violations = [];
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(hostnamePattern)) {
    const hostname = match[0].toLowerCase();
    if (allowedHosts.has(hostname)) continue;
    if (reviewedBytedcliHosts.get(relative(repoRoot, file))?.includes(hostname)) continue;
    if (allowedHostSuffixes.some(suffix => hostname.endsWith(suffix))) continue;
    const line = source.slice(0, match.index).split('\n').length;
    violations.push(`${relative(repoRoot, file)}:${line}: ${hostname}`);
  }
}

if (violations.length > 0) {
  throw new Error(
    `private deployment hostname(s) found; inject them at runtime:\n${violations.map(v => `- ${v}`).join('\n')}`,
  );
}
console.log('[domain-audit] no private deployment hostnames found');
