import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { botmuxShellCommand } from '../adapters/hook-command.js';
import { resolvePathThroughSymlinksOrNearest } from '../adapters/cli/read-isolation.js';
import { BOTS_CONFIG_ENV } from '../core/config-dir.js';
import { substituteReadOnlyAttachmentsRoot } from '../core/substitute-read-only-files.js';

export const SUBSTITUTE_READ_ONLY_BLOCK_MESSAGE =
  'AI 分身只读模式：禁止用文件工具读取 Botmux 队列、会话状态或配置（含自定义 BOTS_CONFIG）。当前群消息请使用 MCP botmux_history、botmux_quoted、botmux_chat_info；附件请通过 botmux_quoted download=true 写入本会话受控目录后读取，工作目录文件仍按既有只读边界处理。';

interface GuardInput {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

function covers(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
}

interface ConfigAuthority {
  lexical: string;
  canonical: string;
}

/** Atomic-write temp files and backups share the registry/global config stem. */
function isConfigSidecar(candidate: string, configPath: string): boolean {
  const configName = basename(configPath);
  const candidateName = basename(candidate);
  return dirname(candidate) === dirname(configPath)
    && candidateName !== configName
    && candidateName.startsWith(configName);
}

function canonical(path: string, baseCwd?: string): string {
  const resolved = resolvePathThroughSymlinksOrNearest(path, 'substitute-read-only-guard', baseCwd);
  if (!resolved) throw new Error('empty path');
  return resolved;
}

function expanded(raw: string, home: string): string {
  if (raw === '~') return home;
  // String prefix expansion only: path.join/resolve would fold `..` across a
  // symlink before the kernel-style canonicalizer can walk it.
  return raw.startsWith('~/') ? `${home}${raw.slice(1)}` : raw;
}

function hasParentSegment(raw: string): boolean {
  return raw.split('/').some(segment => segment === '..');
}

interface TargetedRead {
  /** Lexically resolved absolute path for prefix/glob reasoning. */
  candidate: string;
  /** Original path before lexical `..` folding, for kernel-style symlink walk. */
  walkPath: string;
  baseCwd: string;
  recursive: boolean;
  /** Static directory prefix before the first glob-magic path segment. */
  globPrefix?: string;
}

function targetedPath(input: GuardInput, home: string): TargetedRead | undefined | null {
  const tool = input.tool_name;
  const body = input.tool_input && typeof input.tool_input === 'object' && !Array.isArray(input.tool_input)
    ? input.tool_input as Record<string, unknown> : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const from = (key: string, optional: boolean): { raw: string; lexical: string } | undefined | null => {
    const rawValue = body[key];
    if (typeof rawValue !== 'string' || !rawValue) return optional ? undefined : null;
    const raw = expanded(rawValue, home);
    const lexical = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    return { raw, lexical };
  };
  if (tool === 'Read') {
    const path = from('file_path', false);
    return path == null ? path : { candidate: path.lexical, walkPath: path.raw, baseCwd: cwd, recursive: false };
  }
  if (tool === 'NotebookRead') {
    const path = from('notebook_path', false);
    return path == null ? path : { candidate: path.lexical, walkPath: path.raw, baseCwd: cwd, recursive: false };
  }
  if (tool === 'Grep') {
    const path = body.path === undefined ? { raw: cwd, lexical: resolve(cwd) } : from('path', false);
    return path == null ? path : { candidate: path.lexical, walkPath: path.raw, baseCwd: cwd, recursive: true };
  }
  if (tool === 'Glob') {
    const base = body.path === undefined ? { raw: cwd, lexical: resolve(cwd) } : from('path', false);
    if (base == null || hasParentSegment(base.raw)) return null;
    const pattern = typeof body.pattern === 'string' && body.pattern ? expanded(body.pattern, home) : '**/*';
    const absolute = isAbsolute(pattern);
    const segments = pattern.split('/').filter(Boolean);
    // Recursive globs containing parent segments are needlessly ambiguous at
    // trust boundaries. Callers can select a literal base path instead.
    if (hasParentSegment(pattern)) return null;
    const patternBase = absolute ? '/' : base.lexical;
    const magicAt = segments.findIndex(segment => /[*?[\]{}()]/.test(segment));
    const candidate = resolve(patternBase, ...segments);
    return {
      candidate,
      walkPath: candidate,
      baseCwd: cwd,
      recursive: true,
      ...(magicAt >= 0 ? { globPrefix: resolve(patternBase, ...segments.slice(0, magicAt)) } : {}),
    };
  }
  return undefined;
}

/** Return false only for a local-file tool that reaches the managed Botmux
 * state roots. Other tools are governed by the existing hard deny/MCP policy. */
export function substituteReadOnlyLocalReadAllowed(
  input: GuardInput,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const tool = input.tool_name;
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob' && tool !== 'NotebookRead') return true;
  const dataDir = env.SESSION_DATA_DIR?.trim();
  const sessionId = env.BOTMUX_SESSION_ID?.trim();
  const home = env.HOME?.trim() || homedir();
  const targeted = targetedPath(input, home);
  if (targeted == null || !dataDir) return false;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  try {
    const configAuthorities: ConfigAuthority[] = [env[BOTS_CONFIG_ENV], env.BOTMUX_GLOBAL_CONFIG_FILE]
      .filter((value): value is string => typeof value === 'string' && !!value.trim())
      .map(value => {
        const raw = value.trim();
        const lexical = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
        // Do not resolve `..` before the symlink walk: a config path may cross a
        // symlink and then use `..`, and the host loader keeps that raw path.
        return { lexical, canonical: canonical(raw, cwd) };
      });
    const dataDirLexical = resolve(dataDir);
    const botsRoot = join(dirname(dataDirLexical), 'bots');
    const protectedRoots = [...new Set([
      canonical(dataDirLexical),
      canonical(join(home, '.botmux')),
      // Per-bot homes live beside the session data root in multi-fleet layouts.
      canonical(botsRoot),
      // Multi-fleet deployments can pin the registry and global config outside
      // the default data/home roots; the child receives those exact paths.
      ...configAuthorities.map(config => config.canonical),
    ])];
    const candidate = canonical(targeted.walkPath, targeted.baseCwd);
    const lexicalCandidate = targeted.candidate;
    if (sessionId) {
      const lexicalAllow = substituteReadOnlyAttachmentsRoot(dataDir, sessionId);
      const canonicalDataDir = canonical(resolve(dataDir));
      const expectedAllow = substituteReadOnlyAttachmentsRoot(canonicalDataDir, sessionId);
      const actualAllow = canonical(lexicalAllow);
      const lexicalInAllow = covers(lexicalAllow, lexicalCandidate);
      const actualInAllow = covers(actualAllow, candidate);
      // A symlinked carve-out is not authority: it could point into another
      // bot's queue. Only the exact per-session directory below the canonical
      // data root may bypass the broader deny. If the lexical path claims the
      // carve-out but resolves elsewhere, or the carve-out itself is replaced,
      // fail closed even when that target lies outside every protected root.
      if (actualAllow === expectedAllow && actualInAllow) return true;
      if (lexicalInAllow || actualInAllow) return false;
    }
    if (targeted.globPrefix) {
      const prefix = canonical(targeted.globPrefix, targeted.baseCwd);
      if (protectedRoots.some(root => covers(root, prefix) || covers(prefix, root))) return false;
    }
    if (targeted?.recursive
      && protectedRoots.some(root => covers(root, candidate) || covers(candidate, root))) return false;
    if (configAuthorities.some(config =>
      isConfigSidecar(candidate, config.canonical)
      || isConfigSidecar(lexicalCandidate, config.lexical))) return false;
    return !protectedRoots.some(root => covers(root, candidate));
  } catch {
    return false;
  }
}

export function substituteReadOnlyGuardHookGroup() {
  return {
    matcher: 'Read|Grep|Glob|NotebookRead',
    hooks: [{
      type: 'command',
      command: botmuxShellCommand(['hook', 'substitute-read-only-guard']),
      onFailure: 'block',
    }],
  };
}

export function withSubstituteReadOnlyGuard(hooks: Record<string, unknown>): Record<string, unknown> {
  const existing = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  return { ...hooks, PreToolUse: [...existing, substituteReadOnlyGuardHookGroup()] };
}

/** `botmux hook substitute-read-only-guard`: exit 2 denies the tool call. */
export function runSubstituteReadOnlyGuardHook(): never {
  let input: GuardInput | null;
  try { input = JSON.parse(readFileSync(0, 'utf8')) as GuardInput; }
  catch { input = null; }
  if (input && substituteReadOnlyLocalReadAllowed(input)) process.exit(0);
  process.stderr.write(`${SUBSTITUTE_READ_ONLY_BLOCK_MESSAGE}\n`);
  process.exit(2);
}
