import type { IncomingMessage, ServerResponse } from 'node:http';
import { jsonRes } from './http.js';

export interface HostFilesystemApiDeps {
  /** Only the local legacy Dashboard owner may enumerate host directories. */
  legacyOwner: boolean;
  /** Kept injectable so the denial path can prove it performs no filesystem work. */
  listDir(rawPath: string): unknown;
}

/** GET /api/fs/list — the sandbox-paths picker is a host-owner capability. */
export function handleHostFilesystemListRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HostFilesystemApiDeps,
): boolean {
  if (req.method !== 'GET' || url.pathname !== '/api/fs/list') return false;
  if (!deps.legacyOwner) {
    jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
    return true;
  }
  // Preserve the original success response bytes/headers; only the new denial uses jsonRes.
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(deps.listDir(url.searchParams.get('path') ?? '')));
  return true;
}
