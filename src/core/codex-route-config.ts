import { isSessionModelPickerValue } from './model-value-pattern.js';

export interface CodexGateway {
  model: string;
  /** The original provider ID stays stable across /resume. Only the local gateway changes. */
  provider: string;
  port: number;
}

export interface CodexModelRoute extends CodexGateway {
  defaultChats: string[];
  defaultTasks: string[];
  excludeChats: string[];
  excludeKeywords: string[];
}

export function parseCodexModelRoute(value: unknown): CodexModelRoute | undefined {
  if (value === undefined || value === null) return;
  const raw = value as Record<string, unknown>;
  const { model, provider, port } = raw;
  if (typeof model !== 'string' || !isSessionModelPickerValue(model)
    || typeof provider !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(provider)) {
    throw new Error('Invalid codexModelRoute model or provider');
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid codexModelRoute.port');
  }
  function list(key: string): string[] {
    const entries = raw[key];
    if (entries === undefined) return [];
    if (!Array.isArray(entries) || !entries.every(item => typeof item === 'string' && item.trim() && item.trim() === item)) {
      throw new Error('Invalid codexModelRoute.' + key);
    }
    return [...new Set<string>(entries)];
  }
  return {
    model, provider, port, defaultChats: list('defaultChats'), defaultTasks: list('defaultTasks'),
    excludeChats: list('excludeChats'), excludeKeywords: list('excludeKeywords').map(word => word.toLowerCase()),
  };
}
