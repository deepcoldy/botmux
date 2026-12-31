/**
 * Programs whose arguments are small languages of their own: an expression or
 * script decides whether they only print. Everything not recognised here needs
 * approval.
 */
import { ALLOW, ask, askHigh, strictest, type GuestGuardDecision } from './decision.js';
import { FD, parseOptions } from './command-options.js';
import { listTreeDecision, readPathDecision, type GuestPathContext } from './path-policy.js';
import type { ShellWord } from './shell-parse.js';

/** Operands that name files; `-` is standard input. */
export function readableFiles(words: readonly ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  return strictest(words.filter(word => word.text && word.text !== '-').map(word => readPathDecision(word.text, ctx)));
}

const FIND_FLAGS = new Set(('( ) ! , -a -and -or -o -not -true -false -print -print0 -ls -empty -readable -writable -executable -prune -quit -daystart -depth -d -xdev -mount'
  + ' -noleaf -nouser -nogroup').split(' '));
const FIND_VALUES = new Set(('-name -iname -path -ipath -wholename -iwholename -lname -ilname -regex -iregex -regextype -type -xtype -maxdepth -mindepth -size -mtime -mmin -atime'
  + ' -amin -ctime -cmin -used -user -group -uid -gid -perm -links -inum -fstype -printf').split(' '));
const FIND_FILES = /^-(?:samefile|[ac]?newer|newer[aBcm][aBcm])$/;

/** `find` and `fd` print names only, so what matters is where they start. */
export function findDecision(program: string, args: ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  let roots: ShellWord[];
  let shallow = false;
  let unknown: string | undefined;
  if (program === 'find') {
    let index = 0;
    while (/^-(?:H|P|O\d)$/.test(args[index]?.text ?? '')) index++;
    if (args[index]?.text === '-L') { unknown = '-L'; index++; }
    const first = index;
    while (index < args.length && !/^[-(!,)]/.test(args[index]!.text)) index++;
    roots = args.slice(first, index);
    for (; index < args.length; index++) {
      const { text } = args[index]!;
      if (FIND_FLAGS.has(text)) continue;
      const value = args[++index];
      if (value && (FIND_VALUES.has(text) || /^-newer[aBcm]t$/.test(text))) { shallow ||= text === '-maxdepth' && /^[01]$/.test(value.text); continue; }
      if (value && FIND_FILES.test(text)) { roots.push(value); continue; }
      unknown ??= text;
      index--;
    }
  } else {
    const parsed = parseOptions(args, FD);
    if (!parsed) return ask('command', { subject: program });
    roots = parsed.operands.slice(1);
    shallow = parsed.options.some(({ name, value }) => /^(?:-d|--max-depth)$/.test(name) && value?.text === '1');
  }
  if (roots.length === 0) roots = [{ text: '.', glob: false }];
  return strictest([
    readableFiles(roots, ctx),
    ...(shallow ? [] : roots.map(root => listTreeDecision(root.text, ctx))),
    ...(unknown === undefined ? [] : [ask('command', { subject: `${program} ${unknown}` })]),
  ]);
}

