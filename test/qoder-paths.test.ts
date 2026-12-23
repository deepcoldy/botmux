import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildQoderSpawnEnv,
  qoderConfigDir as adapterQoderConfigDir,
  resolveQoderSkillsDir,
} from '../src/adapters/cli/qodercli.js';
import type { DaemonSession } from '../src/core/types.js';
import { buildSeededQoderSettings } from '../src/services/qoder-isolated-home.js';
import { qoderLocalResumeConfigDirForSession } from '../src/services/qoder-launch-home.js';
import { qoderConfigDir as modelsQoderConfigDir } from '../src/services/qoder-models.js';
import {
  QODER_DEFAULT_DIR_NAME,
  canonicalizeDeepestExistingPath,
  canonicalizeParentPreservingLeaf,
  defaultQoderConfigDir,
  qoderConfigDir,
  resolveQoderHome,
  resolveQoderPathWithTilde,
} from '../src/services/qoder-paths.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';

const tempRoots: string[] = [];

function makeTempDir(prefix = 'botmux-qoder-paths-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveQoderHome, defaultQoderConfigDir & resolveQoderPathWithTilde', () => {
  it('expands ~ and ~/sub against explicit HOME without dereferencing a symlinked HOME', () => {
    const root = makeTempDir();
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    expect(resolveQoderHome({ HOME: '/tmp/explicit-home' })).toBe('/tmp/explicit-home');
    expect(resolveQoderHome({ HOME: '  /tmp/trimmed-home  ' })).toBe('/tmp/trimmed-home');
    expect(defaultQoderConfigDir({ HOME: '/tmp/explicit-home', QODER_CONFIG_DIR: '/ignored' }))
      .toBe(join('/tmp/explicit-home', QODER_DEFAULT_DIR_NAME));

    expect(resolveQoderPathWithTilde('~', { HOME: '/tmp/explicit-home' })).toBe('/tmp/explicit-home');
    expect(resolveQoderPathWithTilde('~/', { HOME: '/tmp/explicit-home' })).toBe('/tmp/explicit-home');
    expect(resolveQoderPathWithTilde('~/sub/nested', { HOME: '/tmp/explicit-home' }))
      .toBe('/tmp/explicit-home/sub/nested');
    expect(resolveQoderPathWithTilde('~/sub/../cfg', { HOME: '/tmp/explicit-home' }))
      .toBe('/tmp/explicit-home/cfg');

    // Lexical tilde expansion preserves the symlinked HOME path until an explicit
    // canonicalization helper is invoked.
    expect(resolveQoderPathWithTilde('~', { HOME: linkHome })).toBe(resolve(linkHome));
    expect(resolveQoderPathWithTilde('~/custom-qoder', { HOME: linkHome }))
      .toBe(join(resolve(linkHome), 'custom-qoder'));
    expect(defaultQoderConfigDir({ HOME: linkHome })).toBe(join(linkHome, '.qoder'));
  });

  it('falls back to USERPROFILE then os.homedir() when HOME is empty or missing', () => {
    expect(resolveQoderHome({ HOME: '   ', USERPROFILE: '/tmp/win-home' })).toBe('/tmp/win-home');
    expect(resolveQoderHome({ HOME: '', USERPROFILE: '' })).toBe(homedir());
    expect(resolveQoderHome({})).toBe(homedir());

    expect(resolveQoderPathWithTilde('~/sub', { HOME: '   ', USERPROFILE: '/tmp/win-home' }))
      .toBe('/tmp/win-home/sub');
    expect(resolveQoderPathWithTilde('~', {})).toBe(resolve(homedir()));
    expect(resolveQoderPathWithTilde('~/cfg', { HOME: '' })).toBe(resolve(homedir(), 'cfg'));
    expect(defaultQoderConfigDir({})).toBe(join(homedir(), '.qoder'));
  });

  it('does NOT expand non-self tilde prefixes like ~other or ~other/sub', () => {
    const env = { HOME: '/tmp/explicit-home' };
    expect(resolveQoderPathWithTilde('~other', env)).toBe(resolve('~other'));
    expect(resolveQoderPathWithTilde('~other/sub', env)).toBe(resolve('~other/sub'));
    expect(resolveQoderPathWithTilde('~other', env)).not.toContain('/tmp/explicit-home');
  });

  it('resolves qoderConfigDir from QODER_CONFIG_DIR or falls back to defaultQoderConfigDir', () => {
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '/opt/qoder' })).toBe('/opt/qoder');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '  ~/my-qoder  ' })).toBe('/tmp/u/my-qoder');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '~' })).toBe('/tmp/u');
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '~other/cfg' })).toBe(resolve('~other/cfg'));
    expect(qoderConfigDir({ HOME: '/tmp/u', QODER_CONFIG_DIR: '   ' })).toBe('/tmp/u/.qoder');
    expect(qoderConfigDir({ HOME: '/tmp/u' })).toBe('/tmp/u/.qoder');
  });
});

