import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface ReadOnlyCredentialPathOptions {
  /** Process home observed by the managed CLI, never the dashboard user's home. */
  homeDir: string;
  /** Working directory used for relative tool inputs. */
  cwd?: string;
  /** Host-controlled attachment roots that may be read below ~/.botmux. */
  allowedAttachmentRoots?: readonly string[];
  /** Injectable for deterministic tests and the standalone hook equivalent. */
  realpath?: (path: string) => string;
}

export interface ReadOnlyCredentialPathDecision {
  allow: boolean;
  /** Canonical path with nonexistent trailing components preserved. */
  path: string;
  reason?: string;
}

const HOME_DIRECTORIES = [
  '.botmux', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.codex', '.lark-cli',
  '.lark-cli-bots', '.local/share/lark-cli', 'Library/Application Support/lark-cli',
  '.config/glab-cli', '.config/gcloud', '.config/op', '.config/1Password', '.1password',
  '.password-store', '.local/share/bytedcli', '.config/bytedcli', '.config/codebase',
  '.codebase', '.bits', '.bits-cli', '.config/bitscli', '.meegle',
  '.relay', '.seed', '.claude-runtime', 'Library/Keychains',
  '.kimi-code', '.gemini', '.config/opencode', '.local/share/opencode', '.cursor', '.qoder',
  '.atomcode', '.codebuddy', '.codem', '.kiro', '.zcode', '.reasonix', '.ebsd', '.mojo',
  '.grok', '.omp/agent', '.pi/agent', '.doubao-cli', '.local/share/doubao_cli',
  '.config/mimocode', '.local/share/mimocode', '.local/state/mimocode', '.cache/mimocode',
] as const;
const SYSTEM_DIRECTORIES = ['/proc', '/sys'] as const;
const HOME_FILES = [
  '.npmrc', '.netrc', '.pypirc', '.git-credentials',
  '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials',
  '.m2/settings.xml', '.m2/settings-security.xml', '.gradle/gradle.properties',
] as const;
const PRIVATE_KEY_NAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);

export function isPathWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Credential filenames are denied everywhere, including an allowed attachment
 * directory. Matching is case-insensitive so case-variant filesystems cannot
 * silently change the policy. */
export function isCredentialFilename(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === '.env'
    || name.startsWith('.env.')
    || name === '.envrc'
    || name === 'credentials.json'
    || name === '.git-credentials'
    || name === '.npmrc'
    || name === '.netrc'
    || name === '.pypirc'
    || name === '.htpasswd'
    || name.endsWith('.pem')
    || name.endsWith('.key')
    || name.endsWith('.p12')
    || name.endsWith('.pfx')
    || name.endsWith('.jks')
    || name.endsWith('.keystore')
    || PRIVATE_KEY_NAMES.has(name);
}

function canonicalHomeEntry(path: string, homeDir: string): boolean {
  if (HOME_DIRECTORIES.some(entry => isPathWithin(join(homeDir, entry), path))) return true;
  if (HOME_FILES.some(entry => path === join(homeDir, entry))) return true;
  if (isPathWithin(join(homeDir, '.config', 'gh'), path)) return true;
  const rel = relative(homeDir, path);
  const first = rel.split(sep)[0];
  return first.startsWith('.claude');
}

function repositoryCredentialConfig(path: string): boolean {
  const parts = path.split(sep);
  return parts.length >= 2 && parts.at(-2) === '.git' && parts.at(-1) === 'config';
}

/** Resolve existing symlinks and preserve a nonexistent suffix. Permission and
 * I/O errors fail closed: an unreadable path is not evidence that it is safe. */
export function canonicalizeReadOnlyPath(
  input: string,
  cwd: string,
  realpath: (path: string) => string = realpathSync.native,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (!input || input.includes('\0')) return { ok: false, reason: '路径为空或包含 NUL' };
  const resolved = resolve(cwd, input);
  const suffix: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      return { ok: true, path: join(realpath(cursor), ...suffix) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { ok: false, reason: `无法规范化路径（${code ?? 'I/O error'}）` };
      }
      const parent = dirname(cursor);
      if (parent === cursor) return { ok: false, reason: '无法规范化路径' };
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function expandHome(input: string, homeDir: string): string {
  if (input === '~') return homeDir;
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homeDir, input.slice(2));
  return input;
}

/** Deterministic host credential policy shared by host-side read tools and
 * differential-tested against the standalone Claude PreToolUse hook. */
export function evaluateReadOnlyCredentialPath(
  rawInput: string,
  options: ReadOnlyCredentialPathOptions,
): ReadOnlyCredentialPathDecision {
  const cwd = resolve(options.cwd ?? options.homeDir);
  const homeInput = resolve(options.homeDir);
  const input = expandHome(rawInput, homeInput);
  if (!input || input.includes('\0')) return { allow: false, path: input, reason: '路径为空或包含 NUL' };
  const realpath = options.realpath ?? realpathSync.native;
  const canonical = canonicalizeReadOnlyPath(input, cwd, realpath);
  if (!canonical.ok) return { allow: false, path: resolve(cwd, input), reason: canonical.reason };
  const canonicalHomeResult = canonicalizeReadOnlyPath(homeInput, cwd, realpath);
  if (!canonicalHomeResult.ok) {
    return { allow: false, path: canonical.path, reason: '无法规范化 HOME，已按只读策略拒绝' };
  }
  const canonicalHome = canonicalHomeResult.path;
  const lexical = resolve(cwd, input);
  const candidates = new Set([lexical, canonical.path]);

  for (const candidate of candidates) {
    // Process environments, argv, memory and descriptor links can contain the
    // managed CLI's provider credentials. Kernel control trees are not source
    // code either; deny both lexically and after procfs symlink resolution.
    if (SYSTEM_DIRECTORIES.some(root => isPathWithin(root, candidate))) {
      return { allow: false, path: canonical.path, reason: '只读工具模式禁止读取进程与内核凭据面' };
    }
    if (isCredentialFilename(candidate) || repositoryCredentialConfig(candidate)) {
      return { allow: false, path: canonical.path, reason: '只读工具模式禁止读取凭据文件' };
    }
  }

  const allowedRoots = (options.allowedAttachmentRoots ?? []).flatMap(root => {
    const result = canonicalizeReadOnlyPath(expandHome(root, homeInput), cwd, realpath);
    return result.ok ? [result.path] : [];
  });
  const inAllowedAttachment = allowedRoots.some(root => isPathWithin(root, canonical.path));
  for (const candidate of candidates) {
    for (const home of new Set([homeInput, canonicalHome])) {
      if (!canonicalHomeEntry(candidate, home)) continue;
      const isBotmux = isPathWithin(join(home, '.botmux'), candidate);
      if (!(isBotmux && inAllowedAttachment)) {
        return { allow: false, path: canonical.path, reason: '只读工具模式已屏蔽宿主机凭据路径' };
      }
    }
  }

  // A link lexically inside the attachment root is allowed only when its
  // canonical target remains inside that same root; this check is deliberately
  // after the filename denylist and after the ~/.botmux containment check.
  if (lexical !== canonical.path && allowedRoots.some(root => isPathWithin(root, lexical))
    && !inAllowedAttachment) {
    return { allow: false, path: canonical.path, reason: '附件 symlink 不得逃逸受控只读目录' };
  }
  return { allow: true, path: canonical.path };
}
