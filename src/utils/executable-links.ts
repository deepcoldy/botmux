import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';

/** Recreate executable aliases in a fresh namespace without granting their
 * targets. Permissions still come exclusively from the canonical fs policy.
 * Walk parent links too: /home/u/bin/tool may cross a symlinked home before
 * reaching a name-sensitive dispatcher. Missing/cyclic entries fail at exec. */
export function executableLinks(entries: readonly string[]): { path: string; target: string }[] {
  const links = new Map<string, string>();
  for (const entry of entries) {
    if (!isAbsolute(entry)) continue;
    let pending = resolve(entry);
    for (let hop = 0; hop < 40; hop++) {
      const parts = pending.slice(parse(pending).root.length).split(sep);
      let path = parse(pending).root;
      let followed = false;
      for (let i = 0; i < parts.length; i++) {
        path = join(path, parts[i]!);
        try {
          if (!lstatSync(path).isSymbolicLink()) continue;
          const target = readlinkSync(path);
          links.set(path, target);
          pending = resolve(dirname(path), target, ...parts.slice(i + 1));
          followed = true;
          break;
        } catch { break; }
      }
      if (!followed) break;
    }
  }
  return [...links].map(([path, target]) => ({ path, target }));
}

/** Resolve known directory aliases before bwrap mounts into its fresh root.
 * Absolute symlink targets are not usable as mount destinations during setup.
 * This rewrites paths only; the caller retains the original permission rules. */
export function executableDirectoryPath(path: string, aliases: readonly { path: string; target: string }[]): string {
  let current = path;
  const visited = new Set<string>();
  while (true) {
    const alias = aliases.filter(link => current === link.path || current.startsWith(link.path + sep))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!alias) return current;
    if (visited.has(current) || visited.size >= 40) throw new Error('executable directory alias cycle');
    visited.add(current);
    current = resolve(dirname(alias.path), alias.target, '.' + current.slice(alias.path.length));
  }
}
