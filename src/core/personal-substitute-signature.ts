import { signaturePostForms } from './substitute-owner-post.js';
import type { SubstituteOwnerTurnPolicy } from '../types.js';
import { compactReplyDuration, type ReplyCardRenderSnapshot } from '../services/reply-card-render.js';

const fields = /(\{\{(?:model|effort|duration)\}\})/g;
const labelChar = /[\p{L}\p{N} ._+/()-]/u;

// Keep runtime labels on one line and out of Markdown links/mentions.
function label(value?: string): string {
  return Array.from(value ?? '').filter(c => labelChar.test(c)).slice(0, 80).join('').trim() || '—';
}

/** Project the frozen policy once for both envelope sizing and provider delivery.
 * Never mutate the session's template or consult live defaults during a retry. */
export function personalReplyPolicy(
  policy: SubstituteOwnerTurnPolicy | undefined,
  snapshot: Pick<ReplyCardRenderSnapshot, 'usage' | 'timing'>,
  durationMs?: number,
): SubstituteOwnerTurnPolicy | undefined {
  const template = policy?.ownerSendSignature;
  if (!policy?.personal || !template?.includes('{{')) return policy;
  const { usage, timing } = snapshot;
  const id = usage.model?.replace(/^[A-Za-z0-9._-]+\//, '');
  const mapped = usage.model && usage.modelDisplayNameModel === usage.model ? usage.modelDisplayName : undefined;
  const model = mapped || id?.replace(/^gpt-([\d.]+)-([a-z])([a-z]*)$/i,
    (_, version, initial, rest) => 'GPT-' + version + ' ' + initial.toUpperCase() + rest);
  const ms = timing?.executionDurationMs ?? durationMs;
  const values: Record<string, string> = {
    '{{model}}': label(model),
    '{{effort}}': label(usage.reasoningEffort),
    '{{duration}}': ms !== undefined && Number.isFinite(ms) && ms >= 0 ? compactReplyDuration(ms) : '—',
  };
  return { ...policy, ownerSendSignature: template.replace(fields, field => values[field]!) };
}

function signatureMatchForms(template: string): string[] {
  return [...signaturePostForms(template)].flatMap(form => [
    form,
    // #6183 emits one quote marker per visible signature line. Dynamic fields
    // must use the same bounded matcher on that projection as on plain text.
    form.split('\n').map(line => `> ${line}`).join('\n'),
  ]);
}

/** Match only a trailing signature line/block. A bare variable is too broad
 * to prove an echo, so rely on the provider message ID in that case. */
export function matchesPersonalSignature(text: string, template: string): boolean {
  if (!template) return false;
  const body = text.trimEnd();
  if (body === template || body.endsWith('\n' + template)) return true;
  const parts = template.split(fields);
  if (parts.length === 1) {
    return signatureMatchForms(template).some(form => form.trim() && (body === form || body.endsWith('\n' + form)));
  }
  if (!parts.some((part, i) => i % 2 === 0 && part.trim())) return false;
  const lines = template.split('\n').length;
  const bodyLines = body.split('\n');
  if (bodyLines.length <= lines) return false;
  const suffix = bodyLines.slice(-lines).join('\n');
  return signatureMatchForms(template).some(pattern => {
    // Bounded positions instead of a backtracking regex built from user input.
    let offsets = new Set([0]);
    for (const [i, part] of pattern.split(fields).entries()) {
      const next = new Set<number>();
      for (const start of offsets) {
        if (i % 2 === 0) {
          if (suffix.startsWith(part, start)) next.add(start + part.length);
          continue;
        }
        if (suffix[start] === '—') next.add(start + 1);
        if (part === '{{duration}}') {
          const duration = /^(?:<1s|(?:\d+h)?(?:\d+m)?(?:\d+s)?)/.exec(suffix.slice(start, start + 24))?.[0];
          if (duration) next.add(start + duration.length);
          continue;
        }
        for (let end = start, count = 0; end < suffix.length && count < 80; count++) {
          const char = String.fromCodePoint(suffix.codePointAt(end)!);
          if (!labelChar.test(char)) break;
          end += char.length;
          next.add(end);
        }
      }
      if (!next.size) return false;
      offsets = next;
    }
    return offsets.has(suffix.length);
  });
}
