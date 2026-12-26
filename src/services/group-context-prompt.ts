import { getGroupContextSettings, groupContextReadPolicy } from './group-context-settings-store.js';
import { progressUnverifiedFallback } from './group-context-progress-text.js';
import { isVerifiedEmptyMarker } from './group-context-progress.js';
import { bindGroupContextDelivery, readPreparedGroupContext, readGroupContextDeliveryBinding, planGroupContextDispatch, recordGroupContextDispatch, type PreparedGroupContext } from './group-context-delivery-store.js';
import { addCodexAppContext } from '../utils/codex-app-context.js';
import { rekeyPromptContextWithFallback } from './prompt-context-store.js';
import { logger } from '../utils/logger.js';

/** The content a dispatch of this turn carries: the frozen bundle, or the
 * dispatch snapshot once one real dispatch has crossed the delivery boundary.
 * Live coverage is applied only by `commitGroupContextDispatchIntoPayload`
 * at that boundary, never during prompt assembly or queueing. */
function dispatchView(prepared: PreparedGroupContext): PreparedGroupContext {
  if (!prepared.dispatch) return prepared;
  const { attachments: _frozenAttachments, ...rest } = prepared;
  const attachments = prepared.dispatch.attachments ?? prepared.attachments ?? [];
  return { ...rest, body: prepared.dispatch.body, includedSeqs: [...prepared.dispatch.includedSeqs], ...(attachments.length ? { attachments } : {}) };
}

