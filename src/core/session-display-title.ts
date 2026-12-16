import { hasManualSessionTitle, isBootstrapDisplayTitle, stripLeadingKnownTitleMentions } from './session-title-content.js';
import { scrubSecrets } from '../services/insight/scrub.js';
import { DEFAULT_SESSION_TITLE_MODE, type SessionTitleMode } from './session-title-mode.js';

// Display only. Keep the link label (often an IP or MR number), never its
// Markdown destination. Bound the input before matching user-provided text.
export function cleanDisplayTitle(raw: string, mentions?: readonly { name: string }[]): string {
  const text = stripLeadingKnownTitleMentions(raw.slice(0, 512).trim(), mentions)
    .replace(/^(?:@[^\s@]+(?:\s+|$))+/, '')
    .replace(/^(?:你好|您好|大家好|早上好|hi|hello|hey)[!！,，。\s]+/i, '')
    .split(/\r?\n/, 1)[0]
    .replace(/!?\[([^\]\n]{0,160})\]\(https?:\/\/[^)]*\)?/gi, '$1')
    .replace(/https?:\/\/[^\s]+/gi, url => {
      try { return new URL(url).hostname; } catch { return ''; }
    })
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return isBootstrapDisplayTitle(text) ? '' : scrubSecrets(text);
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
  previewTaskTitle?: string | null;
  previewTaskSince?: number;
  previewRuntime?: { model?: string; reasoningEffort?: string; source: 'observed' | 'saved' } | null;
}

/** Keep titles belonging to an explicit owner, a scheduled job or an adopted CLI intact. */
export function canFollowSessionTask(session: Pick<SessionDisplayFields,
  'titleSource' | 'nativeSessionTitleUserDefined' | 'creationSource' | 'headless' | 'adopt'>): boolean {
  return !hasManualSessionTitle(session) && session.titleSource !== 'system' && !session.adopt && !session.headless
    && (!session.creationSource || session.creationSource === 'ordinary-feishu');
}

export function resolveSessionDisplayTitle(session: SessionDisplayFields, mode: SessionTitleMode = DEFAULT_SESSION_TITLE_MODE,
  chatName = session.chatDisplayName): string {
  const original = String(session.title ?? '').trim();
  const chat = String(chatName ?? '').trim();
  if (mode === 'original' || !canFollowSessionTask(session)) {
    return original || chat || session.sessionId || '';
  }
  const summary = session.previewCliTitle?.trim();
  if (mode === 'summary') return summary || original || chat || session.sessionId || '';
  const initial = cleanDisplayTitle(original, session.botName ? [{ name: session.botName }] : []);
  if (session.status !== 'closed') {
    const task = session.previewTaskTitle;
    // The opening request can also appear in the queue. Keep its more concise CLI title.
    if (task && task !== extractRequestTitle(initial)) return task;
    const turn = session.lastTurn;
    if (!summary && !initial && turn?.outcome === 'delivered' && turn.summary
      && (turn.at ?? 0) >= (session.lastMessageAt ?? 0) && (turn.at ?? 0) > (session.previewTaskSince ?? 0)) {
      const result = extractRequestTitle(cleanDisplayTitle(turn.summary));
      if (result) return result;
    }
  }
  return summary || initial || chat || original || session.sessionId || '';
}
