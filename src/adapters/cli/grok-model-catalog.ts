import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { CODEX_REASONING_EFFORTS, isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { grokModelsCachePath } from '../../services/grok-paths.js';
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

export async function detectGrokModelCapabilities(
  options?: { env?: NodeJS.ProcessEnv },
): Promise<readonly DebugModelCapabilities[] | null> {
  try {
    // Do not follow a link to unrelated data or wait for a FIFO writer.
    const handle = await open(grokModelsCachePath(options?.env),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_GROK_CACHE_BYTES) return null;
      // The extra byte detects growth rather than parsing a truncated snapshot.
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return parseGrokModelsCache(bytes.toString('utf8', 0, offset));
        offset += bytesRead;
      }
      return null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
