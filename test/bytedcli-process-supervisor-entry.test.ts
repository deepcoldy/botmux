import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTRY_SCRIPT, ENTRY_SUBCOMMANDS, entryForSubcommand, resolveEntrySpawn } from '../src/core/self-spawn.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REAL_ARGV1 = process.argv[1];
afterEach(() => { process.argv[1] = REAL_ARGV1; });

describe('bytedcli process supervisor entry', () => {
  it('maps the hidden token to the same bundled entry in both spawn forms', () => {
    expect(ENTRY_SUBCOMMANDS.has('__bytedcli-process-supervisor')).toBe(true);
    expect(entryForSubcommand('__bytedcli-process-supervisor')).toBe('bytedcli-process-supervisor');
    expect(ENTRY_SCRIPT['bytedcli-process-supervisor']).toBe('services/bytedcli-process-supervisor.js');
    expect(resolveEntrySpawn('bytedcli-process-supervisor', '/tmp/dist').args.at(-1))
      .toBe('/tmp/dist/services/bytedcli-process-supervisor.js');
    process.argv[1] = '/$bunfs/root/cli.js';
    expect(resolveEntrySpawn('bytedcli-process-supervisor', '/ignored')).toEqual({
      command: process.execPath, args: ['__bytedcli-process-supervisor'],
    });
  });

  // 源码结构护栏(K1)：AOT 只能嵌入字面量 import；缺这条分支时隐藏 token 会落到 help。
  it('has a static CLI dispatch import for the compiled entry', () => {
    const cliSource = readFileSync(resolve(REPO_ROOT, 'src', 'cli.ts'), 'utf-8');
    expect(cliSource).toMatch(/await import\('\.\/services\/bytedcli-process-supervisor\.js'\)\)\.runBytedcliProcessSupervisor\(entryArgs\)/);
    expect(existsSync(resolve(REPO_ROOT, 'src', 'services', 'bytedcli-process-supervisor.ts'))).toBe(true);
  });
});
