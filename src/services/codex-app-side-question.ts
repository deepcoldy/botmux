import { truncateUtf16WellFormed } from '../utils/unicode.js';

const RPC_TIMEOUT_MS = 10_000;
const ANSWER_TIMEOUT_MS = 120_000;
const SIDE_QUESTION_INSTRUCTIONS =
  'Answer this one side question from the conversation context. Do not continue the main task, use tools, or take actions.';

// Shell, connectors and task tools are unnecessary for a context-only answer.
const SIDE_ONLY_FEATURES = {
  ...Object.fromEntries([
    'apps', 'browser_use', 'browser_use_external', 'code_mode', 'code_mode_host',
    'computer_use', 'goals', 'hooks', 'image_generation', 'in_app_browser',
    'memories', 'multi_agent', 'multi_agent_v2', 'plugins', 'remote_plugin',
    'shell_tool', 'skill_mcp_dependency_install', 'skill_search', 'sleep_tool',
    'standalone_web_search', 'tool_suggest', 'unified_exec', 'view_image',
  ].map(name => [name, false])),
  skip_host_skill_discovery: true,
};

export type CodexAppSideQuestionResult =
  | { answer: string; truncated?: true }
  | { reason: 'busy' | 'unavailable' | 'unconfirmed' };

export const CODEX_APP_BTW_WORKER_TIMEOUT_MS = ANSWER_TIMEOUT_MS + 6 * RPC_TIMEOUT_MS;

/** Reserve space for escaped JSON, the control metadata and the signature. */
export function validCodexAppSideQuestion(question: unknown): question is string {
  return typeof question === 'string' && !!question.trim()
    && Buffer.byteLength(JSON.stringify(question)) <= 3_000;
}

function boundedAnswer(value: string): { answer: string; truncated?: true } {
  const answer = value.trim();
  let end = Math.min(answer.length, 3_000);
  let clipped = truncateUtf16WellFormed(answer, end);
  while (Buffer.byteLength(JSON.stringify(clipped)) > 2_800) {
    // Code units that need escaping are the worst case (six bytes each).
    end -= Math.ceil((Buffer.byteLength(JSON.stringify(clipped)) - 2_800) / 6);
    clipped = truncateUtf16WellFormed(answer, end);
  }
  return clipped === answer ? { answer } : { answer: clipped, truncated: true };
}

type RpcObject = Record<string, any>;

export interface CodexAppSideQuestionClient {
  request(method: string, params: unknown, options: { timeoutMs: number }): Promise<RpcObject>;
  lifetime: AbortController;
}

type SideTurn = {
  answer?: { answer: string; truncated?: true };
  unphasedAnswer?: { answer: string; truncated?: true };
  completed?: boolean;
};

type PendingSideQuestion = {
  childId?: string;
  turnId?: string;
  startedTurnId?: string;
  turns: Map<string, SideTurn>;
  wake: () => void;
};

/** One ephemeral child of a runner. Reads only events from its distinct thread
 * and turn, including servers that notify before acknowledging turn/start. */
export class CodexAppSideQuestion {
  private pending?: PendingSideQuestion;
  private readonly childIds = new Set<string>();

  get running(): boolean {
    return this.pending !== undefined;
  }

  ownsThread(id: unknown): boolean {
    return typeof id === 'string' && this.childIds.has(id);
  }

  observe(method: string, params: RpcObject): void {
    const pending = this.pending;
    if (!pending?.childId || params.threadId !== pending.childId) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (typeof turnId !== 'string' || (pending.turnId && pending.turnId !== turnId)) return;
    if (method === 'turn/started') {
      pending.startedTurnId ??= turnId;
      return;
    }
    const turn = pending.turns.get(turnId) ?? {};
    if (!pending.turns.has(turnId) && pending.turns.size >= 4) return;
    if (method === 'item/completed' && params.item?.type === 'agentMessage'
      && params.item.delivery !== 'async' && typeof params.item.text === 'string') {
      if (params.item.phase === 'final_answer') turn.answer = boundedAnswer(params.item.text);
      else if (params.item.phase == null) turn.unphasedAnswer = boundedAnswer(params.item.text);
      else return;
    } else if (method === 'turn/completed') {
      turn.completed = params.turn?.status === 'completed';
    } else {
      return;
    }
    pending.turns.set(turnId, turn);
    pending.wake();
  }

