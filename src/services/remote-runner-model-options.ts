/**
 * Validate model backend variant and reasoning effort options against a
 * deployment-supplied Remote Runner model catalog.
 *
 * When a bot changes models on a Remote Runner, stale `modelBackendVariant`
 * or `reasoningEffort` settings that the new model does not support can cause
 * remote session startup failures. Callers writing bot configuration check
 * options here: explicitly requesting an unsupported option is rejected, while
 * inherited options that become unsupported after a model switch are cleared.
 * Missing catalogs or unlisted custom models fail open so custom configurations
 * remain usable.
 */
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import { readRemoteRunnerModelCatalog } from './model-catalog.js';

export type ModelBackendVariant = 'standard' | 'max';

export interface RemoteRunnerModelOptions {
  modelBackendVariant?: ModelBackendVariant;
  reasoningEffort?: string;
}

/** Return the subset of options unsupported by `model` (original values), or an
 * empty object when all options are supported or no catalog entry exists. */
export function unsupportedRemoteRunnerModelOptions(
  model: string | undefined,
  options: RemoteRunnerModelOptions,
  catalog: readonly DebugModelCapabilities[] | null = readRemoteRunnerModelCatalog(),
): RemoteRunnerModelOptions {
  const entry = model && catalog ? catalog.find(item => item.slug === model) : undefined;
  if (!entry) return {};
  const unsupported: RemoteRunnerModelOptions = {};
  let variant = options.modelBackendVariant;
  if (variant && entry.backendVariants && !entry.backendVariants[variant]) {
    unsupported.modelBackendVariant = variant;
    variant = undefined;
  }
  // Prefer the selected variant's effort list when available; otherwise fall
  // back to the model-level reasoning effort list.
  const variantEfforts = variant ? entry.backendVariants?.[variant]?.reasoningEfforts : undefined;
  const efforts = variantEfforts && variantEfforts.length > 0 ? variantEfforts : entry.reasoningEfforts ?? [];
  if (options.reasoningEffort && !efforts.includes(options.reasoningEffort)) {
    unsupported.reasoningEffort = options.reasoningEffort;
  }
  return unsupported;
}

/** Format cleared option entries (e.g. `modelBackendVariant=max、reasoningEffort=high`),
 * or undefined when nothing was cleared. */
export function formatClearedRemoteRunnerOptions(
  cleared: RemoteRunnerModelOptions | undefined,
  separator = '、',
): string | undefined {
  const parts = [
    cleared?.modelBackendVariant ? `modelBackendVariant=${cleared.modelBackendVariant}` : undefined,
    cleared?.reasoningEffort ? `reasoningEffort=${cleared.reasoningEffort}` : undefined,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(separator) : undefined;
}
