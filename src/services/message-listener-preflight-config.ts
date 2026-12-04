import type { BotConfig } from '../bot-registry.js';

export const MAX_LISTENER_PREFLIGHT_PROMPT_BYTES = 16 * 1024;

export interface ListenerPreflightConfig {
  enabled: boolean;
  prompt: string;
}

export type ListenerPreflightVerdict = {
  decision: 'allow' | 'deny' | 'timeout' | 'unavailable';
  elapsedMs: number;
};

export function normalizeListenerPreflight(raw: unknown): ListenerPreflightConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return { enabled: value.enabled === true, prompt: typeof value.prompt === 'string' ? value.prompt.trim() : '' };
}

export function listenerPreflightProblem(value?: ListenerPreflightConfig): string | undefined {
  if (!value) return undefined;
  if (value.enabled && !value.prompt.trim()) return 'preflight_prompt_required';
  if (new TextEncoder().encode(value.prompt).byteLength > MAX_LISTENER_PREFLIGHT_PROMPT_BYTES) {
    return 'preflight_prompt_too_large';
  }
  return undefined;
}

/** The isolated host must use the bot's local provider and credentials.
 * A wrapper, profile, pinned runtime or delegated identity can select another
 * provider. Those launches need explicit support before receiving message data. */
export function supportsListenerPreflight(bot: BotConfig): boolean {
  return (bot.cliId === 'codex' || bot.cliId === 'codex-app')
    && !bot.apiOnly && !bot.wrapperCli && !bot.cliLaunchMode
    && !bot.cliRuntime && !bot.cliPathOverride && !bot.cliConfigDir && !bot.codexProfile
    && !bot.existingAppServer && !bot.codexInstancePool?.enabled && bot.codexAuthSync !== 'isolated'
    && !bot.triggerUserAuth?.enabled && !bot.startupCommands?.length
    && (!bot.backendType || ['pty', 'tmux', 'hc', 'herdr'].includes(bot.backendType));
}
