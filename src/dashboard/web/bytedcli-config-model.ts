import type { BytedcliCommandRegistry } from '../../core/bytedcli-config-types.js';
import type { BytedcliRegistryHistoryEntry } from '../../core/bytedcli-registry-store.js';

export type BytedcliConfigSource = 'grammar' | 'business' | 'apis' | 'custom';
export type BytedcliConfigCommand = {
  key: string;
  source: BytedcliConfigSource;
  index: number;
  collection?: 'adapters';
  id: string;
  path: readonly string[];
  effect: string;
  execution: string;
  value: Record<string, unknown>;
};
export interface BytedcliConfigSnapshot {
  registry: BytedcliCommandRegistry;
  revision: string;
  /** Raw registry content revision that history rows are keyed by; absent on older fixtures. */
  storeRevision?: string;
  migration: { state: string };
  history: Array<Omit<BytedcliRegistryHistoryEntry, 'valid'> & { valid?: boolean }>;
}

/** The browser presents declarations; the host remains the schema authority. */
export function bytedcliConfigCommands(registry: BytedcliCommandRegistry): BytedcliConfigCommand[] {
  return (['grammar', 'business', 'apis', 'custom'] as const).flatMap(source => {
    const values = source === 'grammar' ? registry.grammar.entries : (registry as any)[source];
    const adapters = source === 'grammar' && Array.isArray(registry.grammar.adapters) ? registry.grammar.adapters : [];
    const inputs = [...(Array.isArray(values) ? values.map((raw, index) => ({ raw, index, collection: undefined })) : []),
      ...adapters.map((raw, index) => ({ raw, index, collection: 'adapters' as const }))];
    return inputs.flatMap(({ raw, index, collection }) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
      const value = raw as Record<string, unknown>;
      const declaration = source === 'custom' && value.declaration && typeof value.declaration === 'object'
        ? value.declaration as Record<string, unknown> : value;
      const id = typeof value.id === 'string' ? value.id : '';
      const rawPath = source === 'apis' && Array.isArray(value.invocations) ? value.invocations[0]?.path : declaration.path;
      const path = Array.isArray(rawPath) ? rawPath.filter((word): word is string => typeof word === 'string') : [];
      const execution = source === 'apis' || source === 'grammar' && !collection && (declaration.effect === 'auth' || declaration.effect === 'help')
        ? 'host-api' : source === 'custom' ? 'isolated-native' : String(value.execution ?? 'audited-native');
      return [{ key: `${source}:${collection ? `${collection}:` : ''}${index}`, source, index, collection, id, path,
        effect: typeof declaration.effect === 'object' ? 'conditional' : String(declaration.effect ?? 'unknown'),
        execution, value }];
    });
  });
}

export function parseBytedcliConfigDraft(text: string): BytedcliCommandRegistry | undefined {
  try {
    const value = JSON.parse(text);
    if (value?.schema !== 'botmux.bytedcli-command-registry.v3' || typeof value.grammar !== 'object'
      || !value.grammar || !Array.isArray(value.business) || !Array.isArray(value.apis) || !value.unmatched) return undefined;
    return value;
  } catch { return undefined; }
}

export function updateBytedcliConfigCommand(registry: BytedcliCommandRegistry, command: BytedcliConfigCommand,
  value: Record<string, unknown> | undefined): BytedcliCommandRegistry {
  const next = structuredClone(registry) as any;
  const rows: unknown[] = command.source === 'grammar' ? next.grammar[command.collection ?? 'entries'] : next[command.source];
  if (value === undefined) rows.splice(command.index, 1);
  else rows[command.index] = value;
  return next;
}
