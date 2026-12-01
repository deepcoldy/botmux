import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let config;
export function initialize(data) { config = data; }
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!url.endsWith('/adapters/cli/traex.js') && !url.endsWith('/adapters/cli/traex.ts')) return loaded;
  const original = loaded.source.toString();
  const declaration = 'export function createTraexAdapter(';
  if (!original.includes(declaration)) throw new Error('busy-input adapter observation seam missing');
  const source = original.replace(declaration, 'function __bm16OriginalAdapter(')
    + `\nimport {createRequire as __bm16Require} from 'node:module';\nexport function createTraexAdapter(...args){return __bm16Require(import.meta.url)(${JSON.stringify(config.observer)}).observeAdapter(__bm16OriginalAdapter(...args));}\n`;
  writeFileSync(join(config.output, 'loaded-adapter.json'), JSON.stringify({ originalSha256: createHash('sha256').update(original).digest('hex'), observedSha256: createHash('sha256').update(source).digest('hex'), instrumentation: 'factory decorator; original writeInput arguments/result preserved' }, null, 2));
  return { ...loaded, source };
}
