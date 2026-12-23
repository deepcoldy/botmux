// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsMock = vi.hoisted(() => ({
  reads: [] as string[],
  files: new Map<string, string>(),
  stat: { mtimeMs: 0, size: 0 },
}));

vi.mock('node:fs', async (importOriginal) => ({
  // Keep transitive imports (wiki/path canonicalization and audit stores)
  // loadable while replacing only the three methods this cache test uses.
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn((path: string) => fsMock.files.has(path)),
  readFileSync: vi.fn((path: string) => {
    fsMock.reads.push(path);
    return fsMock.files.get(path) ?? '';
  }),
  statSync: vi.fn(() => fsMock.stat),
}));
vi.mock('../src/config.js', () => ({
  config: { session: { dataDir: '/tmp' } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  fsMock.reads.length = 0;
  fsMock.files.clear();
  fsMock.stat = { mtimeMs: 0, size: 0 };
  vi.resetModules();
});

describe('loadHookConfigs mtime cache', () => {
  it('reuses file parse results until mtime or size changes', async () => {
    vi.resetModules();

    const { reads, files } = fsMock;
    files.set('/tmp/hooks.json', JSON.stringify([{ event: 'topic.new', command: '/bin/echo one' }]));
    fsMock.stat = { mtimeMs: 1000, size: files.get('/tmp/hooks.json')!.length };

    const { loadHookConfigs } = await import('../src/services/hook-runner.js');

    expect(loadHookConfigs({ env: {} })).toEqual([{ event: 'topic.new', command: '/bin/echo one' }]);

    files.set('/tmp/hooks.json', JSON.stringify([{ event: 'thread.reply', command: '/bin/echo two' }]));
    expect(loadHookConfigs({ env: {} })).toEqual([{ event: 'topic.new', command: '/bin/echo one' }]);
    expect(reads).toEqual(['/tmp/hooks.json']);

    fsMock.stat = { mtimeMs: 2000, size: files.get('/tmp/hooks.json')!.length };
    expect(loadHookConfigs({ env: {} })).toEqual([{ event: 'thread.reply', command: '/bin/echo two' }]);
    expect(reads).toEqual(['/tmp/hooks.json', '/tmp/hooks.json']);
  });

  it('caches BOTMUX_HOOKS_JSON by raw env value', async () => {
    vi.resetModules();

    const { loadHookConfigs } = await import('../src/services/hook-runner.js');
    const env = {
      BOTMUX_HOOKS_JSON: JSON.stringify([{ event: 'outbound.send', command: '/bin/echo one' }]),
    };

    const first = loadHookConfigs({ env });
    const second = loadHookConfigs({ env });

    expect(second).toBe(first);
    env.BOTMUX_HOOKS_JSON = JSON.stringify([{ event: 'outbound.reply', command: '/bin/echo two' }]);
    expect(loadHookConfigs({ env })).toEqual([{ event: 'outbound.reply', command: '/bin/echo two' }]);
  });
});