export function sedDecision(args: ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  const scripts: string[] = [];
  const files: ShellWord[] = [];
  let explicit = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    if (/^-(?:n|E|r|s|u|nE|En|nr|rn)$|^--(?:quiet|silent|regexp-extended|separate)$/.test(word.text)) continue;
    if (word.text === '-e' || word.text === '--expression' || /^-n[Er]?e$/.test(word.text)) {
      const script = args[++index];
      if (!script) return ask('unreadable_command');
      scripts.push(script.text);
      explicit = true;
      continue;
    }
    if (word.text.startsWith('-') && word.text !== '-') return ask(/^-(?:[a-zA-Z]*i|-in-place)/.test(word.text) ? 'write_file' : 'command', { subject: 'sed' });
    if (!explicit && scripts.length === 0) scripts.push(word.text);
    else files.push(word);
  }
  const address = '(?:\\d+|\\$|/(?:[^/\\\\]|\\\\.)*/)';
  const safe = new RegExp(`^\\s*(?:${address}(?:,(?:\\+?\\d+|\\$|/(?:[^/\\\\]|\\\\.)*/))?\\s*)?(?:!?[pdq=]|s([/|#,@])(?:(?!\\1)[^\\\\\\n]|\\\\.)*\\1(?:(?!\\1)[^\\\\\\n]|\\\\.)*\\1[gpIi0-9]*)\\s*$`);
  const commands = scripts.flatMap(script => /^[^;/|#,@]*(?:;[^;/|#,@]*)*$/.test(script) ? script.split(';') : [script]).filter(part => part.trim());
  if (commands.length === 0 || !commands.every(part => safe.test(part))) return ask('command', { subject: 'sed' });
  return readableFiles(files, ctx);
}

export function awkDecision(args: ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  const unclear = ask('command', { subject: 'awk' });
  const parsed = parseOptions(args, { short: 'F:v:' });
  const [program, ...files] = parsed?.operands ?? [];
  if (!parsed || !program || !awkOnlyPrints(program.text)) return unclear;
  // gawk opens network connections under this name.
  if (files.some(word => word.text.includes('/inet'))) return unclear;
  return readableFiles(files, ctx);
}

/** No pipe, redirection, `getline`, `system()`, extension or table of the
 * environment: those reach outside the input. */
function awkOnlyPrints(program: string): boolean {
  if (/\b(?:getline|system|close|fflush|ENVIRON|PROCINFO|ARGV|ARGC|SYMTAB|FUNCTAB)\b/.test(program)) return false;
  const code = awkCode(program);
  if (code === undefined) return !/[|>@]/.test(program);
  let braces = 0;
  let parentheses = 0;
  for (const char of code.replaceAll('||', '  ')) {
    if (char === '{') braces++;
    else if (char === '}') braces--;
    else if (char === '(') parentheses++;
    else if (char === ')') parentheses--;
    else if (char === '|' || char === '@') return false;
    // Outside an action, or inside parentheses, `>` can only compare.
    else if (char === '>' && braces > 0 && parentheses === 0) return false;
    if (braces < 0 || parentheses < 0) return false;
  }
  return true;
}

/** The program with its strings and patterns blanked, or undefined where a slash
 * could be a division as well as the start of a pattern. */
function awkCode(program: string): string | undefined {
  let code = '';
  for (let index = 0; index < program.length; index++) {
    const char = program[index]!;
    if (char === '#' || char === '\\') return undefined;
    if (char !== '"' && char !== '/') { code += char; continue; }
    if (char === '/' && !/(?:^|[({,;!&|~}])$/.test(code.trimEnd())) return undefined;
    const body = (char === '"' ? /^"(?:[^"\\\n]|\\.)*"/ : /^\/(?:[^/\\\n[]|\\.|\[[^\]/\\\n]+\])*\//).exec(program.slice(index));
    if (!body) return undefined;
    code += '0';
    index += body[0].length - 1;
  }
  return code;
}

export function jqDecision(args: ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  const files: ShellWord[] = [];
  let filter: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    const { text } = word;
    if (/^-[aCcejMnRrSs]+$/.test(text) || /^--(?:ascii-output|color-output|compact-output|exit-status|join-output|monochrome-output|null-input|raw-input|raw-output|slurp|sort-keys|tab)$/.test(text)) continue;
    if (text === '--indent') { index++; continue; }
    if (/^--(?:arg|argjson|slurpfile|rawfile)$/.test(text) && args[index + 2]) {
      if (/file$/.test(text)) files.push(args[index + 2]!);
      index += 2;
      continue;
    }
    if (text.startsWith('-') && text !== '-') return ask('command', { subject: 'jq' });
    if (filter === undefined) filter = text;
    else files.push(word);
  }
  if (filter === undefined) return ask('unreadable_command');
  if (/(?:^|[^.\w]|\.\.)env\b|\$ENV\b|\$__prog_args\b/.test(filter)) return askHigh('environment', 'jq env');
  if (/\b(?:import|include)\b/.test(filter)) return ask('command', { subject: 'jq' });
  return readableFiles(files, ctx);
}

const PS_COLUMN = /^(?:pid|ppid|pgid|pgrp|sid|sess|tid|lwp|user|uid|group|gid|r(?:user|uid|group|gid)|e(?:user|uid|group|gid)|comm|ucomm|args|cmd|command|etimes?|time|cputime|times|c|cp|pcpu|%cpu|pmem|%mem|rss|rssize|vsz|vsize|sz|size|stat|state|s|f|tty|tt|tname|nice|ni|pri|psr|nlwp|thcount|l?start(?:_time)?|bsdstart|bsdtime|wchan|cgroup)$/i;

