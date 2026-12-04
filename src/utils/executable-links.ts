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
