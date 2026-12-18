import { hasManualSessionTitle, isBootstrapDisplayTitle, stripLeadingKnownTitleMentions } from './session-title-content.js';
import { scrubSecrets } from '../services/insight/scrub.js';
import { DEFAULT_SESSION_TITLE_MODE, type SessionTitleMode } from './session-title-mode.js';

function withoutLeadingMentions(raw: string, mentions?: readonly { name: string }[]): string {
  return stripLeadingKnownTitleMentions(raw, mentions).replace(/^(?:@[^\s@]+(?:\s+|$))+/, '').trim();
}

// Display only. Keep the link label (often an IP or MR number), never its
// Markdown destination. Bound the input before matching user-provided text.
export function cleanDisplayTitle(raw: string, mentions?: readonly { name: string }[]): string {
  const source = withoutLeadingMentions(raw.slice(0, 512), mentions)
    .replace(/^(?:你好|您好|大家好|早上好|hi|hello|hey)[!！,，。\s]+/i, '');
  // Detect multi-line join prompts before taking just the first line.
  if (isBootstrapDisplayTitle(source)) return '';
  const text = source
    .split(/\r?\n/, 1)[0]
    .replace(/!?\[([^\]\n]{0,160})\]\(https?:\/\/[^)]*\)?/gi, '$1')
    .replace(/https?:\/\/[^\s]+/gi, url => {
      try { return new URL(url).hostname; } catch { return ''; }
    })
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return scrubSecrets(text);
}

// A request is an extract, not an inferred topic. Be conservative about
// displacing an existing summary with acknowledgements, commands or snippets.
export function extractRequestTitle(text: string): string | undefined {
  const request = text.replace(/^(?:请你|请|麻烦你?|帮我|帮忙|能不能帮我)\s*/, '')
    .replace(/^(?:换个(?:任务|话题)|另外一件事)[，,、：:\s]+/, '').trim();
  if (/^(?:\/|<|>|[{[]|#{1,6}\s|\x60{3}|https?:|你[好是]|早上好|大家好|(?:hi|hello|hey)\b)/i.test(request)) return;
  const words = request.replace(/[\s\p{P}\p{S}]/gu, '');
  if (words.length < 4 || /^\d+$/.test(words)
    || /^(?:好的?|收到|可以了?|没问题|确认|明白了?|感谢|谢谢你?|接着做|再试一次|再看一下|按这个来|就这样|按你说的做)$/i.test(words)
    || /^(?:好的?|可以|ok)?继续(?:执行|处理|看下|下一步)?吧?$/i.test(words)
    || /^(?:现在|目前)?(?:怎么样了?|有进展吗|进[度展](?:如何|怎么样了?)|什么情况了?)$/.test(words)
    || /^(?:ok(?:ay)?|yes|no|thanks?|thankyou|continue|keepgoing|goahead|soundsgood|pleasecontinue)$/i.test(words)) return;
  const chars = Array.from(request);
  return chars.length > 48 ? chars.slice(0, 47).join('').trimEnd() + '…' : request;
}

export interface SessionDisplayFields {
  title?: string;
  titleSource?: string;
  nativeSessionTitleUserDefined?: boolean;
  status?: string;
  sessionId?: string;
  creationSource?: string;
  adopt?: boolean;
  headless?: object;
  chatDisplayName?: string;
  botName?: string;
  lastMessageAt?: number;
  lastTurn?: { outcome?: string; summary?: string; at?: number };
  previewCliTitle?: string | null;
  previewFixedTitle?: boolean;
  previewTaskTitle?: string | null;
  previewTaskSince?: number;
  previewRuntime?: { model?: string; reasoningEffort?: string; source: 'observed' | 'saved' } | null;
}

/** 'other' includes interactive group joins and Dashboard sessions. Forks can also accept new tasks. */
export function canFollowSessionTask(session: Pick<SessionDisplayFields,
  'titleSource' | 'nativeSessionTitleUserDefined' | 'creationSource' | 'headless' | 'adopt' | 'previewFixedTitle'>): boolean {
  return !hasManualSessionTitle(session) && session.titleSource !== 'system' && !session.adopt && !session.headless
    && !session.previewFixedTitle && !['schedule', 'workflow', 'http', 'external'].includes(session.creationSource ?? '');
}

/** The display name and its tooltip must both hide automatic join prompts. */
export function originalSessionDisplayTitle(session: SessionDisplayFields, stripMentions = false): string {
  const raw = String(session.title ?? '').trim();
  if (!raw || hasManualSessionTitle(session)) return raw;
  const mentions = session.botName ? [{ name: session.botName }] : undefined;
  const content = withoutLeadingMentions(raw, mentions);
  if (isBootstrapDisplayTitle(content)) return '';
  return stripMentions ? content : raw;
}

export function resolveSessionDisplayTitle(session: SessionDisplayFields, mode: SessionTitleMode = DEFAULT_SESSION_TITLE_MODE,
  chatName = session.chatDisplayName): string {
  const chat = String(chatName ?? '').trim();
  const fallback = chat || session.sessionId || '';
  if (mode === 'original' || !canFollowSessionTask(session)) return originalSessionDisplayTitle(session) || fallback;
  const mentions = session.botName ? [{ name: session.botName }] : undefined;
  const cliTitle = session.previewCliTitle?.trim();
  const summary = cliTitle && !isBootstrapDisplayTitle(withoutLeadingMentions(cliTitle, mentions)) ? cliTitle : '';
  if (mode === 'summary') return summary || originalSessionDisplayTitle(session, true) || fallback;
  const original = originalSessionDisplayTitle(session);
  const initial = cleanDisplayTitle(original, mentions);
  if (session.status !== 'closed') {
    const task = session.previewTaskTitle;
    // The opening request can also appear in the queue. Keep its more concise CLI title.
    if (task && !isBootstrapDisplayTitle(task) && task !== extractRequestTitle(initial)) return task;
    const turn = session.lastTurn;
    if (!summary && !initial && turn?.outcome === 'delivered' && turn.summary
      && (turn.at ?? 0) >= (session.lastMessageAt ?? 0) && (turn.at ?? 0) > (session.previewTaskSince ?? 0)) {
      const result = extractRequestTitle(cleanDisplayTitle(turn.summary));
      if (result) return result;
    }
  }
  return summary || initial || chat || original || session.sessionId || '';
}
