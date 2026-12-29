import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hookEnvelopeFits } from '../core/hook-envelope-budget.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { scanJsonlBackward } from './jsonl-cursor.js';

/** Blocks that may precede `<session_id>` in the fixed declarations, in order. */
const RULE_BLOCKS = ['botmux_routing', 'botmux_builtin_skills', 'botmux_ask', 'identity', 'botmux_formatting'];
const SESSION_ID_BLOCK = /<session_id>([^<]+)<\/session_id>(?=\n\n|$)/y;

/**
 * A session's fixed declarations (routing, skills, identity, …) when they reach
 * Codex through a hook instead of the composer. The envelope puts them first and
 * closes them with the `<session_id>` tag, so the same text can be cut back out
 * of an envelope, or out of the `developer` record Codex keeps of it in the
 * rollout. That record tells whether the conversation has them, and serves submit
 * verification as proof that a rollout belongs to a session.
 *
 * Per-turn blocks carry user-editable text that may quote any tag, so only the
 * exact block sequence counts, never a `<session_id>` found somewhere inside. Nor
 * does a bare one: a cold refork types it in front of a message without the rest.
 */
export function sessionRulesIn(text: string, sessionId?: string): string | undefined {
  const parsed = parseSessionRules(text);
  return parsed && (sessionId === undefined || parsed.sessionId === sessionId) ? parsed.text : undefined;
}

interface SessionRules {
  text: string;
  sessionId: string;
  /** Where `<botmux_formatting>` is in `text`, if there. */
  formatting?: [start: number, end: number];
}

function parseSessionRules(text: string): SessionRules | undefined {
  let end = 0;
  let formatting: SessionRules['formatting'];
  for (const tag of RULE_BLOCKS) {
    if (!text.startsWith(`<${tag}>`, end)) continue;
    const close = `</${tag}>\n\n`;
    const at = text.indexOf(close, end);
    if (at < 0) return undefined;
    if (tag === 'botmux_formatting') formatting = [end, at + close.length - 2];
    end = at + close.length;
  }
  if (end === 0) return undefined;
  SESSION_ID_BLOCK.lastIndex = end;
  const id = SESSION_ID_BLOCK.exec(text);
  return id ? { text: text.slice(0, end + id[0].length), sessionId: id[1]!, ...(formatting ? { formatting } : {}) } : undefined;
}

/** Next to the session's prompt contexts, and removed with them on close. */
function sessionRulesFile(sessionId: string, dataDir: string): string {
  return join(dataDir, 'prompt-ctx', sessionId, 'session-rules');
}

/** Keep the declarations a Codex opening leaves to its hook, for the hook to send
 *  whenever the conversation lacks them; undefined when the opening shows them.
 *  False means they are not kept and must not be hidden. */
export function keepSessionRules(sessionId: string, rules: string | undefined, dataDir: string): boolean {
  const file = sessionRulesFile(sessionId, dataDir);
  try {
    if (rules === undefined) {
      rmSync(file, { force: true });
    } else {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file, rules, { mode: 0o600, followTargetSymlink: false });
    }
    return true;
  } catch { return false; }
}

/** Read by the hook process itself; a sandbox sees the directory read-only. */
export function keptSessionRules(sessionId: string, dataDir: string): string | undefined {
  try { return readFileSync(sessionRulesFile(sessionId, dataDir), 'utf8') || undefined; } catch { return undefined; }
}

/** A cold refork types the current `<botmux_formatting>` in front of its message.
 *  Give the kept declarations the same one, or their hook could send another. */
export function refreshKeptFormatting(sessionId: string, formatting: string, dataDir: string): void {
  const kept = keptSessionRules(sessionId, dataDir);
  const at = kept && parseSessionRules(kept)?.formatting;
  if (!at || kept.slice(...at) === formatting) return;
  keepSessionRules(sessionId, kept.slice(0, at[0]) + formatting + kept.slice(at[1]), dataDir);
}

/** How far a rollout has been searched, up to its last line: that one may still be
 *  being written. */
const searched = new Map<string, { end: number; sessionId?: string; at?: number }>();

/** The session whose opening went to this rollout, if its hook has said so.
 *  Asked again and again until it has, about a file that can be long already or
 *  grow by many megabytes meanwhile, so only what was added is read again.
 *  With `since` (ms), older declarations do not count: a resumed conversation
 *  keeps those of the session that had it before. */
