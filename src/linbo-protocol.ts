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

/** Whether a Linbo `--model` spec targets a local Sophon model (`local`, `local:*`, `local@*`, `<profile>@<peer>`). */
export function isLinboLocalModel(model: string | undefined): boolean {
  const normalized = model?.trim().toLowerCase() ?? '';
  if (!normalized) return false;
  if (normalized === 'local' || normalized.startsWith('local:') || normalized.startsWith('local@')) {
    return true;
  }
  // Paired peer local shorthand: `<profile>@<peer>` (no `/` or `:` prefix).
  return /^[^@:/\s]+@[^@:/\s]+$/.test(normalized);
}

/** Extract the cloud model ID from `hybrid:<cloud>` / `hybrid:<local>:<cloud>` (or `collaborative:...`). */
export function linboHybridCloudModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim() ?? '';
  const match = /^(?:hybrid|collaborative):(.+)$/i.exec(trimmed);
  if (!match) return undefined;
  const rest = match[1]!.trim();
  if (!rest) return undefined;
  const colon = rest.indexOf(':');
  if (colon < 0) return rest;
  const prefix = rest.slice(0, colon);
  // If the first segment is a known cloud prefix (`employee_cloud:`, `cloud_catalog:`, `pi_native:`)
  // or already contains `/` (e.g. `ap/...`), the full `rest` is the cloud spec.
  if (prefix.includes('/') || /^(?:employee_cloud|cloud_catalog|pi_native)$/i.test(prefix)) {
    return rest;
  }
  const cloud = rest.slice(colon + 1).trim();
  return cloud || undefined;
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
  // Local Sophon models do not support `--thinking` / `--effort`; omit the flag.
  if (thinking && !isLinboLocalModel(model) && (thinking === 'off' || isLinboThinkingLevel(thinking))) {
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

export interface LinboParsedModelEntry {
  readonly id: string;
  readonly name?: string;
  readonly kind?: string;
  readonly peerName?: string;
  /** `undefined` when unspecified (e.g. unknown custom schema); `[]` when effort is explicitly unsupported. */
  readonly supportedEffortLevels?: readonly string[];
  readonly defaultEffortLevel?: string;
}

export interface LinboParsedChatCatalog {
  readonly defaultModel?: string;
  readonly hybridSupported: boolean;
  readonly models: readonly LinboParsedModelEntry[];
}

/** Parse `linbo chat models --json` (Linbo >= 0.2.10) into selectable available models with effort metadata. */
export function parseLinboChatModelsCatalog(stdout: string): LinboParsedChatCatalog | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.models)) return null;

  const isLegacyModelList = 'modelsDir' in root || 'hardware' in root || 'sophon' in root;
  if (isLegacyModelList && !('defaultModel' in root) && !('hybridSupported' in root)) {
    return null;
  }

  const seen = new Set<string>();
  const models: LinboParsedModelEntry[] = [];
  const cloudModels: LinboParsedModelEntry[] = [];
  let hasAvailableHostLocal = false;
  let hasAvailableAnyLocal = false;

  const pushEntry = (entry: LinboParsedModelEntry): void => {
    const id = entry.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    models.push({ ...entry, id });
  };

  for (const item of root.models) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    if (rec.available === false) continue;

    const kind = typeof rec.kind === 'string' ? rec.kind.trim() : undefined;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
    const peerName = typeof rec.peerName === 'string' && rec.peerName.trim() ? rec.peerName.trim() : undefined;
    const isLocal = kind === 'local_sophon' || isLinboLocalModel(id);

    let supportedEffortLevels: string[] | undefined;
    if (rec.supportsEffort === false || (isLocal && rec.supportsEffort !== true)) {
      supportedEffortLevels = [];
    } else if (Array.isArray(rec.supportedEffortLevels)) {
      supportedEffortLevels = rec.supportedEffortLevels
        .filter((lvl): lvl is string => typeof lvl === 'string' && lvl.trim().length > 0)
        .map(lvl => lvl.trim().toLowerCase());
    }
    const defaultEffortLevel = typeof rec.defaultEffortLevel === 'string' && rec.defaultEffortLevel.trim()
      ? rec.defaultEffortLevel.trim().toLowerCase()
      : undefined;

    const entry: LinboParsedModelEntry = {
      id,
      ...(name ? { name } : {}),
      ...(kind ? { kind } : {}),
      ...(peerName ? { peerName } : {}),
      ...(supportedEffortLevels !== undefined ? { supportedEffortLevels } : {}),
      ...(defaultEffortLevel ? { defaultEffortLevel } : {}),
    };
    pushEntry(entry);

    if (isLocal) {
      hasAvailableAnyLocal = true;
      if (!peerName && !id.includes('@')) hasAvailableHostLocal = true;
    } else if (!/^(?:hybrid|collaborative):/i.test(id)) {
      cloudModels.push(entry);
    }
  }

  // Only offer the generic `local` auto alias when this host actually has an available local model.
  if (hasAvailableHostLocal) {
    pushEntry({
      id: 'local',
      name: 'Local (Auto)',
      kind: 'local_sophon',
      supportedEffortLevels: [],
    });
  }

  const hybridSupported = root.hybridSupported === true;
  if (hybridSupported && hasAvailableAnyLocal && cloudModels.length > 0) {
    for (const cloud of cloudModels) {
      const hybridId = `hybrid:${cloud.id}`;
      const labelBase = cloud.name || cloud.id;
      pushEntry({
        id: hybridId,
        name: `Hybrid · ${labelBase}`,
        kind: 'hybrid',
        ...(cloud.supportedEffortLevels !== undefined ? { supportedEffortLevels: cloud.supportedEffortLevels } : {}),
        ...(cloud.defaultEffortLevel ? { defaultEffortLevel: cloud.defaultEffortLevel } : {}),
      });
    }
  }

  const defaultModel = typeof root.defaultModel === 'string' && root.defaultModel.trim()
    ? root.defaultModel.trim()
    : undefined;
  return {
    ...(defaultModel ? { defaultModel } : {}),
    hybridSupported,
    models,
  };
}

/** Parse legacy `linbo model list --json` (Linbo < 0.2.10) into installed local chat model entries. */
export function parseLinboLegacyModelListEntries(stdout: string): LinboParsedModelEntry[] {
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
  const installed: LinboParsedModelEntry[] = [];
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
    const spec = `local:${id}`;
    if (seen.has(spec)) continue;
    seen.add(spec);
    const displayName = typeof rec.displayName === 'string' && rec.displayName.trim()
      ? rec.displayName.trim()
      : typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : undefined;
    installed.push({
      id: spec,
      ...(displayName ? { name: displayName } : {}),
      kind: 'local_sophon',
      supportedEffortLevels: [],
    });
  }

  // Never emit a synthetic `local` entry when zero local chat models are installed.
  if (installed.length === 0) return [];
  return [
    ...installed,
    { id: 'local', name: 'Local (Auto)', kind: 'local_sophon', supportedEffortLevels: [] },
  ];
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
  onModel?: (model: string) => void;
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
    const candidateModel = typeof obj.model === 'string' ? obj.model.trim() : '';
    if (candidateModel && candidateModel !== this.model) {
      this.model = candidateModel;
      this.callbacks.onModel?.(candidateModel);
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
