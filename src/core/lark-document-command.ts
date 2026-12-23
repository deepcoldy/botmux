import type { LarkToolInvocation } from './lark-tool-command.js';
import type { LarkDocumentRequest } from './lark-document-delivery-store.js';
export const LARK_DOCUMENT_INPUT_LIMIT = 2 * 1024 * 1024;
export const LARK_DOCUMENT_FILE_LIMIT = 8 * 1024 * 1024;
/** Leave room below the protected relay cap for the identity envelope. */
export const LARK_DOCUMENT_REQUEST_LIMIT = 15 * 1024 * 1024;
const shared = ['api-version', 'dry-run'];
const contentFlags = ['content', 'reference-map', 'title', 'doc-format'];
const flags: Record<string, readonly string[]> = {
  'docs +create': [...shared, ...contentFlags, 'parent-token', 'parent-position'],
  'docs +update': [...shared, ...contentFlags, 'doc', 'command', 'block-id', 'start-block-id', 'end-block-id', 'src-block-ids', 'pattern', 'revision-id'],
  'docs +fetch': [...shared, 'doc', 'doc-format', 'detail', 'scope', 'start-block-id', 'end-block-id', 'keyword', 'context-before', 'context-after', 'max-depth', 'revision-id', 'lang'],
  'docs +media-insert': [...shared, 'doc', 'file', 'align', 'caption', 'file-view', 'height', 'width', 'type'],
  'docs +media-upload': [...shared, 'doc-id', 'parent-node', 'parent-type', 'file'],
  'docs +resource-update': [...shared, 'doc', 'file', 'type', 'offset-ratio-x', 'offset-ratio-y'],
};
export function larkDocumentId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^[A-Za-z0-9_-]{1,200}$/.test(value)) return value;
  try { const u = new URL(value); if (u.protocol !== 'https:') return undefined;
    return /^\/docx\/([A-Za-z0-9_-]{1,200})\/?$/.exec(u.pathname)?.[1]; } catch { return undefined; }
}
export function larkDocumentTarget(invocation: Pick<LarkToolInvocation, 'flags'>): string | undefined {
  const f = invocation.flags;
  return larkDocumentId(f.doc ?? f['doc-id'] ?? f['document-id'] ?? f['document-token'] ?? f['whiteboard-token'] ?? f['parent-node'] ?? f.token);
}
export function hostLarkDocumentCommand(command: string): boolean { return !!flags[command]; }
/** Reject local/remote filesystem expansion in body formats. Request-owned file bytes
 * have their own bounded channel; the host CLI must never resolve caller paths. */
