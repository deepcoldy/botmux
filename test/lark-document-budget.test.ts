import { describe, expect, it } from 'vitest';
import { LARK_DOCUMENT_NATIVE_TIMEOUT_MS, LARK_DOCUMENT_ROUTE_TIMEOUT_MS, LARK_DOCUMENT_CLIENT_TIMEOUT_MS } from '../src/core/lark-document-budget.js';
import { LARK_DOCUMENT_REQUEST_LIMIT, LARK_DOCUMENT_FILE_LIMIT, LARK_DOCUMENT_INPUT_LIMIT, validateLarkDocumentRequest } from '../src/core/lark-document-command.js';
import { MAX_PROTECTED_HTTP_BODY_BYTES } from '../src/core/protected-http-egress-host.js';
import { larkToolLoopbackService } from '../src/core/lark-tool-binding.js';
import { GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../src/platform/credential-grant-budget.js';
describe('document delivery timeout envelope', () => {
  it('allows native execution and owner reconciliation before the client and relay deadlines', () => {
    expect(LARK_DOCUMENT_ROUTE_TIMEOUT_MS).toBeGreaterThan(LARK_DOCUMENT_NATIVE_TIMEOUT_MS);
    expect(LARK_DOCUMENT_CLIENT_TIMEOUT_MS).toBeGreaterThan(LARK_DOCUMENT_ROUTE_TIMEOUT_MS);
    expect(larkToolLoopbackService('session', 12345).upstreamTimeoutMs).toBeGreaterThanOrEqual(LARK_DOCUMENT_CLIENT_TIMEOUT_MS);
    expect(LARK_DOCUMENT_CLIENT_TIMEOUT_MS).toBeGreaterThan(GRANT_ROUTE_CLIENT_TIMEOUT_MS);
  });  it('fits a maximum supported upload in the protected relay after base64/JSON encoding', () => {
    const request = { requestId: 'request', command: 'docs +media-insert', options: { doc: 'doc_id' }, file: { name: 'image.png', base64: Buffer.alloc(LARK_DOCUMENT_FILE_LIMIT).toString('base64') } };
    validateLarkDocumentRequest(request);
    expect(Buffer.byteLength(JSON.stringify({ mode: 'bot', documentRequest: request }))).toBeLessThan(MAX_PROTECTED_HTTP_BODY_BYTES);
    expect(LARK_DOCUMENT_REQUEST_LIMIT).toBeLessThan(MAX_PROTECTED_HTTP_BODY_BYTES);
    expect(LARK_DOCUMENT_FILE_LIMIT + LARK_DOCUMENT_INPUT_LIMIT).toBeLessThan(LARK_DOCUMENT_REQUEST_LIMIT);
  });
  it('rejects encoded JSON overflow even when individual content fields fit', () => {
    const request = { requestId: 'request', command: 'docs +create', options: { content: '\u0001'.repeat(LARK_DOCUMENT_INPUT_LIMIT), title: '\u0001'.repeat(LARK_DOCUMENT_INPUT_LIMIT) } };
    expect(() => validateLarkDocumentRequest(request)).toThrow('input_limit');
  });

});
