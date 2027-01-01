/**
 * A deliberately small shell reader for the guest guard.
 *
 * It only accepts syntax whose meaning is fully known without running a shell:
 * literal words, quotes, `$HOME`/`~`, pipelines, `&&` `||` `;`, plain
 * redirections and literal heredocs. Anything that would make the shell compute
 * a word (command substitution, other variables, brace expansion, control flow,
 * background jobs…) is reported as unreadable, and the caller must then treat the
 * command as "needs approval" rather than guess. It is a reader, not an emulator:
 * widening it means proving bash and zsh both read the new syntax the same way.
 */

export interface ShellWord {
  text: string;
  /** Contains an unquoted glob character the shell would expand to file names. */
  glob: boolean;
}

export interface ShellCommand {
  words: ShellWord[];
  /** `NAME=value` prefixes, or a bare assignment when `words` is empty. */
  assignments: Array<{ name: string; value: string }>;
  /** Redirection targets that create or change a file (`/dev/null` is dropped). */
  writes: string[];
  /** Redirection sources (`< file`). */
  reads: string[];
}

export type ShellConnector = 'start' | '&&' | '||' | ';';

export interface ShellPipeline {
  connector: ShellConnector;
  commands: ShellCommand[];
}

export type ShellUnreadableReason = 'variable' | 'substitution' | 'syntax' | 'too_long';

export type ShellReading =
  | { ok: true; pipelines: ShellPipeline[] }
  | { ok: false; reason: ShellUnreadableReason };

const MAX_SHELL_SOURCE = 32 * 1024;
/** A delimiter is taken literally except for its quotes: `<<~` ends at `~`. */
const HEREDOC_DELIMITER = /^(?:'([\w.-]+)'|"([\w.-]+)"|(\\?)([\w.-]+))(?=$|[\s;|&()<>])/;
const RESERVED = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'select', 'function', 'in', 'time', 'coproc', '!', '{', '}', '[[', ']]', 'repeat', 'foreach', 'end', 'nocorrect', 'noglob',
]);

class Unreadable extends Error {
  constructor(readonly reason: ShellUnreadableReason) { super(reason); }
}

export function readShell(source: string, home: string): ShellReading {
  if (source.length > MAX_SHELL_SOURCE) return { ok: false, reason: 'too_long' };
  // Terminal control bytes can make an approval card show something else than
  // what runs. Tabs and newlines are ordinary shell whitespace.
  if (/[\0-\x08\x0b-\x1f\x7f]/.test(source)) return { ok: false, reason: 'syntax' };
  try {
    return { ok: true, pipelines: new Reader(source, home).read() };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, reason: error.reason };
    throw error;
  }
}

class Reader {
  private at = 0;
  private readonly pipelines: ShellPipeline[] = [];
  private pendingHeredocs: Array<{ delimiter: string; quoted: boolean; stripTabs: boolean }> = [];

  constructor(private readonly src: string, private readonly home: string) {}

  read(): ShellPipeline[] {
    let connector = 'start' as ShellConnector;
    let pipeline: ShellPipeline = { connector, commands: [] };
    let command = emptyCommand();
    const endCommand = (required: boolean): void => {
      if (isEmpty(command)) {
        if (required) throw new Unreadable('syntax');
        return;
      }
      pipeline.commands.push(command);
      command = emptyCommand();
    };
    const endPipeline = (next: ShellConnector, required: boolean): void => {
      endCommand(required || pipeline.commands.length > 0);
      if (pipeline.commands.length > 0) this.pipelines.push(pipeline);
      connector = next;
      pipeline = { connector, commands: [] };
    };

    for (;;) {
      this.skipBlanks();
      const ch = this.src[this.at];
      if (ch === undefined) break;
      if (ch === '\n') {
        this.at++;
        this.consumeHeredocs();
        // A newline right after `|`, `&&` or `||` continues the same list.
        if (isEmpty(command) && (pipeline.commands.length > 0 || (connector !== ';' && connector !== 'start'))) continue;
        endPipeline(';', false);
        continue;
      }
      if (ch === '#') { while (this.at < this.src.length && this.src[this.at] !== '\n') this.at++; continue; }
      if (ch === ';') {
        if (this.src[this.at + 1] === ';') throw new Unreadable('syntax');
        this.at++;
        endPipeline(';', true);
        continue;
      }
      if (ch === '&') {
        const next = this.src[this.at + 1];
        if (next === '&') { this.at += 2; endPipeline('&&', true); continue; }
        if (next === '>') {
          this.at += 2;
          if (this.src[this.at] === '>') this.at++;
          this.addWrite(command, this.redirectionTarget());
          continue;
        }
        throw new Unreadable('syntax');
      }
      if (ch === '|') {
        const next = this.src[this.at + 1];
        if (next === '|') { this.at += 2; endPipeline('||', true); continue; }
        this.at += next === '&' ? 2 : 1;
        endCommand(true);
        continue;
      }
      if (ch === '(' || ch === ')') throw new Unreadable('syntax');
      if (ch === '<' || ch === '>') { this.redirection(command); continue; }
      const start = this.at;
      const word = this.word();
      const follows = this.src[this.at];
      if ((follows === '<' || follows === '>') && /^\d+$/.test(this.src.slice(start, this.at))) {
        this.redirection(command);
        continue;
      }
      if (command.words.length === 0) {
        const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(this.src.slice(start, this.at));
        if (assignment) {
          command.assignments.push({ name: assignment[1]!, value: word.text.slice(word.text.indexOf('=') + 1) });
          continue;
        }
        if (RESERVED.has(this.src.slice(start, this.at))) throw new Unreadable('syntax');
      }
      command.words.push(word);
    }
    if (this.pendingHeredocs.length > 0) throw new Unreadable('syntax');
    const dangling = isEmpty(command) && (pipeline.commands.length > 0 || connector === '&&' || connector === '||');
    if (dangling) throw new Unreadable('syntax');
    endPipeline(';', false);
    if (this.pipelines.length === 0) throw new Unreadable('syntax');
    return this.pipelines;
  }

