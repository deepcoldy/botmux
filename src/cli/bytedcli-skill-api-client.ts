import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BYTEDCLI_EXEC_ERROR_CODES, parseBytedcliUpstreamDiagnostics, type BytedcliExecErrorCode, type BytedcliUpstreamDiagnostics } from './bytedcli-exec-protocol.js';
import { containsCredentialMaterial } from '../core/credential-shapes.js';

export class ManagedSkillApiError extends Error {
  readonly code: BytedcliExecErrorCode;
  readonly requestId?: string;
  readonly upstream?: BytedcliUpstreamDiagnostics;
  constructor(stderr: string) {
    const record = stderr.match(/^bytedcli: ([a-z_]+) \(requestId=([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\)$/m);
    const code = record && (BYTEDCLI_EXEC_ERROR_CODES as readonly string[]).includes(record[1]!) ? record[1] as BytedcliExecErrorCode : 'upstream_failed';
    const requestId = record && !containsCredentialMaterial(record[2]!) ? record[2] : undefined;
    const metadata: Record<string, unknown> = {};
    for (const line of stderr.split('\n').filter(line => line.startsWith('bytedcli: '))) {
      for (const match of line.matchAll(/\b(httpStatus|businessCode|logId|stage|proxyExitCode|transportCode)=([^\s]+)/g)) {
        const key = match[1]!, raw = match[2]!;
        try { Object.assign(metadata, parseBytedcliUpstreamDiagnostics({[key]:['httpStatus','proxyExitCode'].includes(key) ? Number(raw) : raw})); }
        catch { /* Raw provider diagnostics never leave the client. */ }
      }
    }
    super(`Managed Skill API failed: ${code}${requestId ? ` (requestId=${requestId})` : ''}; no credential-export fallback or automatic retry`);
    this.code = code; this.requestId = requestId;
    this.upstream = Object.keys(metadata).length ? parseBytedcliUpstreamDiagnostics(metadata) : undefined;
  }
}
/** Routing hint conveys zero execution authority and is emitted by the frozen
 * strict wrapper even if the daemon is temporarily unavailable. */
export function hasManagedSkillApi(run: typeof spawnSync = spawnSync): boolean {
  const result = run('bytedcli', ['--botmux-skill-api-contract'], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 && String(result.stdout).trim() === 'botmux.skill-api.v1';
}
export function callManagedSkillApi(operationId: string, request: unknown, run: typeof spawnSync = spawnSync): unknown {
  const body=JSON.stringify(request);
  if(Buffer.byteLength(body)>2*1024*1024)throw new Error('Managed request exceeds 2 MiB input limit');
  const root=Buffer.byteLength(body)>48000?mkdtempSync(join(tmpdir(),'managed-skill-')):undefined;
  try {
  const file=root&&join(root,'request.json');if(file)writeFileSync(file,body,{mode:0o600});
  const result = run('bytedcli', ['--json', 'skill-api', operationId, ...(file?['--body-file',file]:['--request',body])], {
    encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let payload: any; try { payload = JSON.parse(String(result.stdout)); } catch { /* fixed error, never echo raw output */ }
  if (result.status !== 0 || payload?.status !== 'success') throw new ManagedSkillApiError(String(result.stderr ?? ''));
  return payload.data;
  } finally {if(root)rmSync(root,{recursive:true,force:true});}
}
