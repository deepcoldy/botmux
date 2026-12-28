import type { Evidence } from './bridge.js';
import type { NativeAttempt } from '../../core/guest-governance/native-policy.js';

function exitCode(part: any): number | undefined {
  const code = part?.exit_code ?? part?.exitCode ?? part?.ExitCode ?? part?.exit ?? part?.return_code;
  if (typeof code === 'number' || typeof code === 'string' && /^-?\d+$/.test(code)) return Number(code);
}

function failed(part: any) {
  if (!part || typeof part !== 'object') return false;
  const status = typeof part.state === 'string' ? part.state : part.status;
  return part.is_error === true || part.isError === true || part.success === false || part.interrupted === true
    || typeof status === 'string' && /^(?:error|failed|failure|cancelled|canceled|aborted|timed_out)$/i.test(status)
    || (exitCode(part) ?? 0) !== 0;
}

export function observeToolResult(evidence: Evidence | undefined, driver: string, ...parts: any[]) {
  if (parts.some(failed)) evidence?.({ event: 'tool_execution', driver, executionFailed: true });
}

// agy 1.6.4 wraps the PTY stream in a runtime-generated exit header. The
// first byte is significant. Never search stdout, stderr, a file or a reply.
function agyResult(step: any) {
  const info = step.tool_info;
  const tool = step.tool ?? step.tool_call;
  const parts = [step, info, info?.result, tool, tool?.result, tool?.output, step.result, step.output,
    step.tool_result, step.tool_output, step.run_command, tool?.run_command, step.command_result];
  const command = step.tool_name === 'run_command';
  const header = command && step.state === 'DONE' && typeof info?.output === 'string'
    ? /^Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(info.output) : null;
  const code = header ? Number(header[1]) : parts.map(exitCode).find(v => v !== undefined);
  const error = !!info?.error || parts.some(failed) || (code ?? 0) !== 0;
  if (!error && step.state !== 'DONE') return;
  const success = !error && (!command || code === 0);
  return { status: success ? 'completed' : error ? 'failed' : 'unconfirmed', exitCode: code ?? null };
}

/** One tracker per native invocation. Step numbers never cross an agy
 * conversation, grant, or process boundary. A successful turn is not proof
 * of a successful command. Every granted step must close independently. */
export class AgyToolResults {
  private grants = new Map<number, { name: string; conversation?: string; done: boolean }>();
  private unindexed = false;

  grant(attempt: NativeAttempt) {
    const index = attempt.stepIdx;
    if (index === undefined || this.grants.has(index)) {
      this.unindexed = true;
      return;
    }
    this.grants.set(index, { name: attempt.name, conversation: attempt.conversationId, done: false });
  }

  observe(step: any, evidence?: Evidence) {
    if (step?.step_type !== 'tool') return;
    const result = agyResult(step);
    if (!result) return;
    const index = step.step_index;
    const grant = this.grants.get(index);
    const matches = !!grant && grant.name === step.tool_name &&
      (!grant.conversation || grant.conversation === step.conversation_id);
    if (matches && result.status === 'completed') grant.done = true;
    evidence?.({ event: 'tool_execution', driver: 'agy', ...result,
      stepIdx: Number.isSafeInteger(index) ? index : null, granted: matches,
      executionFailed: matches && result.status !== 'completed' });
  }

  get incomplete() {
    return this.unindexed || [...this.grants.values()].some(grant => !grant.done);
  }
}
