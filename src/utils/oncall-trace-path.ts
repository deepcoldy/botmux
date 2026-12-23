/** Shared by the host and the browser. Working directories use POSIX paths. */
function normalizeBotTraceSlug(botName?: string): string {
  const cleaned = (botName ?? '')
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = Array.from(cleaned).slice(0, 32).join('').replace(/^-+|-+$/g, '');
  if (!slug || slug === '.' || slug === '..') return '';
  return slug;
}

export function suggestOncallTraceDir(workingDir: string, botName?: string): string {
  const dir = workingDir.trim().replace(/\/+$/, '');
  const separator = dir.lastIndexOf('/');
  const project = dir.slice(separator + 1).replace(/[<>:"\\|?*\u0000-\u001f\u007f]/g, '').trim();
  if (!project || project === '~' || project === '.' || project === '..') {
    const slug = normalizeBotTraceSlug(botName);
    return slug ? `~/botmux-trace-${slug}` : '~/botmux-oncall-trace';
  }
  return `${dir.slice(0, separator + 1)}${project}-oncall-trace`;
}
