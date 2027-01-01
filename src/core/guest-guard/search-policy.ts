import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalizeReadOnlyPath, isPathWithin } from '../read-only-credential-paths.js';
import { GREP, parseOptions, RIPGREP, type ParsedOptions } from './command-options.js';
import { ALLOW, ask, askHigh, strictest, type GuestGuardDecision } from './decision.js';
import { isSensitiveFileName, listTreeDecision, possiblePaths, readPathDecision, type GuestPathContext } from './path-policy.js';
import type { ShellWord } from './shell-parse.js';

/**
 * A recursive content search is fine unless its output could include a line of
 * a sensitive file. Most repositories carry an `.env` somewhere, so refusing on
 * mere presence would make every search need approval. Instead the same search
 * is tried on those few files alone: only when it finds nothing there does it
 * run unasked.
 */

/** True unless it is certain that the search prints no line of `files`. */
type PrintsFrom = (files: readonly string[]) => boolean;

const ENTRY_BUDGET = 200_000;
const TIME_BUDGET_MS = 3_000;
const MAX_INSPECTED_FILES = 64;
const MAX_INSPECTED_BYTES = 1024 * 1024;

interface ContentSearch {
  /** Absent = the output may contain any line of any file. */
  prints?: PrintsFrom;
  /** False when links met below the root are certainly not entered. */
  followsLinks?: boolean;
  /** False for ripgrep's default hidden-file filtering; grep/tool scans keep all. */
  includesHidden?: boolean;
}

export function contentSearchDecision(root: string, { prints, followsLinks = true, includesHidden = true }: ContentSearch, ctx: GuestPathContext): GuestGuardDecision {
  const direct = readPathDecision(root, ctx);
  if (direct.action !== 'allow') return direct;
  return strictest(possiblePaths(root, ctx).map(start => {
    if (!statSync(start, { throwIfNoEntry: false })?.isDirectory()) return ALLOW;
    const sensitive = sensitiveFilesBelow(start, root, followsLinks, includesHidden, ctx);
    return Array.isArray(sensitive) ? inspectedFilesDecision(sensitive, prints) : sensitive;
  }));
}

function inspectedFilesDecision(files: readonly string[], prints: PrintsFrom | undefined): GuestGuardDecision {
  const present = files.filter(path => statSync(path, { throwIfNoEntry: false }) !== undefined);
  if (present.length === 0) return ALLOW;
  const clear = prints !== undefined && present.length <= MAX_INSPECTED_FILES
    && present.every(path => statSync(path).size <= MAX_INSPECTED_BYTES) && !prints(present);
  return clear ? ALLOW : askHigh('sensitive_path', present[0]);
}

/** Every selected sensitive file below `start`, or why the tree is off limits. */
function sensitiveFilesBelow(
  start: string,
  root: string,
  followsLinks: boolean,
  includesHidden: boolean,
  ctx: GuestPathContext,
): string[] | GuestGuardDecision {
  const startedAt = Date.now();
  let entriesSeen = 0;
  const sensitive: string[] = [];
  const stack = [start];
  const linked = new Set<string>();
  while (stack.length > 0) {
    const directory = stack.pop()!;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    entriesSeen += entries.length;
    if (entriesSeen > ENTRY_BUDGET || Date.now() - startedAt > TIME_BUDGET_MS) return askHigh('sensitive_path', root);
    for (const entry of entries) {
      // Ripgrep skips hidden entries unless file-selection options say more.
      // Unknown ignore/glob rules stay conservatively included by the fallback.
      if (!includesHidden && entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // grep and diff also descend into dependency, build and VCS directories.
        // A directory named node_modules can contain .npmrc just like any other.
        const inside = readPathDecision(path, ctx);
        if (inside.action !== 'allow') return inside;
        stack.push(path);
      } else if (entry.isSymbolicLink() && !followsLinks) continue;
      else if (isSensitiveFileName(path)) sensitive.push(path);
      else if (entry.isSymbolicLink()) {
        const target = readPathDecision(path, ctx);
        if (target.action !== 'allow') return target;
        const real = canonicalizeReadOnlyPath(path, ctx.cwd);
        if (!real.ok || linked.has(real.path)) continue;
        // Direct traversal makes an internal target redundant only when its
        // path is selected too: hidden filtering may have skipped its parent.
        const direct = isPathWithin(start, real.path)
          && (includesHidden || relative(start, real.path).split(sep).every(part => !part.startsWith('.')));
        if (direct) continue;
        linked.add(real.path);
        if (statSync(real.path, { throwIfNoEntry: false })?.isDirectory()) stack.push(real.path);
      }
    }
  }
  return sensitive;
}

