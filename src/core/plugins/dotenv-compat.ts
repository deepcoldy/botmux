import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as dotenvParse } from 'dotenv';

function expand(value: string, lookup: Record<string, string | undefined>): string {
  return value.replace(/(\\)?\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
      const name = (braced ?? bare)!;
      if (escaped) return `$${braced !== undefined ? `{${name}}` : name}`;
      return lookup[name] ?? match;
    });
}

/** Bun CLI-compatible dotenv files, variable expansion and precedence, merged
 * without replacing inherited or explicitly configured process.env values.
 * Used only for legacy plugin compatibility; envInheritance:"system" never
 * calls this helper. */
export function loadBunCompatibleDotenv(directory: string): void {
  // AOT's production build substitutes process.env.NODE_ENV at compile time.
  // Reflect preserves the actual child environment at runtime.
  const nodeEnv = Reflect.get(process.env, 'NODE_ENV') || 'development';
  const files = nodeEnv === 'test'
    ? ['.env', '.env.test', '.env.test.local']
    : ['.env', `.env.${nodeEnv}`, '.env.local', `.env.${nodeEnv}.local`];
  const fileEnv: Record<string, string | undefined> = {};
  for (const file of files) {
    let entries: Record<string, string>;
    try { entries = dotenvParse(readFileSync(resolve(directory, file), 'utf8')); }
    catch { continue; }
    const current: Record<string, string> = {};
    for (const [key, raw] of Object.entries(entries)) {
      // Inherited values win during expansion too (measured against Bun 1.5):
      // BASE=parent in the parent env makes a file's $BASE expand to parent.
      current[key] = expand(raw, { ...fileEnv, ...current, ...process.env });
    }
    Object.assign(fileEnv, current);
  }
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined && value !== undefined) process.env[key] = value;
  }
}
