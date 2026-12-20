import { afterEach, describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { canonicalPathNearest, resolveBytedcliAuditRunnerRuntime } from '../src/core/cli-identity.js';

const originalEntry = process.argv[1];
afterEach(() => { process.argv[1] = originalEntry; });

describe('bytedcli audit runner sandbox runtime', () => {
  it('exposes the interpreter, install root and real dependency target used by source runners', () => {
    const runtime = resolveBytedcliAuditRunnerRuntime();
    expect(runtime.readOnlyPaths).toContain(canonicalPathNearest(dirname(process.execPath)));
    expect(runtime.readOnlyPaths).toContain(canonicalPathNearest(process.cwd()));
    expect(runtime.readOnlyPaths).toContain(canonicalPathNearest(join(process.cwd(), 'node_modules')));
    expect(runtime.spawn.args.some(arg => arg.includes('bytedcli-audit-runner'))).toBe(true);
    for (const path of runtime.readOnlyPaths) expect(existsSync(path)).toBe(true);
  });

  it('mounts only the real executable directory for a standalone runner', () => {
    process.argv[1] = '/$bunfs/root/botmux';
    const runtime = resolveBytedcliAuditRunnerRuntime(join(process.cwd(), 'dist', 'core'));
    expect(runtime.spawn.command).toBe(process.execPath);
    expect(runtime.spawn.args).toContain('__bytedcli-audit-runner');
    expect(runtime.readOnlyPaths).toEqual([canonicalPathNearest(dirname(process.execPath))]);
    expect(runtime.spawn.args.some(arg => arg.includes('$bunfs'))).toBe(false);
  });
});
