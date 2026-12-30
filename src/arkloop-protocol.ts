/**
 * Pure protocol helpers for ArkLoop CLI (`@byted/arkloop`).
 *
 * Drives `arkloop acp` over standard ACP v1 JSON-RPC stdio and parses
 * `arkloop models --json` for BotMux model capability discovery.
 */
import { extname } from 'node:path';

export const ARKLOOP_DEFAULT_TIMEOUT_MS = 600_000;
export const ARKLOOP_MIN_TIMEOUT_MS = 5_000;
export const ARKLOOP_MAX_TIMEOUT_MS = 3_600_000;

export const ARKLOOP_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ArkLoopReasoningEffort = (typeof ARKLOOP_REASONING_EFFORTS)[number];

export interface ArkLoopParsedModelEntry {
  readonly id: string;
  readonly label?: string;
  readonly family?: string;
  readonly reasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
}

export interface ArkLoopAcpContentBlock {
  readonly type: 'text' | 'image';
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export function isArkLoopReasoningEffort(value: string | undefined): value is ArkLoopReasoningEffort {
  if (!value) return false;
  return (ARKLOOP_REASONING_EFFORTS as readonly string[]).includes(value);
}

export function resolveArkLoopRunnerTimeoutMs(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(num) || num <= 0) return ARKLOOP_DEFAULT_TIMEOUT_MS;
  return Math.max(ARKLOOP_MIN_TIMEOUT_MS, Math.min(ARKLOOP_MAX_TIMEOUT_MS, Math.floor(num)));
}

/**
 * Map a BotMux/Codex effort value (`low | medium | high | xhigh | minimal | none`)
 * to an ACP `reasoning_effort` value accepted by the active model.
 */
export function mapEffortToArkLoopAcp(
  requested: string | undefined,
  offered?: readonly string[],
): string | undefined {
  const norm = requested?.trim().toLowerCase();
  if (!norm) return undefined;
  if (!offered || offered.length === 0) {
    return norm;
  }
  if (offered.includes(norm)) return norm;
  if (norm === 'xhigh' && offered.includes('max')) return 'max';
  if (norm === 'max' && offered.includes('xhigh')) return 'xhigh';
  if (norm === 'medium' && offered.includes('high')) return 'high';
  if (norm === 'minimal' && offered.includes('low')) return 'low';
  return undefined;
}

/**
 * Parse `arkloop models --json` output into normalized model entries.
 * Supports `{ models: [...] }` (v0.7+) as well as bare arrays.
 */
export function parseArkLoopModelsCatalog(stdout: string): ArkLoopParsedModelEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).models)
      ? ((parsed as Record<string, unknown>).models as unknown[])
      : [];

  const seen = new Set<string>();
  const out: ArkLoopParsedModelEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined;
    const family = typeof rec.family === 'string' && rec.family.trim() ? rec.family.trim() : undefined;
    const rawEfforts = Array.isArray(rec.reasoningEfforts) ? rec.reasoningEfforts : undefined;
    const reasoningEfforts = rawEfforts
      ? Array.from(
          new Set(
            rawEfforts
              .filter((e): e is string => typeof e === 'string')
              .map(e => e.trim().toLowerCase())
              .filter(e => isArkLoopReasoningEffort(e)),
          ),
        )
      : undefined;
    const rawDefault = typeof rec.defaultReasoningEffort === 'string'
      ? rec.defaultReasoningEffort.trim().toLowerCase()
      : undefined;
    const defaultReasoningEffort = rawDefault && isArkLoopReasoningEffort(rawDefault)
      ? rawDefault
      : undefined;

    out.push({
      id,
      ...(label && label !== id ? { label } : {}),
      ...(family ? { family } : {}),
      ...(reasoningEfforts && reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    });
  }
  return out;
}

/**
 * Detect whether the runner is already executing inside an outer BotMux file
 * sandbox (Linux bwrap or macOS Seatbelt).
 *
 * BotMux injects `BOTMUX_SEND_RELAY` deterministically into every confined
 * child (per-bot oncall/scratch and global sandboxes). `BOTMUX_SANDBOX` may
 * also carry mode strings such as `oncall`, `scratch`, or `1`.
 */
export function isInsideOuterBotmuxSandbox(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (env.ARKLOOP_NO_NESTED_SANDBOX === '1') return true;
  if (typeof env.BOTMUX_SEND_RELAY === 'string' && env.BOTMUX_SEND_RELAY.trim().length > 0) {
    return true;
  }
  const sandboxVal = env.BOTMUX_SANDBOX?.trim().toLowerCase();
  if (
    sandboxVal
    && sandboxVal !== '0'
    && sandboxVal !== 'false'
    && sandboxVal !== 'off'
    && sandboxVal !== 'none'
  ) {
    return true;
  }
  return false;
}

export function buildArkLoopAcpArgs(opts: {
  model?: string;
  ma?: boolean;
  disableNestedSandbox?: boolean;
  disableCliBypass?: boolean;
  extraArgs?: readonly string[];
} = {}): string[] {
  const args: string[] = [opts.ma ? 'ma-acp' : 'acp'];
  const model = opts.model?.trim();
  if (model && model.toLowerCase() !== 'auto') {
    args.push('-m', model);
  }
  if (!opts.disableCliBypass) {
    if (opts.disableNestedSandbox) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('--yolo');
    }
  }
  if (opts.extraArgs && opts.extraArgs.length > 0) {
    args.push(...opts.extraArgs);
  }
  return args;
}

