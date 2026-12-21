import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const BUILD = resolve('scripts/build-bun-binary.mjs');

describe('Bun 1.5 compile mode gates', () => {
  it('refuses a foreign AOT target before compiling and names the explicit JIT escape', () => {
    const target = process.platform !== 'darwin'
      ? 'bun-darwin-arm64'
      : process.arch === 'arm64' ? 'bun-darwin-x64' : 'bun-darwin-arm64';
    const result = spawnSync('bun', [BUILD, '--target', target], { encoding: 'utf8', timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`AOT cannot cross-compile ${target}`);
    expect(result.stderr).toContain('--no-aot');
  });

  it('rejects AOT diagnostics when the caller explicitly selected JIT', () => {
    const result = spawnSync('bun', [BUILD, '--no-aot', '--explain'], { encoding: 'utf8', timeout: 30_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--explain requires AOT');
  });
});
