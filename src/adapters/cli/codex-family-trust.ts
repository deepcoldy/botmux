import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * Process-scoped folder trust shared by Codex, TraeX and CoCo. The inline-table
 * spelling is required: dotted `projects."<cwd>".trust_level` overrides do not
 * take effect reliably, while this form deep-merges with the user's config and
 * preserves every other project entry. Nothing is written to disk.
 *
 * The projects key is the lexical `-C` / spawn cwd, not its realpath. Verified
 * with codex 0.177.4 and traecli 0.221.0 (`traex` and `coco` aliases): a symlink
 * launch trusts the symlink key; the realpath key is ignored. A trusted exact
 * cwd or git-root entry covers a repository subdirectory, while a linked
 * worktree uses its own root rather than the main checkout. Botmux therefore
 * keeps injecting the exact workingDir it pins.
 *
 * A process `-c` override otherwise replaces an explicit disk `untrusted`
 * decision (including a subdirectory override replacing its git root's deny).
 * Do not silently turn that denial into a grant: when the active config denies
 * either the exact cwd or its lexical git root, omit the override and leave the
 * CLI's own startup policy in charge. An unreadable or malformed existing
 * config is likewise left to the CLI rather than guessed around.
 */
export interface CodexCwdTrustOverrideOptions {
  /** Base config (`config.toml` for Codex, `traecli.toml` for TraeX/CoCo). */
  configPath: string;
  /** Codex-only selected profile; checks both legacy and file-backed forms. */
  profile?: string;
}

type TomlTable = Record<string, unknown>;
const INVALID_CONFIG = Symbol('invalid-config');

function table(value: unknown): TomlTable | undefined {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    ? value as TomlTable
    : undefined;
}

function readConfig(path: string): TomlTable | undefined | typeof INVALID_CONFIG {
  try {
    const parsed = parseToml(readFileSync(path, 'utf8'));
    return table(parsed) ?? INVALID_CONFIG;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    return INVALID_CONFIG;
  }
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** Match git/gix discovery rather than treating an empty or broken `.git` as a
 * repository. Linked worktrees qualify through HEAD + commondir; ordinary
 * repositories through HEAD + objects. */
function isGitDir(gitDir: string): boolean {
  return isFile(join(gitDir, 'HEAD'))
    && (isDirectory(join(gitDir, 'objects')) || isFile(join(gitDir, 'commondir')));
}

function hasValidGitMarker(dir: string): boolean {
  const dotGit = join(dir, '.git');
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return isGitDir(dotGit);
    if (!stat.isFile()) return false;
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    return !!match && isGitDir(resolve(dir, match[1]!));
  } catch {
    return false;
  }
}

/** Keep the path lexical: realpath'ing here would desync the projects key from
 * the CLI's `-C` behavior. A linked worktree is its own root, never the main
 * checkout. Invalid `.git` entries are skipped just as git/gix skips them. */
function lexicalGitRoot(workingDir: string): string | undefined {
  for (let dir = resolve(workingDir); ; dir = dirname(dir)) {
    if (hasValidGitMarker(dir)) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

function deniesAnyFolder(config: TomlTable | undefined, folders: ReadonlySet<string>): boolean {
  const projects = table(config?.projects);
  if (!projects) return false;
  for (const folder of folders) {
    if (table(projects[folder])?.trust_level === 'untrusted') return true;
  }
  return false;
}

function hasExplicitUntrustedProject(workingDir: string, options: CodexCwdTrustOverrideOptions): boolean {
  const folders = new Set([workingDir]);
  const gitRoot = lexicalGitRoot(workingDir);
  if (gitRoot) folders.add(gitRoot);

  const base = readConfig(options.configPath);
  if (base === INVALID_CONFIG || deniesAnyFolder(base, folders)) return true;
  const selectedProfile = options.profile ?? (typeof base?.profile === 'string' ? base.profile : undefined);
  if (!selectedProfile) return false;

  // Codex <0.134 keeps profile overrides in config.toml; newer releases layer
  // <name>.config.toml. Checking both is conservative when an old file remains:
  // an effective trusted entry still works without Botmux adding another one.
  // An explicit CLI --profile wins over the legacy top-level `profile = "…"`
  // default; older Codex releases consult that default when no flag is given.
  const profiles = table(base?.profiles);
  if (deniesAnyFolder(table(profiles?.[selectedProfile]), folders)) return true;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(selectedProfile)) return false;
  const layered = readConfig(join(dirname(options.configPath), `${selectedProfile}.config.toml`));
  return layered === INVALID_CONFIG || deniesAnyFolder(layered, folders);
}

export function codexCwdTrustOverrideArgs(
  workingDir?: string,
  options?: CodexCwdTrustOverrideOptions,
): string[] {
  if (!workingDir) return [];
  if (options && hasExplicitUntrustedProject(workingDir, options)) return [];
  return ['-c', `projects={${JSON.stringify(workingDir)}={trust_level="trusted"}}`];
}
