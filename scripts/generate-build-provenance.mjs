#!/usr/bin/env node
// 记下这份 dist 由哪个提交、哪份 src 编译而来、构建结束时 dist 的全部内容指纹，以及工作区是否干净。
// 必须在 build 的最后（dist 不再被写入之后）运行；build-bun-binary 打包前逐项复核，任一不符即拒绝。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_PROVENANCE_FILE, distFingerprint, sourceFingerprint } from '../dist/utils/build-provenance.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distRoot = join(projectRoot, 'dist');

function git(args) {
  try {
    return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** 发版流水线会先 npm version 改写 package.json 的 version；只改了 version 字段不算脏。 */
function onlyVersionChanged(path) {
  if (!path.endsWith('package.json')) return false;
  const committed = git(['show', `HEAD:${path}`]);
  if (committed === null) return false;
  try {
    const strip = (text) => { const value = JSON.parse(text); delete value.version; return JSON.stringify(value); };
    return strip(committed) === strip(readFileSync(join(projectRoot, path), 'utf8'));
  } catch {
    return false;
  }
}

const head = git(['rev-parse', 'HEAD'])?.trim() ?? null;
const commit = head && /^[a-f0-9]{40}$/.test(head) ? head : null;
let dirty = null;
if (commit) {
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  if (status !== null) {
    const changed = status.split('\0').filter(Boolean)
      .map((line) => line.slice(3))
      .filter((path) => !onlyVersionChanged(path));
    dirty = changed.length > 0;
    if (dirty) process.stdout.write(`build provenance: uncommitted ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ' …' : ''}\n`);
  }
}
const sourceId = sourceFingerprint(join(projectRoot, 'src'));
const distId = distFingerprint(distRoot);
if (!sourceId || !distId) throw new Error('cannot fingerprint src/ or dist/ for build provenance');
writeFileSync(join(distRoot, BUILD_PROVENANCE_FILE), `${JSON.stringify({ commit, dirty, sourceId, distId })}\n`, 'utf8');
process.stdout.write(`build provenance: ${commit ? commit.slice(0, 12) : 'no-git'}${dirty ? '+dirty' : ''} src ${sourceId.slice(0, 12)} dist ${distId.slice(0, 12)}\n`);
