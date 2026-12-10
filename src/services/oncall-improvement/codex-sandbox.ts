import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { compileToBwrap, baselineDeniedHostPaths, mergeFsRules, type FsRule } from '../../adapters/cli/fs-policy.js';

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
}

export async function codexReviewSandboxArgs(input: {
  executable: string; home: string; botmuxRoot: string; scratch: string;
  paths?: { readOnly?: string[]; readWrite?: string[]; deny?: string[] };
  profile: string; profileCopy: string; catalog?: string; work: string;
}): Promise<string[]> {
  const { home, profile, profileCopy, catalog, work } = input;
  const rules: FsRule[] = [];
  const symlinks: Array<{ path: string; target: string }> = [];
  const filePaths = new Set<string>();
  const protectedPaths = [...baselineDeniedHostPaths('linux', home), input.botmuxRoot, join(home, '.botmux')].map(canonical);
  function add(path: string, access: FsRule['access'], source: FsRule['source']) {
    try {
      const stat = lstatSync(path);
      if (stat.isFile()) filePaths.add(path);
      rules.push({ path, access, source });
    } catch { /* Missing paths are absent from the fresh mount namespace. */ }
  }
  for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/pki',
    '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/ld.so.cache']) {
    const target = canonical(path);
    if (target !== path) {
      try {
        const link = readlinkSync(path);
        symlinks.push({ path, target: link });
      } catch { /* A symlink in a parent already resolves this path. */ }
    }
    add(target, 'readOnly', 'baseline');
  }
  for (const raw of [...(input.paths?.readOnly ?? []), ...(input.paths?.readWrite ?? [])]) {
    const expanded = raw.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(expanded)) continue;
    const path = canonical(resolve(expanded));
    if (protectedPaths.some(root => within(path, root) || within(root, path))) continue;
    add(path, 'readOnly', 'user');
  }
  add(input.executable, 'readOnly', 'internal');
  add(work, 'readWrite', 'internal');
  if (catalog) add(catalog, 'readOnly', 'internal');
  for (const raw of input.paths?.deny ?? []) {
    const expanded = raw.replace(/^~(?=\/|$)/, home);
    if (isAbsolute(expanded)) add(canonical(expanded), 'deny', 'mandatory');
  }
  const emptyDir = join(input.scratch, 'empty');
  const emptiesDir = join(input.scratch, 'masks');
  await mkdir(emptyDir, { mode: 0o700, recursive: true });
  await mkdir(emptiesDir, { mode: 0o700, recursive: true });
  const spec = compileToBwrap({ rules: mergeFsRules(rules), net: true, writeRegexes: [] }, { symlinks, emptyDir, emptiesDir, filePaths, chdir: work });
  for (const empty of spec.emptyFiles) {
    try { await writeFile(empty.path, '', { mode: 0, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  return [...spec.args, '--bind', profileCopy, profile,
    '--ro-bind-try', join(profileCopy, 'config.toml'), join(profile, 'config.toml'),
    '--setenv', 'TMPDIR', '/tmp', '--'];
}
