import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  LARK_CODE_MESSAGE_UPDATE_EXPIRED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  extractLarkBusinessCode,
} from '../../im/lark/lark-errors.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLock } from '../../utils/file-lock.js';
import { derivePreviewCardPostUuid, parsePreviewActions, type PreviewAction } from './card.js';

export function isPreviewCardUpdateExpiredError(error: unknown): boolean {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
  return name === 'MessageUpdateExpiredError'
    || extractLarkBusinessCode(error) === LARK_CODE_MESSAGE_UPDATE_EXPIRED;
}

export function isPreviewCardWithdrawnError(error: unknown): boolean {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
  return name === 'MessageWithdrawnError'
    || extractLarkBusinessCode(error) === LARK_CODE_MESSAGE_WITHDRAWN;
}

export function isTerminalPreviewCardPatchError(error: unknown): boolean {
  return isPreviewCardWithdrawnError(error) || isPreviewCardUpdateExpiredError(error);
}

export function previewCardPath(dir: string, app: string, session: string, key: string) {
  const digest = createHash('sha256').update(JSON.stringify([app, session, key])).digest('hex');
  return join(dir, 'preview-cards', digest + '.json');
}

export function readPreviewCard(path: string) {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const entry = JSON.parse(raw);
  if (typeof entry?.messageId !== 'string' || !entry.messageId) throw new Error('Invalid preview card message ID');
  return { messageId: entry.messageId as string, actions: parsePreviewActions(entry.actions) };
}

export interface UpsertPreviewCardOptions {
  /**
   * Classifies a PATCH failure that can never succeed on the stored message
   * (the card was withdrawn/deleted, or it is past Lark's edit window). The
   * upsert then posts a fresh card and rewrites the store; transient errors
   * must return false so they propagate without spawning a duplicate message.
   */
  isTerminalPatchError?: (error: unknown) => boolean;
}

export async function upsertPreviewCard(path: string, actions: PreviewAction[],
  create: (replacedMessageId?: string) => Promise<string>,
  patch: (messageId: string) => Promise<void>, opts: UpsertPreviewCardOptions = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLock(path, async () => {
    const isTerminal = opts.isTerminalPatchError ?? isTerminalPreviewCardPatchError;
    const entry = readPreviewCard(path);
    let messageId = entry?.messageId;
    let replacedMessageId: string | undefined;
    if (entry && messageId) {
      try {
        await patch(messageId);
      } catch (error) {
        // A card that can never be PATCHed again must not pin the key forever:
        // drop the dead id and re-create below. Anything else (rate limit,
        // network) propagates so a retry hits the same stored message instead
        // of posting a duplicate.
        if (!isTerminal(error)) throw error;
        replacedMessageId = messageId;
        messageId = undefined;
      }
    }
    if (!messageId) {
      const createdMessageId = await create(replacedMessageId);
      if (!createdMessageId) throw new Error('Lark returned no message ID');
      try {
        // A create may be a UUID replay of an earlier attempt whose response
        // was lost. The returned id proves neither that this is a new message
        // nor that it carries the current content, so reconcile every create
        // before reporting success (including the store-less initial retry).
        await patch(createdMessageId);
      } catch (error) {
        if (isTerminal(error)) {
          // The new card itself became uneditable before reconcile. Remember
          // its id so the next call derives a fresh replacement UUID instead
          // of replaying this dead card forever.
          atomicWriteFileSync(path, JSON.stringify({ messageId: createdMessageId, actions }), { mode: 0o600, durable: true });
        }
        throw error;
      }
      messageId = createdMessageId;
    }
    atomicWriteFileSync(path, JSON.stringify({ messageId, actions }), { mode: 0o600, durable: true });
    return messageId;
  }, { maxWaitMs: 45_000 });
}

export interface PreviewCardUpsertWiring {
  /** Posts a brand-new card carrying the supplied Feishu uuid; returns its message id. */
  post: (uuid: string) => Promise<string>;
  /** PATCHes an already-posted card in place. */
  patch: (messageId: string) => Promise<void>;
  isTerminalPatchError?: (error: unknown) => boolean;
}

export interface PreviewCardUpsertCallbacks {
  create: (replacedMessageId?: string) => Promise<string>;
  patch: (messageId: string) => Promise<void>;
  options: UpsertPreviewCardOptions;
}

/**
 * Builds the create/patch callbacks for {@link upsertPreviewCard} and, crucially,
 * owns the Feishu uuid decision. The CLI layer only supplies transport
 * primitives (`post`/`patch`); it never computes a uuid itself, so the
 * first-post vs replacement-uuid distinction cannot be silently bypassed at a
 * call site. Keeping this here (rather than inline in the send pipeline) is
 * what makes the withdrawn-card recreate path unit-testable end to end.
 */
export function createPreviewCardUpsert(cardPath: string, wiring: PreviewCardUpsertWiring): PreviewCardUpsertCallbacks {
  return {
    create: (replacedMessageId?: string) =>
      wiring.post(derivePreviewCardPostUuid(cardPath, replacedMessageId)),
    patch: wiring.patch,
    options: {
      isTerminalPatchError: wiring.isTerminalPatchError
        ? error => wiring.isTerminalPatchError!(error) || isPreviewCardUpdateExpiredError(error)
        : isTerminalPreviewCardPatchError,
    },
  };
}

export function resolvePreviewAction(path: string, messageId: string, value: Record<string, unknown>) {
  const fields = ['action', 'session_id', 'card_key', 'key', 'kind', 'target', '__bm_cb'];
  if (Object.keys(value).some(field => !fields.includes(field))) return;
  const entry = readPreviewCard(path);
  if (entry?.messageId === messageId) {
    return entry.actions.find(a => a.id === value.key && a.action === value.kind && a.target === value.target);
  }
}
