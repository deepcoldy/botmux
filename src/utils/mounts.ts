import { readFileSync, realpathSync } from 'node:fs';

function decodeMountinfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Mount points AT or BELOW `root` in this process's mount namespace, deepest
 * first. null = cannot tell; destructive callers must keep the tree. Non-Linux
 * botmux creates no host-side mounts in these trees and answers none. */
export function mountsAtOrUnder(rootInput: string): string[] | null {
  if (process.platform !== 'linux') return [];
  let raw: string;
  try { raw = readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return null; }
  // mountinfo lists canonical paths; a symlinked prefix must not hide a mount.
  let root = rootInput;
  try { root = realpathSync(rootInput); } catch { /* absent: lexical */ }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    const separator = line.indexOf(' - ');
    if (separator < 0) continue;
    const mountPoint = decodeMountinfoPath(line.slice(0, separator).split(' ')[4] ?? '');
    if (mountPoint === root || mountPoint.startsWith(prefix)) out.push(mountPoint);
  }
  return out.sort((a, b) => b.length - a.length);
}
