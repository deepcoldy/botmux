/** Narrow host-native executor. Never accepts caller binary, environment or cwd. */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@larksuiteoapi/node-sdk';
import { findRealToolBinary } from './cli-identity.js';
import { parseLarkToolInvocation, larkToolExecutionArgs } from './lark-tool-command.js';
import { larkToolChildEnv } from './lark-tool-binding.js';
import { nativeDocument, type LarkDocumentRequest } from './lark-document-delivery-store.js';
import { LARK_DOCUMENT_NATIVE_TIMEOUT_MS, waitForLarkDocumentOperation } from './lark-document-budget.js';
import { validateLarkDocumentRequest } from './lark-document-command.js';
import type { LarkDocumentRecipient } from './lark-document-recipient.js';
import type { Brand } from '../im/lark/lark-hosts.js';
import { startLarkToolProxy, executeHostedLarkToolRequest } from './lark-tool-proxy.js';

export async function executeHostLarkDocument(request: LarkDocumentRequest, input: {
  appId: string; brand: Brand; token?: string; signal?: AbortSignal;
  hostedClient?: Client; isCurrent?: () => boolean;
  /** Host-only dependency seam; never read these from the route body. */
  binary?: string; timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  validateLarkDocumentRequest(request);
  input.signal?.throwIfAborted();
  const binary = input.binary ?? findRealToolBinary('lark-cli', process.env.PATH);
  if (!binary) throw new Error('document_delivery_native_cli_unavailable');
  const directory = mkdtempSync(join(tmpdir(), 'botmux-document-'));
  let hostedProxy: Awaited<ReturnType<typeof startLarkToolProxy>> | undefined;
  try {
    const configDir = join(directory, 'config'); mkdirSync(configDir, { mode: 0o700 });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ currentApp: input.appId,
      apps: [{ appId: input.appId, name: input.appId, brand: input.brand }] }), { mode: 0o600 });
    const env = larkToolChildEnv({ ...process.env, HOME: directory }, {
      version: 2, appId: input.appId, brand: input.brand, sessionId: 'host-document', defaultAs: 'bot',
      accessKey: '', realBinary: binary, configDir, dataDir: directory,
    }, input.hostedClient ? undefined : { mode: 'bot', credential: input.token ?? '' });
    for (const name of Object.keys(env)) {
      if (/^(BOTMUX_|__OWNER_|FEISHU_|LARK_USER_|LARK_TENANT_)/.test(name)) delete env[name];
    }
    if (input.hostedClient) {
      hostedProxy = await startLarkToolProxy({ brand: input.brand, forward: async request => {
        input.signal?.throwIfAborted();
        if (input.isCurrent && !input.isCurrent()) throw new Error('document_delivery_policy_changed');
        const response = await executeHostedLarkToolRequest(input.hostedClient!, request, input.signal);
        if (input.isCurrent && !input.isCurrent()) throw new Error('document_delivery_policy_changed');
        return response;
      } });
      Object.assign(env, hostedProxy.env);
    }
    const args = request.command.split(' ');
    for (const [key, value] of Object.entries(request.options)) {
      if (typeof value === 'boolean') { args.push(`--${key}=${value}`); continue; }
      if (['content', 'reference-map'].includes(key)) {
        const file = join(directory, `${key}.txt`); writeFileSync(file, value, { mode: 0o600 }); args.push(`--${key}`, `@${key}.txt`);
      } else args.push(`--${key}`, value);
    }
    if (request.file) {
      const file = join(directory, request.file.name); writeFileSync(file, Buffer.from(request.file.base64, 'base64'), { mode: 0o600 }); args.push('--file', request.file.name);
    }
    // --api-version is emitted only when requested and advertised by this native version.
    // Other argv are the fixed allowlist above; native version/help validation happens before write.
    const invocation = parseLarkToolInvocation(args, { appId: input.appId, defaultAs: 'bot' }, command => execFileSync(binary,
      [...command, '--help'], { env, cwd: directory, encoding: 'utf8', timeout: 5_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
    const executionArgs = larkToolExecutionArgs(invocation);
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const group = process.platform !== 'win32';
      const child = spawn(binary, executionArgs, { env, cwd: directory, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      let size = 0, settled = false;
      const stop = () => { try { if (group && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* already exited */ } };
      const finish = (error?: Error, result?: Record<string, unknown>) => {
        if (settled) return; settled = true; clearTimeout(timer); input.signal?.removeEventListener('abort', abort); stop();
        if (error) reject(error); else resolve(result!);
      };
      const abort = () => finish(new Error('document_delivery_native_aborted'));
      const timer = setTimeout(() => finish(new Error('document_delivery_native_timeout')), input.timeoutMs ?? LARK_DOCUMENT_NATIVE_TIMEOUT_MS);
      input.signal?.addEventListener('abort', abort, { once: true });
      // Count both streams against the byte cap, but decode stdout only once at
      // close: decoding each chunk independently corrupts a multibyte character
      // whose bytes are split across chunks (replacement chars reach the journal).
      const consume = (chunk: Buffer, stdout: boolean) => {
        size += chunk.length; if (size > 8 * 1024 * 1024) return finish(new Error('document_delivery_native_output_limit'));
        if (stdout) stdoutChunks.push(chunk);
      };
      child.stdout.on('data', c => consume(c, true)); child.stderr.on('data', c => consume(c, false));
      child.once('error', () => finish(new Error('document_delivery_native_cli_unavailable')));
      child.once('close', code => {
        if (settled) return;
        try {
          const output = Buffer.concat(stdoutChunks).toString('utf8');
          const result = JSON.parse(output) as Record<string, unknown>;
          if (!result || typeof result !== 'object' || Array.isArray(result)
            || (code !== 0 || result.ok === false) && !nativeDocument(result)?.document_id) throw new Error('invalid_native_output');
          finish(undefined, code !== 0 ? { ...result, ok: false, native_exit_code: code } : result);
        } catch { finish(new Error('document_delivery_native_failed')); }
      });
      if (input.signal?.aborted) abort();
    });
  } finally { await hostedProxy?.close(); rmSync(directory, { recursive: true, force: true }); }
}

export async function transferLarkDocumentOwner(client: Client, documentId: string, recipient: LarkDocumentRecipient, signal?: AbortSignal): Promise<void> {
  const result = await waitForLarkDocumentOperation(() => client.drive.permissionMember.transferOwner({ data: { member_type: recipient.memberType, member_id: recipient.memberId },
    params: { type: 'docx', remove_old_owner: false, old_owner_perm: 'edit', need_notification: true }, path: { token: documentId } }), signal);
  if (result.code !== 0) throw new Error('document_delivery_transfer_failed');
}
export async function verifyLarkDocumentOwner(client: Client, documentId: string, recipient: LarkDocumentRecipient, signal?: AbortSignal): Promise<boolean> {
  const result = await waitForLarkDocumentOperation(() => client.drive.meta.batchQuery({ data: { request_docs: [{ doc_token: documentId, doc_type: 'docx' }] }, params: { user_id_type: 'open_id' } }), signal);
  if (result.code !== 0) throw new Error('document_delivery_owner_verification_unavailable');
  const owned = result.data?.metas.some(meta => meta.doc_token === documentId && meta.owner_id === recipient.openId) === true;
  if (!owned) return false;
  const edit = await waitForLarkDocumentOperation(() => client.drive.permissionMember.auth({ params: { type: 'docx', action: 'edit' }, path: { token: documentId } }), signal);
  if (edit.code !== 0) throw new Error('document_delivery_bot_permission_verification_unavailable');
  return edit.data?.auth_result === true;
}
