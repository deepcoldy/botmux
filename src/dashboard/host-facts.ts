import { readFileSync, statSync } from 'node:fs';
import { probeScratchCapability, type ScratchCapability } from '../adapters/backend/scratch-capability.js';
import { hostDnsServers } from '../core/sandbox-network-policy.js';

type FileStamp = Pick<import('node:fs').Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>;

/** Host facts are advice-only and process-wide, not per bot. Keep the I/O behind
 * a small factory so TTL and mtime freshness are exercised with deterministic fakes. */
export function createDashboardHostFacts(io: {
  now?: () => number;
  scratchTtlMs?: number;
  probeScratch?: () => ScratchCapability;
  readFile?: (path: string) => string;
  stat?: (path: string) => FileStamp;
} = {}) {
  const now = io.now ?? Date.now;
  const scratchTtlMs = io.scratchTtlMs ?? 60_000;
  const probeScratch = io.probeScratch ?? probeScratchCapability;
  const readFile = io.readFile ?? (path => readFileSync(path, 'utf8'));
  const stat = io.stat ?? (path => statSync(path));
  let scratch: { value: ScratchCapability; expiresAt: number } | undefined;
  const files = new Map<string, { stamp: string; text: string }>();

  const readHostFile = (path: string): string => {
    // Missing/unreadable files are never negatively cached: creating or fixing
    // resolv.conf must be visible on the next dashboard read.
    const current = stat(path);
    const stamp = [current.dev, current.ino, current.size, current.mtimeMs, current.ctimeMs].join(':');
    const cached = files.get(path);
    if (cached?.stamp === stamp) return cached.text;
    const text = readFile(path);
    files.set(path, { stamp, text });
    return text;
  };

  return {
    scratchCapability(): ScratchCapability {
      if (!scratch || now() >= scratch.expiresAt) {
        scratch = { value: probeScratch(), expiresAt: now() + scratchTtlMs };
      }
      return scratch.value;
    },
    hostDnsServers(): string[] {
      return hostDnsServers(readHostFile);
    },
  };
}

export const dashboardHostFacts = createDashboardHostFacts();
