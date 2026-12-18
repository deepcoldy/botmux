import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { locateExecutable } from '../utils/executable.js';

/**
 * Which bubblewrap every Linux sandbox flavour (oncall, scratch,
 * credential-only, network, v3 distillation) executes.
 *
 * A bare `bwrap` resolved through PATH is not good enough: Codex installs its
 * own build at `~/.local/bin/bwrap` (`--version` mentions Codex), and that
 * directory usually precedes /usr/bin. MEASURED in a user report: with that
 * build first on PATH every sandboxed session exited at launch. So the distro
 * paths always win; PATH is only a fallback for hosts that installed bwrap
 * elsewhere, and that fallback is warned about (maintainer decision: warn, do
 * not refuse to start).
 */
export const SYSTEM_BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'] as const;

export interface BwrapResolution {
  /** Absolute, realpath'd executable to spawn. */
  path: string;
  /** True when it came from one of SYSTEM_BWRAP_CANDIDATES. */
  system: boolean;
  /** Set only for the PATH fallback. */
  warning?: string;
}

export interface BwrapResolveDeps {
  candidates?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** `<bwrap> --version` output; injected by tests. */
  readVersion?: (path: string) => string;
}

function executableFile(path: string): string | undefined {
  try {
    const resolved = realpathSync(path);
    if (statSync(resolved).isFile() && locateExecutable(resolved) !== null) return resolved;
  } catch { /* absent or unreadable — try the next candidate */ }
  return undefined;
}

/** First usable distro bubblewrap, or undefined. Never consults PATH. */
export function systemBwrapPath(candidates: readonly string[] = SYSTEM_BWRAP_CANDIDATES): string | undefined {
  for (const candidate of candidates) {
    const found = executableFile(candidate);
    if (found) return found;
  }
  return undefined;
}