export function psDecision(args: readonly ShellWord[]): GuestGuardDecision {
  const text = args.map(word => word.text);
  const environment = askHigh('environment', 'ps');
  const unclear = ask('command', { subject: 'ps' });
  for (let index = 0; index < text.length; index++) {
    const arg = text[index]!;
    let columns: string | undefined;
    if (arg.startsWith('--')) {
      const [name, value] = arg.split(/=(.*)/s, 2);
      if (/^--(?:no-headers?|headers?|forest|deselect)$/.test(name!) && value === undefined) continue;
      if (!/^--(?:format|sort|pid|ppid|user|User|group|Group|sid|tty|cols|columns|width|rows|lines)$/.test(name!)) return unclear;
      const given = value ?? text[++index];
      if (name === '--format') columns = given ?? '';
    } else if (/^\d+(?:,\d+)*$/.test(arg)) continue;
    else {
      // `ps e` and macOS `ps -E` print the environment of every process.
      const [, dash, flags, option, glued] = /^(-?)([AaCdefFghHjlLMmNnrSTuVwxyZcEX]*?)(?:([oOCpsUGtqkugk])(.*))?$/s.exec(arg) ?? [];
      if (flags === undefined) return unclear;
      const letters = `${flags}${option && !/[oO]/.test(option) && !dash ? option : ''}`;
      if (letters.includes('E') || (!dash && letters.includes('e'))) return environment;
      if (option === undefined) continue;
      // `aux`: these letters take a value only after a dash.
      if (!dash && /[gu]/.test(option)) {
        if (!/^[AaclnhHjmNrSTuvwxgf]*$/.test(glued!)) return /e/i.test(glued!) ? environment : unclear;
        continue;
      }
      const given = glued || text[++index];
      // On macOS `-u` and `-g` take no value: this would be `ps -u e`.
      if (/[gu]/.test(option) && /^[AaCcdeEfGghjlMmOoprSTtUuvwx]*e[AaCcdeEfGghjlMmOoprSTtUuvwx]*$/i.test(given ?? '')) return environment;
      if (/[oO]/.test(option)) columns = given ?? '';
    }
    if (columns !== undefined && !columns.split(/[\s,]+/).filter(Boolean).every(column => PS_COLUMN.test(column.replace(/(?::\d+)?(?:=.*)?$/s, '')))) {
      return /env/i.test(columns) ? environment : unclear;
    }
  }
  return ALLOW;
}

/** Shells evaluate a "number" given to `printf` or `test`, and with it any
 * command inside an array index, so numbers have to be plain ones. */
const PLAIN_NUMBER = /^[-+]?\d+(?:\.\d+)?$/;

export function printfDecision(args: readonly ShellWord[]): GuestGuardDecision {
  const [format, ...values] = args.map(word => word.text);
  if (format === undefined || format.startsWith('-')) return ask('command', { subject: 'printf' });
  const conversions = [...format.replaceAll('%%', '').matchAll(/%([-+ #0]*\d*(?:\.\d+)?)(.?)/gs)].map(match => match[2]!);
  if (conversions.every(letter => /^[bcqs]$/.test(letter))) return ALLOW;
  return conversions.every(letter => /^[bcqsdiouxXeEfFgG]$/.test(letter)) && values.every(value => PLAIN_NUMBER.test(value))
    ? ALLOW : ask('command', { subject: 'printf' });
}

export function testDecision(program: string, args: readonly ShellWord[], ctx: GuestPathContext): GuestGuardDecision {
  const unclear = ask('command', { subject: program });
  const words = args.map(word => word.text);
  if (program === '[' && words.pop() !== ']') return unclear;
  for (const [index, word] of words.entries()) {
    if (/^-(?:eq|ne|gt|ge|lt|le)$/.test(word)) {
      if (!PLAIN_NUMBER.test(words[index - 1] ?? '') || !PLAIN_NUMBER.test(words[index + 1] ?? '')) return unclear;
    } else if (word.startsWith('-') && !/^-(?:[abcdefghknoprsuwxzGLOS]|nt|ot|ef|\d+)$/.test(word)) return unclear;
  }
  return strictest(words.filter(word => word && !word.startsWith('-')).map(word => readPathDecision(word, ctx)));
}
