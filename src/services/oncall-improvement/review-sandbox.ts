import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { compileToBwrap, baselineDeniedHostPaths, mergeFsRules, type FsRule } from '../../adapters/cli/fs-policy.js';
import { buildCliExecutableReadCarveOuts } from '../../adapters/cli/read-isolation.js';
import { linuxIsolationSeccompLaunch } from '../../core/linux-isolation.js';
import { bwrapUsernsSeal } from '../../core/system-bwrap.js';

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

export function withinReviewPath(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
}

export interface ReviewSandboxInput {
  cliId: string;
  executable: string; home: string; botmuxRoot: string; scratch: string;
  paths?: { readOnly?: string[]; readWrite?: string[]; deny?: string[] };
  profile: string; profileCopy: string; catalog?: string; work: string;
  isolated?: {
    profileSource: string;
    hostHome: string;
    executables: string[];
    stdinFile?: string;
  };
}

export function canonicalReviewPath(path: string): string {
  try { return realpathSync(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalReviewPath(parent), relative(parent, path));
  }
}

const cliHomes = ['.claude', '.claude.json', '.codex', '.trae', '.qoder', '.atomcode', '.gemini', '.pi'];

// Review evidence never needs host authentication material. These roots are
// ceilings for user grants (including an ancestor grant such as /etc), and the
// certificate-private subtrees also need masks below the default CA baselines.
const systemCredentialPaths = [
  '/etc/ssh',
  '/etc/ssl/private',
  '/etc/pki/tls/private',
  '/etc/pki/CA/private',
  '/etc/ipsec.d',
  '/etc/letsencrypt',
  '/etc/wireguard',
  '/etc/openvpn',
  '/etc/krb5.keytab',
  '/etc/shadow',
  '/etc/gshadow',
];

function protectedReviewPaths(home: string, botmuxRoot: string): string[] {
  return [...baselineDeniedHostPaths('linux', home), ...systemCredentialPaths, botmuxRoot, join(home, '.botmux')]
    .map(canonicalReviewPath);
}