function rejectResourcePaths(value: string): void {
  if (/!\[|<!DOCTYPE|<!ENTITY/i.test(value)) throw new Error('document_delivery_local_resource_unsupported');
  for (const tag of value.matchAll(/<(?:img|image|source|whiteboard|svg|audio|video|use|script|iframe)\b[^>]*>/gi)) {
    if (/\b(?:path|file|href|url|srcset|source)\s*=/i.test(tag[0])) throw new Error('document_delivery_local_resource_unsupported');
    const src = /\bsrc\s*=\s*(["'])(.*?)\1/is.exec(tag[0]);
    if (/\bsrc\s*=/i.test(tag[0]) && (!src || !/^[A-Za-z0-9_-]{1,200}$/.test(src[2]))) throw new Error('document_delivery_local_resource_unsupported');
  }
}
export function validateLarkDocumentRequest(request: LarkDocumentRequest): void {
  if (!request || typeof request !== 'object' || Object.keys(request).some(k => !['command', 'options', 'file', 'requestId'].includes(k))
    || typeof request.command !== 'string' || !flags[request.command] || !request.options
    || typeof request.options !== 'object' || Array.isArray(request.options)) throw new Error('document_delivery_unsupported_command');
  for (const [name, value] of Object.entries(request.options)) {
    if (!flags[request.command].includes(name) || typeof value !== 'string' && typeof value !== 'boolean'
      || typeof value === 'string' && (value.includes('\0') || Buffer.byteLength(value) > LARK_DOCUMENT_INPUT_LIMIT)) throw new Error('document_delivery_unsupported_flag');
    if (['content', 'title', 'source', 'reference-map'].includes(name)) {
      if (typeof value !== 'string') throw new Error('document_delivery_invalid_content');
      rejectResourcePaths(value);
      if (name === 'reference-map') {
        const map = JSON.parse(value);
        if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('document_delivery_invalid_reference_map');
        const pending: unknown[] = [map];
        while (pending.length) {
          const next = pending.pop();
          if (!next || typeof next !== 'object') continue;
          for (const [key, entry] of Object.entries(next)) {
            if (/^(path|file|href|url|srcset|source)$/i.test(key)
              || /^src$/i.test(key) && (typeof entry !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(entry))) throw new Error('document_delivery_local_resource_unsupported');
            if (entry && typeof entry === 'object') pending.push(entry);
          }
        }
      }
    }
  }
  if (request.options['doc-format'] !== undefined && !['xml', 'markdown', 'im-markdown'].includes(String(request.options['doc-format']))) throw new Error('document_delivery_invalid_format');
  if (request.command === 'docs +create' && !request.options.title && !request.options.content) throw new Error('document_delivery_content_required');
  if (request.options['parent-token'] && request.options['parent-position']) throw new Error('document_delivery_ambiguous_parent');
  if (request.options.file !== undefined) throw new Error('document_delivery_host_path_forbidden');
  if (request.file) {
    if (!flags[request.command].includes('file') || !request.file || typeof request.file !== 'object'
      || Object.keys(request.file).some(k => !['name', 'base64'].includes(k)) || typeof request.file.name !== 'string'
      || ['.', '..'].includes(request.file.name) || !/^[A-Za-z0-9_.-]{1,200}$/.test(request.file.name)
      || typeof request.file.base64 !== 'string' || request.file.base64.length > Math.ceil(LARK_DOCUMENT_FILE_LIMIT / 3) * 4
      || request.file.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(request.file.base64)) throw new Error('document_delivery_invalid_file');
    const bytes = Buffer.from(request.file.base64, 'base64');
    if (bytes.length > LARK_DOCUMENT_FILE_LIMIT || bytes.toString('base64') !== request.file.base64) throw new Error('document_delivery_invalid_file');
  }
  if (Buffer.byteLength(JSON.stringify({ mode: 'bot', documentRequest: request })) > LARK_DOCUMENT_REQUEST_LIMIT) throw new Error('document_delivery_input_limit');
}
export async function normalizeLarkDocumentRequest(invocation: LarkToolInvocation, input: {
  readText: (path: string) => Promise<string>;
  readStdin: () => Promise<string>;
  readFile?: (path: string) => Promise<{ name: string; base64: string }>;
}): Promise<Omit<LarkDocumentRequest, 'requestId'>> {
  const command = invocation.command.join(' ');
  if (!flags[command] || invocation.positional.length || invocation.literalIndex >= 0) throw new Error('document_delivery_unsupported_command');
  const options: Record<string, string | boolean> = {};
  let stdin = false, file: LarkDocumentRequest['file'];
  for (const [name, value] of Object.entries(invocation.flags)) {
    if (['format', 'json'].includes(name) && (value === true || value === 'json')) continue;
    if (!flags[command].includes(name)) throw new Error('document_delivery_unsupported_flag');
    if (name === 'file') {
      if (typeof value !== 'string' || !input.readFile) throw new Error('document_delivery_local_resource_unsupported');
      file = await input.readFile(value); continue;
    }
    let normalized = value;
    if (typeof value === 'string' && ['content', 'reference-map', 'source'].includes(name)) {
      if (value === '-') {
        if (stdin) throw new Error('document_delivery_multiple_stdin'); stdin = true; normalized = await input.readStdin();
      } else if (value.startsWith('@')) normalized = await input.readText(value.slice(1));
    }
    options[name] = normalized;
  }
  // Stable ordering gives retries of equivalent flag order the same digest.
  const request = { command, options: Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))), ...(file ? { file } : {}) };
  validateLarkDocumentRequest({ ...request, requestId: 'validation' }); return request;
}
