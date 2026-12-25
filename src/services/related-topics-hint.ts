import type { Session } from '../types.js';
import type { PromptInjection } from '../core/prompt-injection.js';
import { escapeXmlAttr } from '../utils/xml.js';
import { normalizeTopicTagPath } from './topic-search/index-store.js';
import type { TopicSummary } from './topic-search/query.js';

export const RELATED_TOPICS_MAX_ITEMS = 5;
export const RELATED_TOPICS_MAX_CHARS = 1200;
export const RELATED_TOPICS_TITLE_MAX = 60;

export interface RelatedTopicsHintTarget {
  session: Session;
  lastInjectedRelatedTopicsTagSeq?: number;
}

export interface RelatedTopicsLookupInput {
  tag: string;
  excludeAnchor: string;
  visibleSessionIds: ReadonlySet<string>;
  liveSessions?: readonly Session[];
  assistantMode?: boolean;
  assistantOwnerOpenId?: string;
}

export interface RelatedTopicsHintOptions {
  enabled: boolean;
  promptInjection?: PromptInjection;
  anchor: string;
  visibleSessionIds: ReadonlySet<string>;
  liveSessions?: readonly Session[];
  assistantMode?: boolean;
  assistantOwnerOpenId?: string;
  list(input: RelatedTopicsLookupInput): readonly TopicSummary[];
}

function compact(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ').trim();
}

function shortTitle(value: string): string {
  const points = Array.from(compact(value));
  return points.length <= RELATED_TOPICS_TITLE_MAX ? points.join('') : `${points.slice(0, RELATED_TOPICS_TITLE_MAX - 1).join('')}…`;
}

function isoTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '';
  try { return new Date(value).toISOString(); } catch { return ''; }
}

/** Metadata only: historical message bodies never enter this render boundary. */
export function buildRelatedTopicsHint(tag: string, topics: readonly TopicSummary[]): string {
  if (!topics.length) return '';
  const lines = [`<related_topics tag="${escapeXmlAttr(compact(tag))}">`];
  for (const topic of topics.slice(0, RELATED_TOPICS_MAX_ITEMS)) {
    const lastActiveAt = isoTime(topic.lastActiveAt);
    lines.push(`  <topic title="${escapeXmlAttr(shortTitle(topic.title))}" anchor="${escapeXmlAttr(compact(topic.anchor))}"`
      + ` status="${topic.status === 'closed' ? 'closed' : 'open'}"${lastActiveAt ? ` last_active_at="${lastActiveAt}"` : ''} />`);
  }
  lines.push('  <fetch>Only when historical context is needed, run botmux topic show &lt;anchor&gt; or botmux topic search --tag &lt;path&gt; &quot;&lt;keywords&gt;&quot;.</fetch>');
  lines.push('</related_topics>');
  return fitRelatedTopicsHintToBudget(lines.join('\n'), RELATED_TOPICS_MAX_CHARS);
}

/** Remove the lowest-priority entries first. The caller's core blocks are not
 * inspected or modified; if even the empty catalog does not fit, omit it all. */
export function fitRelatedTopicsHintToBudget(block: string, budget: number | ((candidate: string) => boolean)): string {
  if (!block) return '';
  const fits = typeof budget === 'number' ? (candidate: string) => candidate.length <= budget : budget;
  let lines = block.split('\n');
  while (lines.length && !fits(lines.join('\n'))) {
    const index = lines.map((line, index) => line.startsWith('  <topic ') ? index : -1)
      .filter(index => index >= 0).at(-1);
    if (index === undefined) return '';
    lines = lines.filter((_, lineIndex) => lineIndex !== index);
  }
  return lines.join('\n');
}

/** Consume one tag-sequence watermark per eligible session. The lookup result
 * is filtered again by the final visible-ID domain before any text is rendered. */
export function relatedTopicsHintForSession(target: RelatedTopicsHintTarget, options: RelatedTopicsHintOptions): string | undefined {
  if (!options.enabled || options.promptInjection === 'none' || target.session.vcMeetingReceiver) return undefined;
  if (options.assistantMode && !options.assistantOwnerOpenId) return undefined;
  const tag = normalizeTopicTagPath(target.session.sessionTag?.selection?.path);
  const seq = target.session.sessionTag?.seq ?? 0;
  if (!tag || seq <= 0 || (target.lastInjectedRelatedTopicsTagSeq ?? 0) >= seq) return undefined;
  if (!options.visibleSessionIds.size) return undefined;
  const topics = options.list({
    tag, excludeAnchor: options.anchor, visibleSessionIds: options.visibleSessionIds,
    liveSessions: options.liveSessions, assistantMode: options.assistantMode,
    assistantOwnerOpenId: options.assistantOwnerOpenId,
  }).filter(topic => topic.sessions.some(session => options.visibleSessionIds.has(session.sessionId)));
  target.lastInjectedRelatedTopicsTagSeq = seq;
  return buildRelatedTopicsHint(tag, topics) || undefined;
}
