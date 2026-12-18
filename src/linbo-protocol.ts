export const LINBO_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type LinboThinkingLevel = (typeof LINBO_THINKING_LEVELS)[number];

export const DEFAULT_LINBO_RUNNER_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_LINBO_RUNNER_TIMEOUT_MS = 10 * 1000;
const MAX_LINBO_RUNNER_TIMEOUT_MS = 60 * 60 * 1000;

export function resolveLinboRunnerTimeoutMs(raw: string | number | undefined): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LINBO_RUNNER_TIMEOUT_MS;
  return Math.max(MIN_LINBO_RUNNER_TIMEOUT_MS, Math.min(MAX_LINBO_RUNNER_TIMEOUT_MS, Math.floor(num)));
}

export function isLinboThinkingLevel(value: string | undefined): value is LinboThinkingLevel {
  if (!value) return false;
  return (LINBO_THINKING_LEVELS as readonly string[]).includes(value.trim().toLowerCase());
}

export interface LinboTurnArgsOptions {
  model?: string;
  thinking?: string;
  resumeChatId?: string;
  bare?: boolean;
  attachments?: readonly string[];
  extraArgs?: readonly string[];
}

/** Build argv for one non-interactive `linbo -p - --json` turn (prompt delivered over stdin). */
export function buildLinboTurnArgs(opts: LinboTurnArgsOptions): string[] {
  const args: string[] = ['-p', '-', '--json'];
  const model = opts.model?.trim();
  if (model && model.toLowerCase() !== 'auto') {
    args.push('--model', model);
  }
  const thinking = opts.thinking?.trim().toLowerCase();
  if (thinking && (thinking === 'off' || isLinboThinkingLevel(thinking))) {
    args.push('--thinking', thinking);
  }
  const resumeId = opts.resumeChatId?.trim();
  if (resumeId) {
    args.push('--resume', resumeId);
  } else if (opts.bare) {
    args.push('--bare');
  }
  if (opts.attachments?.length) {
    const seen = new Set<string>();
    for (const raw of opts.attachments) {
      const path = raw.trim();
      if (!path || path.includes('\0') || seen.has(path)) continue;
      seen.add(path);
      args.push('-a', path);
    }
  }
  if (opts.extraArgs?.length) {
    for (const arg of opts.extraArgs) {
      const trimmed = arg.trim();
      if (trimmed) args.push(trimmed);
    }
  }
  return args;
}

/** Parse `linbo model list --json` output into selectable `--model` specs. */
export function parseLinboModelsJson(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const rawModels = (parsed as { models?: unknown }).models;
  if (!Array.isArray(rawModels)) return [];

  const seen = new Set<string>();
  const models: string[] = [];
  const push = (spec: string): void => {
    const trimmed = spec.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    models.push(trimmed);
  };

  push('local');
  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const kind = typeof rec.kind === 'string' ? rec.kind : '';
    const caps = rec.capabilities && typeof rec.capabilities === 'object' ? rec.capabilities as Record<string, unknown> : undefined;
    const isChatModel = kind === 'local_chat' || caps?.chat === true;
    const isInstalled = rec.downloaded === true || rec.installState === 'installed';
    if (!isChatModel || !isInstalled) continue;
    push(`local:${id}`);
  }
  return models;
}

export interface LinboStreamSummary {
  chatId?: string;
  turnId?: string;
  model?: string;
  finalText: string;
  state: 'completed' | 'cancelled' | 'failed';
  errorCode?: string;
  errorDetail?: string;
  sawStructuredEvent: boolean;
}

export interface LinboStreamEventCallbacks {
  onChatId?: (chatId: string) => void;
  onToolStart?: (tool: string) => void;
  onToolEnd?: (tool: string, isError: boolean) => void;
}

/** Incrementally folds NDJSON lines from `linbo -p - --json` into a final turn summary. */
export class LinboStreamAccumulator {
  private chatId?: string;
  private turnId?: string;
  private model?: string;
  private streamedText = '';
  private doneText?: string;
  private state: 'completed' | 'cancelled' | 'failed' = 'completed';
  private errorCode?: string;
  private errorDetail?: string;
  private sawStructuredEvent = false;
  private terminalEventReceived = false;
  private readonly plainFallbackLines: string[] = [];

  constructor(private readonly callbacks: LinboStreamEventCallbacks = {}) {}

  /** Whether a native terminal event has already been consumed at this instant. */
  hasTerminalEvent(): boolean {
    return this.terminalEventReceived;
  }

  pushLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.plainFallbackLines.push(rawLine);
        return;
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      this.plainFallbackLines.push(rawLine);
      return;
    }

    const type = typeof obj.type === 'string' ? obj.type : '';
    if (!type) {
      this.plainFallbackLines.push(rawLine);
      return;
    }
    this.sawStructuredEvent = true;

    const candidateChatId = typeof obj.chatId === 'string' ? obj.chatId.trim() : '';
    if (candidateChatId && candidateChatId !== this.chatId) {
      this.chatId = candidateChatId;
      this.callbacks.onChatId?.(candidateChatId);
    }
    if (typeof obj.model === 'string' && obj.model.trim()) {
      this.model = obj.model.trim();
    }
    if (typeof obj.turnId === 'string' && obj.turnId.trim()) {
      this.turnId = obj.turnId.trim();
    }

    switch (type) {
      case 'text_delta':
        if (typeof obj.text === 'string') this.streamedText += obj.text;
        break;
      case 'tool_start':
        if (typeof obj.tool === 'string' && obj.tool.trim()) {
          this.callbacks.onToolStart?.(obj.tool.trim());
        }
        break;
      case 'tool_end':
        if (typeof obj.tool === 'string' && obj.tool.trim()) {
          this.callbacks.onToolEnd?.(obj.tool.trim(), obj.isError === true);
        }
        break;
      case 'turn_done':
        this.terminalEventReceived = true;
        if (typeof obj.text === 'string') this.doneText = obj.text;
        if (obj.state === 'cancelled') {
          this.state = 'cancelled';
          this.errorCode = 'cancelled';
        } else if (obj.state === 'failed') {
          this.state = 'failed';
          this.errorCode = 'execution_failed';
        } else {
          this.state = 'completed';
        }
        if (typeof obj.detail === 'string' && obj.detail.trim()) {
          this.errorDetail = obj.detail.trim();
        }
        break;
      case 'error':
        this.terminalEventReceived = true;
        this.state = 'failed';
        this.errorCode = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : 'execution_failed';
        if (typeof obj.detail === 'string' && obj.detail.trim()) {
          this.errorDetail = obj.detail.trim();
        }
        break;
      default:
        break;
    }
  }

  finish(): LinboStreamSummary {
    const resolvedText = (this.doneText !== undefined && this.doneText.length > 0
      ? this.doneText
      : this.streamedText || this.plainFallbackLines.join('\n')).trim();
    return {
      chatId: this.chatId,
      turnId: this.turnId,
      model: this.model,
      finalText: resolvedText,
      state: this.state,
      errorCode: this.errorCode,
      errorDetail: this.errorDetail,
      sawStructuredEvent: this.sawStructuredEvent,
    };
  }
}