export async function reviewSandboxArgs(input: ReviewSandboxInput, disableUserns = true, unshareUser = true): Promise<string[]> {
  const { home, profile, profileCopy, catalog, work, isolated } = input;
  const canonicalHome = canonicalReviewPath(home);
  const canonicalProfile = canonicalReviewPath(profile);
  const canonicalHostHome = isolated ? canonicalReviewPath(isolated.hostHome) : undefined;
  const canonicalProfileSource = isolated ? canonicalReviewPath(isolated.profileSource) : undefined;
  const rules: FsRule[] = [];
  const symlinks: Array<{ path: string; target: string }> = [];
  const filePaths = new Set<string>();
  const protectedPaths = protectedReviewPaths(home, input.botmuxRoot);
  const overlaps = (path: string, root: string) => withinReviewPath(path, root) || withinReviewPath(root, path);
  const overlapsProfile = (path: string) => overlaps(path, profile) || overlaps(path, canonicalProfile);
  const profileEqualsHome = !!isolated && [home, canonicalHome, isolated.hostHome, canonicalHostHome!]
    .some(candidate => isolated.profileSource === candidate || canonicalProfileSource === candidate);
  if (isolated) {
    protectedPaths.push(...protectedReviewPaths(isolated.hostHome, input.botmuxRoot),
      ...[...new Set([home, canonicalHome, isolated.hostHome, canonicalHostHome!])]
        .flatMap(root => cliHomes.map(name => canonicalReviewPath(join(root, name)))),
      canonicalProfileSource!);
    // The dedicated profile can equal HOME (legacy explicit "~"). In that
    // case reject grants of HOME itself, while still permitting its safe CLI
    // packages and explicitly configured read-only subdirectories.
    if (profileEqualsHome) protectedPaths.pop();
  }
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
  for (const raw of [...(input.paths?.readOnly ?? []), ...(isolated ? [] : input.paths?.readWrite ?? [])]) {
    const expanded = raw.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(expanded)) continue;
    const logical = resolve(expanded);
    const path = canonicalReviewPath(logical);
    if (protectedPaths.some(root => overlaps(path, root))
      || (isolated && (overlaps(path, '/work') || overlaps(logical, '/work')
        || overlapsProfile(logical) || overlapsProfile(path)))) continue;
    add(path, 'readOnly', 'user');
  }
  const entries = [...new Set([input.executable, ...(isolated?.executables ?? [])])];
  const cliCarveOuts = entries.flatMap(entry => buildCliExecutableReadCarveOuts({
    homeDir: canonicalHome, cliId: input.cliId, resolvedBin: canonical(entry),
  }).map(canonical));
  const npmPackages = isolated ? entries.flatMap(entry => {
    const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(canonical(entry));
    return match?.[1] ? [match[1]] : [];
  }) : [];
  const executableCarveOuts = [...new Set([...cliCarveOuts, ...npmPackages])];
  const executableMounts = new Map<string, string>();
  for (const entry of entries) {
    const path = canonicalReviewPath(entry);
    if (isolated) {
      // Expose a wrapper or executable file, never its whole containing
      // directory. Only known package roots may be mounted as directories.
      const blocked = protectedReviewPaths(home, input.botmuxRoot)
        .concat(protectedReviewPaths(isolated.hostHome, input.botmuxRoot));
      const own = (candidate: string) => !profileEqualsHome
        && (withinReviewPath(candidate, isolated.profileSource) || withinReviewPath(candidate, canonicalProfileSource!));
      if ([entry, path].some(candidate => blocked.some(root => overlaps(candidate, root)) && !own(candidate))
        || [entry, path].some(candidate => own(candidate)
          && /(?:^|\/)(?:settings\.json|config\.toml|api-key|auth\.json|auth\.toml)$/.test(candidate))) {
        throw new Error('isolated_cli_unsupported');
      }
      executableMounts.set(entry, path);
      if (entry !== path && !overlapsProfile(path)) executableMounts.set(path, path);
    } else add(path, 'readOnly', 'internal');
  }
  // Rebinding a package tree after the profile copy is safe only while the
  // profile is its ancestor. A profile inside that tree would expose host files
  // instead of the sanitized copy when the executable grant is re-applied.
  if (executableCarveOuts.some(root => withinReviewPath(profile, root) || withinReviewPath(canonicalProfile, root))) {
    throw new Error('isolated_cli_unsupported');
  }
  for (const path of executableCarveOuts) {
    if (isolated && (protectedPaths.some(root => overlaps(path, root))
      && !cliCarveOuts.includes(path))) throw new Error('isolated_cli_unsupported');
    add(path, 'readOnly', 'internal');
  }
  if (!isolated) add(work, 'readWrite', 'internal');
  if (catalog) add(catalog, 'readOnly', 'internal');
  // protectedPaths drops overlapping USER grants, but the default /etc/ssl and
  // /etc/pki mounts still need deeper mandatory masks for their private roots.
  for (const path of systemCredentialPaths) add(canonicalReviewPath(path), 'deny', 'mandatory');
  for (const raw of input.paths?.deny ?? []) {
    const expanded = raw.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(expanded)) continue;
    const logical = resolve(expanded);
    const path = canonicalReviewPath(logical);
    // The late executable bind can pierce the fresh-root baseline, but explicit
    // deny rules are not safely composable here: reject every ancestor/descendant
    // overlap instead of letting mount order decide which secret becomes visible.
    const denyProtectedRoots = [
      ...executableCarveOuts,
      ...executableMounts.keys(),
      ...executableMounts.values(),
      ...(isolated ? [profile, canonicalProfile, isolated.profileSource, canonicalProfileSource!, '/work'] : []),
    ];
    if (denyProtectedRoots.some(root => overlaps(path, root) || overlaps(logical, root))) {
      throw new Error('isolated_cli_unsupported');
    }
    add(path, 'deny', 'mandatory');
  }
  const emptyDir = join(input.scratch, 'empty');
  const emptiesDir = join(input.scratch, 'masks');
  await mkdir(emptyDir, { mode: 0o700, recursive: true });
  await mkdir(emptiesDir, { mode: 0o700, recursive: true });
  const spec = compileToBwrap({ rules: mergeFsRules(rules), net: true, writeRegexes: [] }, {
    symlinks, emptyDir, emptiesDir, filePaths, chdir: isolated ? '/work' : work, disableUserns, unshareUser,
  });
  for (const empty of spec.emptyFiles) {
    try { await writeFile(empty.path, '', { mode: 0, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  if (isolated) {
    const mounts = [...executableMounts].flatMap(([destination, source]) => ['--ro-bind', source, destination]);
    return [...spec.args, '--bind', work, '/work', '--dir', home, '--bind', profileCopy, profile,
      ...['settings.json', 'config.toml', 'traecli.toml', 'api-key'].flatMap(file =>
        ['--ro-bind-try', join(profileCopy, file), join(profile, file)]),
      ...(input.cliId === 'antigravity' ? ['hooks.json', 'mcp_config.json'].flatMap(file =>
        ['--ro-bind', join(profileCopy, 'config', file), join(profile, 'config', file)]) : []),
      ...executableCarveOuts.flatMap(path => ['--ro-bind', path, path]), ...mounts,
      ...(isolated.stdinFile ? ['--perms', '0600', '--file', '5', isolated.stdinFile] : []),
      '--setenv', 'TMPDIR', '/tmp', '--'];
  }
  return [...spec.args, '--bind', profileCopy, profile,
    '--ro-bind-try', join(profileCopy, 'config.toml'), join(profile, 'config.toml'),
    // scratch profiles can be ~/.codex itself; re-apply the package-only grant
    // after the profile copy so it cannot hide the standalone executable tree.
    ...executableCarveOuts.flatMap(path => ['--ro-bind', path, path]),
    '--setenv', 'TMPDIR', '/tmp', '--'];
}

export interface ReviewSandboxLaunch {
  bin: string;
  args: string[];
  /** Seccomp BPF filter to hand to bwrap on fd 3 (Linux only). */
  seccompFilter?: Buffer;
}

/** Capture one capability decision for every launch in a review. Old bwrap
 * keeps the same nested-userns seal through the inherited seccomp filter; a
 * failed/empty capability probe keeps the native option and fails closed.
 * Setuid-root bwrap is forced onto the seccomp fallback because `--unshare-user`
 * can make its uid-map setup fail. The launch is a direct bwrap child (no
 * intermediate shell) so `--die-with-parent` tracks the botmux process. */
export function createReviewSandboxLauncher(sandbox: string) {
  const decision = bwrapUsernsSeal(sandbox);
  const native = decision.seal === 'native';
  return {
    async launch(input: ReviewSandboxInput, command: readonly string[]): Promise<ReviewSandboxLaunch> {
      const args = await reviewSandboxArgs(input, native, !decision.setuid);
      return linuxIsolationSeccompLaunch(sandbox, [...args, ...command], { blockUserns: !native });
    },
  };
}