function defaultReadVersion(path: string): string {
  const r = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 2_000 });
  return `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
}

/** Pure-ish resolution (filesystem + injectable version probe). */
export function resolveBwrap(deps: BwrapResolveDeps = {}): BwrapResolution | undefined {
  const candidates = deps.candidates ?? SYSTEM_BWRAP_CANDIDATES;
  const system = systemBwrapPath(candidates);
  if (system) return { path: system, system: true };
  const located = locateExecutable('bwrap', deps.env ?? process.env);
  if (!located) return undefined;
  const path = executableFile(located);
  if (!path) return undefined;
  const version = (deps.readVersion ?? defaultReadVersion)(path).trim();
  const codexBuild = /codex/i.test(version);
  const versionLine = version.split('\n', 1)[0] || 'unknown version';
  const warning = `[sandbox] no system bubblewrap at ${candidates.join(' or ')}; using ${path} from PATH (${versionLine}).`
    + (codexBuild
      ? ' This is the Codex-bundled bubblewrap build, not the distro package; sandboxed sessions may exit right after launch.'
      : '')
    + ' Install the distro bubblewrap package (e.g. apt-get install bubblewrap) so botmux uses /usr/bin/bwrap.';
  return { path, system: false, warning };
}

export interface BwrapCapabilityDeps {
  readHelp?: (path: string) => {
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
    stdout?: string | null;
    stderr?: string | null;
  };
}

const capabilityCache = new Map<string, boolean>();
const roBindFdCapabilityCache = new Map<string, boolean>();

export function __testOnly_resetBwrapCapabilityCache(): void {
  capabilityCache.clear();
  roBindFdCapabilityCache.clear();
}

/** 只有成功读取的帮助信息才能触发兼容模式。探测失败仍要求原生封堵。 */
export function bwrapSupportsDisableUserns(bwrapPath?: string, deps: BwrapCapabilityDeps = {}): boolean {
  const path = bwrapPath ?? bwrapExecutable();
  if (!path) return true;
  let key: string | undefined;
  try {
    const { dev, ino, mtimeMs, ctimeMs } = statSync(path);
    key = `${path}\0${dev}\0${ino}\0${mtimeMs}\0${ctimeMs}`;
    const cached = capabilityCache.get(key);
    if (cached !== undefined) return cached;
  } catch { /* 无法确认文件身份时，每次重新探测。 */ }
  const result = deps.readHelp ? deps.readHelp(path) : spawnSync(path, ['--help'], { encoding: 'utf8', timeout: 2_000 });
  if (result.error !== undefined || result.signal !== null || result.status !== 0) return true;
  const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (!help.trim()) return true;
  const supported = /(?:^|\s)--disable-userns(?:\s|$)/.test(help);
  if (key !== undefined) capabilityCache.set(key, supported);
  return supported;
}

/** `--ro-bind-fd` only exists upstream since bubblewrap 0.10; Debian 12 backported
 * it into 0.8.0-2+deb12u1 (CVE-2024-42472). Older distro builds (Ubuntu 22.04's
 * 0.6, unpatched 0.8/0.9) reject the option and would make a pinned traex/coco
 * plugin mount fail every sandboxed launch. Callers degrade to an ordinary
 * path bind (the pre-pin behavior) instead of hard-failing. A probe we cannot
 * read is treated as unsupported: the plain bind is universally available. */
export function bwrapSupportsRoBindFd(bwrapPath?: string, deps: BwrapCapabilityDeps = {}): boolean {
  const path = bwrapPath ?? bwrapExecutable();
  if (!path) return false;
  let key: string | undefined;
  try {
    const { dev, ino, mtimeMs, ctimeMs } = statSync(path);
    key = `ro-bind-fd\0${path}\0${dev}\0${ino}\0${mtimeMs}\0${ctimeMs}`;
    const cached = roBindFdCapabilityCache.get(key);
    if (cached !== undefined) return cached;
  } catch { /* 无法确认文件身份时，每次重新探测。 */ }
  const result = deps.readHelp ? deps.readHelp(path) : spawnSync(path, ['--help'], { encoding: 'utf8', timeout: 2_000 });
  // A probe we cannot read is treated as unsupported (plain bind is universal),
  // but is not cached: a transient timeout must re-probe on the next launch.
  if (result.error !== undefined || result.signal !== null || result.status !== 0) return false;
  const help = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const supported = /(?:^|\s)--ro-bind-fd(?:\s|$)/m.test(help);
  if (key !== undefined) roBindFdCapabilityCache.set(key, supported);
  return supported;
}

export type BwrapUsernsSealMode = 'native' | 'seccomp';

export interface BwrapUsernsDecision {
  /** native: pass `--unshare-user --disable-userns` (both required together).
   * seccomp: omit both flags and block CLONE_NEWUSER via the inherited filter. */
  seal: BwrapUsernsSealMode;
  /** True for a root-owned setuid bwrap. Such builds can fail `--unshare-user`
   * with "setting up uid map: Invalid argument" in some kernels; they already
   * hold root via the setuid bit, so the seccomp seal is the safe fallback. */
  setuid: boolean;
}

/**
 * One capability decision per review launch. Setuid-root bwrap is a supported
 * deployment shape (see {@link setuidRootBwrap}); force the seccomp fallback
 * there even when the help text advertises `--disable-userns`, because pairing
 * that flag with `--unshare-user` can make uid-map setup fail.
 */
export function bwrapUsernsSeal(
  bwrapPath: string,
  deps: BwrapCapabilityDeps & { statFile?: (path: string) => { mode: number; uid: number } } = {},
): BwrapUsernsDecision {
  const setuid = setuidRootBwrap({ candidates: [bwrapPath], statFile: deps.statFile }) !== undefined;
  if (setuid) return { seal: 'seccomp', setuid: true };
  return { seal: bwrapSupportsDisableUserns(bwrapPath, deps) ? 'native' : 'seccomp', setuid: false };
}

const warnedPaths = new Set<string>();

/**
 * The bubblewrap to execute, or undefined when none is installed. Logs the
 * PATH-fallback warning once per executable per process.
 */
export function bwrapExecutable(deps?: BwrapResolveDeps): string | undefined {
  const resolved = resolveBwrap(deps);
  if (resolved?.warning && !warnedPaths.has(resolved.path)) {
    warnedPaths.add(resolved.path);
    console.error(resolved.warning);
  }
  return resolved?.path;
}

/**
 * The bubblewrap botmux runs, when it is installed setuid root (Debian 10's
 * /usr/bin/bwrap 0.3.1 is). Such a bwrap creates every sandbox's user
 * namespace as root, so a non-root botmux holds no CAP_SYS_PTRACE over the
 * sandboxed CLI and procfs refuses that process's /proc/<pid>/fd even under
 * the same uid (measured). Diagnosis only: nothing here changes which bwrap
 * runs or how.
 */
export function setuidRootBwrap(
  deps: BwrapResolveDeps & { statFile?: (path: string) => { mode: number; uid: number } } = {},
): string | undefined {
  const path = resolveBwrap(deps)?.path;
  if (!path) return undefined;
  try {
    const st = (deps.statFile ?? statSync)(path);
    return (st.mode & 0o4000) !== 0 && st.uid === 0 ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Test-only: forget which fallback paths were already warned about. */
export function __testOnly_resetBwrapWarnings(): void {
  warnedPaths.clear();
}

/**
 * A bwrap launch that died because the host refuses the namespaces every
 * Linux sandbox flavour needs. Typical in containers and nested sandboxes:
 *   - `pid`:  `Can't mount proc on /newroot/proc: Operation not permitted`
 *     (a fresh procfs inside a new PID namespace is denied);
 *   - `user`: `No permissions to creating new namespace, likely because the
 *     kernel does not allow non-privileged user namespaces` (older bwrap
 *     spells it `No permissions to create new namespace`), or the uid map
 *     cannot be written.
 * Diagnosis only: nothing here changes whether or how a sandbox degrades.
 */
export type BwrapNamespaceFailure = 'pid' | 'user';

export function classifyBwrapNamespaceFailure(text: string | undefined): BwrapNamespaceFailure | undefined {
  if (!text) return undefined;
  if (/No permissions to creat(?:e|ing) new namespace|Creating new namespace failed|setting up uid map/i.test(text)) {
    return 'user';
  }
  if (/Can't mount proc on \/newroot\/proc/i.test(text)) return 'pid';
  return undefined;
}

/**
 * Why a Linux bwrap launch failed, for the startup-failure notice. bwrap's own
 * message in `text` (terminal tail / error) wins; a tmux pane that died at
 * once leaves no output, so fall back to the cached host `probe`. A PID
 * refusal is not reported when this spawn already dropped --unshare-pid
 * (core-only degrade) — the launch did not need that namespace.
 */
export function diagnoseSandboxNamespaceFailure(input: {
  linuxBwrap: boolean;
  text: string | undefined;
  probe: () => BwrapNamespaceFailure | undefined;
  pidNamespaceDropped: () => boolean;
}): BwrapNamespaceFailure | undefined {
  if (!input.linuxBwrap) return undefined;
  const fromText = classifyBwrapNamespaceFailure(input.text);
  if (fromText) return fromText;
  const probed = input.probe();
  if (probed === 'pid' && input.pidNamespaceDropped()) return undefined;
  return probed;
}

/** Docs section the startup-failure hint links to (docs-site sandbox.md). */
export function bwrapNamespaceDocUrl(locale: 'zh' | 'en'): string {
  return `https://deepcoldy.github.io/botmux/${locale === 'en' ? 'en/' : ''}sandbox#linux-namespace`;
}