export interface SearchContext extends GuestPathContext {
  /** Harmless variables set in front of the command. */
  env?: Readonly<Record<string, string>>;
}

/** Options that decide which lines match; the rest of the grammar decides which
 * files are read or how matches look. */
const GREP_MATCHING = new Set(('-E -F -G -i -P -U -v -w -x --basic-regexp --extended-regexp --fixed-strings --ignore-case'
  + ' --no-ignore-case --invert-match --line-regexp --perl-regexp --word-regexp').split(' '));
const RIPGREP_MATCHING = new Set(('-E -F -i -P -s -S -U -v -w -x --case-sensitive --crlf --fixed-strings --ignore-case --invert-match'
  + ' --line-regexp --multiline --multiline-dotall --null-data --pcre2 --smart-case --word-regexp').split(' '));
/** Options that decide which files ripgrep reads. */
const RIPGREP_SELECTION = new Set(('-. -d -g -T -t -u --glob --glob-case-insensitive --hidden --iglob --max-depth --no-config --no-ignore --no-ignore-vcs'
  + ' --one-file-system --type --type-not --unrestricted').split(' '));

function spelled(options: ParsedOptions['options'], names: ReadonlySet<string>): string[] {
  return options.filter(option => names.has(option.name)).map(({ name, value }) =>
    value === undefined ? name : `${name}${name.startsWith('--') ? '=' : ''}${value.text}`);
}

/** Run the search on the sensitive files alone. */
function trial(program: string, options: readonly string[], patterns: readonly string[], ctx: SearchContext): PrintsFrom {
  return files => {
    const result = spawnSync(program, ['-q', '-a', ...options, ...patterns.flatMap(pattern => ['-e', pattern]), '--', ...files], {
      cwd: '/', env: { ...process.env, ...ctx.env }, stdio: 'ignore', timeout: TIME_BUDGET_MS,
    });
    // Without the real executable, inversion cannot be approximated by the
    // literal-containing fallback: a missing literal is precisely what prints.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      if (options.some(option => option === '-v' || option === '--invert-match')) return true;
      return patterns.some(pattern => containsRequiredText(pattern, files));
    }
    return result.status !== 1;
  };
}

function containsRequiredText(pattern: string, files: readonly string[]): boolean {
  const required = requiredSearchText(pattern);
  if (!required) return true;
  return files.some(path => {
    let text: string;
    // `ſ` is an `s` to a search that ignores case.
    try { text = readFileSync(path, 'utf8').toLowerCase().replaceAll('ſ', 's'); } catch { return true; }
    return required.some(literals => literals.every(literal => text.includes(literal)));
  });
}

/** A search tool built into the CLI. Nearly all of them are ripgrep; which
 * files they read differs, so hidden files and links count as read. */
export function toolSearchDecision(root: string, pattern: string, ctx: GuestPathContext): GuestGuardDecision {
  return contentSearchDecision(root, { prints: trial('rg', ['--no-config', '-i', '-U'], [pattern], ctx) }, ctx);
}

