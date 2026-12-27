import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { LocalCopyError, isLocalCopyError } from '../src/core/skills/local-copy-error.js';
import { skillRegistryPath } from '../src/core/skills/registry-paths.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { __testOnly_setLocalSkillCopyOps, __testOnly_setStoreTreeRemovalOps, buildSkillInstallAuditSummary, discoverLocalSkillCandidates, installLocalSkill, installLocalSkillCopies, installLocalSkillCopiesAsync, installLocalSkillLinks, readInstalledSkillContent, readSkillRegistry, removeInstalledSkill, removeInstalledSkills, saveInstalledSkillContent, sweepStoreTrash, updateInstalledSkill, updateInstalledSkillAsync } from '../src/services/skill-registry-store.js';

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeTreeWritableForTeardown(root: string): void {
  if (!existsSync(root)) return;
  const stat = lstatSync(root);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(root, (stat.mode & 0o777) | 0o700);
    for (const entry of readdirSync(root)) {
      makeTreeWritableForTeardown(join(root, entry));
    }
  } else if (stat.isFile()) {
    chmodSync(root, (stat.mode & 0o777) | 0o600);
  }
}

describe('skill registry store', () => {
  let home: string;
  let src: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-skill-home-'));
    src = mkdtempSync(join(tmpdir(), 'botmux-skill-src-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    __testOnly_setStoreTreeRemovalOps(undefined);
    __testOnly_setLocalSkillCopyOps(undefined);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    makeTreeWritableForTeardown(src);
    rmSync(src, { recursive: true, force: true });
  });

  it('does not expose Object prototype properties as installed skills', () => {
    const skills = readSkillRegistry().skills;

    expect(Object.hasOwn(skills, 'constructor')).toBe(false);
    expect(skills.constructor).toBeUndefined();
  });

  it('discovers direct children when the supplied source is a native skills root', () => {
    const skillsRoot = join(src, '.claude', 'skills');
    write(join(skillsRoot, 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n# Deploy');
    write(join(skillsRoot, 'review', 'SKILL.md'), '---\nname: review\n---\n# Review');
    write(join(skillsRoot, 'not-a-skill', 'README.md'), '# Ignore');

    const discovery = discoverLocalSkillCandidates(skillsRoot);

    expect(discovery.skills.map(skill => [skill.name, skill.path])).toEqual([
      ['deploy', 'deploy'],
      ['review', 'review'],
    ]);
  });

  it('installs a local copy into the botmux store and records registry metadata', () => {
    write(join(src, 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n# Deploy');

    const pkg = installLocalSkill(join(src, 'deploy'), { link: false });

    expect(pkg.name).toBe('deploy');
    expect(pkg.rootDir).toContain(join('.botmux', 'skills', 'store', 'deploy'));
    expect(readSkillRegistry().skills.deploy.name).toBe('deploy');
    expect(readFileSync(skillRegistryPath(), 'utf-8')).toContain('local-copy');
  });

  it('builds a static audit summary without following or executing resources', () => {
    const skillDir = join(src, 'complex');
    write(join(skillDir, 'SKILL.md'), '---\nname: complex\nversion: 1.2.3\n---\n# Complex');
    write(join(skillDir, 'bin', 'delivery'), '#!/usr/bin/env bash\nexit 99\n');
    write(join(skillDir, 'scripts', 'helper.py'), '#!/usr/bin/python3\nraise SystemExit(98)\n');
    chmodSync(join(skillDir, 'bin', 'delivery'), 0o755);
    chmodSync(join(skillDir, 'scripts', 'helper.py'), 0o755);
    symlinkSync('../SKILL.md', join(skillDir, 'references-link'));
    // Audit a linked fixture: copy installation deliberately materializes safe
    // links and rejects broken/out-of-root links before publication.
    const pkg = installLocalSkill(skillDir, { link: true });

    expect(buildSkillInstallAuditSummary(pkg)).toMatchObject({
      name: 'complex',
      sourceType: 'local-link',
      version: '1.2.3',
      files: 3,
      directories: 2,
      symlinks: 1,
      executables: ['bin/delivery', 'scripts/helper.py'],
      executablesTruncated: false,
      runtimes: ['bash', 'python3'],
    });
  });

  it('installs a local link without copying files', () => {
    write(join(src, 'review', 'SKILL.md'), '---\nname: review\n---\n# Review');

    const pkg = installLocalSkill(join(src, 'review'), { link: true });

    expect(pkg.rootDir).toBe(realpathSync(join(src, 'review')));
    expect(readSkillRegistry().skills.review.source.type).toBe('local-link');
  });

  it('installs multiple local links with one registry write path', () => {
    write(join(src, 'api', 'SKILL.md'), '---\nname: api\n---\n# API');
    write(join(src, 'docs', 'SKILL.md'), '---\nname: docs\n---\n# Docs');

    const packages = installLocalSkillLinks([join(src, 'api'), join(src, 'docs')]);
    const registry = readSkillRegistry();

    expect(packages.map(pkg => pkg.name).sort()).toEqual(['api', 'docs']);
    expect(registry.skills.api.source).toMatchObject({ type: 'local-link', path: join(src, 'api') });
    expect(registry.skills.docs.source).toMatchObject({ type: 'local-link', path: join(src, 'docs') });
    expect(registry.skills.api.rootDir).toBe(realpathSync(join(src, 'api')));
    expect(registry.skills.docs.rootDir).toBe(realpathSync(join(src, 'docs')));
  });

  it('collapses same-named local links to one entry (last wins) without duplicating the result', () => {
    // The discovery dialog can surface the same skill name under multiple CLI
    // roots (e.g. botmux's own builtin skills live in every CLI's skillsDir).
    // Selecting both must not write twice nor return a duplicate package.
    write(join(src, 'codex', 'send', 'SKILL.md'), '---\nname: send\ndescription: from codex\n---\n# Send');
    write(join(src, 'claude', 'send', 'SKILL.md'), '---\nname: send\ndescription: from claude\n---\n# Send');

    const packages = installLocalSkillLinks([join(src, 'codex', 'send'), join(src, 'claude', 'send')]);
    const registry = readSkillRegistry();

    expect(packages.map(pkg => pkg.name)).toEqual(['send']); // deduped — not ['send','send']
    // Last selection wins for the surviving registry entry's path.
    expect(registry.skills.send.source).toMatchObject({ type: 'local-link', path: join(src, 'claude', 'send') });
    expect(registry.skills.send.rootDir).toBe(realpathSync(join(src, 'claude', 'send')));
  });

  it('aborts the whole batch and names the offending dir when a source is invalid', () => {
    write(join(src, 'good', 'SKILL.md'), '---\nname: good\n---\n# Good');
    const missing = join(src, 'gone'); // no SKILL.md

    expect(() => installLocalSkillLinks([join(src, 'good'), missing])).toThrow(new RegExp(`local_link_failed:.*gone`));
    // All-or-nothing: nothing registered when any source fails.
    expect(readSkillRegistry().skills.good).toBeUndefined();
  });

  it('removes the registry entry and store copy for local-copy installs', () => {
    write(join(src, 'cleanup', 'SKILL.md'), '---\nname: cleanup\n---\n# Cleanup');
    const pkg = installLocalSkill(join(src, 'cleanup'), { link: false });

    const result = removeInstalledSkill('cleanup');

    expect(result).toEqual({ ok: true });
    expect(readSkillRegistry().skills.cleanup).toBeUndefined();
    expect(() => readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toThrow();
  });

  it('removes a batch with one registry mutation and preserves linked source directories', () => {
    write(join(src, 'copy', 'SKILL.md'), '---\nname: copy\n---\n# Copy');
    write(join(src, 'linked', 'SKILL.md'), '---\nname: linked\n---\n# Linked');
    const copied = installLocalSkill(join(src, 'copy'), { link: false });
    const linked = installLocalSkill(join(src, 'linked'), { link: true });

    const result = removeInstalledSkills(['copy', 'linked', 'copy']);

    expect(result).toEqual({ ok: true, removed: ['copy', 'linked'] });
    expect(readSkillRegistry().skills).toEqual({});
    expect(() => readFileSync(join(copied.rootDir, 'SKILL.md'), 'utf-8')).toThrow();
    expect(readFileSync(join(linked.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: linked');
  });

  it('frees the skill rootDir synchronously (rename) and unlinks the tree in the background', async () => {
    write(join(src, 'bulky', 'SKILL.md'), '---\nname: bulky\n---\n# Bulky');
    // A few files so the tree is more than an empty dir — the point is that the
    // caller returns before these are unlinked.
    write(join(src, 'bulky', 'a', 'one.txt'), 'one');
    write(join(src, 'bulky', 'a', 'two.txt'), 'two');
    const pkg = installLocalSkill(join(src, 'bulky'), { link: false });
    const storeDir = join(home, '.botmux', 'skills', 'store');

    const result = removeInstalledSkill('bulky');

    // Synchronous guarantees: registry entry gone AND rootDir no longer resolves
    // (renamed away) the instant removeInstalledSkill returns.
    expect(result).toEqual({ ok: true });
    expect(readSkillRegistry().skills.bulky).toBeUndefined();
    expect(() => readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toThrow();

    // The tree is briefly a `.trash-*` sibling, then the background unlink drains
    // it. Poll rather than assume timing.
    await vi.waitFor(() => {
      const leftovers = readdirSync(storeDir);
      expect(leftovers.filter(name => name.startsWith('.trash-'))).toEqual([]);
      expect(leftovers).toEqual([]);
    }, { timeout: 2000, interval: 25 });
  });

  it('sweepStoreTrash reclaims a leftover .trash-* dir from an interrupted unlink', async () => {
    const storeDir = join(home, '.botmux', 'skills', 'store');
    // Simulate an interrupted background unlink: a `.trash-*` dir left on disk.
    const orphan = join(storeDir, '.trash-deadbeefdeadbeef');
    write(join(orphan, 'video', 'big.bin'), 'x'.repeat(4096));

    sweepStoreTrash();

    await vi.waitFor(() => {
      expect(existsSync(orphan)).toBe(false);
    }, { timeout: 2000, interval: 25 });
    // A real installed skill (no .trash- prefix) must never be swept.
    write(join(src, 'keeper', 'SKILL.md'), '---\nname: keeper\n---\n# Keeper');
    const kept = installLocalSkill(join(src, 'keeper'), { link: false });
    sweepStoreTrash();
    await new Promise(r => setTimeout(r, 50));
    expect(readFileSync(join(kept.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: keeper');
  });

  it('keeps the registry and tree intact when staging rename fails', () => {
    write(join(src, 'bulky', 'SKILL.md'), '---\nname: bulky\n---\n# Bulky');
    const pkg = installLocalSkill(join(src, 'bulky'), { link: false });
    const renameError = new Error('rename denied');
    __testOnly_setStoreTreeRemovalOps({
      rename: () => { throw renameError; },
      removeAsync: async () => undefined,
    });

    expect(removeInstalledSkill('bulky')).toEqual({ ok: false, reason: 'skill_tree_remove_failed' });
    expect(readSkillRegistry().skills.bulky).toBeDefined();
    expect(readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: bulky');
  });

  it('rolls back earlier staged trees when a later batch rename fails', () => {
    write(join(src, 'one', 'SKILL.md'), '---\nname: one\n---\n# One');
    write(join(src, 'two', 'SKILL.md'), '---\nname: two\n---\n# Two');
    const one = installLocalSkill(join(src, 'one'), { link: false });
    const two = installLocalSkill(join(src, 'two'), { link: false });
    let forwardRenames = 0;
    __testOnly_setStoreTreeRemovalOps({
      rename: (from, to) => {
        if (!from.includes('.trash-') && ++forwardRenames === 2) throw new Error('second rename denied');
        renameSync(from, to);
      },
      removeAsync: async () => undefined,
    });

    expect(removeInstalledSkills(['one', 'two'])).toEqual({ ok: false, reason: 'skill_tree_remove_failed' });
    expect(readSkillRegistry().skills.one).toBeDefined();
    expect(readSkillRegistry().skills.two).toBeDefined();
    expect(readFileSync(join(one.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: one');
    expect(readFileSync(join(two.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: two');
  });

  it('keeps the whole batch when any requested skill is missing', () => {
    write(join(src, 'keep', 'SKILL.md'), '---\nname: keep\n---\n# Keep');
    installLocalSkill(join(src, 'keep'), { link: true });

    expect(removeInstalledSkills(['keep', 'missing'])).toEqual({
      ok: false,
      reason: 'skill_not_installed',
      missing: ['missing'],
    });
    expect(readSkillRegistry().skills.keep).toBeDefined();
  });

  it('keeps prior registry and installed trees when a later staged copy fails', () => {
    const alphaSource = join(src, 'alpha');
    const betaSource = join(src, 'beta');
    write(join(alphaSource, 'SKILL.md'), '---\nname: alpha\n---\n# OLD ALPHA');
    write(join(betaSource, 'SKILL.md'), '---\nname: beta\n---\n# OLD BETA');
    const alpha = installLocalSkill(alphaSource, { link: false });
    const beta = installLocalSkill(betaSource, { link: false });
    const registryBefore = readFileSync(skillRegistryPath(), 'utf-8');
    write(join(alphaSource, 'SKILL.md'), '---\nname: alpha\n---\n# NEW ALPHA');

    __testOnly_setLocalSkillCopyOps({
      copySync: (sourceDir, targetDir) => {
        cpSync(sourceDir, targetDir, { recursive: true, dereference: true });
        if (sourceDir === realpathSync(betaSource)) {
          throw Object.assign(new Error('injected source EACCES'), { code: 'EACCES' });
        }
      },
    });

    expect(() => installLocalSkillCopies([alphaSource, betaSource])).toThrow(/EACCES/);
    expect(readFileSync(skillRegistryPath(), 'utf-8')).toBe(registryBefore);
    expect(readFileSync(join(alpha.rootDir, 'SKILL.md'), 'utf-8')).toContain('OLD ALPHA');
    expect(readFileSync(join(beta.rootDir, 'SKILL.md'), 'utf-8')).toContain('OLD BETA');
    expect(readdirSync(dirname(alpha.rootDir)).filter(name => name.startsWith('.copy-staging-') || name.startsWith('.trash-'))).toEqual([]);
  });

  it('restores every old tree and the registry when a commit rename fails', () => {
    const alphaSource = join(src, 'alpha');
    const betaSource = join(src, 'beta');
    write(join(alphaSource, 'SKILL.md'), '---\nname: alpha\n---\n# OLD ALPHA');
    write(join(betaSource, 'SKILL.md'), '---\nname: beta\n---\n# OLD BETA');
    const alpha = installLocalSkill(alphaSource, { link: false });
    const beta = installLocalSkill(betaSource, { link: false });
    const registryBefore = readFileSync(skillRegistryPath(), 'utf-8');
    write(join(alphaSource, 'SKILL.md'), '---\nname: alpha\n---\n# NEW ALPHA');
    write(join(betaSource, 'SKILL.md'), '---\nname: beta\n---\n# NEW BETA');

    let finalRenames = 0;
    __testOnly_setLocalSkillCopyOps({
      renameSync: (from, to) => {
        if (from.includes('.copy-staging-') && !to.includes('.copy-staging-')) {
          finalRenames++;
          if (finalRenames === 2) throw new Error('injected commit rename failure');
        }
        renameSync(from, to);
      },
    });

    expect(() => installLocalSkillCopies([alphaSource, betaSource])).toThrow(/commit rename failure/);
    expect(finalRenames).toBe(2);
    expect(readFileSync(skillRegistryPath(), 'utf-8')).toBe(registryBefore);
    expect(readFileSync(join(alpha.rootDir, 'SKILL.md'), 'utf-8')).toContain('OLD ALPHA');
    expect(readFileSync(join(beta.rootDir, 'SKILL.md'), 'utf-8')).toContain('OLD BETA');
    expect(readdirSync(dirname(alpha.rootDir)).filter(name => name.startsWith('.copy-staging-') || name.startsWith('.trash-'))).toEqual([]);
  });

  it('materializes a root link and in-root resource links into an independent single copy', () => {
    const actualRoot = join(src, 'actual-root');
    const rootLink = join(src, 'root-link');
    write(join(actualRoot, 'SKILL.md'), '---\nname: rooted\n---\n# Rooted');
    write(join(actualRoot, 'references', 'local.txt'), 'local resource');
    symlinkSync('local.txt', join(actualRoot, 'references', 'relative.txt'));
    symlinkSync(join(actualRoot, 'references', 'local.txt'), join(actualRoot, 'references', 'absolute.txt'));
    symlinkSync(actualRoot, rootLink);

    const pkg = installLocalSkill(rootLink, { link: false });

    expect(pkg.rootDir).toContain(join('.botmux', 'skills', 'store', 'rooted'));
    expect(pkg.rootDir).not.toBe(realpathSync(actualRoot));
    expect(lstatSync(pkg.rootDir).isSymbolicLink()).toBe(false);
    for (const name of ['relative.txt', 'absolute.txt']) {
      expect(lstatSync(join(pkg.rootDir, 'references', name)).isSymbolicLink()).toBe(false);
    }
    expect(pkg.source).toMatchObject({ type: 'local-copy', originalPath: rootLink });
    rmSync(actualRoot, { recursive: true, force: true });
    expect(readFileSync(join(pkg.rootDir, 'references', 'relative.txt'), 'utf-8')).toBe('local resource');
    expect(readFileSync(join(pkg.rootDir, 'references', 'absolute.txt'), 'utf-8')).toBe('local resource');
    expect(readSkillRegistry().skills.rooted.rootDir).toBe(pkg.rootDir);
  });

  it('uses the same materialization and publication contract through the async copy entry', async () => {
    const sourceDir = join(src, 'async-skill');
    write(join(sourceDir, 'SKILL.md'), '---\nname: async-skill\n---\n# Async');
    write(join(sourceDir, 'references', 'local.txt'), 'async resource');
    symlinkSync('local.txt', join(sourceDir, 'references', 'alias.txt'));

    mkdirSync(dirname(skillRegistryPath()), { recursive: true });
    let lockHeld = false;
    const blocker = withFileLock(join(dirname(skillRegistryPath()), 'registry-operation'), async () => {
      lockHeld = true;
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    await vi.waitFor(() => expect(lockHeld).toBe(true));
    const pkg = (await installLocalSkillCopiesAsync([sourceDir]))[0]!;
    await blocker;

    expect(lstatSync(join(pkg.rootDir, 'references', 'alias.txt')).isSymbolicLink()).toBe(false);
    rmSync(sourceDir, { recursive: true, force: true });
    expect(readFileSync(join(pkg.rootDir, 'references', 'alias.txt'), 'utf-8')).toBe('async resource');
    expect(readSkillRegistry().skills['async-skill'].rootDir).toBe(pkg.rootDir);
  });

  it('rejects escaping, broken, and cyclic links before touching the store or registry', () => {
    const outside = join(src, 'outside');
    write(join(outside, 'SKILL.md'), '---\nname: outside\n---\n# Outside');
    write(join(src, 'shared.txt'), 'shared');
    symlinkSync(join(src, 'shared.txt'), join(outside, 'shared-link.txt'));

    const broken = join(src, 'broken');
    write(join(broken, 'SKILL.md'), '---\nname: broken\n---\n# Broken');
    symlinkSync(join(broken, 'missing.txt'), join(broken, 'broken-link.txt'));

    const cyclic = join(src, 'cyclic');
    write(join(cyclic, 'SKILL.md'), '---\nname: cyclic\n---\n# Cyclic');
    write(join(cyclic, 'sub', 'file.txt'), 'file');
    symlinkSync('..', join(cyclic, 'sub', 'loop'));

    expect(() => installLocalSkillCopies([outside])).toThrow(/local_skill_symlink_outside_source/);
    expect(() => installLocalSkillCopies([broken])).toThrow(/local_skill_symlink_unresolvable/);
    expect(() => installLocalSkillCopies([cyclic])).toThrow(/local_skill_symlink_cycle/);
    const registry = readSkillRegistry();
    for (const name of ['outside', 'broken', 'cyclic']) {
      expect(registry.skills[name]).toBeUndefined();
      expect(existsSync(join(home, '.botmux', 'skills', 'store', name))).toBe(false);
    }
  });

  it('rejects reinstalling a local copy from its own store target without deleting it', () => {
    write(join(src, 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n# Deploy');
    const pkg = installLocalSkill(join(src, 'deploy'), { link: false });

    let caught: unknown;
    try {
      installLocalSkill(pkg.rootDir, { link: false });
    } catch (err) {
      caught = err;
    }
    expect(isLocalCopyError(caught)).toBe(true);
    const err = caught as LocalCopyError;
    expect(err.stage).toBe('prepare');
    expect(err.code).toBe('local_skill_source_overlaps_store_target');
    expect(err.message).toMatch(/local_skill_source_overlaps_store_target/);
    expect(err.message).not.toContain(home);
    expect(readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toContain('name: deploy');
    expect(readSkillRegistry().skills.deploy.rootDir).toBe(pkg.rootDir);
  });

  for (const mode of ['sync', 'async'] as const) {
    it(`normalizes read-only 0o555 dirs and 0o444 files on ${mode} copy so edits, updates, and cleanup never hit EACCES`, async () => {
      const roSource = join(src, `ro-${mode}`);
      const skillName = `ro-${mode}`;
      write(join(roSource, 'SKILL.md'), `---\nname: ${skillName}\n---\n# V1`);
      write(join(roSource, 'references', 'guide.md'), 'guide v1');
      write(join(roSource, 'bin', 'run.sh'), '#!/bin/sh\necho ok\n');
      chmodSync(join(roSource, 'SKILL.md'), 0o444);
      chmodSync(join(roSource, 'references', 'guide.md'), 0o444);
      chmodSync(join(roSource, 'bin', 'run.sh'), 0o555);
      chmodSync(join(roSource, 'references'), 0o555);
      chmodSync(join(roSource, 'bin'), 0o555);
      chmodSync(roSource, 0o555);

      const pkg = mode === 'sync'
        ? installLocalSkill(roSource, { link: false })
        : (await installLocalSkillCopiesAsync([roSource]))[0]!;
      const storeDir = dirname(pkg.rootDir);

      // Copied directories must be owner rwx (0o700) without setuid/setgid,
      // and copied files must be owner rw (0o600) while preserving executable bits.
      expect(statSync(pkg.rootDir).mode & 0o6700).toBe(0o700);
      expect(statSync(join(pkg.rootDir, 'references')).mode & 0o6700).toBe(0o700);
      expect(statSync(join(pkg.rootDir, 'SKILL.md')).mode & 0o6600).toBe(0o600);
      expect(statSync(join(pkg.rootDir, 'references', 'guide.md')).mode & 0o6600).toBe(0o600);
      expect(statSync(join(pkg.rootDir, 'bin', 'run.sh')).mode & 0o777).toBe(0o755);

      // Managed copy must remain editable through the content service.
      const readRes = readInstalledSkillContent(skillName);
      expect(readRes.ok).toBe(true);
      if (readRes.ok) {
        expect(readRes.editable).toBe(true);
        const saveRes = saveInstalledSkillContent(skillName, {
          content: `---\nname: ${skillName}\n---\n# Edited`,
          expectedRevision: readRes.revision,
        });
        expect(saveRes.ok).toBe(true);
      }

      // Overwrite/update from the still-read-only source and verify trash drains cleanly.
      const updateRes = mode === 'sync'
        ? updateInstalledSkill(skillName)
        : await updateInstalledSkillAsync(skillName);
      expect(updateRes.ok).toBe(true);
      expect(readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toContain('# V1');
      await vi.waitFor(() => {
        expect(readdirSync(storeDir).filter(name => name.startsWith('.trash-'))).toEqual([]);
      }, { timeout: 2000, interval: 25 });

      // Remove and verify background unlink drains without EACCES leftovers.
      expect(removeInstalledSkill(skillName)).toEqual({ ok: true });
      await vi.waitFor(() => {
        expect(readdirSync(storeDir)).toEqual([]);
      }, { timeout: 2000, interval: 25 });
    });
  }

  it('cleans up staging containing already-copied read-only source subdirs when a later entry fails', () => {
    const partialSource = join(src, 'partial-ro');
    write(join(partialSource, 'SKILL.md'), '---\nname: partial-ro\n---\n# Partial');
    write(join(partialSource, 'a-readonly', 'note.txt'), 'locked');
    chmodSync(join(partialSource, 'a-readonly', 'note.txt'), 0o444);
    chmodSync(join(partialSource, 'a-readonly'), 0o555);
    symlinkSync(join(partialSource, 'missing.txt'), join(partialSource, 'z-broken-link.txt'));

    let caught: unknown;
    try {
      installLocalSkillCopies([partialSource]);
    } catch (err) {
      caught = err;
    }

    expect(isLocalCopyError(caught)).toBe(true);
    const err = caught as LocalCopyError;
    expect(err.stage).toBe('copy');
    expect(err.code).toBe('local_skill_symlink_unresolvable');
    expect(err.sourceLabel).toBe('partial-ro');
    expect(err.relativePath).toBe('z-broken-link.txt');
    expect(err.message).not.toContain(src);
    expect(err.message).not.toContain(home);
    expect(JSON.stringify(err.toDiagnostic())).not.toContain(src);
    expect(JSON.stringify(err.toDiagnostic())).not.toContain(home);

    const storeDir = join(home, '.botmux', 'skills', 'store');
    expect(readdirSync(storeDir).filter(name => name.startsWith('.copy-staging-'))).toEqual([]);
  });

  it('reclaims pre-existing read-only store trees during update and removal without leaving .trash-* behind', async () => {
    const source = join(src, 'legacy-ro');
    write(join(source, 'SKILL.md'), '---\nname: legacy-ro\n---\n# V1');
    write(join(source, 'sub', 'data.txt'), 'v1');
    const pkg = installLocalSkill(source, { link: false });
    const storeDir = dirname(pkg.rootDir);

    // Simulate a legacy install whose store tree was left read-only (0o555/0o444).
    chmodSync(join(pkg.rootDir, 'sub', 'data.txt'), 0o444);
    chmodSync(join(pkg.rootDir, 'sub'), 0o555);
    chmodSync(join(pkg.rootDir, 'SKILL.md'), 0o444);
    chmodSync(pkg.rootDir, 0o555);

    write(join(source, 'SKILL.md'), '---\nname: legacy-ro\n---\n# V2');
    const updated = await updateInstalledSkillAsync('legacy-ro');
    expect(updated.ok).toBe(true);
    expect(readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toContain('# V2');
    await vi.waitFor(() => {
      expect(readdirSync(storeDir).filter(name => name.startsWith('.trash-'))).toEqual([]);
    }, { timeout: 2000, interval: 25 });

    // Lock the installed tree again and confirm removeInstalledSkill drains trash cleanly.
    chmodSync(join(pkg.rootDir, 'sub', 'data.txt'), 0o444);
    chmodSync(join(pkg.rootDir, 'sub'), 0o555);
    chmodSync(pkg.rootDir, 0o555);
    expect(removeInstalledSkill('legacy-ro')).toEqual({ ok: true });
    await vi.waitFor(() => {
      expect(readdirSync(storeDir)).toEqual([]);
    }, { timeout: 2000, interval: 25 });
  });

  it('emits structured, path-redacted LocalCopyError diagnostics across prepare, copy, validate, and commit stages', async () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

    // 1. copy stage: permission denied with relative path and errno (both sync and async)
    const lockedSource = join(src, 'locked');
    write(join(lockedSource, 'SKILL.md'), '---\nname: locked\n---\n# Locked');
    write(join(lockedSource, 'nested', 'secret.txt'), 'top-secret');
    if (!isRoot) {
      chmodSync(join(lockedSource, 'nested', 'secret.txt'), 0o000);
    } else {
      __testOnly_setLocalSkillCopyOps({
        copySync: () => {
          throw new LocalCopyError({
            code: 'local_copy_permission_denied',
            stage: 'copy',
            relativePath: 'nested/secret.txt',
            errno: 'EACCES',
          });
        },
        copyAsync: async () => {
          throw new LocalCopyError({
            code: 'local_copy_permission_denied',
            stage: 'copy',
            relativePath: 'nested/secret.txt',
            errno: 'EACCES',
          });
        },
      });
    }

    for (const run of [
      () => Promise.resolve().then(() => installLocalSkillCopies([lockedSource])),
      () => installLocalSkillCopiesAsync([lockedSource]),
    ]) {
      let caught: unknown;
      try {
        await run();
      } catch (err) {
        caught = err;
      }
      expect(isLocalCopyError(caught)).toBe(true);
      const err = caught as LocalCopyError;
      expect(err.stage).toBe('copy');
      expect(err.code).toBe('local_copy_permission_denied');
      expect(err.errno).toBe('EACCES');
      expect(err.sourceLabel).toBe('locked');
      expect(err.relativePath).toBe('nested/secret.txt');
      expect(err.message.startsWith('local_copy_failed:')).toBe(true);
      expect(err.message).not.toContain(src);
      expect(err.message).not.toContain(home);
      expect(JSON.stringify(err.toDiagnostic())).not.toContain(src);
      expect(JSON.stringify(err.toDiagnostic())).not.toContain(home);
    }
    __testOnly_setLocalSkillCopyOps(undefined);

    // 2. prepare stage: missing SKILL.md without leaking absolute source dir
    const emptySource = join(src, 'no-manifest');
    mkdirSync(emptySource, { recursive: true });
    let prepareErr: unknown;
    try {
      installLocalSkillCopies([emptySource]);
    } catch (err) {
      prepareErr = err;
    }
    expect(isLocalCopyError(prepareErr)).toBe(true);
    expect((prepareErr as LocalCopyError).toDiagnostic()).toMatchObject({
      stage: 'prepare',
      code: 'local_skill_missing_manifest',
      sourceLabel: 'no-manifest',
    });
    expect((prepareErr as LocalCopyError).message).not.toContain(src);

    // 3. validate stage: staged SKILL.md identity mismatch
    const mutatingSource = join(src, 'mutating');
    write(join(mutatingSource, 'SKILL.md'), '---\nname: mutating\n---\n# Original');
    __testOnly_setLocalSkillCopyOps({
      copySync: (_sourceDir, targetDir) => {
        write(join(targetDir, 'SKILL.md'), '---\nname: hijacked\n---\n# Hijacked');
      },
    });
    let validateErr: unknown;
    try {
      installLocalSkillCopies([mutatingSource]);
    } catch (err) {
      validateErr = err;
    }
    expect(isLocalCopyError(validateErr)).toBe(true);
    expect((validateErr as LocalCopyError).toDiagnostic()).toMatchObject({
      stage: 'validate',
      code: 'local_skill_identity_changed',
      sourceLabel: 'mutating',
      detail: 'mutating->hijacked',
    });
    expect((validateErr as LocalCopyError).message).not.toContain(src);
    expect((validateErr as LocalCopyError).message).not.toContain(home);
    __testOnly_setLocalSkillCopyOps(undefined);

    // 4. commit stage: rename failure redacts store paths
    const commitSource = join(src, 'commit-fail');
    write(join(commitSource, 'SKILL.md'), '---\nname: commit-fail\n---\n# Commit');
    __testOnly_setLocalSkillCopyOps({
      renameSync: (from, to) => {
        throw Object.assign(
          new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`),
          { code: 'EACCES' },
        );
      },
    });
    let commitErr: unknown;
    try {
      installLocalSkillCopies([commitSource]);
    } catch (err) {
      commitErr = err;
    }
    expect(isLocalCopyError(commitErr)).toBe(true);
    expect((commitErr as LocalCopyError).toDiagnostic()).toMatchObject({
      stage: 'commit',
      code: 'local_copy_permission_denied',
      sourceLabel: 'commit-fail',
      errno: 'EACCES',
    });
    expect((commitErr as LocalCopyError).message).not.toContain(home);
    expect((commitErr as LocalCopyError).message).not.toContain(src);
  });

  it('updates local-copy and local-link skills asynchronously without hitting skill_registry_busy under concurrent async lock', async () => {
    const copySource = join(src, 'async-copy-update');
    const linkSource = join(src, 'async-link-update');
    const holderSource = join(src, 'async-holder');
    write(join(copySource, 'SKILL.md'), '---\nname: async-copy-update\n---\n# V1');
    write(join(linkSource, 'SKILL.md'), '---\nname: async-link-update\n---\n# Link V1');
    write(join(holderSource, 'SKILL.md'), '---\nname: async-holder\n---\n# Holder');
    const copied = installLocalSkill(copySource, { link: false });
    installLocalSkill(linkSource, { link: true });

    write(join(copySource, 'SKILL.md'), '---\nname: async-copy-update\n---\n# V2');
    write(join(linkSource, 'SKILL.md'), '---\nname: async-link-update\ndescription: updated\n---\n# Link V2');

    let copyUpdatePromise: Promise<{ ok: true; skill: unknown } | { ok: false; reason: string }> | undefined;
    let linkUpdatePromise: Promise<{ ok: true; skill: unknown } | { ok: false; reason: string }> | undefined;
    __testOnly_setLocalSkillCopyOps({
      beforeRegistryWrite: () => {
        if (!copyUpdatePromise) {
          // Trigger both updates while an in-process async registry lock is held.
          // Synchronous fallback here would throw `skill_registry_busy`.
          copyUpdatePromise = updateInstalledSkillAsync('async-copy-update');
          linkUpdatePromise = updateInstalledSkillAsync('async-link-update');
        }
      },
    });

    await installLocalSkillCopiesAsync([holderSource]);
    const [copyResult, linkResult] = await Promise.all([copyUpdatePromise!, linkUpdatePromise!]);

    expect(copyResult.ok).toBe(true);
    expect(linkResult.ok).toBe(true);
    expect(readFileSync(join(copied.rootDir, 'SKILL.md'), 'utf-8')).toContain('# V2');
    expect(readSkillRegistry().skills['async-link-update'].description).toBe('updated');
  });
});
