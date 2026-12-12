import { closeSync, constants, openSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_REASONING_EFFORTS, isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { grokHome } from '../../services/grok-paths.js';
import { readBoundedFileSync } from '../../utils/bounded-file.js';
import type { DebugModelCapabilities } from './model-catalog-json.js';

const MAX_GROK_CACHE_BYTES = 4 * 1024 * 1024;

type CacheEntry = { info?: {
  id?: unknown;
  name?: unknown;
  hidden?: unknown;
  reasoning_efforts?: unknown;
} | null } | null;

function parseGrokModelsCache(json: string): DebugModelCapabilities[] | null {
  const models = (JSON.parse(json) as { models?: unknown } | null)?.models;
  if (typeof models !== 'object' || models === null || Array.isArray(models)) return null;

  const catalog: DebugModelCapabilities[] = [];
  for (const entry of Object.values(models) as CacheEntry[]) {
    const info = entry?.info;
    const slug = info?.id;
    if (typeof slug !== 'string' || !slug.trim() || info?.hidden === true) continue;
    const levels = info?.reasoning_efforts;
    // The picker compares effort arrays in launch order, not as sets.
    const reasoningEfforts = Array.isArray(levels)
      ? levels.map((level: { id?: unknown } | null) => level?.id)
        .filter(isCodexReasoningEffort)
        .sort((a, b) => CODEX_REASONING_EFFORTS.indexOf(a) - CODEX_REASONING_EFFORTS.indexOf(b))
      : [];
    catalog.push({
      slug,
      ...(typeof info?.name === 'string' ? { displayName: info.name } : {}),
      reasoningEfforts,
      serviceTiers: [],
    });
  }
  return catalog.length > 0 ? catalog : null;
}

export async function detectGrokModelCapabilities(): Promise<readonly DebugModelCapabilities[] | null> {
  try {
    // Do not follow a link to unrelated data or wait for a FIFO writer.
    const fd = openSync(join(grokHome(), 'models_cache.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const bytes = readBoundedFileSync(fd, MAX_GROK_CACHE_BYTES);
      return bytes ? parseGrokModelsCache(bytes.toString('utf8')) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
