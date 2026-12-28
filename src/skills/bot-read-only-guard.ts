import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { botmuxShellCommand } from '../adapters/hook-command.js';
import { evaluateReadOnlyCredentialPath } from '../core/read-only-credential-paths.js';
import { substituteReadOnlyAttachmentsRoot } from '../core/substitute-read-only-files.js';
import { substituteReadOnlyLocalReadAllowed } from './substitute-read-only-guard.js';

export const BOT_READ_ONLY_BLOCK_MESSAGE =
  '只读工具模式：仅放行已勾选的只读能力。禁止 shell、写入、委派、任务状态修改及未审核工具；宿主机凭据路径（含 symlink 与递归搜索命中）均已屏蔽。';

interface GuardInput {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

interface Target {
  root: string;
  matchRoot: string;
  recursive: boolean;
  include?: string;
  follow: boolean;
}

function bodyOf(input: GuardInput): Record<string, unknown> {
  return input.tool_input && typeof input.tool_input === 'object' && !Array.isArray(input.tool_input)
    ? input.tool_input as Record<string, unknown> : {};
}

function expanded(raw: string, home: string): string {
  if (raw === '~') return home;
  return raw.startsWith('~/') ? `${home}${raw.slice(1)}` : raw;
}

function staticGlobRoot(pattern: string, base: string): string {
  const absolute = isAbsolute(pattern);
  const segments = pattern.split('/').filter(Boolean);
  const magicAt = segments.findIndex(segment => /[*?[\]{}()]/.test(segment));
  const prefix = magicAt < 0 ? segments.slice(0, -1) : segments.slice(0, magicAt);
  return resolve(absolute ? '/' : base, ...prefix);
}

function targetOf(input: GuardInput, home: string): Target | undefined | null {
  const body = bodyOf(input);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const from = (key: string, optional: boolean): string | undefined | null => {
    const value = body[key];
    if (typeof value !== 'string' || !value) return optional ? undefined : null;
    const raw = expanded(value, home);
    return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  };
  if (input.tool_name === 'Read') {
    const root = from('file_path', false);
    return root == null ? root : { root, matchRoot: root, recursive: false, follow: true };
  }
  if (input.tool_name === 'NotebookRead') {
    const root = from('notebook_path', false);
    return root == null ? root : { root, matchRoot: root, recursive: false, follow: true };
  }
  if (input.tool_name === 'Grep') {
    const root = body.path === undefined ? resolve(cwd) : from('path', false);
    const typeInclude = typeof body.type === 'string' && /^[a-z][a-z0-9-]*$/i.test(body.type)
      ? ({ ts: '*.ts', js: '*.js', py: '*.py', rust: '*.rs', go: '*.go', json: '*.json', md: '*.md', yaml: '*.yml' } as Record<string, string>)[body.type]
      : undefined;
    const include = typeof body.glob === 'string' && body.glob ? body.glob : typeInclude;
    return root == null ? root : { root, matchRoot: root, recursive: true, include, follow: body.follow === true };
  }
  if (input.tool_name === 'Glob') {
    const base = body.path === undefined ? resolve(cwd) : from('path', false);
    if (base == null) return base;
    const pattern = typeof body.pattern === 'string' && body.pattern ? expanded(body.pattern, home) : '**/*';
    if (pattern.split('/').includes('..')) return null;
    return { root: staticGlobRoot(pattern, base), matchRoot: base, recursive: true, include: pattern, follow: true };
  }
  return undefined;
}

/** Convert the common Claude glob subset to a relative-path matcher. Unsupported
 * syntax returns undefined and fails closed only if a protected entry is found. */
function globRegExp(pattern: string): RegExp | undefined {
  const basenameOnly = !pattern.includes('/');
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index++;
        if (pattern[index + 1] === '/') { index++; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (char === '?') source += '[^/]';
    else if (char === '{') {
      const end = pattern.indexOf('}', index + 1);
      if (end < 0) return undefined;
      const choices = pattern.slice(index + 1, end).split(',');
      if (!choices.every(choice => /^[A-Za-z0-9_.-]+$/.test(choice))) return undefined;
      source += `(?:${choices.map(choice => choice.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
      index = end;
    } else if (char === '[') {
      const end = pattern.indexOf(']', index + 1);
      if (end < 0) return undefined;
      const content = pattern.slice(index + 1, end);
      if (!/^!?[A-Za-z0-9_.-]+$/.test(content)) return undefined;
      // Glob negated classes use `!`; JavaScript RegExp uses `^`. Copying `!`
      // literally can make the precheck miss a protected file that Claude matches.
      source += content.startsWith('!') ? `[^${content.slice(1)}/]` : `[${content}]`;
      index = end;
    } else if (char === '(' || char === ')') {
      // Extglob groups such as `@(.env)` are valid Claude patterns. They are
      // outside this matcher's subset, so fail closed instead of treating the
      // parentheses as literals and missing the protected entry.
      return undefined;
    } else if ('\\.^$|+'.includes(char)) source += `\\${char}`;
    else source += char;
  }
  try { return new RegExp(`^${basenameOnly ? '(?:.*/)?' : ''}${source}$`); }
  catch { return undefined; }
}

function includesPath(include: string | undefined, matchRoot: string, candidate: string, home: string): boolean {
  if (!include) return true;
  if (include.startsWith('!')) return true; // exclusion-only filters stay conservative
  const pattern = expandedPattern(include, home);
  const absolutePattern = isAbsolute(pattern);
  const regexp = globRegExp(pattern.replaceAll('\\', '/'));
  if (!regexp) return true;
  const normalized = (absolutePattern ? candidate : relative(matchRoot, candidate)).replaceAll('\\', '/');
  return regexp.test(normalized) || (!pattern.includes('/') && regexp.test(basename(candidate)));
}

function expandedPattern(pattern: string, home: string): string {
  if (pattern === '~') return home;
  return pattern.startsWith('~/') ? `${home}${pattern.slice(1)}` : pattern;
}

function recursiveCredentialReadAllowed(
  target: Target,
  options: { homeDir: string; allowedAttachmentRoots: readonly string[] },
): boolean {
  let rootStat;
  try { rootStat = statSync(target.root); } catch { return false; }
  if (!rootStat.isDirectory()) {
    return evaluateReadOnlyCredentialPath(target.root, options).allow;
  }
  const started = Date.now();
  const visited = new Set<string>();
  let visitedEntries = 0;
  const walk = (directory: string): boolean => {
    if (++visitedEntries > 20_000 || Date.now() - started > 2_000) return false;
    let realDirectory;
    try { realDirectory = statSync(directory); } catch { return false; }
    if (!realDirectory.isDirectory()) return true;
    const identity = evaluateReadOnlyCredentialPath(directory, options);
    if (!identity.allow && includesPath(target.include, target.matchRoot, directory, options.homeDir)) return false;
    if (visited.has(identity.path)) return true;
    visited.add(identity.path);
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (++visitedEntries > 20_000 || Date.now() - started > 2_000) return false;
      const candidate = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const decision = evaluateReadOnlyCredentialPath(candidate, options);
        if (!decision.allow && includesPath(target.include, target.matchRoot, candidate, options.homeDir)) return false;
        if (target.follow) {
          try { if (statSync(candidate).isDirectory() && !walk(candidate)) return false; } catch { return false; }
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (!walk(candidate)) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      const decision = evaluateReadOnlyCredentialPath(candidate, options);
      if (!decision.allow && includesPath(target.include, target.matchRoot, candidate, options.homeDir)) return false;
    }
    return true;
  };
  return walk(target.root);
}

/** Generic credential policy layered on top of the original Botmux-state guard.
 * Direct reads use lexical+canonical checks; recursive searches additionally
 * verify that every potentially included entry is safe. */
export function botReadOnlyCredentialReadAllowed(input: GuardInput, env: NodeJS.ProcessEnv = process.env): boolean {
  const tool = input.tool_name;
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob' && tool !== 'NotebookRead') return true;
  const home = env.HOME?.trim() || homedir();
  const dataDir = env.SESSION_DATA_DIR?.trim();
  const sessionId = env.BOTMUX_SESSION_ID?.trim();
  if (!dataDir || !sessionId) return false;
  const target = targetOf(input, home);
  if (!target) return false;
  const attachments = [substituteReadOnlyAttachmentsRoot(dataDir, sessionId)];
  const direct = evaluateReadOnlyCredentialPath(target.root, { homeDir: home, cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(), allowedAttachmentRoots: attachments });
  if (!direct.allow) return false;
  if (!target.recursive) return true;
  return recursiveCredentialReadAllowed(target, { homeDir: home, allowedAttachmentRoots: attachments });
}

export function isBotReadOnlyToolCallAllowed(
  input: GuardInput,
  options: { workspaceCode: boolean; webRead: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const tool = input.tool_name;
  // Strict MCP config permits only the managed botmux server. Its tools/list and
  // execution fence apply each category independently; unknown servers never reach this arm.
  if (typeof tool === 'string' && tool.startsWith('mcp__botmux__')) return true;
  if (tool === 'WebFetch' || tool === 'WebSearch') return options.webRead;
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob' && tool !== 'NotebookRead') return false;
  return options.workspaceCode
    && substituteReadOnlyLocalReadAllowed(input, env)
    && botReadOnlyCredentialReadAllowed(input, env);
}

export function runBotReadOnlyGuardHook(workspaceCode: boolean, webRead: boolean): never {
  let input: GuardInput | null;
  try { input = JSON.parse(readFileSync(0, 'utf8')) as GuardInput; }
  catch { input = null; }
  if (input && isBotReadOnlyToolCallAllowed(input, { workspaceCode, webRead })) process.exit(0);
  process.stderr.write(`${BOT_READ_ONLY_BLOCK_MESSAGE}\n`);
  process.exit(2);
}

export function botReadOnlyHooksJson(options: { workspaceCode: boolean; webRead: boolean }): string {
  return JSON.stringify({ hooks: { PreToolUse: [{
    matcher: '*',
    hooks: [{
      type: 'command',
      command: botmuxShellCommand(['hook', 'bot-readonly-guard', options.workspaceCode ? '1' : '0', options.webRead ? '1' : '0']),
      onFailure: 'block',
    }],
  }] } }, null, 2) + '\n';
}

function writeIfChanged(file: string, content: string): void {
  try { if (readFileSync(file, 'utf8') === content) return; } catch { /* create below */ }
  atomicWriteFileSync(file, content);
}

/** Session-scoped managed plugin. Its hooks invoke the current botmux binary;
 * no __dirname/dist path is ever persisted for another process. */
export function ensureBotReadOnlyPluginDir(
  pluginDir: string,
  options: { sessionId: string; workspaceCode: boolean; webRead: boolean },
): string | undefined {
  const digest = createHash('sha256').update(options.sessionId).digest('hex').slice(0, 32);
  const root = join(pluginDir, 'bot-readonly', digest);
  try {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'hooks'), { recursive: true });
    writeIfChanged(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'botmux-read-only-tools', description: 'Bot-level read-only tools and host credential guard', version: '1.0.0',
    }, null, 2) + '\n');
    writeIfChanged(join(root, 'hooks', 'hooks.json'), botReadOnlyHooksJson(options));
    return root;
  } catch (error) {
    logger.warn(`[readonly] failed to write managed guard plugin: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
