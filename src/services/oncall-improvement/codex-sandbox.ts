import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { compileToBwrap, baselineDeniedHostPaths, mergeFsRules, type FsRule } from '../../adapters/cli/fs-policy.js';
import { buildCliExecutableReadCarveOuts } from '../../adapters/cli/read-isolation.js';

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
  const executableCarveOuts = buildCliExecutableReadCarveOuts({
    homeDir: home, cliId: 'codex', resolvedBin: input.executable,
  }).map(canonical);
  // Rebinding a package tree after the profile copy is safe only while the
  // profile is its ancestor. A profile inside that tree would expose host files
  // instead of the sanitized copy when the executable grant is re-applied.
  if (executableCarveOuts.some(root => within(profile, root))) throw new Error('isolated_cli_unsupported');
  for (const path of executableCarveOuts) add(path, 'readOnly', 'internal');
  add(work, 'readWrite', 'internal');
  if (catalog) add(catalog, 'readOnly', 'internal');
  for (const raw of input.paths?.deny ?? []) {
    const expanded = raw.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(expanded)) continue;
    const path = canonical(resolve(expanded));
    // The late executable bind can pierce the fresh-root baseline, but explicit
    // deny rules are not safely composable here: reject every ancestor/descendant
    // overlap instead of letting mount order decide which secret becomes visible.
    if (executableCarveOuts.some(root => within(path, root) || within(root, path))) {
      throw new Error('isolated_cli_unsupported');
    }
    add(path, 'deny', 'mandatory');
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
    // scratch profiles can be ~/.codex itself; re-apply the package-only grant
    // after the profile copy so it cannot hide the standalone executable tree.
    ...executableCarveOuts.flatMap(path => ['--ro-bind', path, path]),
    '--setenv', 'TMPDIR', '/tmp', '--'];
}
