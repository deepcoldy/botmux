import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPathWithin } from '../read-only-credential-paths.js';
import { GIT_CONTENT, GIT_GREP, parseOptions, type ParsedOptions } from './command-options.js';
import { ask, askHigh, ALLOW, type GuestGuardDecision } from './decision.js';
import { isSensitiveFileName } from './path-policy.js';
import type { ShellWord } from './shell-parse.js';

/** Runs one read-only git query. `undefined` = git could not answer in time. */
export type GitQuery = (repo: string, args: readonly string[]) => { status: number; stdout: string } | undefined;

export const queryGit: GitQuery = (repo, args) => {
  const { status, stdout } = spawnSync('git', ['--no-optional-locks', '--no-pager', '-c', 'core.fsmonitor=false', '-C', repo, ...args], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  });
  return status === null ? undefined : { status, stdout };
};

/** These print names, numbers or messages, never lines of a file. */
const WITHOUT_CONTENT = new Set(['-s', '--no-patch', '--stat', '--shortstat', '--numstat', '--summary', '--compact-summary', '--name-only', '--name-status', '--raw']);
const WITH_CONTENT = new Set(['-p', '-u', '-U', '-W', '--patch', '--unified', '--function-context', '--word-diff', '--inter-hunk-context']);
/** Options that decide which commits and files are shown. */
const SELECTION = new Set(['-n', '-S', '-G', '-i', '-E', '-F', '-P', '--max-count', '--skip', '--since', '--until', '--after', '--before', '--author', '--committer', '--grep',
  '--all-match', '--invert-grep', '--regexp-ignore-case', '--extended-regexp', '--fixed-strings', '--perl-regexp', '--pickaxe-regex', '--pickaxe-all', '--all', '--branches',
  '--tags', '--remotes', '--follow', '--first-parent', '--no-merges', '--merges', '--reverse', '--topo-order', '--date-order', '--author-date-order', '--cherry-pick',
  '--no-walk', '--diff-filter', '--cached', '--staged', '--merge-base']);

function spelled(options: ParsedOptions['options'], keep: (name: string) => boolean): string[] {
  return options.filter(option => keep(option.name)).map(({ name, value }) =>
    value === undefined ? name : `${name}${name.startsWith('--') ? '=' : ''}${value.text}`);
}

/** `HEAD:.env`, `:0:.env`, `a:.env..b:x`: any part may be the path. */
function namesSensitiveFile(name: string): boolean {
  return name.split(':').some((part, index, parts) => isSensitiveFileName(parts.slice(index).join(':')) || part.split('..').some(isSensitiveFileName));
}

/**
 * `git show`, `git diff` and `git log -p` print file contents without naming
 * the files on the command line. Ask git which files the same query touches
 * before letting it print them.
 */
export function gitContentDecision(command: 'log' | 'show' | 'diff', args: readonly ShellWord[], repo: string, query: GitQuery = queryGit): GuestGuardDecision {
  const unclear = ask('command', { subject: `git ${command}` });
  const parsed = parseOptions(args, GIT_CONTENT[command]);
  if (!parsed) return unclear;
  const top = topLevel(repo, query);
  if (top === undefined) return unclear;
  const operands = parsed.operands.map(word => word.text);
  const named = operands.find(namesSensitiveFile);
  if (named !== undefined) return askHigh('sensitive_path', named);
  /** `HEAD:src/a.ts` prints that file, whose name was just checked. */
  const files = new Set<string>();
  for (const operand of operands.slice(0, parsed.separatorAt)) {
    // `a..b`, `^a`, `a^!`: each end is an object of its own.
    for (const part of operand.includes(':') ? [operand] : operand.split(/\.{2,3}/)) {
      const object = part.replace(/^\^/, '').replace(/\^(?:[!@]|-\d*)$/, '');
      if (!object) continue;
      const type = query(repo, ['cat-file', '-t', '--end-of-options', object]);
      if (!type) return unclear;
      if (type.status !== 0 || !/^(?:blob|tree)$/.test(type.stdout.trim())) continue;
      if (operand.includes(':')) files.add(operand);
      else if (type.stdout.trim() === 'blob') return askHigh('sensitive_path', `git ${command} ${operand}`);
    }
  }
  // Given two files outside a repository, `git diff` compares them like `diff`.
  if (operands.some(operand => existsSync(resolve(repo, operand)) && !isPathWithin(top, realpathSync(resolve(repo, operand))))) return unclear;
  const has = (names: ReadonlySet<string>): boolean => parsed.options.some(option => names.has(option.name));
  if (!has(WITH_CONTENT) && (command === 'log' || has(WITHOUT_CONTENT))) return ALLOW;
  const revisions = operands.slice(0, parsed.separatorAt).filter(operand => command !== 'show' || !files.has(operand));
  if (files.size > 0 && revisions.length === 0) return ALLOW;
  const names = query(repo, [command, '--name-status', '-z', ...(command === 'diff' ? [] : ['--format=']), ...spelled(parsed.options, name => SELECTION.has(name)),
    ...args.map(word => word.text).filter(text => /^-\d+$/.test(text)), ...revisions, ...(parsed.separatorAt === undefined ? [] : ['--', ...operands.slice(parsed.separatorAt)])]);
  if (names?.status !== 0) return unclear;
  const sensitive = names.stdout.split('\0').map(name => name.trim()).find(name => name && isSensitiveFileName(name));
  return sensitive === undefined ? ALLOW : askHigh('sensitive_path', sensitive);
}

