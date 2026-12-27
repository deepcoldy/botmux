import { neutralizeLarkAtTags } from '../../services/send-policy.js';
import { repairReplyMarkdown } from '../../services/reply-markdown.js';
import { repairCardStrongPunctuation } from './card-strong-punctuation.js';
import { protectCardMarkdownUrls } from './card-markdown-urls.js';

/** Lark documents a 30 KB ceiling for rich post message create/reply requests.
 * Keep the fallback boundary aligned with the existing reply-card limit. */
export const FINAL_REPLY_POST_MAX_REQUEST_BYTES = 30_000;

const TRUSTED_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/;
const FENCE_RE = /^\s*(?:`{3,}|~{3,})/;
const TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/;

function isTableHeader(line: string, nextLine: string | undefined): boolean {
  return Boolean(nextLine && TABLE_DELIMITER_RE.test(nextLine) && line.includes('|') && line.trim());
}

function isTableRow(line: string): boolean {
  return line.includes('|') && line.trim().length > 0;
}

/** Lark's `md` element requires blank lines around block-level tables. */
function ensureTableBlockSpacing(markdown: string): string {
  const lines = markdown.split('\n');
  const output: string[] = [];
  let inFence = false;
  let inTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      inTable = false;
      output.push(line);
      continue;
    }
    if (inFence) {
      output.push(line);
      continue;
    }
    if (!line.trim()) {
      inTable = false;
      output.push(line);
      continue;
    }
    if (inTable && !isTableRow(line)) {
      output.push('');
      inTable = false;
    }
    if (!inTable && isTableHeader(line, lines[i + 1])) {
      const previous = output[output.length - 1];
      if (previous !== undefined && previous.trim()) output.push('');
      inTable = true;
    }
    output.push(line);
  }
  return output.join('\n');
}

export interface FinalReplyPostInput {
  markdown: string;
  /** Mentions are emitted only in group chats, and only for host-verified ids. */
  chatType?: 'group' | 'p2p';
  trustedMentionOpenIds?: readonly (string | undefined)[];
  restoredNotice?: string;
}

export interface FinalReplyPostResult {
  content: string;
  mentionsIncluded: string[];
}

type PostNode =
  | { tag: 'md'; text: string }
  | { tag: 'at'; user_id: string }
  | { tag: 'text'; text: string; un_escape?: boolean };

/**
 * Build the Lark `post` payload for an ordinary final reply. The body is a
 * single `md` node so Markdown links, emphasis, inline code and tables render
 * as rich text instead of being flattened to plain text.
 *
 * Security invariants:
 * - Model-authored `<at>` tags are neutralized; only host-supplied open_ids
 *   can become structured mention nodes.
 * - Mentions are omitted in p2p chats.
 * - The same strong-punctuation and URL repairs used by reply cards run before
 *   the markdown is placed in the post node.
 */
export function buildFinalReplyPostPayload(input: FinalReplyPostInput): FinalReplyPostResult | undefined {
  const body = input.markdown?.trim();
  if (!body) return undefined;

  let markdown = body;
  if (input.restoredNotice?.trim()) {
    markdown = `${input.restoredNotice.trim()}\n\n${markdown}`;
  }
  markdown = ensureTableBlockSpacing(
    protectCardMarkdownUrls(
      repairCardStrongPunctuation(repairReplyMarkdown(neutralizeLarkAtTags(markdown))),
    ),
  );

  const rows: PostNode[][] = [];
  const mentionsIncluded: string[] = [];
  if (input.chatType !== 'p2p' && input.trustedMentionOpenIds?.length) {
    const seen = new Set<string>();
    for (const raw of input.trustedMentionOpenIds) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (!TRUSTED_OPEN_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      mentionsIncluded.push(id);
    }
    if (mentionsIncluded.length > 0) {
      const mentionRow: PostNode[] = [];
      mentionsIncluded.forEach((id, index) => {
        if (index > 0) mentionRow.push({ tag: 'text', text: ' ', un_escape: true });
        mentionRow.push({ tag: 'at', user_id: id });
      });
      rows.push(mentionRow);
    }
  }
  rows.push([{ tag: 'md', text: markdown }]);

  return {
    content: JSON.stringify({ zh_cn: { content: rows } }),
    mentionsIncluded,
  };
}

/** Measure the largest initial post create/reply request envelope. */
export function finalReplyPostRequestBytes(
  content: string,
  chatId: string,
  uuid = `bp_${'0'.repeat(32)}`,
): number {
  const common = { msg_type: 'post', content, uuid };
  return Math.max(
    Buffer.byteLength(JSON.stringify({ ...common, receive_id: chatId }), 'utf8'),
    Buffer.byteLength(JSON.stringify({ ...common, reply_in_thread: true }), 'utf8'),
  );
}
