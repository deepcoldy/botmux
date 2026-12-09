import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  atomcodeConfigIdentity,
  atomcodeConfigPath,
  atomcodeDataDir,
  atomcodeMcpConfigPath,
  detectAtomcodeModelCapabilities,
  detectAtomcodeModels,
  parseAtomcodeConfigModelCapabilities,
  parseAtomcodeConfigModels,
} from '../src/services/atomcode-models.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-models-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('atomcodeDataDir', () => {
  it('honors non-empty ATOMCODE_HOME and ignores blank values', () => {
    expect(atomcodeDataDir({ HOME: '/tmp/u', ATOMCODE_HOME: '/opt/atomcode-home' }))
      .toBe('/opt/atomcode-home');
    expect(atomcodeDataDir({ HOME: '/tmp/u', ATOMCODE_HOME: '~/custom-atomcode' }))
      .toBe('/tmp/u/custom-atomcode');
    expect(atomcodeDataDir({ HOME: '/tmp/u', ATOMCODE_HOME: '   ' }))
      .toBe('/tmp/u/.atomcode');
    expect(atomcodeDataDir({ HOME: '/tmp/u' }))
      .toBe('/tmp/u/.atomcode');
  });

  it('resolves config.toml and mcp.json inside the data directory and preserves trailing whitespace in HOME', () => {
    expect(atomcodeConfigPath({ HOME: '/tmp/u', ATOMCODE_HOME: '/opt/ac' }))
      .toBe('/opt/ac/config.toml');
    expect(atomcodeMcpConfigPath({ HOME: '/tmp/u', ATOMCODE_HOME: '/opt/ac' }))
      .toBe('/opt/ac/mcp.json');
    expect(atomcodeMcpConfigPath({ HOME: '/tmp/space-home  ' }))
      .toBe('/tmp/space-home  /.atomcode/mcp.json');
  });
});

describe('parseAtomcodeConfigModels', () => {
  it('merges [models.*] and legacy [providers.*] in sorted order without duplicates', () => {
    const raw = `
default_model = "codingplan/glm-5"

[accounts.codingplan]
type = "openai"

[models."codingplan/glm-5"]
account = "codingplan"
model = "glm-5"

[models.alpha]
account = "codingplan"
model = "alpha-1"

[providers.legacy-claude]
type = "anthropic"
model = "claude-sonnet"

[providers.alpha]
type = "openai"
model = "alpha-legacy"
`;
    expect(parseAtomcodeConfigModels(raw)).toEqual([
      'alpha',
      'codingplan/glm-5',
      'legacy-claude',
    ]);
  });

  it('returns empty list for invalid or empty TOML', () => {
    expect(parseAtomcodeConfigModels('')).toEqual([]);
    expect(parseAtomcodeConfigModels('[broken =')).toEqual([]);
  });
});

describe('detectAtomcodeModels', () => {
  it('reads models from ATOMCODE_HOME/config.toml and returns null when absent or empty', async () => {
    const dir = makeTempDir();
    expect(await detectAtomcodeModels({ env: { ATOMCODE_HOME: dir } })).toBeNull();

    writeFileSync(join(dir, 'config.toml'), 'default_model = "none"\n');
    expect(await detectAtomcodeModels({ env: { ATOMCODE_HOME: dir } })).toBeNull();

    writeFileSync(join(dir, 'config.toml'), `
[models.zeta]
account = "a"
model = "z"

[providers.beta]
type = "openai"
model = "b"
`);
    expect(await detectAtomcodeModels({ env: { ATOMCODE_HOME: dir } })).toEqual(['beta', 'zeta']);
  });
});

