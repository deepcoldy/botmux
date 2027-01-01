/**
 * What an overload card may say about a process, and whether it may be ended.
 *
 * Pure: callers supply already-read facts. The same classifier runs when the card
 * is built (to leave the button off) and again right before the signal (to refuse),
 * so the two can never disagree about what is off limits.
 */
import { builtinFleetEntryMatches } from './fleet-process-identity.js';

export interface ProcessFacts {
  pid: number;
  /** undefined ⇒ could not be read. */
  uid?: number;
  /** Kernel comm on Linux, executable name on macOS. */
  comm: string;
  /** Resolved executable path; undefined when unreadable. */
  executable?: string;
  /** undefined ⇒ could not be read, which is not the same as "has no arguments". */
  argv?: readonly string[];
  kernelThread?: boolean;
}

export interface ProtectionContext {
  selfPid: number;
  /** undefined on platforms without uids. */
  selfUid?: number;
  /** Every ancestor of this daemon. */
  ancestors: ReadonlySet<number>;
  /** Pids recorded by the fleet supervisor and the daemon registry. */
  fleetPids: ReadonlySet<number>;
  /** The plugin supervisor, its services and everything below them. */
  pluginPids: ReadonlySet<number>;
}

/** Names that keep the host, its containers or every terminal session alive. */
const SYSTEM_NAMES = new Set([
  'init', 'launchd', 'kernel_task', 'windowserver', 'loginwindow', 'login', 'agetty', 'getty',
  'sshd', 'sshd-session', 'sshd-auth', 'cron', 'crond', 'rsyslogd', 'syslogd', 'auditd', 'udevd',
  'polkitd', 'networkmanager', 'nscd', 'chronyd', 'ntpd', 'snapd', 'supervisord', 'svscan', 'runit',
  'dockerd', 'containerd', 'runc', 'crio', 'conmon', 'podman', 'kubelet', '(sd-pam)',
  // The init of a container: ending it takes the whole container down.
  'tini', 'dumb-init', 'docker-init', 'catatonit', 's6-svscan',
]);
const SYSTEM_NAME_PREFIXES = ['systemd', 'containerd-', 'docker-', 'dbus-', 'sshd:'];
const SYSTEM_PATH_PREFIXES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  linux: ['/sbin/', '/usr/sbin/', '/lib/systemd/', '/usr/lib/systemd/', '/usr/libexec/'],
  darwin: ['/sbin/', '/usr/sbin/', '/usr/libexec/', '/System/'],
};
/** One of these hosts many sessions at once; ending it takes all of them down. */
const SESSION_HOST_NAMES = new Set(['tmux', 'tmux: server', 'tmux: client', 'herdr', 'herdr-core', 'hc', 'zellij', 'screen']);

const FLEET_ENTRIES = ['supervisor', 'daemon', 'dashboard', 'topic-indexer', 'core-only', 'plugin-supervisor', 'plugin-supervisor-swap'] as const;

function basename(path: string): string {
  return path.replace(/ \(deleted\)$/, '').split('/').pop() ?? '';
}

/** Session workers fork with a preload of their own; `worker.js` alone is far too
 *  common a name (vitest, jest and tinypool all have one) to mean "ours". */
function isSessionWorker(argv: readonly string[]): boolean {
  return argv.some(arg => arg === '__worker' || /(?:^|[\\/])worker-ipc-preload\.[cm]?[jt]s$/.test(arg));
}

/**
 * Why this process must not be ended, as the short label shown on the card, or
 * undefined when it may be. Fail closed: a fact that could not be read protects.
 */
export function processLockReason(
  p: ProcessFacts,
  ctx: ProtectionContext,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!Number.isSafeInteger(p.pid) || p.pid <= 1) return '系统进程';
  if (p.kernelThread) return '内核线程';
  if (p.pid === ctx.selfPid || ctx.ancestors.has(p.pid) || ctx.fleetPids.has(p.pid)) return 'Botmux 核心进程';
  if (ctx.pluginPids.has(p.pid)) return 'Botmux 插件服务';

  const names = [p.comm, p.executable ? basename(p.executable) : ''].map(n => n.trim().toLowerCase());
  if (names.some(n => SYSTEM_NAMES.has(n) || SYSTEM_NAME_PREFIXES.some(prefix => n.startsWith(prefix)))) return '系统进程';
  if (names.some(n => SESSION_HOST_NAMES.has(n))) return '终端会话宿主';
  // pm2 rewrites both its comm and its argv to "PM2 vX: God Daemon".
  if (/^pm2 v/.test(names[0]) || /^PM2 v/.test(p.argv?.[0] ?? '')) return '系统进程';
  if (p.executable && SYSTEM_PATH_PREFIXES[platform]?.some(prefix => p.executable!.startsWith(prefix))) return '系统进程';

  if (ctx.selfUid !== undefined && ctx.selfUid !== 0 && p.uid !== ctx.selfUid) {
    return p.uid === undefined ? '无法核实身份' : '其他用户的进程';
  }
  // Without the executable the system paths above were never checked; without argv
  // "is this a botmux daemon?" has no answer.
  if (!p.executable || p.argv === undefined || p.argv.length === 0) return '无法核实身份';
  // Source checkouts run the same entries as `.ts`.
  const commandLine = p.argv.map(arg => arg.replace(/\.ts$/, '.js')).join(' ');
  if (FLEET_ENTRIES.some(entry => builtinFleetEntryMatches(entry, commandLine))) return 'Botmux 核心进程';
  if (isSessionWorker(p.argv)) return 'Botmux 会话 worker';
  return undefined;
}

