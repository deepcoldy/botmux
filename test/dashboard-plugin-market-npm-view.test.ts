import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostPluginMarket, PluginMarketError } from '../src/dashboard/plugin-market.js';

// The host market shells out to `npm view`; mock the promisified execFile at
// the module boundary so the metadata path is exercised without a registry.
const io = vi.hoisted(() => ({
  async: vi.fn(async (_command: string, _args: string[]) => ({ stdout: '', stderr: '' })),
}));

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...actual,
    execFile: Object.assign(
      () => {
        throw new Error('Unexpected callback execFile invocation');
      },
      {
        [promisify.custom]: (...args: unknown[]) => io.async(...args as [string, string[]]),
      },
    ),
    execFileSync: () => {
      throw new Error('Unexpected execFileSync invocation');
    },
    spawn: () => {
      throw new Error('Unexpected spawn invocation');
    },
    spawnSync: () => {
      throw new Error('Unexpected spawnSync invocation');
    },
  };
});

const entry = {
  id: 'sample',
  package: '@test/plugin-sample',
  displayName: 'Sample',
  description: 'Fixture',
  repo: 'https://example.com/sample',
  categories: ['mcp'],
  compatibility: { botmux: '>=3.56.0' },
};
const integrity = `sha512-${createHash('sha512').update(Buffer.from('metadata fixture')).digest('base64')}`;
const metadataRecord = { version: '1.2.3', 'dist.integrity': integrity };

let home = '';

function stubNpmView(stdout: string) {
  io.async.mockImplementation(async (command: string, args: string[]) => {
    if (command === 'npm' && args[0] === 'view') return { stdout, stderr: '' };
    throw new Error(`Unexpected subprocess: ${command} ${args.join(' ')}`);
  });
}

function market() {
  return createHostPluginMarket(() => false);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-market-npm-view-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  mkdirSync(join(home, '.botmux'), { recursive: true });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [entry] })));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('createHostPluginMarket npm view metadata parsing', () => {
  it('prepares an npm plan from the npm 11 object metadata', async () => {
    stubNpmView(JSON.stringify(metadataRecord));
    const plan = await market().prepare('sample', 'owner');
    expect(plan).toMatchObject({
      version: '1.2.3', integrity, sourceType: 'npm', packageName: entry.package,
    });
    expect(io.async).toHaveBeenCalledWith(
      'npm',
      [
        'view', entry.package, 'version', 'dist.integrity', '--json',
        '--registry=https://registry.npmjs.org/',
      ],
      expect.objectContaining({ timeout: 30_000 }),
    );
  });

  it('prepares an npm plan from the npm 12 single-element array metadata', async () => {
    stubNpmView(JSON.stringify([metadataRecord]));
    const plan = await market().prepare('sample', 'owner');
    expect(plan).toMatchObject({
      version: '1.2.3', integrity, sourceType: 'npm', packageName: entry.package,
    });
  });

  it('accepts nested dist.integrity metadata', async () => {
    stubNpmView(JSON.stringify([{ version: '1.2.3', dist: { integrity } }]));
    const plan = await market().prepare('sample', 'owner');
    expect(plan).toMatchObject({ version: '1.2.3', integrity });
  });

  it.each([
    ['empty array', '[]'],
    ['multiple version elements', JSON.stringify([metadataRecord, metadataRecord])],
    ['null', 'null'],
    ['primitive', '"1.2.3"'],
    ['array element primitive', '["1.2.3"]'],
    ['array element null', '[null]'],
    ['missing version', JSON.stringify({ 'dist.integrity': integrity })],
    ['missing integrity', JSON.stringify({ version: '1.2.3' })],
    ['invalid JSON', '{broken'],
    ['empty stdout', ''],
  ])('rejects %s metadata with a stable 502 through prepare()', async (_label, stdout) => {
    stubNpmView(stdout);
    const error = await market().prepare('sample', 'owner').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PluginMarketError);
    expect(error).toMatchObject({ status: 502, message: '无法核验软件包版本或完整性' });
  });
});
