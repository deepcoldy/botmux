import { createHash, createHmac, randomBytes } from 'node:crypto';
import { signDispatchLaunchIpcResponse, verifyDispatchLaunchIpcResponseSignature,
  type DispatchLaunchIpcTarget } from '../core/dispatch-launch-ipc-auth.js';

export const PROTECTED_TOOL_CONFIRMATION_ROUTE = '/api/protected-tool-confirmation';
export const PROTECTED_TOOL_CHALLENGE_HEADER = 'x-botmux-tool-confirmation-challenge';
export const PROTECTED_TOOL_RESPONSE_HEADER = 'x-botmux-tool-confirmation-response';
export const protectedToolChallenge = () => randomBytes(32).toString('base64url');
export const validProtectedToolChallenge = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

interface Binding {
  secret: string; challenge: string; requestBody: string; responseBody: string;
  status: number; target: DispatchLaunchIpcTarget;
}
function responseBinding(input: Binding) {
  // Reuse the established response authenticator with a domain-separated key.
  // Bind the complete request as well as its fresh challenge and exact reply.
  return {
    secret: createHmac('sha256', input.secret).update('botmux-protected-tool-confirmation/v1').digest('hex'),
    requestNonce: input.challenge, method: 'POST', pathWithQuery: PROTECTED_TOOL_CONFIRMATION_ROUTE,
    status: input.status, target: input.target,
    body: JSON.stringify([createHash('sha256').update(input.requestBody).digest('hex'), input.responseBody]),
  };
}
export function signProtectedToolResponse(input: Binding): string {
  if (!input.secret) throw new Error('protected_tool_confirmation_unavailable');
  return signDispatchLaunchIpcResponse(responseBinding(input));
}
export function verifyProtectedToolResponse(input: Binding & { signature?: string | null }): boolean {
  if (!input.secret) return false;
  return verifyDispatchLaunchIpcResponseSignature({ ...responseBinding(input), signature: input.signature ?? undefined });
}