  async ask(
    client: CodexAppSideQuestionClient,
    options: { parentId: string; question: string; cwd: string; model?: string; signal?: AbortSignal },
  ): Promise<CodexAppSideQuestionResult> {
    if (this.pending) return { reason: 'busy' };
    let checkCompletion = () => {};
    const pending: PendingSideQuestion = { turns: new Map(), wake: () => checkCompletion() };
    this.pending = pending;
    const request = (method: string, params: unknown) => client.request(method, params, { timeoutMs: RPC_TIMEOUT_MS });
    const lifetime = client.lifetime.signal;
    const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
    try {
      if (signal.aborted) return { reason: 'unavailable' };
      const config = (await request('config/read', { cwd: options.cwd, includeLayers: false })).config;
      if (signal.aborted || !config || typeof config !== 'object' || Array.isArray(config)) return { reason: 'unavailable' };
      const mcpServers = Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
      const fork = await request('thread/fork', {
        threadId: options.parentId, ephemeral: true, excludeTurns: true,
        cwd: options.cwd, sandbox: 'read-only', approvalPolicy: 'never',
        ...(options.model ? { model: options.model } : {}),
        config: {
          features: SIDE_ONLY_FEATURES,
          mcp_servers: mcpServers,
          web_search: 'disabled',
          project_doc_max_bytes: 0,
          thread_unload_delay_secs: 0,
          agents: { enabled: false },
          orchestrator: { skills: { enabled: false }, mcp: { enabled: false } },
          tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
        },
        developerInstructions: SIDE_QUESTION_INSTRUCTIONS,
      });
      const child = fork.thread;
      if (child?.ephemeral !== true || typeof child.id !== 'string' || !child.id || child.id === options.parentId) {
        return { reason: 'unavailable' };
      }
      pending.childId = child.id;
      this.childIds.add(child.id);
      if (this.childIds.size > 16) this.childIds.delete(this.childIds.values().next().value!);
      if (signal.aborted || (child.forkedFromId != null && child.forkedFromId !== options.parentId)
        || fork.sandbox?.type !== 'readOnly' || fork.sandbox.networkAccess !== false
        || fork.approvalPolicy !== 'never') return { reason: 'unavailable' };
      const started = await request('turn/start', {
        threadId: child.id, environments: [],
        input: [{ type: 'text', text: options.question, text_elements: [] }],
      });
      if (typeof started.turn?.id !== 'string' || !started.turn.id) return { reason: 'unconfirmed' };
      const turnId = started.turn.id;
      pending.turnId = turnId;
      const earlyTurn = pending.turns.get(turnId);
      pending.turns.clear();
      if (earlyTurn) pending.turns.set(turnId, earlyTurn);
      const result = await new Promise<SideTurn | undefined>(resolve => {
        const finish = (turn?: SideTurn) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          resolve(turn);
        };
        const onAbort = () => finish();
        const timer = setTimeout(onAbort, ANSWER_TIMEOUT_MS);
        timer.unref();
        checkCompletion = () => {
          const turn = pending.turns.get(turnId);
          if (turn?.completed !== undefined) finish(turn);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
        else checkCompletion();
      });
      const answer = result?.answer ?? result?.unphasedAnswer;
      return result?.completed && answer?.answer ? answer : { reason: 'unconfirmed' };
    } catch {
      return { reason: pending.childId ? 'unconfirmed' : 'unavailable' };
    } finally {
      if (pending.childId && !lifetime.aborted) {
        // The server can start the turn before its turn/start response arrives.
        const turnId = pending.turnId ?? pending.startedTurnId;
        if (turnId && pending.turns.get(turnId)?.completed === undefined) {
          await request('turn/interrupt', { threadId: pending.childId, turnId }).catch(() => {});
        }
        await request('thread/unsubscribe', { threadId: pending.childId }).catch(() => {});
      }
      this.pending = undefined;
    }
  }
}
