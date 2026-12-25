#!/usr/bin/env node
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, '../..');
const distDir = join(root, 'dist');
const require = createRequire(import.meta.url);
const esbuild = require(join(repoRoot, 'node_modules', 'esbuild'));

rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(distDir, 'service'), { recursive: true });
mkdirSync(join(distDir, 'observations'), { recursive: true });
mkdirSync(join(distDir, 'card-actions'), { recursive: true });
mkdirSync(join(distDir, 'cognition-telemetry'), { recursive: true });

writeFileSync(join(distDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`, 'utf8');

await esbuild.build({
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  entryPoints: [join(root, 'src', 'index.ts')],
  outfile: join(distDir, 'service', 'index.js'),
  banner: { js: '#!/usr/bin/env node' },
});
chmodSync(join(distDir, 'service', 'index.js'), 0o755);

writeFileSync(
  join(distDir, 'observations', 'index.json'),
  `${JSON.stringify({
    schemaVersion: 1,
    endpoint: '/observations',
    sources: ['im.message', 'vc.meeting', 'schedule.run', 'trigger.result', 'trace.settled'],
    includeTextPreview: false,
    maxBatchSize: 16,
  }, null, 2)}\n`,
  'utf8',
);

writeFileSync(
  join(distDir, 'card-actions', 'index.json'),
  `${JSON.stringify({
    schemaVersion: 1,
    microFeedback: true,
    endpoint: '/card-actions',
  }, null, 2)}\n`,
  'utf8',
);

writeFileSync(
  join(distDir, 'cognition-telemetry', 'index.json'),
  `${JSON.stringify({
    schemaVersion: 1,
    endpoint: '/cognition/health',
  }, null, 2)}\n`,
  'utf8',
);

console.log('[proactive-cognition] built dist/ successfully');
