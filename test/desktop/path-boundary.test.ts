import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPathInsideBoundary } from '../../src/desktop/shared/path-boundary.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-path-boundary-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('isPathInsideBoundary', () => {
  it('matches the parent itself and nested children', () => {
    const root = join(dir, 'runtime');
    expect(isPathInsideBoundary(root, root)).toBe(true);
    expect(isPathInsideBoundary(join(root, 'dist', 'cli.js'), root)).toBe(true);
  });

  it('does not match a sibling whose name only shares a prefix', () => {
    const root = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime');
    const sibling = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime-old', 'bin', 'botmux');
    mkdirSync(join(sibling, '..'), { recursive: true });
    writeFileSync(sibling, '#!/bin/sh\n');
    expect(isPathInsideBoundary(sibling, root)).toBe(false);
  });

  it('handles a trailing separator on the parent', () => {
    const root = join(dir, 'runtime') + '/';
    expect(isPathInsideBoundary(join(dir, 'runtime', 'dist', 'x.js'), root)).toBe(true);
  });

  it('canonicalizes symlink aliases on both sides', () => {
    const realResources = join(dir, 'Real.app', 'Contents', 'Resources');
    const realRuntime = join(realResources, 'runtime');
    mkdirSync(join(realRuntime, 'dist'), { recursive: true });
    writeFileSync(join(realRuntime, 'dist', 'index-supervisor.js'), '');

    const aliasContents = join(dir, 'Alias.app', 'Contents');
    mkdirSync(aliasContents, { recursive: true });
    const aliasResources = join(aliasContents, 'Resources');
    symlinkSync(realResources, aliasResources);

    // Alias root (as process.resourcesPath would provide) vs realpath'd entry
    // (as the supervisor record carries after Node resolves the main module).
    const aliasRoot = join(aliasResources, 'runtime');
    const realEntry = join(realRuntime, 'dist', 'index-supervisor.js');
    expect(isPathInsideBoundary(realEntry, aliasRoot)).toBe(true);

    // And the reverse orientation.
    const aliasEntry = join(aliasRoot, 'dist', 'index-supervisor.js');
    expect(isPathInsideBoundary(aliasEntry, realRuntime)).toBe(true);
  });

  it('falls back to raw strings when a path does not exist', () => {
    const missingParent = join(dir, 'never-created', 'runtime');
    const child = join(dir, 'never-created', 'runtime', 'dist', 'cli.js');
    expect(isPathInsideBoundary(child, missingParent)).toBe(true);
    expect(isPathInsideBoundary(join(dir, 'never-created', 'runtime-old', 'x'), missingParent)).toBe(false);
  });

  it('rejects empty inputs', () => {
    expect(isPathInsideBoundary('', join(dir, 'x'))).toBe(false);
    expect(isPathInsideBoundary(join(dir, 'x'), '')).toBe(false);
  });
});
