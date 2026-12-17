import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCodexAdapter, invalidateCodexInvisiblePromptHookVersionCache } from '../src/adapters/cli/codex.js';

function versionedBinary(dir: string, version: string): string {
  const path = join(dir, 'codex-next');
  writeFileSync(path, `#!/bin/sh\nprintf 'codex-cli ${version}\\n'\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  const target = join(dir, 'codex');
  rmSync(target, { force: true });
  renameSync(path, target);
  return target;
}

describe('Codex invisible prompt hook version cache', () => {
  afterEach(() => invalidateCodexInvisiblePromptHookVersionCache());

  it('invalidates a positive result when the executable is replaced by an older release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-codex-version-cache-'));
    try {
      const bin = versionedBinary(dir, '0.177.4');
      expect(createCodexAdapter(bin).supportsInvisiblePromptHook).toBe(true);
      // Warm the process-level positive cache through a second adapter too.
      expect(createCodexAdapter(bin).supportsInvisiblePromptHook).toBe(true);
      versionedBinary(dir, '0.177.3');
      expect(createCodexAdapter(bin).supportsInvisiblePromptHook).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
