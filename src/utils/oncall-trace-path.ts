/** Shared by the host and the browser. Working directories use POSIX paths. */
export function suggestOncallTraceDir(workingDir: string): string {
  const dir = workingDir.trim().replace(/\/+$/, '');
  const separator = dir.lastIndexOf('/');
  const project = dir.slice(separator + 1).replace(/[<>:"\\|?*\u0000-\u001f\u007f]/g, '').trim();
  if (!project || project === '~' || project === '.' || project === '..') return '~/botmux-oncall-trace';
  return `${dir.slice(0, separator + 1)}${project}-oncall-trace`;
}
