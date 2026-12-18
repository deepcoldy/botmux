import type { ServerResponse } from 'node:http';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bytedcliInvocationRoot, queryBytedcliInvocations } from '../core/bytedcli-invocation-audit.js';

export function readDashboardBytedcliAudit(url: URL, dataDir: string,
  brokerRoot = join(homedir(), '.botmux', 'host-authority', 'bytedcli-broker', 'audit')) {
  const sessionId = url.searchParams.get('session') || undefined;
  const botAppId = url.searchParams.get('bot') || undefined;
  const identity = url.searchParams.get('identity') || undefined;
  const result = url.searchParams.get('result') || undefined;
  const limit = Number(url.searchParams.get('limit') ?? 200);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000
    || identity !== undefined && !['machine', 'user', 'none'].includes(identity)
    || result !== undefined && !['success', 'failure', 'unknown'].includes(result)) throw new Error('invalid_audit_query');
  const roots = [brokerRoot];
  if (sessionId) roots.push(bytedcliInvocationRoot(dataDir, sessionId));
  else {
    let sessions: string[] = [];
    try { sessions = readdirSync(join(dataDir, 'bytedcli-audit')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    for (const session of sessions) if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(session) && session !== '.' && session !== '..') roots.push(bytedcliInvocationRoot(dataDir, session));
  }
  const records = queryBytedcliInvocations(roots, { sessionId, botAppId,
    identity: identity === 'user' ? 'actor' : identity as 'machine' | 'none' | undefined,
    success: result === 'success' ? true : result === 'failure' ? false : result === 'unknown' ? null : undefined, limit });
  return { records, limit };
}

export function handleBytedcliAuditApi(res: ServerResponse, url: URL, dataDir: string, hostAdmin: boolean): void {
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/json; charset=utf-8');
  if (!hostAdmin) { res.writeHead(403); res.end(JSON.stringify({ error: 'bytedcli_audit_admin_required' })); return; }
  try { const result = readDashboardBytedcliAudit(url, dataDir); res.writeHead(200); res.end(JSON.stringify(result)); }
  catch (error) {
    const invalid = error instanceof Error && ['invalid_audit_query', 'invalid_audit_session'].includes(error.message);
    res.writeHead(invalid ? 400 : 503); res.end(JSON.stringify({ error: invalid ? 'invalid_audit_query' : 'bytedcli_audit_unavailable' }));
  }
}
