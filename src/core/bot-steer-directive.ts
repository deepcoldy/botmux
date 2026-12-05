export interface ParsedBotSteerDirective {
  requested: boolean;
  /** Message body with the control directive removed. */
  content: string;
}

/**
 * Consume the generic bot-to-bot `@steer` control directive.
 *
 * The directive must be the first semantic line, optionally following one or
 * more leading @recipient lines emitted by Lark, or the leading @recipient
 * mentions on its own line. These forms are accepted:
 *
 *   @steer
 *   adjust the current task
 *
 *   @TargetBot
 *   @steer adjust the current task
 *
 *   @TargetBot @steer adjust the current task
 *
 * This parser is deliberately transport-only and language-neutral. It does not
 * authorize anything by itself; the daemon additionally requires a positively
 * classified foreign-bot sender and applies the existing control-lane gates.
 */
export function parseBotSteerDirective(
  content: string,
  /** Display names of the message's @mentions (`parsed.mentions[].name`): a
   *  rendered `@Name` may contain spaces, so a same-line directive is found
   *  after stripping these exact names, longest first. */
  mentionNames: readonly string[] = [],
): ParsedBotSteerDirective {
  const lines = content.split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index]!.trim()) index++;

  while (index < lines.length) {
    const line = lines[index]!.trim();
    const match = /^@steer(?:\s+(.*))?$/i.exec(line);
    if (match) {
      const inlineContent = match[1]?.trim();
      if (inlineContent) lines[index] = inlineContent;
      else lines.splice(index, 1);
      return { requested: true, content: lines.join('\n') };
    }
    if (!line.startsWith('@')) break;
    const sameLine = sameLineSteerAfterMentions(line, mentionNames);
    if (sameLine) {
      lines[index] = sameLine;
      return { requested: true, content: lines.join('\n') };
    }
    index++;
    while (index < lines.length && !lines[index]!.trim()) index++;
  }

  return { requested: false, content };
}

/** `@TargetBot @steer adjust …` → `@TargetBot adjust …`; undefined when the
 *  line is not leading @mentions followed by the directive. */
function sameLineSteerAfterMentions(line: string, mentionNames: readonly string[]): string | undefined {
  const names = [...new Set(mentionNames.map(name => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const mentions: string[] = [];
  let rest = line;
  for (;;) {
    const steer = /^@steer(?:\s+([\s\S]*))?$/i.exec(rest);
    if (steer) {
      if (mentions.length === 0) return undefined;
      const inlineContent = steer[1]?.trim();
      return inlineContent ? `${mentions.join(' ')} ${inlineContent}` : mentions.join(' ');
    }
    const known = names.find(name => rest.startsWith(`@${name}`) && /^(?:\s|$)/.test(rest.slice(name.length + 1)));
    const mention = known ? `@${known}` : /^@\S+(?=\s)/.exec(rest)?.[0];
    if (!mention) return undefined;
    mentions.push(mention);
    rest = rest.slice(mention.length).trimStart();
  }
}

/** Add the wire directive once; used by generic sender-side convenience flags. */
export function withBotSteerDirective(content: string): string {
  return parseBotSteerDirective(content).requested
    ? content
    : `@steer\n${content}`;
}