describe('parseAtomcodeConfigModelCapabilities', () => {
  it('extracts context_window, ACP-supported reasoning efforts, and valid defaultReasoningEffort with [models.*] overriding [providers.*]', () => {
    const raw = `
[providers.alpha]
type = "openai"
model = "alpha-legacy"
context_window = 64000
reasoning_effort = "max"

[models.alpha]
account = "AtomGit"
model = "alpha-v2"
context_window = 262144
reasoning_effort_levels = ["low", "medium", "xhigh"]
reasoning_effort = "high"

[models."AtomGit-glm5.3-flash"]
account = "AtomGit"
model = "glm5.3-flash"
context_window = 512000
reasoning_effort_levels = ["low", "high"]
reasoning_effort = "low"

[models.bad-fields]
account = "AtomGit"
model = "bad"
context_window = -100
reasoning_effort = "off"

[providers.legacy-only]
type = "anthropic"
model = "claude-sonnet"
context_window = 200000
reasoning_effort = "MAX"
`;
    expect(parseAtomcodeConfigModelCapabilities(raw)).toEqual([
      {
        slug: 'AtomGit-glm5.3-flash',
        serviceTiers: [],
        reasoningEfforts: ['high', 'max'],
        contextWindow: 512000,
      },
      {
        slug: 'alpha',
        serviceTiers: [],
        reasoningEfforts: ['high', 'max'],
        contextWindow: 262144,
        defaultReasoningEffort: 'high',
      },
      {
        slug: 'bad-fields',
        serviceTiers: [],
        reasoningEfforts: ['high', 'max'],
      },
      {
        slug: 'legacy-only',
        serviceTiers: [],
        reasoningEfforts: ['high', 'max'],
        contextWindow: 200000,
        defaultReasoningEffort: 'max',
      },
    ]);
  });

  it('ignores non-integer, zero, or 64-bit out-of-safe-range integers without dropping sibling models', () => {
    const raw = `
[telemetry]
snowflake_id = 9223372036854775807

[models.float-cw]
context_window = 128000.5
[models.zero-cw]
context_window = 0
[models.str-cw]
context_window = "262144"
[models.bigint-cw]
context_window = 9223372036854775807
[models.valid-cw]
context_window = 262144
`;
    expect(parseAtomcodeConfigModelCapabilities(raw)).toEqual([
      { slug: 'bigint-cw', serviceTiers: [], reasoningEfforts: ['high', 'max'] },
      { slug: 'float-cw', serviceTiers: [], reasoningEfforts: ['high', 'max'] },
      { slug: 'str-cw', serviceTiers: [], reasoningEfforts: ['high', 'max'] },
      { slug: 'valid-cw', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 262144 },
      { slug: 'zero-cw', serviceTiers: [], reasoningEfforts: ['high', 'max'] },
    ]);
  });
});

describe('detectAtomcodeModelCapabilities & atomcodeConfigIdentity', () => {
  it('returns null on non-file config.toml or oversized files (>2 MiB) and updates identity on edits', async () => {
    const dir = makeTempDir();
    const env = { ATOMCODE_HOME: dir };
    expect(atomcodeConfigIdentity(env)).toMatch(/:absent$/);
    expect(await detectAtomcodeModelCapabilities({ env })).toBeNull();

    // Directory at config.toml path fails soft as non-file.
    const configPath = join(dir, 'config.toml');
    mkdirSync(configPath);
    expect(atomcodeConfigIdentity(env)).toMatch(/:nonfile$/);
    expect(await detectAtomcodeModelCapabilities({ env })).toBeNull();
    rmSync(configPath, { recursive: true, force: true });

    // Oversized file fails soft.
    writeFileSync(configPath, `${'a'.repeat(2 * 1024 * 1024 + 16)}\n`);
    expect(await detectAtomcodeModelCapabilities({ env })).toBeNull();

    // Valid file produces capabilities and stable identity that changes on edit.
    writeFileSync(configPath, '[models.m1]\ncontext_window = 128000\nreasoning_effort = "high"\n');
    const id1 = atomcodeConfigIdentity(env);
    expect(await detectAtomcodeModelCapabilities({ env })).toEqual([
      { slug: 'm1', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 128000, defaultReasoningEffort: 'high' },
    ]);

    writeFileSync(configPath, '[models.m1]\ncontext_window = 256000\n[models.m2]\ncontext_window = 512000\n');
    const id2 = atomcodeConfigIdentity(env);
    expect(id2).not.toBe(id1);
    expect(await detectAtomcodeModelCapabilities({ env })).toEqual([
      { slug: 'm1', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 256000 },
      { slug: 'm2', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 512000 },
    ]);
  });
});
