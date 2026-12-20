import fs from 'node:fs';

/** Strict on-disk schema; unknown keys and coercions are not accepted. */
export interface TakeoverConfigFile {
  version: 1;
  enabled: boolean;
  /** Omitted: all receiver bots on this host. Empty: none. Exact app IDs. */
  apps?: string[];
}

const MAX_CACHE_AGE_MS = 60_000;

function parseConfig(value: unknown): TakeoverConfigFile | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some(key => key !== 'version' && key !== 'enabled' && key !== 'apps')) {
    return null;
  }
  if (object.version !== 1 || typeof object.enabled !== 'boolean') return null;
  if ('apps' in object) {
    if (!Array.isArray(object.apps) || !object.apps.every(app => typeof app === 'string')) {
      return null;
    }
    return { version: 1, enabled: object.enabled, apps: object.apps };
  }
  return { version: 1, enabled: object.enabled };
}

/**
 * Read-only, default-off shadow gate. Call enabled() synchronously at ingress.
 * Every call stats the file; changed mtime or 60 seconds since the last content
 * read forces a reread, even if metadata is unchanged. There is no timer and no
 * close obligation. Errors disable shadow takeover, leaving ordinary handling
 * available; a failed refresh must never preserve a last-known enabled value.
 */
export class TakeoverConfig {
  private cache: {
    mtimeMs: number;
    readAtMs: number;
    document: TakeoverConfigFile | null;
  } | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  enabled(appId: string): boolean {
    try {
      const now = this.now();
      const stat = fs.statSync(this.path);
      if (!Number.isFinite(now) || !stat.isFile()) {
        this.cache = null;
        return false;
      }
      const age = this.cache ? now - this.cache.readAtMs : MAX_CACHE_AGE_MS;
      if (!this.cache || this.cache.mtimeMs !== stat.mtimeMs || age < 0 || age >= MAX_CACHE_AGE_MS) {
        const document = parseConfig(JSON.parse(fs.readFileSync(this.path, 'utf8')));
        this.cache = { mtimeMs: stat.mtimeMs, readAtMs: now, document };
      }
      const document = this.cache.document;
      return document?.enabled === true && (document.apps === undefined || document.apps.includes(appId));
    } catch {
      // Missing/unreadable/partially-written files never opt a receiver in.
      this.cache = null;
      return false;
    }
  }
}