  private skipBlanks(): void {
    for (;;) {
      const ch = this.src[this.at];
      if (ch === ' ' || ch === '\t') this.at++;
      else if (ch === '\\' && this.src[this.at + 1] === '\n') this.at += 2;
      else return;
    }
  }

  private addWrite(command: ShellCommand, target: ShellWord): void {
    if (target.glob) throw new Unreadable('syntax');
    if (target.text !== '/dev/null') command.writes.push(target.text);
  }

  private redirectionTarget(): ShellWord {
    this.skipBlanks();
    const ch = this.src[this.at];
    if (ch === undefined || '\n;|&()<>'.includes(ch)) throw new Unreadable('syntax');
    return this.word();
  }

  private redirection(command: ShellCommand): void {
    const rest = this.src.slice(this.at, this.at + 3);
    if (rest.startsWith('<(') || rest.startsWith('>(') || rest.startsWith('<>')) throw new Unreadable('syntax');
    // zsh reads `<1-9>` as a pattern for file names.
    if (/^<\d*-\d*>/.test(this.src.slice(this.at, this.at + 40))) throw new Unreadable('syntax');
    if (rest === '<<<') { this.at += 3; this.redirectionTarget(); return; }
    if (rest.startsWith('<<')) {
      this.at += 2;
      const stripTabs = this.src[this.at] === '-';
      if (stripTabs) this.at++;
      this.skipBlanks();
      const delimiter = HEREDOC_DELIMITER.exec(this.src.slice(this.at, this.at + 200));
      if (!delimiter) throw new Unreadable('syntax');
      this.at += delimiter[0].length;
      const quoted = delimiter[1] ?? delimiter[2];
      this.pendingHeredocs.push({ delimiter: quoted ?? delimiter[4]!, quoted: quoted !== undefined || delimiter[3] !== '', stripTabs });
      return;
    }
    if (/^[<>]&/.test(rest)) {
      this.at += 2;
      const target = /^(?:\d+|-)(?=$|[\s;|&])/.exec(this.src.slice(this.at));
      if (!target) throw new Unreadable('syntax');
      this.at += target[0].length;
      return;
    }
    if (rest[0] === '<') { this.at++; command.reads.push(this.plainTarget()); return; }
    this.at++;
    if (this.src[this.at] === '>' || this.src[this.at] === '|') this.at++;
    this.addWrite(command, this.redirectionTarget());
  }

  private plainTarget(): string {
    const target = this.redirectionTarget();
    if (target.glob) throw new Unreadable('syntax');
    return target.text;
  }

