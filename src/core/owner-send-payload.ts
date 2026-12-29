import { appendOwnerSendSignature } from './owner-send-signature.js';
import type { OwnerSendSignatureParts } from './owner-send-signature.js';
import {
  buildOwnerMarkdownPostPayload,
  neutralizeOwnerPostAtTags,
  type OwnerSignedPayload,
} from './owner-send-markdown-post.js';

export {
  ownerSignatureQuoteNode,
  ownerSignatureQuoteText,
  stringifyOwnerPostContent,
} from './owner-send-markdown-post.js';
export type { OwnerPostNode, OwnerSignedPayload } from './owner-send-markdown-post.js';

/** Default owner delivery renders Markdown through the shared post encoder. */
export function buildOwnerSignedPayload(parts: OwnerSendSignatureParts): OwnerSignedPayload {
  return buildOwnerMarkdownPostPayload(parts);
}

/** Plain-text fallback for a signed body when the rich post exceeds Feishu's cap. */
export function buildOwnerTextPayloadWithSignature(body: string, signature: string): OwnerSignedPayload {
  return {
    msg_type: 'text',
    content: JSON.stringify({ text: appendOwnerSendSignature(neutralizeOwnerPostAtTags(body), signature) }),
  };
}
