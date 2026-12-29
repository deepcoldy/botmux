import { appendOwnerSendSignature } from './owner-send-signature.js';
import type { OwnerSendSignatureParts } from './owner-send-signature.js';

/** One Feishu post content node. `at` nodes carry an id resolved by the caller. */
export interface OwnerPostNode {
  tag: 'text' | 'at' | 'md';
  text?: string;
  user_id?: string;
  un_escape?: boolean;
}

export interface OwnerSignedPayload {
  msg_type: 'text' | 'post';
  content: string;
}

/**
 * A configured signature is rendered as its own Markdown quote paragraph.
 * Every line gets a `> ` prefix; an empty line stays an empty quote line so
 * multiline signatures keep their structure.
 */
export function ownerSignatureQuoteText(signature: string): string {
  return signature.split('\n').map(line => `> ${line}`).join('\n');
}

export function ownerSignatureQuoteNode(signature: string): OwnerPostNode {
  return { tag: 'md', text: ownerSignatureQuoteText(signature) };
}

/** Serialize the `zh_cn` post envelope shared by owner send transports. */
export function stringifyOwnerPostContent(rows: readonly (readonly OwnerPostNode[])[]): string {
  return JSON.stringify({ zh_cn: { content: rows } });
}

/**
 * Mention-free body + signature payload.
 *
 * With a signature the body and the quoted signature are separate post rows so
 * body prose is never reinterpreted as Markdown; without one the plain text
 * transport is used. Transports that resolve mention nodes build their own body
 * rows and append {@link ownerSignatureQuoteNode} via {@link stringifyOwnerPostContent}.
 */
export function buildOwnerSignedPayload(parts: OwnerSendSignatureParts): OwnerSignedPayload {
  if (!parts.signature) {
    return { msg_type: 'text', content: JSON.stringify({ text: parts.body }) };
  }
  const rows: OwnerPostNode[][] = [];
  if (parts.body) {
    rows.push([{ tag: 'text', text: parts.body, un_escape: true }]);
  }
  rows.push([ownerSignatureQuoteNode(parts.signature)]);
  return { msg_type: 'post', content: stringifyOwnerPostContent(rows) };
}

/** Plain-text fallback for a signed body when the rich post exceeds Feishu's cap. */
export function buildOwnerTextPayloadWithSignature(body: string, signature: string): OwnerSignedPayload {
  return {
    msg_type: 'text',
    content: JSON.stringify({ text: appendOwnerSendSignature(body, signature) }),
  };
}