export function sessionDeclaredInRollout(rolloutPath: string, since?: number): string | undefined {
  let size: number;
  try { size = statSync(rolloutPath).size; } catch { return undefined; }
  const before = searched.get(rolloutPath);
  const known = before && before.end <= size ? before : undefined;
  let end = known?.end ?? 0;
  let lastLine = true;
  const { sessionId, at } = newestSessionRules(rolloutPath, {
    floor: end,
    endOffset: size,
    onLine: offset => { if (lastLine) end = offset; lastLine = false; },
  }) ?? known ?? {};
  searched.set(rolloutPath, { end, sessionId, at });
  return since === undefined || (at !== undefined && at >= since) ? sessionId : undefined;
}

/** The newest declarations in a Codex conversation, any session's: a native fork
 *  continues its source's and is given no others. */
export async function readCodexSessionRules(rolloutPath: string): Promise<string | undefined> {
  for await (const part of conversationFiles(rolloutPath)) {
    const rules = newestSessionRules(part.path, part);
    if (rules) return rules.text;
  }
  return undefined;
}

/** What a UserPromptSubmit hook adds to `prompt`: the context claimed for it, with
 *  the session's declarations in front unless the conversation already has them.
 *  The rollout is the evidence, not who claimed what: a turn interrupted before
 *  its hook finished, or rewound away, leaves none behind. `kept` is the session's
 *  current declarations, absent when they were typed into the composer. `nested`
 *  is for a Codex the session's model runs in its shell, which inherits the
 *  session's environment but is not the one to answer its user. `extraCopy` is for
 *  the second of two hooks: either may get the claim, or lose the answer to it, so
 *  the declarations are left to the other one whatever this one has claimed. */
export async function withSessionRules(input: {
  sessionId: string;
  rolloutPath: string | undefined;
  prompt: string;
  claimed: string | undefined;
  kept: string | undefined;
  nested: boolean;
  extraCopy: boolean;
}): Promise<string | undefined> {
  const { sessionId, rolloutPath, prompt, claimed } = input;
  const claimedRules = claimed && sessionRulesIn(claimed);
  const rules = input.kept ?? claimedRules;
  if (!rules || !rolloutPath || !isCodexRollout(rolloutPath)) return claimed;
  // Text typed in the terminal has nothing to claim. Neither has a subagent's or
  // a nested Codex's.
  if (!claimed && (input.nested || !await isUserConversation(rolloutPath))) return undefined;
  const ofTurn = claimedRules ? claimed.slice(claimedRules.length).trimStart() : claimed ?? '';
  if ((input.extraCopy && input.kept) || sessionRulesIn(prompt, sessionId)
    || await holdsSessionRules(rolloutPath, sessionId)) return ofTurn || undefined;
  const whole = [rules, ofTurn].filter(Boolean).join('\n\n');
  return hookEnvelopeFits(whole, 'codex') ? whole : claimed;
}

/** What the SessionStart hook repeats after a compaction, which drops hook context:
 *  nothing when the declarations were typed and so kept, or never were there. */
export async function sessionRulesAfterCompaction(
  rolloutPath: string, sessionId: string, kept: string | undefined,
): Promise<string | undefined> {
  if (await holdsSessionRules(rolloutPath, sessionId)) return undefined;
  const dropped = await readCodexSessionRules(rolloutPath);
  return dropped && (kept ?? dropped);
}

function isCodexRollout(path: string): boolean {
  return /[\\/]rollout-[^\\/]+\.jsonl$/.test(path);
}

async function isUserConversation(rolloutPath: string): Promise<boolean> {
  const { rolloutHeaderCheck } = await import('./codex-transcript.js');
  const header = rolloutHeaderCheck(rolloutPath);
  return header.verified && !header.internal;
}

/** Besides CODEX_HOME's, Codex loads the `.codex/hooks.json` of the directories it
 *  runs in. With this hook in `~/.codex` too, a session working under `~` that has a
 *  CODEX_HOME of its own runs it twice on the same input. Whether this process is
 *  the one CODEX_HOME did not ask for. A command from before an upgrade does not say
 *  where it is from, and then counts as asked for: twice does less harm than never. */
export async function isExtraHookCopy(rolloutPath: string | undefined): Promise<boolean> {
  if (!rolloutPath || !isCodexRollout(rolloutPath)) return false;
  const { CODEX_HOOKS_FILE_ENV, hasInstalledPromptHookAtPath } = await import('../adapters/hook-installer.js');
  const file = process.env[CODEX_HOOKS_FILE_ENV];
  const codexHome = codexHomeOf(rolloutPath);
  if (!file || !codexHome) return false;
  const own = join(codexHome, 'hooks.json');
  try { return realpathSync(file) !== realpathSync(own) && hasInstalledPromptHookAtPath(own); } catch { return false; }
}

