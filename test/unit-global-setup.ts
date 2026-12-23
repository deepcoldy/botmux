import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    testSessionDataRoot: string;
  }
}

export default function setupUnitDataRoot(project: TestProject) {
  // Canonical form must match the canonical inner fence root created by
  // installSessionDataDirFence; otherwise containment checks comparing the
  // provided outer root with SESSION_DATA_DIR see different symlink forms.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-unit-')));
  project.provide('testSessionDataRoot', root);

  return () => {
    rmSync(root, { recursive: true, force: true });
  };
}
