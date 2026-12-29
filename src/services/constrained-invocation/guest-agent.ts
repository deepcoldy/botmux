import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { GuestAgentRequest } from '../../core/guest-governance/workflow.js';
import { matchesAgentPlanModel } from '../guest-native/agent-plan.js';
import { parseInvocation, type InvocationRequest } from './contract.js';
import { runClaudeInvocation } from './claude-runtime.js';
import { runCodexInvocation, type CodexEvidence } from './codex-runtime.js';
import type { ModelOnlyRuntime, NativeInvocationOutput } from './runtime.js';
import { dispatchProposal, schema, type Dispatch, type Proposal } from './guest-protocol.js';

// Only an unversioned Claude alias may resolve across versions. A pinned
// version may acquire a release date, never a different family or version.
export function matchesActualModel(cliId: string, requested: string, actual: string) {
  if (actual === requested) return true;
  if (cliId !== 'claude-code') return false;
  if (matchesAgentPlanModel(requested, actual)) return true;
  const names = /^(?:claude-)?(sonnet|opus|haiku)(?:-(\d{1,2})(?:[-.](\d{1,2}))?)?(?:-(20\d{6}))?$/i;
  const source = names.exec(requested);
  const resolved = names.exec(actual);
  return !!source && !!resolved && /^claude-/i.test(actual)
    && source[1].toLowerCase() === resolved[1].toLowerCase()
    && (!source[2] || (source[2] === resolved[2] && source[3] === resolved[3]))
    && (!source[4] || source[4] === resolved[4]);
}

// The caller owns the tool callback. The model adapter has no authority
// to infer or elevate the caller's permissions from a lane label.
type ControlledInput = Pick<GuestAgentRequest, 'origin' | 'prompt' | 'call' | 'signal'>;
type Inference = (request: InvocationRequest, signal: AbortSignal, dynamic?: Dispatch) => Promise<NativeInvocationOutput>;

/** The structured loop has the same authority as the dynamic function. A native
 * invocation never receives the host's environment, a tool process or a thread id. */
export async function planGuestTurn(turn: ControlledInput, inference: Inference, reasoningEffort?: string) {
  const { cliId, model } = turn.origin;
  // Optional model-only fixture. Production guest admission uses the native driver.
  if (cliId !== 'codex-app' && cliId !== 'claude-code') throw new Error('guest_agent_unsupported');
  const dynamic = cliId === 'codex-app';
  const observations: unknown[] = [];
  for (let step = 0; step < 16; step++) {
    turn.signal.throwIfAborted();
    const prompt = [
      turn.prompt,
      '工具参数为 JSON 对象的字符串。inspect_tool_spec 的 target 是工具名，check_active_grants 的 target 是 current。',
      'history 仅补取当前问题公开上下文。shell 和 python 的 target 是 scratch，参数为 recipe (counts/matches/join)、input 文本和可选的 pattern 字面量。',
      dynamic ? '通过 botmux_guest 调用工具，最终只返回 answer 和空 proposals。'
        : '把待核实或执行的动作放入 proposals，等宿主返回结果后再回答。需要申请的动作也必须提出。最终返回 answer 和空 proposals。',
      JSON.stringify({ observations }),
    ].join('\n');
    const result = await inference(parseInvocation({
      requestId: randomUUID(), prompt, model, reasoningEffort, deadlineMs: 180_000, outputSchema: schema,
    }), turn.signal, dynamic ? turn.call : undefined);
    turn.signal.throwIfAborted();
    if (result.configuredModel !== model || (result.actualModel != null && !matchesActualModel(cliId, model, result.actualModel))) throw new Error('guest_model_changed');
    const output = result.output as { answer: string; proposals: Proposal[] };
    if (!output.proposals.length) return output.answer;
    if (dynamic || output.proposals.length > 32) throw new Error('guest_proposal_invalid');
    for (const proposal of output.proposals) {
      const outcome = await dispatchProposal(turn.call, proposal);
      observations.push({ proposal, outcome });
    }
  }
  throw new Error('guest_step_limit');
}

export function runGuestAgent(turn: ControlledInput, runtime: ModelOnlyRuntime, reasoningEffort?: string,
    verification?: { onEvidence: CodexEvidence; requireOpenAI: true }) {
  // Both native adapters build isolatedModelEnv(tempHome, process.env).
  // Never forward a caller-supplied env or session owner to that whitelist.
  const profile = { executable: runtime.executable, authHome: runtime.authHome };
  return planGuestTurn(turn, (request, signal, dynamic) => {
    if (turn.origin.cliId === 'codex-app' && dynamic) return runCodexInvocation(request, {
      ...profile, ...verification, catalogPath: join(profile.authHome, 'models_cache.json'), dynamic,
    }, signal);
    if (turn.origin.cliId === 'claude-code' && !dynamic) return runClaudeInvocation(request, profile, signal);
    throw new Error('guest_agent_unsupported');
  }, reasoningEffort);
}