function codexHomeOf(rolloutPath: string): string | undefined {
  const at = rolloutPath.lastIndexOf('/sessions/');
  return at < 0 ? undefined : rolloutPath.slice(0, at);
}

/** Whether the model still has the session's declarations, from a hook or typed in
 *  front of a message. Nothing before the last compaction counts, except what the
 *  compaction itself kept. */
async function holdsSessionRules(rolloutPath: string, sessionId: string): Promise<boolean> {
  const declares = (item: any): boolean => item?.type === 'message'
    && (item.role === 'developer' || item.role === 'user') && Array.isArray(item.content)
    && item.content.some((part: any) => typeof part?.text === 'string' && !!sessionRulesIn(part.text, sessionId));
  for await (const part of conversationFiles(rolloutPath)) {
    let held: boolean | undefined;
    scanRolloutBackward(part.path, part, line => {
      if (!line.includes('<session_id>') && !line.includes('"compacted"')) return false;
      let record: any;
      try { record = JSON.parse(line.toString('utf8')); } catch { return false; }
      if (record?.type === 'response_item' && declares(record.payload)) held = true;
      else if (record?.type === 'compacted') held = (record.payload?.replacement_history ?? []).some(declares);
      return held !== undefined;
    });
    if (held !== undefined) return held;
  }
  return false;
}

interface RolloutPart { path: string; endOffset?: number }

/** The files holding a conversation, newest part first. Forking or rewinding starts
 *  a file with only what follows, and names the file and offset it continues from.
 *  (Forking an older, non-paginated conversation copies the records instead.) */
async function* conversationFiles(rolloutPath: string): AsyncGenerator<RolloutPart> {
  const { rolloutHeaderCheck } = await import('./codex-transcript.js');
  const codexHome = codexHomeOf(rolloutPath);
  const seen = new Set<string>();
  let part: RolloutPart | undefined = { path: rolloutPath };
  while (part && !seen.has(part.path)) {
    seen.add(part.path);
    yield part;
    const header = rolloutHeaderCheck(part.path);
    const base = header.verified ? header.historyBase : undefined;
    const path: string | undefined = base && codexHome && rolloutFileNamed(base.threadId, codexHome);
    part = path ? { path, endOffset: base!.endOffset } : undefined;
  }
}

/** `history_base.thread_id` is the last id in a rollout's name: that of the
 *  conversation's first file, or of the one a rewind started. A fork outlives the
 *  archiving of its source. */
function rolloutFileNamed(id: string, codexHome: string): string | undefined {
  for (const directory of ['sessions', 'archived_sessions']) {
    try {
      const name = readdirSync(join(codexHome, directory), { recursive: true, encoding: 'utf8' })
        .find(file => file.endsWith(`-${id}.jsonl`) || file.endsWith(`_${id}.jsonl`));
      if (name) return join(codexHome, directory, name);
    } catch { /* none archived */ }
  }
  return undefined;
}

interface RecordedSessionRules extends SessionRules {
  /** When Codex recorded them; NaN when the record has no time. */
  at: number;
}

function newestSessionRules(
  rolloutPath: string, range: RolloutRange & { onLine?: (offset: number) => void } = {},
): RecordedSessionRules | undefined {
  let found: RecordedSessionRules | undefined;
  scanRolloutBackward(rolloutPath, range, (line, offset) => {
    range.onLine?.(offset);
    if (!line.includes('<session_id>')) return false;
    let record: any;
    try { record = JSON.parse(line.toString('utf8')); } catch { return false; }
    const payload = record?.type === 'response_item' ? record.payload : undefined;
    if (payload?.type !== 'message' || payload.role !== 'developer' || !Array.isArray(payload.content)) return false;
    for (const part of payload.content) {
      const rules = typeof part?.text === 'string' ? parseSessionRules(part.text) : undefined;
      if (rules) found ??= { ...rules, at: Date.parse(record.timestamp) };
    }
    return found !== undefined;
  });
  return found;
}

/** Both ends at the start of a line. */
interface RolloutRange { floor?: number; endOffset?: number }

function scanRolloutBackward(
  rolloutPath: string, range: RolloutRange, onLine: (line: Buffer, offset: number) => boolean,
): void {
  try {
    const endOffset = Math.min(statSync(rolloutPath).size, range.endOffset ?? Number.POSITIVE_INFINITY);
    scanJsonlBackward(rolloutPath, { endOffset, floor: range.floor, onLine });
  } catch { /* missing or unreadable rollout */ }
}
