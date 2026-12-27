import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * macOS's system /bin/bash is 3.2: under `set -u`, expanding an empty array
 * (`compile_mode=()` then `"${compile_mode[@]}"`) aborts with
 * `compile_mode[@]: unbound variable`. GitHub-hosted macos-15 runners default to
 * a newer bash, so ci.yml's `bun-binary-darwin` compile step stayed green while
 * silently failing whenever the step was reused with /bin/bash (3.2).
 *
 * #6314 already converted `.github/actions/build-darwin-binaries/action.yml` and
 * `scripts/prepare-macos-desktop-binaries.sh` to explicit native/cross branches,
 * but left this ci.yml step behind. These tests pin the invariant across all three
 * darwin compile sites: no empty-array expansion, and each target gets exactly
 * the right compile mode (native = AOT, cross = --no-aot).
 *
 * Parsed as text with comments stripped so prose ABOUT the guard can never satisfy
 * an assertion that the guard exists.
 */

const root = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf-8');
const stripComments = (yaml: string) => yaml
  .split('\n')
  .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
  .join('\n');

const CI = stripComments(read('.github/workflows/ci.yml'));
const ACTION = stripComments(read('.github/actions/build-darwin-binaries/action.yml'));
const SCRIPT = stripComments(read('scripts/prepare-macos-desktop-binaries.sh'));

/** The step body from its `- name:` line up to the next step. */
function step(yaml: string, name: string): string {
  const start = yaml.indexOf(`- name: ${name}`);
  if (start < 0) return '';
  const rest = yaml.slice(start + 1);
  const next = rest.search(/\n\s*- name: /);
  return rest.slice(0, next < 0 ? undefined : next);
}

const COMPILE_STEP = step(CI, 'Compile both darwin binaries');

describe('darwin compile sites — safe under macOS Bash 3.2 + nounset', () => {
  it('ci.yml has the "Compile both darwin binaries" step', () => {
    expect(COMPILE_STEP).not.toBe('');
  });

  it('never declares or expands an empty array in the darwin compile sites', () => {
    for (const [name, body] of [
      ['ci.yml compile step', COMPILE_STEP],
      ['build-darwin-binaries action', ACTION],
      ['prepare-macos-desktop-binaries.sh', SCRIPT],
    ] as const) {
      expect(body, name).not.toMatch(/compile_mode=\(\)/);
      expect(body, name).not.toMatch(/\$\{compile_mode\[@\]\}/);
      expect(body, name).not.toMatch(/=\(\)\s*$/m);
    }
  });

  it('uses explicit native/cross branches so only the cross target gets --no-aot', () => {
    expect(COMPILE_STEP).toMatch(/if\s*\[\s*"\$t"\s*=\s*"bun-darwin-\$\{host_arch\}"\s*\];\s*then/);
    expect(COMPILE_STEP).toMatch(/\belse\b/);

    // Both targets share the same script and --out naming, matching the release leg.
    const cmds = COMPILE_STEP
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('bun scripts/build-bun-binary.mjs'));
    expect(cmds).toHaveLength(2);
    // Exactly one command carries --no-aot; the other (native) does not.
    expect(cmds.filter((c) => c.includes('--no-aot'))).toHaveLength(1);
    expect(cmds.filter((c) => !c.includes('--no-aot'))).toHaveLength(1);
    for (const cmd of cmds) {
      expect(cmd).toContain('--target "$t"');
      expect(cmd).toContain('--out "dist-bin/botmux-${t#bun-}"');
    }
  });

  it('keeps the darwin compile action and script consistent with ci.yml', () => {
    for (const [name, body] of [
      ['build-darwin-binaries action', ACTION],
      ['prepare-macos-desktop-binaries.sh', SCRIPT],
    ] as const) {
      expect(body, name).toMatch(/\bif\b/);
      expect(body, name).toMatch(/\belse\b/);
      expect(body, name).toContain('--no-aot');
    }
  });
});
