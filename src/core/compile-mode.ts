import { readFileSync } from 'node:fs';

export type StandaloneCompileMode = 'aot' | 'jit';

/** Internal one-shot wire from an updater that already owns a synchronous
 * prepare/resume closure to its post-swap --version child. */
export const STANDALONE_PLUGIN_SWAP_PREPARED_ENV = 'BOTMUX_STANDALONE_PLUGIN_SWAP_PREPARED';

/** Read the compile-mode asset embedded by scripts/build-bun-binary.mjs.
 * Marker suffixes are assembled numerically so runtime bundles never contain
 * the opposite full signature. Null means missing, mixed or ambiguous evidence. */
export function readBinaryCompileMode(path: string): StandaloneCompileMode | null {
  const bytes = readFileSync(path);
  const prefix = 'BOTMUX_COMPILE_MODE_';
  const aotMarker = prefix + String.fromCharCode(65, 79, 84, 95, 86, 49);
  const jitMarker = prefix + String.fromCharCode(74, 73, 84, 95, 86, 49);
  const aot = bytes.includes(aotMarker);
  const jit = bytes.includes(jitMarker);
  return aot === jit ? null : aot ? 'aot' : 'jit';
}