describe('canonicalizeDeepestExistingPath & canonicalizeParentPreservingLeaf', () => {
  it('canonicalizes existing directories and multi-level non-existent descendants through symlinked parents', () => {
    const root = makeTempDir();
    const realParent = join(root, 'real-parent');
    const existingChild = join(realParent, 'existing');
    const linkParent = join(root, 'link-parent');
    mkdirSync(existingChild, { recursive: true });
    symlinkSync(realParent, linkParent);

    const canonicalRealParent = realpathSync(realParent);
    const canonicalExisting = realpathSync(existingChild);

    // Existing directory via symlinked parent
    expect(canonicalizeDeepestExistingPath(join(linkParent, 'existing'))).toBe(canonicalExisting);
    // Single non-existent leaf under symlinked parent
    expect(canonicalizeDeepestExistingPath(join(linkParent, 'not-yet')))
      .toBe(join(canonicalRealParent, 'not-yet'));
    // Multi-level non-existent descendants under symlinked parent
    expect(canonicalizeDeepestExistingPath(join(linkParent, 'a', 'b', 'c')))
      .toBe(join(canonicalRealParent, 'a', 'b', 'c'));
    // Multi-level non-existent descendants under existing real subdir inside symlinked parent
    expect(canonicalizeDeepestExistingPath(join(linkParent, 'existing', 'deep', 'leaf')))
      .toBe(join(canonicalExisting, 'deep', 'leaf'));
  });

  it('distinguishes symlinked leaf vs non-symlinked leaf (and handles dangling symlink leaves)', () => {
    const root = makeTempDir();
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    const outsideTarget = join(root, 'outside-target');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    symlinkSync(realHome, linkHome);

    const canonicalHome = realpathSync(realHome);
    const canonicalOutside = realpathSync(outsideTarget);

    // Non-symlinked leaf under symlinked parent: both helpers agree.
    const regularLeaf = join(realHome, 'regular-cfg');
    mkdirSync(regularLeaf);
    expect(canonicalizeDeepestExistingPath(join(linkHome, 'regular-cfg')))
      .toBe(join(canonicalHome, 'regular-cfg'));
    expect(canonicalizeParentPreservingLeaf(join(linkHome, 'regular-cfg')))
      .toBe(join(canonicalHome, 'regular-cfg'));

    // Symlinked leaf pointing to existing target:
    // - canonicalizeDeepestExistingPath follows the leaf symlink to its target.
    // - canonicalizeParentPreservingLeaf resolves only the parent and keeps the leaf name.
    symlinkSync(outsideTarget, join(realHome, 'symlink-cfg'));
    expect(canonicalizeDeepestExistingPath(join(linkHome, 'symlink-cfg'))).toBe(canonicalOutside);
    expect(canonicalizeParentPreservingLeaf(join(linkHome, 'symlink-cfg')))
      .toBe(join(canonicalHome, 'symlink-cfg'));

    // Dangling symlink leaf under symlinked parent: both canonicalize parent and keep leaf name.
    symlinkSync(join(root, 'does-not-exist'), join(realHome, 'dangling-cfg'));
    expect(canonicalizeDeepestExistingPath(join(linkHome, 'dangling-cfg')))
      .toBe(join(canonicalHome, 'dangling-cfg'));
    expect(canonicalizeParentPreservingLeaf(join(linkHome, 'dangling-cfg')))
      .toBe(join(canonicalHome, 'dangling-cfg'));
  });

  it('handles relative paths, trailing slashes, root /, and whitespace in real directory names', () => {
    const root = makeTempDir();
    const realDir = join(root, 'real');
    const linkDir = join(root, 'link');
    const trailingSpaceDir = join(realDir, 'repo ');
    const leadingSpaceDir = join(realDir, ' leading');
    mkdirSync(trailingSpaceDir, { recursive: true });
    mkdirSync(leadingSpaceDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const canonicalReal = realpathSync(realDir);

    // Trailing slashes
    expect(canonicalizeDeepestExistingPath(`${linkDir}///`)).toBe(canonicalReal);
    expect(canonicalizeDeepestExistingPath(`${join(linkDir, 'future', 'sub')}///`))
      .toBe(join(canonicalReal, 'future', 'sub'));
    expect(canonicalizeParentPreservingLeaf(`${join(linkDir, 'cfg')}///`))
      .toBe(join(canonicalReal, 'cfg'));

    // Root /
    expect(canonicalizeDeepestExistingPath('/')).toBe('/');
    expect(canonicalizeParentPreservingLeaf('/')).toBe('/');

    // Relative paths (both existing and non-existent descendants via symlink)
    const relToLink = relative(process.cwd(), linkDir);
    expect(canonicalizeDeepestExistingPath(relToLink)).toBe(canonicalReal);
    expect(canonicalizeDeepestExistingPath(join(relToLink, 'x', 'y')))
      .toBe(join(canonicalReal, 'x', 'y'));
    expect(canonicalizeParentPreservingLeaf(join(relToLink, 'x', 'leaf')))
      .toBe(join(canonicalReal, 'x', 'leaf'));

    // Preserve leading/trailing spaces in directory names verbatim
    expect(canonicalizeDeepestExistingPath(join(linkDir, 'repo ')))
      .toBe(join(canonicalReal, 'repo '));
    expect(canonicalizeDeepestExistingPath(join(linkDir, ' leading')))
      .toBe(join(canonicalReal, ' leading'));
  });
});

describe('cross-surface parity (qoder-paths, qoder-models, qoder-isolated-home, qoder-launch-home, qodercli)', () => {
  it('shares the exact qoderConfigDir implementation across qoder-paths, qoder-models, and qodercli', () => {
    expect(modelsQoderConfigDir).toBe(qoderConfigDir);
    expect(adapterQoderConfigDir).toBe(qoderConfigDir);
  });

  it('agrees on canonical paths under a symlinked $HOME across qodercli, qoder-isolated-home, and qoder-launch-home', () => {
    const root = makeTempDir();
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    const workDir = join(root, 'work');
    const sessionDataDir = join(root, 'data');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(sessionDataDir, { recursive: true });
    symlinkSync(realHome, linkHome);

    const canonicalRealHome = realpathSync(realHome);
    const expectedDefaultConfigDir = join(canonicalRealHome, '.qoder');

    // 1. Default ~/.qoder under symlinked $HOME (before leaf creation!)
    const spawnEnvDefault = buildQoderSpawnEnv(undefined, undefined, { HOME: linkHome });
    const skillsDirDefault = resolveQoderSkillsDir(undefined, undefined, { HOME: linkHome });
    const seededDefault = buildSeededQoderSettings(null, [join(linkHome, '.qoder')]);

    expect(spawnEnvDefault.QODER_CONFIG_DIR).toBe(expectedDefaultConfigDir);
    expect(skillsDirDefault).toBe(join(expectedDefaultConfigDir, 'skills'));
    expect(seededDefault).toEqual({
      permissions: { trustDirectories: [expectedDefaultConfigDir] },
    });

    // 2. Explicit ~/custom-qoder under symlinked $HOME (non-existent multi-level descendant & existing transcript)
    const customConfigRel = '~/nested/custom-qoder';
    const expectedCustomConfigDir = join(canonicalRealHome, 'nested', 'custom-qoder');

    // Before creation: qodercli and qoder-isolated-home still agree via deepest-existing-ancestor canonicalization.
    expect(buildQoderSpawnEnv({ QODER_CONFIG_DIR: customConfigRel }, undefined, { HOME: linkHome }))
      .toEqual({ QODER_CONFIG_DIR: expectedCustomConfigDir });
    expect(resolveQoderSkillsDir({ QODER_CONFIG_DIR: customConfigRel }, undefined, { HOME: linkHome }))
      .toBe(join(expectedCustomConfigDir, 'skills'));
    expect(buildSeededQoderSettings(null, [join(linkHome, 'nested', 'custom-qoder')]))
      .toEqual({ permissions: { trustDirectories: [expectedCustomConfigDir] } });

    // After creating a transcript in the custom dir and in default ~/.qoder:
    // qoder-launch-home agrees with qodercli and qoder-isolated-home.
    const customSessionId = 'qoder-parity-custom-1';
    const customProjectDir = join(realHome, 'nested', 'custom-qoder', 'projects', qoderProjectSlug(workDir));
    mkdirSync(customProjectDir, { recursive: true });
    writeFileSync(
      join(customProjectDir, `${customSessionId}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: workDir, message: { role: 'user', content: 'hi' } })}\n`,
      'utf8',
    );

    const makeSession = (cliSessionId: string): DaemonSession['session'] => ({
      sessionId: `sess_${cliSessionId}`,
      cliId: 'qodercli',
      cliSessionId,
      workingDir: workDir,
      backendType: 'pty',
      sandbox: false,
    } as DaemonSession['session']);

    const launchResolvedCustom = qoderLocalResumeConfigDirForSession({
      larkAppId: 'cli_parity',
      session: makeSession(customSessionId),
      sessionDataDir,
      baseEnv: { HOME: linkHome },
      env: { QODER_CONFIG_DIR: customConfigRel },
    });
    expect(launchResolvedCustom).toBe(expectedCustomConfigDir);

    // Default host ~/.qoder under symlinked $HOME: recognized as default host root (returns undefined).
    const defaultSessionId = 'qoder-parity-default-1';
    const defaultProjectDir = join(realHome, '.qoder', 'projects', qoderProjectSlug(workDir));
    mkdirSync(defaultProjectDir, { recursive: true });
    writeFileSync(
      join(defaultProjectDir, `${defaultSessionId}.jsonl`),
      `${JSON.stringify({ type: 'user', cwd: workDir, message: { role: 'user', content: 'hi' } })}\n`,
      'utf8',
    );

    const launchResolvedDefault = qoderLocalResumeConfigDirForSession({
      larkAppId: 'cli_parity',
      session: makeSession(defaultSessionId),
      sessionDataDir,
      baseEnv: { HOME: linkHome },
    });
    expect(launchResolvedDefault).toBeUndefined();
  });

  it('preserves symlinked leaf in buildQoderSpawnEnv while canonicalizing symlinked $HOME parent', () => {
    const root = makeTempDir();
    const realHome = join(root, 'real-home');
    const linkHome = join(root, 'link-home');
    const outsideTarget = join(root, 'outside-qoder');
    mkdirSync(realHome, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    symlinkSync(realHome, linkHome);
    symlinkSync(outsideTarget, join(realHome, '.qoder'));

    const canonicalRealHome = realpathSync(realHome);
    const spawnEnv = buildQoderSpawnEnv(undefined, undefined, { HOME: linkHome });
    // Parent `$HOME` is canonicalized, leaf `.qoder` is preserved (NOT dereferenced to outsideTarget).
    expect(spawnEnv.QODER_CONFIG_DIR).toBe(join(canonicalRealHome, '.qoder'));
    expect(spawnEnv.QODER_CONFIG_DIR).not.toBe(realpathSync(outsideTarget));
  });
});