/** Runtimes whose own name says nothing about what they are running. */
const INTERPRETERS = /^(?:node|nodejs|bun|bunx|deno|npm|npx|pnpm|yarn|uv|python[\d.]*|pypy[\d.]*|ruby|perl|php|java|sh|bash|zsh|dash|fish)$/;
/** Main-thread names some runtimes set over their real comm. */
const RUNTIME_THREAD_NAME = /^(?:node-)?MainThread$/;

/**
 * The only words that may be taken from a command line. Argv can hold tokens,
 * prompts and private paths, so nothing outside this list is ever copied to the card.
 */
const KNOWN_TOOLS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'playwright', 'cypress', 'puppeteer', 'karma', 'tinypool',
  'tsc', 'tsserver', 'tsx', 'ts-node', 'tsup', 'swc', 'babel', 'esbuild', 'rollup', 'rolldown', 'webpack', 'vite',
  'parcel', 'turbo', 'nx', 'next', 'nuxt', 'astro', 'remix', 'storybook', 'eslint', 'prettier', 'biome', 'stylelint',
  'nodemon', 'pm2', 'node-gyp', 'electron', 'electron-builder', 'typescript-language-server',
  'pytest', 'pip', 'poetry', 'jupyter', 'ipykernel', 'uvicorn', 'gunicorn', 'celery', 'mypy', 'pyright', 'pylint',
  'ruff', 'black', 'torchrun', 'django', 'flask', 'streamlit',
  'gradle', 'maven', 'kotlinc', 'scalac', 'sbt', 'bazel', 'rspec', 'rails', 'phpunit', 'composer',
  'claude', 'codex', 'gemini', 'opencode', 'aider',
]);
const TOOL_ALIASES: Record<string, string> = { tinypool: 'vitest', typescript: 'tsc', '@playwright/test': 'playwright' };

function knownTool(word: string): string | undefined {
  const name = TOOL_ALIASES[word] ?? word;
  return KNOWN_TOOLS.has(name) ? name : undefined;
}

/** The tool an interpreter is running, when it is one we can name from a fixed list. */
function toolFromArgv(argv: readonly string[]): string | undefined {
  const rest = argv.slice(1);
  if (basename(argv[0] ?? '') === 'bun' && rest[0] === 'test') return 'bun test';
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    // `python -m pytest` names its tool; `-c`/`-e` carry code, not a name.
    if (arg === '-m') return knownTool(rest[i + 1] ?? '');
    if (/^-(?:c|e|p|-eval|-print)$/.test(arg)) return undefined;
    if (arg.startsWith('-')) continue;
    // A loader (`--import <file>`) is not what the process is running.
    if (i > 0 && /^(?:-r|--require|--import|--loader|--preload|--experimental-loader)$/.test(rest[i - 1])) continue;
    const pkg = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/.exec(arg)?.[1];
    const script = basename(arg).replace(/\.(?:[cm]?[jt]s|py|rb|php|jar)$/, '');
    const tool = (pkg ? knownTool(pkg) : undefined) ?? knownTool(script);
    if (tool) return tool;
    // `bun run x`, `npm exec x`: the next word is the script, keep looking once.
    if (i === 0 && /^(?:run|exec|x|dlx)$/.test(arg)) continue;
    // The first operand is the script; later ones are its own arguments.
    return undefined;
  }
  return undefined;
}

const MAX_NAME_LEN = 24;

/** Short, display-safe process name. Never contains command-line text outside {@link KNOWN_TOOLS}. */
export function processDisplayName(p: Pick<ProcessFacts, 'comm' | 'executable' | 'argv'>): string {
  const clean = (raw: string) => raw.replace(/[^\p{L}\p{N} ._+:()-]/gu, '').trim().slice(0, MAX_NAME_LEN).trim();
  const executable = p.executable ? clean(basename(p.executable)) : '';
  const comm = clean(p.comm);
  const base = (comm && !RUNTIME_THREAD_NAME.test(comm) ? comm : executable) || 'node';
  // Node's process.title reaches comm too: `node (vitest 3)`, `node --flag …`.
  const [runtime, ...titleWords] = base.split(/[ ()]+/).filter(Boolean);
  if (!INTERPRETERS.test(runtime?.toLowerCase() ?? '')) {
    // Linux comm is process-controlled too (prctl/process.title); it is safe only
    // when it agrees with the executable or names an allowlisted tool. Otherwise
    // a rewritten title could copy argv secrets onto the card despite the scrub.
    const namedTool = knownTool(runtime?.toLowerCase() ?? '') ?? titleWords.map(knownTool).find(Boolean);
    return namedTool ?? (base && base === executable ? base : executable || '未知进程');
  }
  return titleWords.map(knownTool).find(Boolean) ?? (p.argv && toolFromArgv(p.argv)) ?? runtime;
}
