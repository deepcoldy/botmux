import { t } from '../i18n/index.js';
import type { CotEntry } from '../types.js';
import { truncateUtf16WellFormed } from '../utils/unicode.js';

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

function milestone(call: ToolCall, cli: boolean): ToolCall | undefined {
  if (call.name !== 'apply_patch' && call.name !== 'shell' && !(cli && call.name === 'exec_command')) return;
  // The runner bounds JSON arguments by bytes. Never fall back to displaying
  // the raw command or path if a truncated payload no longer parses.
  let args: { command?: unknown; cmd?: unknown; path?: unknown } | undefined;
  try { args = JSON.parse(call.args); } catch { /* retain a generic edit */ }
  let subject: string | undefined;
  if (call.name === 'apply_patch') {
    const path = typeof args?.path === 'string' ? args.path
      : cli ? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(call.args)?.[1] ?? '' : '';
    // fileChangeArgs puts the count before the paths, even if the tail was cut.
    const count = /^\{"path":"(\d{1,10}) files: /.exec(call.args)?.[1];
    subject = count ? t('cot.compact.files', { count })
      : truncateUtf16WellFormed(path.split(/[\\/]/).pop()!.replace(/\s+/g, ' ').trim(), 100);
  } else {
    const command = args?.command ?? args?.cmd;
    const script = Array.isArray(command) ? command.join(' ') : command;
    subject = typeof script === 'string' ? commandStage(script) : undefined;
    if (!subject) return;
  }
  return { kind: 'tool_call', id: call.id, name: call.name === 'apply_patch' ? 'apply_patch' : 'shell', args: '', subject, compact: true };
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
    private readonly cliId: 'codex' | 'codex-app') {}

  project(entries: readonly CotEntry[], exitCode?: number): CotEntry[] {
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
        const call = milestone(entry, this.cliId === 'codex');
        if (!call) continue;
        this.flushGroup(out);
        if (this.append(out, call)) this.open.add(call.id);
      } else {
        const displayed = this.open.delete(entry.id);
        // CLI stdout is arbitrary text. Only the App collector owns the ✓/✗ prefix.
        const cli = this.cliId === 'codex';
        const failed = cli ? exitCode !== undefined && exitCode !== 0 : entry.result.startsWith('✗');
        if (!displayed && !failed) {
          this.count(out, entry.id);
          continue;
        }
        this.flushGroup(out);
        const result = failed ? failureSummary(cli ? '✗\n' + entry.result : entry.result)
          : cli ? (exitCode === 0 ? '✓' : '') : entry.result.match(/^✓(?: [\d.]+m?s)?/)?.[0] ?? '';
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