  private consumeHeredocs(): void {
    for (const heredoc of this.pendingHeredocs) {
      for (;;) {
        if (this.at >= this.src.length) throw new Unreadable('syntax');
        const end = this.src.indexOf('\n', this.at);
        const raw = this.src.slice(this.at, end < 0 ? this.src.length : end);
        this.at = end < 0 ? this.src.length : end + 1;
        const line = heredoc.stripTabs ? raw.replace(/^\t+/, '') : raw;
        if (line === heredoc.delimiter) break;
        // An unquoted delimiter lets the shell expand the body.
        if (!heredoc.quoted && /[$`\\]/.test(line)) throw new Unreadable(line.includes('`') || line.includes('$(') ? 'substitution' : 'variable');
      }
    }
    this.pendingHeredocs = [];
  }

  private word(): ShellWord {
    let text = '';
    let glob = false;
    /** Quoted parts: a pattern character among them is not one. */
    let literal = '';
    const start = this.at;
    for (;;) {
      const ch = this.src[this.at];
      if (ch === undefined || /[\s;|&()<>]/.test(ch)) break;
      if (ch === "'") {
        const end = this.src.indexOf("'", this.at + 1);
        if (end < 0) throw new Unreadable('syntax');
        const quoted = this.src.slice(this.at + 1, end);
        text += quoted;
        literal += `'${quoted}`;
        this.at = end + 1;
        continue;
      }
      if (ch === '"') {
        const quoted = this.doubleQuoted();
        text += quoted;
        literal += `'${quoted}`;
        continue;
      }
      if (ch === '\\') {
        const next = this.src[this.at + 1];
        if (next === undefined) throw new Unreadable('syntax');
        if (next !== '\n') { text += next; literal += `'${next}`; }
        this.at += 2;
        continue;
      }
      if (ch === '`') throw new Unreadable('substitution');
      if (ch === '$') { text += this.dollar(false); continue; }
      // zsh may read `^x` and `x#` as patterns; both shells expand `a=~` and `a:~`
      // in some places only.
      if ((ch === '^' && this.at === start) || (ch === '#' && this.at > start) || (ch === '~' && /[=:]/.test(this.src[this.at - 1] ?? '') && this.at > start)) throw new Unreadable('syntax');
      if (ch === '~' && this.at === start) {
        const next = this.src[this.at + 1];
        if (next !== undefined && !/[\s;|&()<>/]/.test(next)) throw new Unreadable('syntax');
        text += this.home;
        this.at++;
        continue;
      }
      if (ch === '{') {
        // `{}` and git's `HEAD^{tree}` and `main@{1}` are literal; other braces may expand.
        const group = /^\{\}/.exec(this.src.slice(this.at, this.at + 2))
          ?? (/[\^@]$/.test(text) ? /^\{[\w/:-]+(?:\.[\w/:-]+)*\}/.exec(this.src.slice(this.at, this.at + 100)) : null);
        if (!group) throw new Unreadable('syntax');
        text += group[0];
        this.at += group[0].length;
        continue;
      }
      if (ch === '}') throw new Unreadable('syntax');
      // zsh expands `=name` at the start of a word to that command's path.
      if (ch === '=' && this.at === start) throw new Unreadable('syntax');
      if (ch === '*' || ch === '?' || ch === '[') glob = true;
      text += ch;
      this.at++;
    }
    if (this.at === start) throw new Unreadable('syntax');
    // A lone `[` is the test command.
    if (glob && text === '[') return { text, glob: false };
    // `"*"*` and `[a"-"z]` mix literal and active pattern characters.
    if (glob && (/[*?[\]\\]/.test(literal) || (literal && text.includes('[')))) throw new Unreadable('syntax');
    return { text, glob };
  }

  private doubleQuoted(): string {
    let text = '';
    this.at++;
    for (;;) {
      const ch = this.src[this.at];
      if (ch === undefined) throw new Unreadable('syntax');
      if (ch === '"') { this.at++; return text; }
      if (ch === '`') throw new Unreadable('substitution');
      if (ch === '$') { text += this.dollar(true); continue; }
      if (ch === '\\') {
        const next = this.src[this.at + 1];
        if (next === undefined) throw new Unreadable('syntax');
        if (next === '\n') { this.at += 2; continue; }
        text += '$`"\\'.includes(next) ? next : `\\${next}`;
        this.at += 2;
        continue;
      }
      text += ch;
      this.at++;
    }
  }

  private dollar(quoted: boolean): string {
    const rest = this.src.slice(this.at);
    const home = /^\$(?:HOME(?![A-Za-z0-9_])|\{HOME\})/.exec(rest);
    if (home) { this.at += home[0].length; return this.home; }
    const next = rest[1];
    if (next === '(') throw new Unreadable('substitution');
    if (!quoted && (next === "'" || next === '"')) throw new Unreadable('syntax');
    if (next !== undefined && /[A-Za-z0-9_{*@#?$!\-[]/.test(next)) throw new Unreadable('variable');
    this.at++;
    return '$';
  }
}

function emptyCommand(): ShellCommand {
  return { words: [], assignments: [], writes: [], reads: [] };
}

function isEmpty(command: ShellCommand): boolean {
  return command.words.length === 0 && command.assignments.length === 0
    && command.writes.length === 0 && command.reads.length === 0;
}
