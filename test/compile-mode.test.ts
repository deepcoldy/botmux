import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBinaryCompileMode } from '../src/core/compile-mode.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('standalone compile-mode marker', () => {
  it('distinguishes AOT, JIT, missing and mixed evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'compile-mode-marker-'));
    roots.push(root);
    const file = (name: string, content: string) => {
      const path = join(root, name);
      writeFileSync(path, content);
      return path;
    };
    expect(readBinaryCompileMode(file('aot', 'prefix\nBOTMUX_COMPILE_MODE_AOT_V1\n'))).toBe('aot');
    expect(readBinaryCompileMode(file('jit', 'prefix\nBOTMUX_COMPILE_MODE_JIT_V1\n'))).toBe('jit');
    expect(readBinaryCompileMode(file('missing', 'prefix\n'))).toBeNull();
    expect(readBinaryCompileMode(file('mixed', 'BOTMUX_COMPILE_MODE_AOT_V1\nBOTMUX_COMPILE_MODE_JIT_V1\n'))).toBeNull();
  });
});
