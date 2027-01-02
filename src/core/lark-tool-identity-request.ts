import { larkDocumentId } from './lark-document-command.js';

const ALLOWED_KEYS: readonly string[] = ['mode', 'as', 'policyOnly', 'machineCredential', 'documentRequest', 'documentId',
  'botRequest', 'ownerReadOnly', 'ownerReadRequest', 'ownerDocumentEditOnly',
  'ownerDocumentEditDocumentId', 'ownerDocumentEditRequest'];

/**
 * Wire-format validation for the managed lark-cli identity route. The route
 * rejects every malformed or mutually exclusive envelope with the same
 * `invalid_lark_tool_request` 400. Kept as a pure function so the runner's
 * regression fixture can enforce the daemon's exact rules without booting the
 * full IPC server.
 */
export function isValidLarkToolIdentityRequestBody(body: unknown, rawBody: Buffer | Uint8Array): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  return !(
    Object.keys(b).some(key => !ALLOWED_KEYS.includes(key))
    || !['bot', 'user'].includes(String(b.mode))
    || b.policyOnly !== undefined && typeof b.policyOnly !== 'boolean'
    || b.machineCredential !== undefined && (b.machineCredential !== true || b.mode !== 'user' || b.policyOnly === true)
    || (b.as !== undefined && (b.mode !== 'user' || typeof b.as !== 'string'))
    || b.documentId !== undefined && (typeof b.documentId !== 'string' || !larkDocumentId(b.documentId))
    || b.documentRequest !== undefined && (b.policyOnly === true || b.machineCredential === true || b.as !== undefined
      || b.ownerReadOnly !== undefined || b.ownerReadRequest !== undefined
      || b.ownerDocumentEditOnly !== undefined || b.ownerDocumentEditDocumentId !== undefined || b.ownerDocumentEditRequest !== undefined)
    || b.botRequest !== undefined && (b.mode !== 'bot' || b.policyOnly !== undefined || b.documentRequest !== undefined || b.documentId !== undefined || b.machineCredential !== undefined || b.as !== undefined
      || b.ownerReadOnly !== undefined || b.ownerReadRequest !== undefined
      || b.ownerDocumentEditOnly !== undefined || b.ownerDocumentEditDocumentId !== undefined || b.ownerDocumentEditRequest !== undefined)
    || b.ownerReadOnly !== undefined && (typeof b.ownerReadOnly !== 'boolean' || b.mode !== 'user'
      || b.policyOnly === true || b.machineCredential === true || b.documentRequest !== undefined
      || b.documentId !== undefined || b.botRequest !== undefined || b.as !== undefined
      || b.ownerReadRequest !== undefined || b.ownerDocumentEditOnly !== undefined
      || b.ownerDocumentEditDocumentId !== undefined || b.ownerDocumentEditRequest !== undefined)
    || b.ownerReadRequest !== undefined && (b.mode !== 'user' || b.policyOnly === true
      || b.machineCredential === true || b.documentRequest !== undefined || b.documentId !== undefined
      || b.botRequest !== undefined || b.as !== undefined || b.ownerReadOnly !== undefined
      || b.ownerDocumentEditOnly !== undefined || b.ownerDocumentEditDocumentId !== undefined || b.ownerDocumentEditRequest !== undefined)
    || b.ownerReadRequest !== undefined && rawBody.length > 1024 * 1024
    || b.ownerDocumentEditOnly !== undefined && (typeof b.ownerDocumentEditOnly !== 'boolean' || b.mode !== 'user'
      || b.policyOnly === true || b.machineCredential === true || b.documentRequest !== undefined
      || b.documentId !== undefined || b.botRequest !== undefined || b.as !== undefined
      || b.ownerReadOnly !== undefined || b.ownerReadRequest !== undefined || b.ownerDocumentEditRequest !== undefined)
    || b.ownerDocumentEditDocumentId !== undefined && (typeof b.ownerDocumentEditDocumentId !== 'string'
      || !/^[A-Za-z0-9_-]{1,200}$/.test(b.ownerDocumentEditDocumentId) || b.ownerDocumentEditOnly !== true)
    || b.ownerDocumentEditOnly === true && b.ownerDocumentEditDocumentId === undefined
    || b.ownerDocumentEditRequest !== undefined && (b.mode !== 'user' || b.policyOnly === true
      || b.machineCredential === true || b.documentRequest !== undefined || b.documentId !== undefined
      || b.botRequest !== undefined || b.as !== undefined || b.ownerReadOnly !== undefined
      || b.ownerReadRequest !== undefined || b.ownerDocumentEditOnly !== undefined || b.ownerDocumentEditDocumentId !== undefined)
    || b.ownerDocumentEditRequest !== undefined && rawBody.length > 1024 * 1024
    || b.documentRequest === undefined && b.botRequest === undefined && b.ownerReadRequest === undefined && b.ownerDocumentEditRequest === undefined && rawBody.length > 4096
  );
}
