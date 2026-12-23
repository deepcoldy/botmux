import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { readBoundedFileSync } from '../utils/bounded-file.js';

const maxBytes = 2 * 1024 * 1024;
const maxFiles = 200;
const maxDepth = 8;
const maxEntries = 2_000;
const ignored = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store']);
const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const tooLarge = Symbol('skill directory budget');

export type SkillHash = { name: string; path: string } & (
  { dirSha256: string } | { fileSha256: string; scope: 'entrypoint' } | { skipped: 'too_large' | 'unavailable' }
);

/**
 * Hash a Skill. When `contents` is given it receives every hashed file by
 * relative path, so the caller can keep a snapshot that matches the hash.
 */
export function hashTraceSkill(name: string, entrypoint: string, project: string | undefined,
  contents?: Map<string, Buffer>, options?: {
    executableFiles: Set<string>;
    skip: (name: string) => boolean;
  }): SkillHash {
  const root = dirname(entrypoint);
  const identity = { name, path: root };
  const files: Array<{ path: string; rel: string; size: number }> = [];
  let total = 0;
  let count = 0;
  function walk(path: string, prefix: string, depth: number): void {
    if (depth > maxDepth) throw tooLarge;
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('trace_skill_directory_changed');
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
    try {
      const anchored = process.platform === 'linux' ? `/proc/self/fd/${fd}` : path;
      if (realpathSync(anchored) !== path) throw new Error('trace_skill_directory_changed');
      const dir = opendirSync(anchored);
      try {
        for (let entry; (entry = dir.readSync());) {
          if (++count > maxEntries) throw tooLarge;
          if (ignored.has(entry.name) || options?.skip(entry.name)) continue;
          const stat = lstatSync(join(anchored, entry.name));
          const child = join(path, entry.name);
          const rel = prefix + entry.name;
          if (stat.isDirectory()) walk(child, rel + '/', depth + 1);
          else if (stat.isFile()) {
            total += stat.size;
            if (total > maxBytes || files.length >= maxFiles) throw tooLarge;
            files.push({ path: child, rel, size: stat.size });
          }
        }
      } finally { dir.closeSync(); }
    } finally { closeSync(fd); }
  }
  function read(path: string, budget: number, relativePath: string): Buffer {
    if (realpathSync(path) !== path) throw new Error('trace_skill_file_changed');
    const fd = openSync(path, constants.O_RDONLY | noFollow);
    try {
      const stat = fstatSync(fd);
      if (process.platform === 'linux' && readlinkSync(`/proc/self/fd/${fd}`) !== path
        || stat.nlink !== 1) throw new Error('trace_skill_file_changed');
      const content = readBoundedFileSync(fd, budget);
      if (!content) throw tooLarge;
      if (stat.mode & 0o111) options?.executableFiles.add(relativePath);
      return content;
    } finally { closeSync(fd); }
  }
  try {
    if (root === sep || root === realpathSync(homedir()) || root === project
      || ['skills', '.agents', '.botmux', '.claude', '.codex'].includes(basename(root))) {
      const content = read(entrypoint, maxBytes, basename(entrypoint));
      contents?.set(basename(entrypoint), content);
      return { name, path: entrypoint, scope: 'entrypoint', fileSha256: createHash('sha256').update(content).digest('hex') };
    }
    walk(root, '', 0);
    const hash = createHash('sha256');
    for (const file of files.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)) {
      const content = read(file.path, file.size, file.rel);
      contents?.set(file.rel, content);
      hash.update(file.rel + '\0' + content.length + '\0').update(content);
    }
    return { ...identity, dirSha256: hash.digest('hex') };
  } catch (error) {
    return { ...identity, skipped: error === tooLarge ? 'too_large' : 'unavailable' };
  }
}