function topLevel(repo: string, query: GitQuery): string | undefined {
  const top = query(repo, ['rev-parse', '--show-toplevel']);
  try { return top?.status === 0 ? realpathSync(top.stdout.replace(/\n$/, '')) : undefined; } catch { return undefined; }
}

const GREP_PRESENTATION = new Set(['-A', '-B', '-C', '-c', '-H', '-h', '-I', '-l', '-L', '-m', '-n', '-o', '-p', '-q', '-W', '--after-context', '--all-match', '--before-context',
  '--break', '--color', '--column', '--context', '--count', '--files-with-matches', '--files-without-match', '--full-name', '--function-context', '--heading', '--line-number',
  '--max-count', '--name-only', '--no-color', '--null', '--only-matching', '--quiet', '--show-function', '--threads']);

/** `git grep` may search old versions as well: let git name the files it finds. */
export function gitGrepDecision(args: readonly ShellWord[], repo: string, query: GitQuery = queryGit): GuestGuardDecision {
  const unclear = ask('command', { subject: 'git grep' });
  const parsed = parseOptions(args, GIT_GREP);
  if (!parsed || topLevel(repo, query) === undefined) return unclear;
  const operands = parsed.operands.map(word => word.text);
  const named = parsed.options.some(option => option.name === '-e');
  const pattern = named ? [] : operands.splice(0, 1);
  if (!named && pattern.length === 0) return unclear;
  const boundary = parsed.separatorAt === undefined ? undefined : Math.max(0, parsed.separatorAt - pattern.length);
  const found = query(repo, ['grep', '-l', '-z', '-a', ...spelled(parsed.options, name => !GREP_PRESENTATION.has(name)), ...pattern.flatMap(text => ['-e', text]),
    ...operands.slice(0, boundary), ...(boundary === undefined ? [] : ['--', ...operands.slice(boundary)])]);
  if (!found || found.status > 1) return unclear;
  const sensitive = found.stdout.split('\0').find(name => name && namesSensitiveFile(name));
  return sensitive === undefined ? ALLOW : askHigh('sensitive_path', sensitive);
}

/** `git cat-file -p <object>` prints whatever the object is. */
export function gitObjectDecision(object: string, repo: string, query: GitQuery = queryGit): GuestGuardDecision {
  const type = query(repo, ['cat-file', '-t', object]);
  if (!type) return ask('command', { subject: 'git cat-file' });
  return type.status === 0 && type.stdout.trim() === 'blob' ? askHigh('sensitive_path', `git cat-file ${object}`) : ALLOW;
}

/** Remote addresses are fine to show unless their userinfo could carry a credential. */
export function gitRemoteDecision(repo: string, query: GitQuery = queryGit): GuestGuardDecision {
  const remotes = query(repo, ['remote', '-v']);
  if (!remotes) return ask('command', { subject: 'git remote' });
  return /:\/\/[^/\s@]*:[^/\s@]+@|\bhttps?:\/\/[^/\s@]+@/i.test(remotes.stdout) ? askHigh('sensitive_path', 'git remote') : ALLOW;
}
