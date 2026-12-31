import { existsSync, statSync } from 'node:fs';
import type { DaemonToWorker } from '../../types.js';
import { startsWithCliComposerPrefix } from '../cli-composer-prefix.js';
import { isSensitiveFileName, listTreeDecision, readPathDecision, resolveGuestPath, type GuestPathContext } from './path-policy.js';

/** CLI commands a guest may type through: they only talk to the model or print
 * about the conversation. The others change settings of the owner's CLI, and
 * `/plugin` even installs code that would run without asking the guard. */
const GUEST_CLI_COMMANDS: ReadonlySet<string> = new Set([
  '/compact', '/clear', '/new', '/context', '/cost', '/usage', '/diff',
  '/review', '/code-review', '/security-review', '/btw', '/goal',
]);

export function guestCliCommands(commands: ReadonlySet<string>): Set<string> {
  return new Set([...commands].filter(command => GUEST_CLI_COMMANDS.has(command)));
}

const MAX_MENTION_LENGTH = 4_096;
const MAX_MENTION_SPELLINGS = 64;
const MAX_CHECKED_MENTIONS = 200;

/** Everything a CLI might take as the path after `@`: they disagree on where it
 * ends, so every end that makes sense counts. Undefined = too many to check. */
function mentionedPaths(rest: string): string[] | undefined {
  const quoted = /^(["'`])([^\n]*?)\1/.exec(rest);
  const token = quoted ? quoted[2]! : (/^(?:\\[^\n]|[^\s\\])+/.exec(rest)?.[0] ?? '').replace(/\\(.)/g, '$1');
  const ends = [...token.matchAll(/[^\w./~-]/g)].map(match => match.index);
  if (ends.length > MAX_MENTION_SPELLINGS) return undefined;
  const spellings = [token, ...ends.map(end => token.slice(0, end))];
  return [...new Set(spellings.flatMap(item => [item, item.replace(/[.\-~]+$/, '')]))].filter(Boolean);
}

function mentionsPrivateFile(rest: string, ctx: GuestPathContext): boolean {
  const paths = mentionedPaths(rest);
  if (!paths) return true;
  return paths.some(path => {
    if (isSensitiveFileName(path)) return true;
    const target = resolveGuestPath(path, ctx);
    if (!existsSync(target)) return false;
    const decision = statSync(target).isDirectory() ? listTreeDecision(path, ctx) : readPathDecision(path, ctx);
    return decision.action !== 'allow';
  });
}

/**
 * Several CLIs replace `@path` in a prompt with the file itself, before any tool
 * runs and without asking a hook (seen in Claude Code, Grok and OMP). A guest's
 * message must not fetch a file that way which the guard would not let the model
 * read, so the `@` is detached from such a path.
 */
export function detachPrivateFileMentions(text: string, ctx: GuestPathContext): string {
  let result = '';
  let copied = 0;
  let checked = 0;
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    checked += 1;
    if (checked <= MAX_CHECKED_MENTIONS && !mentionsPrivateFile(text.slice(at + 1, at + 1 + MAX_MENTION_LENGTH), ctx)) continue;
    result += `${text.slice(copied, at + 1)} `;
    copied = at + 1;
  }
  return result + text.slice(copied);
}

/** Edit what a guest typed on its way into the CLI. `message` text is a prompt,
 * so one that would open the input box as `!shell` or `/command` gets wrapped;
 * `raw_input` is a command the daemon already let through. */
export function guardGuestMessage(msg: DaemonToWorker, ctx: GuestPathContext): void {
  const clean = (text: string) => detachPrivateFileMentions(text, ctx);
  const prompt = (text: string) => {
    const cleaned = clean(text);
    return startsWithCliComposerPrefix(cleaned) ? `<user_message>\n${cleaned}\n</user_message>` : cleaned;
  };
  if (msg.type === 'init') {
    if (msg.prompt) msg.prompt = prompt(msg.prompt);
  } else if (msg.type === 'message') {
    msg.content = prompt(msg.content);
  } else if (msg.type === 'raw_input') {
    msg.content = clean(msg.content);
    if (msg.followUpContent) msg.followUpContent = prompt(msg.followUpContent);
  } else if (msg.type === 'antigravity_btw' || msg.type === 'codex_app_btw') {
    msg.question = clean(msg.question);
  }
}