/** The shell commands `rg`, `grep`, `egrep` and `fgrep`. */
export function searchCommandDecision(program: string, args: ShellWord[], ctx: SearchContext, piped: boolean): GuestGuardDecision {
  const ripgrep = program === 'rg';
  const parsed = parseOptions(args, ripgrep ? RIPGREP : GREP);
  if (!parsed) return strictest([ask('command', { subject: program }), ...args.map(word => readPathDecision(word.text, ctx))]);
  const has = (...names: string[]): boolean => parsed.options.some(option => names.includes(option.name));
  if (has('--type-list')) return ALLOW;
  const roots = parsed.operands.map(word => word.text);
  const patterns = parsed.options.filter(option => option.name === '-e' || option.name === '--regexp').map(option => option.value!.text);
  if (patterns.length === 0 && !has('--files')) {
    const first = roots.shift();
    if (first === undefined) return ask('unreadable_command');
    patterns.push(first);
  }
  if (roots.length === 0) {
    // Without a file both read what is piped in; `grep -r` never does.
    if (ripgrep ? piped && !has('--files') : !has('-r', '-R', '--recursive', '--dereference-recursive')) return ALLOW;
    roots.push('.');
  }
  if (has('--files')) return strictest(roots.map(root => listTreeDecision(root, ctx)));
  if (ripgrep) {
    const matching = spelled(parsed.options, RIPGREP_MATCHING);
    // The trial inherits the same environment and must ignore that config too.
    if (has('--no-config')) matching.push('--no-config');
    return ripgrepDecision(parsed.options, roots, trial(program, matching, patterns, ctx), ctx);
  }
  const matching = spelled(parsed.options, GREP_MATCHING);
  // GNU grep, BSD grep and ugrep read these differently, and a CLI may have
  // replaced one by another.
  const ambiguous = !matching.some(option => /^(?:-P|--perl-regexp|-F|--fixed-strings)$/.test(option)) && program !== 'fgrep'
    && patterns.some(pattern => /\\(?:[AC-RT-VX-Zac-rt-vx-z0-9'`]|$)|\(\?/.test(pattern));
  const run = trial(program, matching, patterns, ctx);
  const included = includedNames(parsed.options);
  const prints: PrintsFrom = files => {
    const read = files.filter(included);
    return read.length > 0 && (ambiguous || run(read));
  };
  return strictest(roots.map(root => contentSearchDecision(root, { prints, followsLinks: has('-R', '--dereference-recursive') }, ctx)));
}

/** Files that `--include` leaves in the search. Only patterns of the form `*.ts`
 * are understood; with any other nothing is ruled out. */
function includedNames(options: ParsedOptions['options']): (path: string) => boolean {
  const globs = options.filter(option => option.name === '--include' || option.name === '--exclude');
  // The first of these options says whether unnamed files are read.
  if (globs[0]?.name !== '--include') return () => true;
  const suffixes = globs.filter(option => option.name === '--include').map(option => /^\*([\w.-]+)$/.exec(option.value!.text)?.[1]?.toLowerCase());
  return path => suffixes.some(suffix => suffix === undefined || path.toLowerCase().endsWith(suffix));
}

/** Ripgrep skips hidden and ignored files by rules only it knows completely, so
 * it is asked which files the command would read. */
function ripgrepDecision(options: ParsedOptions['options'], roots: readonly string[], prints: PrintsFrom, ctx: SearchContext): GuestGuardDecision {
  const direct = strictest(roots.map(root => readPathDecision(root, ctx)));
  if (direct.action !== 'allow') return direct;
  const cwd = resolve(ctx.cwd);
  const follows = options.some(option => option.name === '-L' || option.name === '--follow');
  // An inherited config can add matching, hidden and follow options. Unless
  // disabled, use conservative traversal: --files may hide a link's target.
  const configured = !options.some(option => option.name === '--no-config')
    && Boolean(ctx.env?.RIPGREP_CONFIG_PATH ?? process.env.RIPGREP_CONFIG_PATH);
  const listed = follows || configured ? undefined : spawnSync('rg', ['--files', '-0', '--no-messages', ...spelled(options, RIPGREP_SELECTION), '--', ...roots], {
    cwd, env: { ...process.env, ...ctx.env }, stdio: ['ignore', 'pipe', 'ignore'], timeout: TIME_BUDGET_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
  });
  if (!listed || (listed.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    // Without a file list, retain default hidden filtering. Explicit selection
    // options or an unknown config keep hidden entries conservatively included.
    const includesHidden = configured || options.some(option => RIPGREP_SELECTION.has(option.name));
    return strictest(roots.map(root => contentSearchDecision(root, {
      prints: configured ? undefined : prints,
      followsLinks: follows || configured,
      includesHidden,
    }, ctx)));
  }
  if (listed.error || listed.status === null) return askHigh('sensitive_path', roots[0]);
  const files = listed.stdout.split('\0').filter(Boolean).map(path => isAbsolute(path) ? path : join(cwd, path));
  for (const directory of new Set(files.map(path => dirname(path)))) {
    const inside = readPathDecision(directory, ctx);
    if (inside.action !== 'allow') return inside;
  }
  return inspectedFilesDecision(files.filter(path => isSensitiveFileName(path) || path.endsWith('/.git/config')), prints);
}

/** Alternatives of a pattern, each with the lower-cased text a match must contain. */
type SearchRequirement = readonly (readonly string[])[];

const MIN_LITERAL_LENGTH = 3;

/**
 * The fixed text any match of `pattern` must contain, per alternative. The
 * guest chose the pattern, so it is never executed here (a crafted expression
 * could stall the guard). Basic and extended syntax give `(`, `|`, `+`… opposite
 * escaping; both spellings are read as operators, which only ever drops
 * requirements. Undefined when some alternative requires nothing useful.
 */
export function requiredSearchText(pattern: string, fixedString = false): SearchRequirement | undefined {
  // Case folding of other scripts and inline flags change what the text means.
  if (!pattern || pattern.length > 2_000 || /[^\x00-\x7f]/.test(pattern) || (!fixedString && pattern.includes('(?'))) return undefined;
  if (fixedString) {
    const lines = pattern.split('\n').map(line => line.toLowerCase());
    return lines.every(line => line.length >= MIN_LITERAL_LENGTH) ? lines.map(line => [line]) : undefined;
  }
  // `(` is literal while `\|` separates in basic syntax: the split is unclear.
  if (pattern.includes('\\|') && /[()]/.test(pattern)) return undefined;
  const alternatives: string[][] = [[]];
  let run = '';
  const endRun = (): void => {
    if (run.length >= MIN_LITERAL_LENGTH) alternatives.at(-1)!.push(run.toLowerCase());
    run = '';
  };
  let index = 0;
  while (index < pattern.length) {
    let char = pattern[index]!;
    const escaped = char === '\\';
    if (escaped) {
      char = pattern[++index] ?? '';
      if (!char) return undefined;
      if (/[A-Za-z0-9]/.test(char)) {
        // Only classes and word boundaries are understood; `\x41` is not text.
        if (!/[bBwWsSdD]/.test(char)) return undefined;
        endRun(); index++; continue;
      }
      // Word and line anchors in some dialects, plain characters in others.
      if (/[<>'`]/.test(char)) { endRun(); index++; continue; }
    }
    if (char === '|' || char === '\n') { endRun(); alternatives.push([]); index++; continue; }
    if (char === '(') {
      endRun();
      const end = groupEnd(pattern, index);
      if (end !== undefined) { index = end + 1; continue; }
      if (!escaped) return undefined;
      index++; continue;
    }
    if (char === ')') { if (!escaped) return undefined; endRun(); index++; continue; }
    if (char === '*' || char === '?' || char === '{' || char === '+') {
      // The repeated character may be absent altogether.
      run = run.slice(0, -1);
      endRun();
      index++;
      if (char === '{') {
        const close = pattern.indexOf('}', index);
        if (close >= 0) index = close + 1;
      }
      continue;
    }
    if (!escaped && char === '[') {
      endRun();
      const end = classEnd(pattern, index);
      if (end === undefined) return undefined;
      index = end + 1; continue;
    }
    if (!escaped && (char === '.' || char === '^' || char === '$')) { endRun(); index++; continue; }
    run += char;
    index++;
  }
  endRun();
  return alternatives.every(literals => literals.length > 0) ? alternatives : undefined;
}

function classEnd(pattern: string, open: number): number | undefined {
  let index = open + 1;
  if (pattern[index] === '^') index++;
  if (pattern[index] === ']') index++;
  for (; index < pattern.length; index++) {
    if (pattern[index] === '\\') { index++; continue; }
    if (pattern.startsWith('[:', index)) {
      const close = pattern.indexOf(':]', index + 2);
      if (close < 0) return undefined;
      index = close + 1;
      continue;
    }
    if (pattern[index] === ']') return index;
  }
  return undefined;
}

function groupEnd(pattern: string, open: number): number | undefined {
  let depth = 0;
  for (let index = open; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '[') {
      const end = classEnd(pattern, index);
      if (end !== undefined) index = end;
    } else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return index;
  }
  return undefined;
}
