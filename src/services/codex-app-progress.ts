import { isClaudeFamilyCliId } from '../adapters/cli/types.js';
import { t } from '../i18n/index.js';
import type { CotEntry } from '../types.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';
import type { CodexBridgeEvent } from './codex-transcript.js';

type ProgressCli = 'codex' | 'codex-app' | 'traex' | 'claude-code' | 'seed' | 'relay' | 'genius';
type ToolCall = Extract<CotEntry, { kind: 'tool_call' }>;

// Best-effort labels for common launchers. Unrecognized commands stay in
// the routine group, and failures are reported regardless of the label.
function commandStage(command: string): string | undefined {
  for (const part of command.split(/&&|\|\||;|\n/)) {
    const task = part.trim().replace(/^(?:\S+\/)?(?:ba|z)?sh\s+-lc\s+['"]?/, '');
    const target = /^(?:bun|npm|pnpm|yarn|cargo|go|gradle|\.\/gradlew)\s+(?:run\s+)?(\w+)/.exec(task)?.[1];
    if (target && /^(build|assemble)/.test(target)) return t('cot.compact.build');
    if ((target && /^(test|check)/.test(target)) || /^(?:npx\s+)?(?:pytest|vitest|jest)\b/.test(task)) {
      return t('cot.compact.test');
    }
  }
}

function milestone(call: ToolCall, cliId: ProgressCli): ToolCall | undefined {
  const cli = cliId !== 'codex-app';
  const claude = isClaudeFamilyCliId(cliId);
  const editNames = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
  const edit = call.name === 'apply_patch'
    || ((cliId === 'traex' || claude) && editNames.includes(call.name));
  const bash = ((cliId === 'traex' || claude) && call.name === 'Bash') || (cliId === 'traex' && call.name === 'exec');
  if (!edit && call.name !== 'shell' && !(cli && call.name === 'exec_command') && !bash) return;
  // Transcript parsers extract `subject` before truncating args to 600 chars.
  // Structured tool calls use it as a fallback. Raw apply_patch text is not
  // structured: accept only the file-header regex below so patch contents never
  // become a title.
  let args: { command?: unknown; cmd?: unknown; path?: unknown; file_path?: unknown; notebook_path?: unknown } | undefined;
  try { args = JSON.parse(call.args); } catch { /* retain the extracted subject */ }
  let subject: string | undefined;
  if (edit) {
    const file = args?.path ?? args?.file_path ?? args?.notebook_path;
    let path: string;
    if (typeof file === 'string') path = file;
    else if (call.name === 'apply_patch') {
      path = cli ? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(call.args)?.[1] ?? '' : '';
    } else {
      path = call.subject ?? '';
    }
    // fileChangeArgs puts the count before the paths, even if the tail was cut.
    const count = /^\{"path":"(\d{1,10}) files: /.exec(call.args)?.[1];
    subject = count ? t('cot.compact.files', { count })
      : truncateUtf16WellFormed(path.split(/[\\/]/).pop()!.replace(/\s+/g, ' ').trim(), 100);
  } else {
    const command = args?.command ?? args?.cmd;
    const script = Array.isArray(command) ? command.join(' ')
      : typeof command === 'string' ? command : call.subject;
    subject = typeof script === 'string' ? commandStage(script) : undefined;
    if (!subject) return;
  }
  return { kind: 'tool_call', id: call.id, name: edit ? 'apply_patch' : 'shell', args: '', subject, compact: true };
}

export function cotToolExitCode(codes: CodexBridgeEvent['cotExitCode'], id: string): number | undefined {
  return typeof codes === 'number' ? codes : codes && Object.hasOwn(codes, id) ? codes[id] : undefined;
}

/**
 * Normalize a tool result's failure fact by CLI dialect: Claude carries its
 * structured `is_error` as `failed`, Codex/TraeX CLI carry per-call exit codes
 * in the batch's `cotExitCode` map, and Codex App owns the `✓`/`✗` result
 * prefix. Both the compact CoT projection and the live-activity channel read
 * failures through here so the card never shows a failed call as done.
 */
export function cotToolResultFailed(
  entry: Extract<CotEntry, { kind: 'tool_result' }>,
  cliId: string | undefined,
  codes?: CodexBridgeEvent['cotExitCode'],
): boolean {
  if (cliId === 'codex-app') return entry.result.startsWith('✗');
  if (cliId === 'codex' || cliId === 'traex') {
    const code = cotToolExitCode(codes, entry.id);
    return code !== undefined && code !== 0;
  }
  return entry.failed === true;
}

function failureSummary(result: string): string {
  const [status, ...lines] = result.split('\n');
  const error = lines.find(line => /error|fail|exception|错误|失败/i.test(line)) ?? lines.find(line => line.trim());
  return truncateUtf16WellFormed([status, error?.trim()].filter(Boolean).join('\n'), 180);
}

/**
 * One append-only projection per dispatch attempt. Keep tool information in
 * tool nodes so both native and unified cards can still suppress results.
 * Routine calls are counted on completion, without storing their args or logs.
 */
export class CompactCodexProgress {
  private readonly open = new Set<string>();
  private group?: { id: string; count: number };
  private used = 0;

  constructor(private readonly cap: number, private readonly chars: (entry: CotEntry) => number,
    private readonly cliId: ProgressCli) {}

  project(entries: readonly CotEntry[], codes?: CodexBridgeEvent['cotExitCode']): CotEntry[] {
    const out: CotEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === 'text' || entry.kind === 'thinking') {
        this.flushGroup(out);
        this.append(out, entry);
      } else if (entry.kind === 'tool_call') {
        // These two Codex item types have no separate tool_result.
        if (entry.name === 'web_search' || entry.name === 'image_view') {
          this.count(out, entry.id);
          continue;
        }
        const call = milestone(entry, this.cliId);
        if (!call) continue;
        this.flushGroup(out);
        if (this.append(out, call)) this.open.add(call.id);
      } else {
        const displayed = this.open.delete(entry.id);
        // CLI stdout is arbitrary text. Only the App collector owns the ✓/✗ prefix;
        // Claude carries its structured tool_result.is_error as `failed`.
        const cli = this.cliId !== 'codex-app';
        const claude = isClaudeFamilyCliId(this.cliId);
        const exitCode = cotToolExitCode(codes, entry.id);
        const failed = cotToolResultFailed(entry, this.cliId, codes);
        if (!displayed && !failed) {
          this.count(out, entry.id);
          continue;
        }
        this.flushGroup(out);
        const result = failed ? failureSummary(claude || cli ? '✗\n' + entry.result : entry.result)
          : claude ? '✓'
          : cli ? (exitCode === 0 ? '✓' : '')
          : entry.result.match(/^✓(?: [\d.]+m?s)?/)?.[0] ?? '';
        if (!displayed) {
          const call = this.tool(entry.id);
          if (this.used + this.chars(call) + result.length > this.failureLimit) continue;
          this.append(out, call, true);
        }
        const completion: CotEntry = {
          ...entry, result, compactStatus: failed ? 'failed' : result ? 'succeeded' : 'unknown',
        };
        if (!this.append(out, completion, failed)) out.push({ ...completion, result: '' });
      }
    }
    return out;
  }

  finish(): CotEntry[] {
    const out: CotEntry[] = [];
    this.flushGroup(out);
    for (const id of this.open) out.push({ kind: 'tool_result', id, result: '', compactStatus: 'unknown' });
    this.open.clear();
    return out;
  }

  private tool(id: string, subject?: string): ToolCall {
    return { kind: 'tool_call', id, name: t('cot.compact.tools'), args: '', subject, compact: true };
  }

  private count(out: CotEntry[], id: string): void {
    this.group ??= { id, count: 0 };
    if (++this.group.count === 10) this.flushGroup(out);
  }

  private flushGroup(out: CotEntry[]): void {
    if (!this.group) return;
    const { id, count } = this.group;
    this.group = undefined;
    if (this.append(out, this.tool(id, '× ' + count))) out.push({ kind: 'tool_result', id, result: '' });
  }

  // Leave the last quarter for narration and failures, and keep half of
  // that reserve for narration even if errors repeat. The worker still
  // enforces its hard cap (including safe text truncation).
  private get failureLimit(): number { return this.cap * 0.875; }

  private append(out: CotEntry[], entry: CotEntry, failure = false): boolean {
    const next = this.used + this.chars(entry);
    if (entry.kind !== 'text' && next > (failure ? this.failureLimit : this.cap * 0.75)) return false;
    this.used = next;
    out.push(entry);
    return true;
  }
}