export function mimeTypeForImagePath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

export function extractAcpConfigOptionValues(
  configOptions: unknown,
  idOrCategory: string,
): { currentValue?: string; values: string[] } {
  if (!Array.isArray(configOptions)) return { values: [] };
  const match = configOptions.find((opt): opt is Record<string, unknown> => {
    if (!opt || typeof opt !== 'object') return false;
    const rec = opt as Record<string, unknown>;
    return rec.id === idOrCategory || rec.category === idOrCategory;
  });
  if (!match) return { values: [] };
  const currentValue = typeof match.currentValue === 'string' && match.currentValue.trim()
    ? match.currentValue.trim()
    : undefined;
  const rawOpts = Array.isArray(match.options) ? match.options : [];
  const values = rawOpts
    .map(o => (o && typeof o === 'object' && typeof (o as Record<string, unknown>).value === 'string'
      ? ((o as Record<string, unknown>).value as string).trim()
      : ''))
    .filter(Boolean);
  return { currentValue, values };
}

export function pickAllowPermissionOptionId(options: unknown): string {
  if (!Array.isArray(options)) return 'allow_once';
  const list = options.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'));
  const allowOnce = list.find(o => o.kind === 'allow_once' || o.optionId === 'allow_once');
  if (allowOnce && typeof allowOnce.optionId === 'string') return allowOnce.optionId;
  const allowAlways = list.find(o => o.kind === 'allow_always' || o.optionId === 'allow_always');
  if (allowAlways && typeof allowAlways.optionId === 'string') return allowAlways.optionId;
  const first = list[0];
  return first && typeof first.optionId === 'string' ? first.optionId : 'allow_once';
}

/**
 * Pick a fail-closed rejection option when `disableCliBypass` is enabled.
 * Returns `null` when the server did not advertise a reject/deny option so the
 * caller can respond with ACP `{ outcome: 'cancelled' }`.
 */
export function pickRejectPermissionOptionId(options: unknown): string | null {
  if (!Array.isArray(options)) return null;
  const list = options.filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'));
  const rejectOnce = list.find(o => o.kind === 'reject_once' || o.optionId === 'reject_once');
  if (rejectOnce && typeof rejectOnce.optionId === 'string') return rejectOnce.optionId;
  const rejectAlways = list.find(o => o.kind === 'reject_always' || o.optionId === 'reject_always');
  if (rejectAlways && typeof rejectAlways.optionId === 'string') return rejectAlways.optionId;
  const deny = list.find(o => {
    const kind = typeof o.kind === 'string' ? o.kind.toLowerCase() : '';
    const id = typeof o.optionId === 'string' ? o.optionId.toLowerCase() : '';
    return kind.includes('reject') || kind.includes('deny') || id.includes('reject') || id.includes('deny');
  });
  return deny && typeof deny.optionId === 'string' ? deny.optionId : null;
}

export interface ArkLoopTurnCallbacks {
  onModel?: (model: string) => void;
  onToolStart?: (tool: string) => void;
  onToolEnd?: (tool: string, isError: boolean) => void;
}

/**
 * Accumulates ACP `session/update` notifications for one active turn.
 */
export class ArkLoopTurnAccumulator {
  private textChunks: string[] = [];
  private thoughtChunks: string[] = [];
  private seenTools = new Map<string, string>();
  private completedTools = new Set<string>();
  private readonly callbacks: ArkLoopTurnCallbacks;

  constructor(callbacks: ArkLoopTurnCallbacks = {}) {
    this.callbacks = callbacks;
  }

  pushUpdate(update: Record<string, unknown>): void {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (kind === 'agent_message_chunk') {
      const content = update.content as Record<string, unknown> | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        this.textChunks.push(content.text);
      }
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        this.thoughtChunks.push(content.text);
      }
      return;
    }
    if (kind === 'tool_call') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const name = typeof update.title === 'string' && update.title.trim()
        ? update.title.trim()
        : typeof update.name === 'string' && update.name.trim()
          ? update.name.trim()
          : 'tool';
      if (id && !this.seenTools.has(id)) {
        this.seenTools.set(id, name);
        this.callbacks.onToolStart?.(name);
      }
      return;
    }
    if (kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const status = typeof update.status === 'string' ? update.status : '';
      if (id && (status === 'completed' || status === 'failed') && !this.completedTools.has(id)) {
        this.completedTools.add(id);
        const name = this.seenTools.get(id)
          || (typeof update.title === 'string' && update.title.trim())
          || 'tool';
        this.callbacks.onToolEnd?.(name, status === 'failed');
      }
      return;
    }
    if (kind === 'config_option_update') {
      const modelOpt = extractAcpConfigOptionValues(update.configOptions, 'model');
      if (modelOpt.currentValue) {
        this.callbacks.onModel?.(modelOpt.currentValue);
      }
    }
  }

  finish(): { finalText: string; thoughtText: string } {
    return {
      finalText: this.textChunks.join('').trim(),
      thoughtText: this.thoughtChunks.join('').trim(),
    };
  }
}