export interface GroupContextDispatchPayload {
  content: string;
  /** Claude per-turn envelope paired with content when a sidecar is in use. */
  hookEnvelope?: string;
  /** Qoder native-vision path metadata; must follow the same source drop as
   *  the text hints and the Codex sidecar. */
  localImages?: string[];
  /** Full attachment records; `localImagesForSession` falls back to these, so
   *  dropped background images must be removed here too. */
  attachments?: Array<{ path: string; type?: string }>;
  codexAppInput?: {
    additionalContext?: Record<string, { kind: 'untrusted' | 'application'; value: string }>;
    localImages?: Array<{ path: string }>;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Replace one verbatim occurrence of `candidate`; an empty replacement also
 * takes the blank-line join that surrounded the block. */
function replaceOnce(text: string, candidate: string, replacement: string): string | undefined {
  if (!candidate) return undefined;
  const at = text.indexOf(candidate);
  if (at < 0 || text.indexOf(candidate, at + 1) >= 0) return undefined;
  if (replacement) return text.slice(0, at) + replacement + text.slice(at + candidate.length);
  const before = text.slice(0, at); const after = text.slice(at + candidate.length);
  // Removing a block takes the line breaks that joined it to its neighbours.
  if (!before.trim()) return after.replace(/^\n+/, '');
  if (!after.trim()) return before.replace(/\n+$/, '');
  const trailing = before.match(/\n*$/)![0].length; const leading = after.match(/^\n*/)![0].length;
  const keep = Math.min(2, Math.max(trailing, leading));
  return before.slice(0, before.length - trailing) + '\n'.repeat(keep) + after.slice(leading);
}

/** Drop every rendering of a background attachment that no longer belongs to
 * the dispatched sources: `<image|file|video … path="…"/>` hint items, bridge
 * `- name (path)` lines, a video hint left without a video item, and empty hint
 * blocks left behind. */
function stripAttachmentReferences(text: string, paths: readonly string[]): string {
  let out = text;
  for (const path of paths) {
    out = out.replace(new RegExp(`^[ \\t]*<(?:image|file|video) n="\\d+" path="${escapeRegExp(xmlEscape(path))}"[^\\n]*\\/>\\n?`, 'gm'), '');
    out = out.replace(new RegExp(`^- [^\\n]* \\(${escapeRegExp(path)}\\)\\n?`, 'gm'), '');
  }
  // A video hint whose items were all stripped (other attachment types may
  // remain in the block) must not survive on its own.
  out = out.replace(/<attachments\b[^>]*>[\s\S]*?<\/attachments>/g, block =>
    /<video\b/.test(block)
      ? block
      : block.replace(/^[ \t]*<video_hint>[\s\S]*?<\/video_hint>\n?/gm, ''));
  // An attachments hint block with no items left.
  out = out.replace(/<attachments hint="[^"]*">\s*<\/attachments>\n?/g, '');
  // A bridge attachments label with no items left.
  out = out.replace(/\n?\[(?:附件|Attachments)\]\n(?=\n|$)/g, '');
  return out;
}

const CONTEXT_HASH_TOKEN = 'context-[a-f0-9]{20}(?:\\.[\\w.]+)?';

/** Mode-switch discard: remove EVERY botmux background attachment rendering,
 *  identified by its `context-<sha20>` basename. This is deliberately
 *  hash/line based so absolute paths containing spaces or parentheses still
 *  match (exact-path regexes cannot represent those safely). */
function stripAllContextAttachmentLines(text: string): string {
  let out = text;
  // XML hint item lines (path attribute may contain spaces / parens).
  out = out.replace(new RegExp(`^[ \\t]*<(?:image|file|video)\\b[^>]*\\bpath="[^"]*${CONTEXT_HASH_TOKEN}[^"]*"[^>]*\\/>\\r?\\n?`, 'gm'), '');
  // Bridge/prose bullet lines: `- name (<path with context hash>)`.
  out = out.replace(new RegExp(`^[ \\t]*-[ \\t][^\\n]* \\([^\\n]*[/\\\\]${CONTEXT_HASH_TOKEN}\\)[ \\t]*\\r?\\n?`, 'gm'), '');
  // Collapse now-empty attachment blocks / labels.
  out = out.replace(/<attachments\b[^>]*>[\s\S]*?<\/attachments>/g, block =>
    /<(?:image|file|video)\b/.test(block) ? block
      : block.replace(/^[ \t]*<video_hint>[\s\S]*?<\/video_hint>\n?/gm, ''));
  out = out.replace(/<attachments hint="[^"]*">\s*<\/attachments>\n?/g, '');
  out = out.replace(/\n?\[(?:附件|Attachments)\]\s*\n(?=\n|$)/g, '');
  return out;
}

const HISTORY_KEYS = ['botmux_group_history', 'botmux_groupHistory'];

/** Reassemble a chunked Codex App context value, rewrite it, and re-chunk it. */
function rewriteCodexContext(
  context: Record<string, { kind: 'untrusted' | 'application'; value: string }>, key: string,
  rewrite: (value: string) => string | undefined,
): boolean {
  const keys = Object.keys(context).filter(name => name.replace(/_\d{4}$/, '') === key).sort();
  if (!keys.length) return false;
  const joined = keys.map(name => context[name].value).join('');
  const kind = context[keys[0]].kind;
  const next = rewrite(joined);
  if (next === undefined) return false;
  for (const name of keys) delete context[name];
  if (next) addCodexAppContext(context, key, next, kind);
  return true;
}

const CONTEXT_ATTACHMENT_PATH_IN_TEXT = /(?:[A-Za-z]:[\\/]|\/)[^\s()<>"']*?context-[a-f0-9]{20}(?:\.[\w.]+)?/g;

/** Recover background attachment paths that were rendered into plain prose
 *  (e.g. the adopt-bridge `- name (path)` lines) rather than carried in
 *  structured metadata. Those lines must be stripped even when metadata is gone. */
function extractContextAttachmentPaths(text: string | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(CONTEXT_ATTACHMENT_PATH_IN_TEXT)].map(match => match[0]);
}

function discardQueuedHistory(payload: GroupContextDispatchPayload, sessionId: string, turnId: string, dataDir?: string,
  fallback?: string, verifiedEmpty = false): void {
  const previousPtyText = payload.content;
  const strip = (text: string) => text.replace(/<shared_group_context trust="untrusted"[^>]*>[\s\S]*?<\/shared_group_context>/g, '')
    .replace(/<shared_group_context>[^<]*<\/shared_group_context>/g, block => verifiedEmpty ? '' : fallback ?? block);
  const paths = new Set([
    ...(payload.localImages ?? []), ...(payload.attachments ?? []).map(item => item.path),
    ...(payload.codexAppInput?.localImages ?? []).map(item => item.path),
    // The rendered PTY/bridge text can embed background attachment paths only as
    // prose; recover them so the same line-stripping removes those references.
    ...extractContextAttachmentPaths(payload.content),
    ...extractContextAttachmentPaths(JSON.stringify(payload.codexAppInput?.additionalContext ?? {})),
  ].filter(path => /[/\\]context-[a-f0-9]{20}(?:\.[\w.]+)?$/.test(path)));
  const clean = (text: string) => stripAllContextAttachmentLines(
    paths.size ? stripAttachmentReferences(strip(text), [...paths]) : strip(text),
  );
  const context = payload.codexAppInput?.additionalContext;
  if (context) {
    for (const key of HISTORY_KEYS) rewriteCodexContext(context, key, value => strip(value) === value ? undefined : strip(value));
    if (paths.size) rewriteCodexContext(context, 'botmux_attachments', clean);
  }
  if (paths.size) {
    if (payload.attachments) payload.attachments = payload.attachments.filter(item => !paths.has(item.path));
    if (payload.localImages) payload.localImages = payload.localImages.filter(path => !paths.has(path));
    if (payload.codexAppInput?.localImages) payload.codexAppInput.localImages = payload.codexAppInput.localImages.filter(item => !paths.has(item.path));
  }
  // The user's own <user_message> body is preserved verbatim; background
  // attachment blocks can render AFTER the closing tag (ordinary inline prompt
  // builder), so clean the tail as well as the prefix.
  const userStart = previousPtyText.indexOf('<user_message>');
  if (userStart < 0) {
    payload.content = clean(previousPtyText);
  } else {
    const closeTag = '</user_message>';
    const userEnd = previousPtyText.indexOf(closeTag, userStart);
    if (userEnd < 0) {
      payload.content = clean(previousPtyText.slice(0, userStart)) + previousPtyText.slice(userStart);
    } else {
      const userBlockEnd = userEnd + closeTag.length;
      payload.content = clean(previousPtyText.slice(0, userStart))
        + previousPtyText.slice(userStart, userBlockEnd)
        + clean(previousPtyText.slice(userBlockEnd));
    }
  }
  if (payload.content !== previousPtyText && payload.hookEnvelope) {
    const updated = rekeyPromptContextWithFallback({ sessionId, turnId, previousPtyText, dataDir,
      nextPtyText: payload.content, hookEnvelope: payload.hookEnvelope });
    payload.content = updated.content;
    payload.hookEnvelope = updated.hookEnvelope;
  }
}

/** Commit this turn's group background at the real delivery boundary and
 * rewrite the already assembled payload in place: the frozen body embedded at
 * assembly (or the snapshot embedded by an earlier attempt) is replaced by the
 * committed dispatch body wherever it occurs verbatim, background attachments
 * of dropped sources are removed from every transport the payload carries, and
 * an emptied background block is omitted rather than sent as a wrapper.
 * The snapshot is recorded only when the background was actually located in
 * the payload: a turn whose payload carries no background (sharing switched
 * off after preparation, a native command, a hook-only transport) records
 * nothing and therefore covers nothing. Every retry of a recorded dispatch
 * carries exactly the recorded content. */
export function commitGroupContextDispatchIntoPayload(payload: GroupContextDispatchPayload, input: {
  appId?: string; chatId?: string; turnId?: string; sessionId: string; epoch: string; workerGeneration?: number;
}, dataDir?: string): { dispatched: PreparedGroupContext; replaced: number } | undefined {
  const { appId, chatId, turnId } = input;
  if (!appId || !chatId?.startsWith('oc_') || !turnId) return undefined;
  try {
    const policy = groupContextReadPolicy(appId, chatId, dataDir);
    if (policy === 'normal') {
      discardQueuedHistory(payload, input.sessionId, turnId, dataDir, '');
      return undefined;
    }
    const prepared = readPreparedGroupContext(appId, chatId, turnId, dataDir, input.epoch);
    const verifiedEmpty = isVerifiedEmptyMarker(prepared?.progress);
    discardQueuedHistory(payload, input.sessionId, turnId, dataDir,
      prepared?.progress ? undefined : progressUnverifiedFallback(appId, policy === 'on-demand'), verifiedEmpty);
    if (!prepared?.progress || verifiedEmpty) return undefined;
    const bound = readGroupContextDeliveryBinding(appId, chatId, turnId, dataDir, input.epoch);
    const binding = bound && bound.sessionId === input.sessionId ? bound : { appId, chatId, turnId, sessionId: input.sessionId, epoch: input.epoch,
      ...(input.workerGeneration !== undefined ? { workerGeneration: input.workerGeneration } : {}) };
    const context = payload.codexAppInput?.additionalContext;
    // Locate the background in the payload before anything is recorded.
    const candidates = [prepared.body, ...(prepared.dispatch ? [prepared.dispatch.body] : [])].filter(body => body.length > 0);
    const locate = (text: string) => candidates.find(candidate => replaceOnce(text, candidate, '') !== undefined);
    const inContent = locate(payload.content);
    let inContext: string | undefined;
    if (context) for (const key of HISTORY_KEYS) {
      rewriteCodexContext(context, key, value => { inContext ??= locate(value); return undefined; });
    }
    if (!inContent && !inContext) return undefined;
    // Plan the dispatch; bind this consumer first so the plan can read coverage.
    if (!bound) bindGroupContextDelivery(binding, dataDir);
    const planned = planGroupContextDispatch(binding, dataDir);
    if (!planned) return undefined;
    const apply = (dispatch: PreparedGroupContext['dispatch'] & object): number => {
      let replaced = 0;
      const dropped = (prepared.attachments ?? []).map(attachment => attachment.path)
        .filter(path => !(dispatch.attachments ?? []).some(attachment => attachment.path === path));
      for (const candidate of candidates) {
        if (candidate === dispatch.body) continue;
        const next = replaceOnce(payload.content, candidate, dispatch.body);
        if (next !== undefined) { payload.content = next; replaced += 1; break; }
      }
      if (dropped.length) payload.content = stripAttachmentReferences(payload.content, dropped);
      if (context) {
        for (const key of HISTORY_KEYS) {
          if (rewriteCodexContext(context, key, value => {
            for (const candidate of candidates) { if (candidate === dispatch.body) continue; const next = replaceOnce(value, candidate, dispatch.body); if (next !== undefined) return next; }
            return undefined;
          })) replaced += 1;
        }
        if (dropped.length) rewriteCodexContext(context, 'botmux_attachments', value => stripAttachmentReferences(value, dropped));
      }
      if (dropped.length && payload.codexAppInput?.localImages) {
        payload.codexAppInput.localImages = payload.codexAppInput.localImages.filter(image => !dropped.includes(image.path));
      }
      // Qoder vision carries top-level path metadata and the attachment records
      // that localImagesForSession falls back to. Drop the same background
      // paths from both so a replaced/deduped group history cannot reintroduce
      // old images through either channel.
      if (dropped.length && payload.localImages?.length) {
        payload.localImages = payload.localImages.filter(path => !dropped.includes(path));
      }
      if (dropped.length && payload.attachments?.length) {
        payload.attachments = payload.attachments.filter(attachment => !dropped.includes(attachment.path));
      }
      return replaced;
    };
    const assembledContent = payload.content;
    let replaced = apply(planned.dispatch);
    let dispatch = planned.dispatch;
    if (!planned.recorded) {
      const recorded = recordGroupContextDispatch(binding, planned.dispatch, dataDir);
      if (!recorded) return undefined;
      if (recorded.body !== planned.dispatch.body) {
        // A concurrent dispatch recorded first: carry its snapshot instead.
        replaced += apply(recorded);
        dispatch = recorded;
      }
    }
    // The Claude hook sidecar is keyed by the PTY text the builder saw; the
    // final text is what the hook will fingerprint, so re-key it together.
    if (payload.content !== assembledContent) {
      const rekeyed = rekeyPromptContextWithFallback({
        sessionId: input.sessionId,
        turnId,
        previousPtyText: assembledContent,
        nextPtyText: payload.content,
        hookEnvelope: payload.hookEnvelope,
      });
      payload.content = rekeyed.content;
      if (rekeyed.hookEnvelope) payload.hookEnvelope = rekeyed.hookEnvelope;
      else delete payload.hookEnvelope;
    }
    const dispatched = dispatchView({ ...prepared, dispatch });
    if (replaced) logger.info(`[group-context] dispatch carries ${dispatch.includedSeqs.length}/${prepared.includedSeqs.length} frozen source(s) turn=${turnId.slice(0, 12)}`);
    return { dispatched, replaced };
  } catch (error) {
    logger.warn(`[group-context] dispatch commit unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function groupContextEpoch(sessionId: string, nativeSessionId: string | undefined, cliId: string | undefined, turnId: string): string {
  // If native continuity cannot be proved, the next turn receives a fresh
  // background. A BotMux session ID alone does not prove model continuity.
  return JSON.stringify([sessionId, cliId ?? 'unknown', nativeSessionId || `fresh:${turnId}`]);
}

export function groupContextForPrompt(input: {
  appId?: string;
  chatId?: string;
  turnId?: string;
  sessionId: string;
  epoch: string;
  workerGeneration?: number;
  promptInjection?: 'default' | 'none';
}, dataDir?: string): PreparedGroupContext | undefined {
  const { appId, chatId, turnId } = input;
  if (input.promptInjection === 'none' || !appId || !chatId?.startsWith('oc_') || !turnId) return undefined;
  const settings = getGroupContextSettings(appId, chatId, dataDir);
  if (!settings.enabled) return undefined;
  try {
    const prepared = readPreparedGroupContext(appId, chatId, turnId, dataDir, input.epoch);
    if (prepared?.progress) {
      try {
        bindGroupContextDelivery({ appId, chatId, turnId, sessionId: input.sessionId, epoch: input.epoch,
          ...(input.workerGeneration !== undefined ? { workerGeneration: input.workerGeneration } : {}) }, dataDir);
      } catch (error) {
        // A retry in a replacement native session may not reuse the first
        // binding's receipt. Still deliver the frozen background conservatively.
        logger.warn(`[group-context] delivery binding unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      return isVerifiedEmptyMarker(prepared.progress) ? undefined : dispatchView(prepared);
    }
  } catch { /* Keep the current task usable but make missing context explicit. */ }
  return {
    appId, chatId, turnId, createdAt: Date.now(), includedSeqs: [], throughSeq: 0, incomplete: true,
    body: progressUnverifiedFallback(appId, settings.allowHistoryLookup),
  };
}
