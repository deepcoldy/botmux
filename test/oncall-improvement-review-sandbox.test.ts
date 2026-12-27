import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewSandboxArgs, type ReviewSandboxInput } from '../src/services/oncall-improvement/review-sandbox.js';

function bwrapBindTargets(args: string[]): Array<{ flag: string; source: string; destination: string }> {
  const bindings: Array<{ flag: string; source: string; destination: string }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (flag === '--') break;
    if (flag === '--bind' || flag === '--ro-bind' || flag === '--ro-bind-try') {
      bindings.push({ flag, source: args[i + 1]!, destination: args[i + 2]! });
      i += 2;
    }
  }
  return bindings;
}

describe('reviewSandboxArgs security boundaries', () => {
  let root: string;
  let realHome: string;
  let linkHome: string;
  let hostHome: string;
  let botmuxRoot: string;
  let scratch: string;
  let profileCopy: string;
  let work: string;
  let bin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-review-sandbox-')));
    realHome = join(root, 'real-home');
    linkHome = join(root, 'link-home');
    hostHome = join(root, 'host-home');
    botmuxRoot = join(root, 'state');
    scratch = join(root, 'scratch');
    profileCopy = join(scratch, 'profile');
    work = join(scratch, 'work');
    bin = join(root, 'bin', 'cli');

    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome, 'dir');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(botmuxRoot, { recursive: true });
    mkdirSync(profileCopy, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(bin, '#!/bin/sh\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function isolatedInput(overrides: Partial<ReviewSandboxInput> = {}): ReviewSandboxInput {
    const defaultProfile = join(realHome, '.claude');
    mkdirSync(defaultProfile, { recursive: true });
    return {
      cliId: 'claude-code',
      executable: bin,
      home: realHome,
      botmuxRoot,
      scratch,
      profile: defaultProfile,
      profileCopy,
      work,
      isolated: {
        profileSource: defaultProfile,
        hostHome,
        executables: [],
      },
      ...overrides,
    };
  }

  describe('.pi multi-provider credential isolation', () => {
    it('blocks readOnly grants targeting ~/.pi and ~/.pi/agent credentials under home and hostHome', async () => {
      const piAgent = join(realHome, '.pi', 'agent');
      const hostPiAgent = join(hostHome, '.pi', 'agent');
      const safeDocs = join(realHome, 'safe-docs');
      const aliasToPi = join(root, 'pi-alias');
      mkdirSync(piAgent, { recursive: true });
      mkdirSync(hostPiAgent, { recursive: true });
      mkdirSync(safeDocs, { recursive: true });
      writeFileSync(join(piAgent, 'auth.json'), '{"openai":{"key":"secret"}}');
      writeFileSync(join(piAgent, 'models.json'), '{"providers":{}}');
      writeFileSync(join(hostPiAgent, 'auth.json'), '{"anthropic":{"key":"host-secret"}}');
      symlinkSync(piAgent, aliasToPi, 'dir');

      const args = await reviewSandboxArgs(isolatedInput({
        paths: {
          readOnly: [
            '~/.pi',
            '~/.pi/agent',
            '~/.pi/agent/auth.json',
            '~/.pi/agent/models.json',
            aliasToPi,
            join(hostHome, '.pi'),
            join(hostPiAgent, 'auth.json'),
            '~/safe-docs',
          ],
        },
      }));

      const roDestinations = bwrapBindTargets(args)
        .filter(b => b.flag === '--ro-bind')
        .map(b => b.destination);

      expect(roDestinations).toContain(safeDocs);
      expect(roDestinations.some(dest => dest.includes('/.pi') || dest === aliasToPi)).toBe(false);
    });

    it('blocks ~/.pi credential grants even when home is accessed through a symlink', async () => {
      const piAgent = join(realHome, '.pi', 'agent');
      mkdirSync(piAgent, { recursive: true });
      writeFileSync(join(piAgent, 'auth.json'), '{"openai":{"key":"secret"}}');

      const args = await reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, '.claude'),
        isolated: {
          profileSource: join(realHome, '.claude'),
          hostHome,
          executables: [],
        },
        paths: {
          readOnly: ['~/.pi/agent/auth.json', join(realHome, '.pi')],
        },
      }));

      const destinations = bwrapBindTargets(args).map(b => b.destination);
      expect(destinations.some(dest => dest.includes('/.pi'))).toBe(false);
    });
  });

  describe('symlink HOME and profile canonicalization', () => {
    it('treats profileSource === canonicalHome as home-profile: blocks blocked executables while allowing safe readOnly subdirs', async () => {
      const sshDir = join(realHome, '.ssh');
      const sshBin = join(sshDir, 'evil-bin');
      const safeDocs = join(realHome, 'docs');
      mkdirSync(sshDir, { recursive: true });
      mkdirSync(safeDocs, { recursive: true });
      writeFileSync(sshBin, '#!/bin/sh\n');

      // With symlinked HOME and canonical profileSource === realHome (legacy "~"),
      // an executable inside ~/.ssh must NOT be treated as "own" profile content.
      await expect(reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, '.claude'),
        executable: sshBin,
        isolated: {
          profileSource: realHome,
          hostHome,
          executables: [],
        },
      }))).rejects.toThrow('isolated_cli_unsupported');

      // Conversely, a safe subdirectory under HOME stays mountable, while HOME
      // itself and ~/.pi remain blocked.
      const piAgent = join(realHome, '.pi', 'agent');
      mkdirSync(piAgent, { recursive: true });
      writeFileSync(join(piAgent, 'auth.json'), '{}');

      const args = await reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, '.claude'),
        isolated: {
          profileSource: realHome,
          hostHome,
          executables: [],
        },
        paths: {
          readOnly: ['~', '~/docs', '~/.pi/agent/auth.json'],
        },
      }));

      const roDestinations = bwrapBindTargets(args)
        .filter(b => b.flag === '--ro-bind')
        .map(b => b.destination);
      expect(roDestinations).toContain(safeDocs);
      expect(roDestinations).not.toContain(realHome);
      expect(roDestinations).not.toContain(linkHome);
      expect(roDestinations.some(dest => dest.includes('/.pi'))).toBe(false);
    });

    it('filters readOnly grants overlapping a symlinked profile via either logical or canonical path', async () => {
      const realCustomProfile = join(realHome, 'custom-profile');
      const subDir = join(realCustomProfile, 'nested');
      const safeDocs = join(realHome, 'safe-docs');
      mkdirSync(subDir, { recursive: true });
      mkdirSync(safeDocs, { recursive: true });

      const args = await reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, 'custom-profile'),
        isolated: {
          profileSource: realHome,
          hostHome,
          executables: [],
        },
        paths: {
          readOnly: [
            '~/custom-profile',
            '~/custom-profile/nested',
            realCustomProfile,
            subDir,
            '~/safe-docs',
          ],
        },
      }));

      const roDestinations = bwrapBindTargets(args)
        .filter(b => b.flag === '--ro-bind')
        .map(b => b.destination);
      expect(roDestinations).toContain(safeDocs);
      expect(roDestinations.some(dest => dest.includes('custom-profile'))).toBe(false);
    });

    it('does not add a duplicate canonical executable mount inside a symlinked profile', async () => {
      const realProfile = join(realHome, '.claude');
      const wrapperDir = join(realProfile, 'bin');
      const realWrapper = join(wrapperDir, 'wrapper');
      const symlinkEntry = join(root, 'bin', 'claude-link');
      mkdirSync(wrapperDir, { recursive: true });
      writeFileSync(realWrapper, '#!/bin/sh\n');
      symlinkSync(realWrapper, symlinkEntry);

      const args = await reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, '.claude'),
        executable: symlinkEntry,
        isolated: {
          profileSource: realProfile,
          hostHome,
          executables: [],
        },
      }));

      const roBindings = bwrapBindTargets(args).filter(b => b.flag === '--ro-bind');
      expect(roBindings).toContainEqual({
        flag: '--ro-bind',
        source: realWrapper,
        destination: symlinkEntry,
      });
      expect(roBindings.some(b => b.destination === realWrapper)).toBe(false);
    });

    it('rejects a symlinked profile nested inside an executable carve-out tree', async () => {
      const standalone = join(realHome, '.codex', 'packages', 'standalone');
      const codexBin = join(standalone, 'releases', 'fixture', 'bin', 'codex');
      mkdirSync(join(codexBin, '..'), { recursive: true });
      writeFileSync(codexBin, 'fixture');

      // Profile is passed via linkHome, whose canonical path equals standalone.
      await expect(reviewSandboxArgs({
        cliId: 'codex',
        executable: codexBin,
        home: linkHome,
        botmuxRoot,
        scratch,
        profile: join(linkHome, '.codex', 'packages', 'standalone'),
        profileCopy,
        work,
      })).rejects.toThrow('isolated_cli_unsupported');
    });

    it('rejects an isolated symlinked profile nested inside an npm package carve-out', async () => {
      const pkgRoot = join(realHome, 'node_modules', '@scope', 'demo-cli');
      const pkgBin = join(pkgRoot, 'bin', 'cli.js');
      const nestedProfile = join(pkgRoot, 'profile');
      mkdirSync(join(pkgBin, '..'), { recursive: true });
      mkdirSync(nestedProfile, { recursive: true });
      writeFileSync(pkgBin, '#!/usr/bin/env node\n');

      await expect(reviewSandboxArgs(isolatedInput({
        executable: pkgBin,
        home: linkHome,
        profile: join(linkHome, 'node_modules', '@scope', 'demo-cli', 'profile'),
        isolated: {
          profileSource: nestedProfile,
          hostHome,
          executables: [],
        },
      }))).rejects.toThrow('isolated_cli_unsupported');
    });
  });

  describe('non-existent deny subpath canonicalization (fail-closed)', () => {
    it('fails closed when a non-existent deny subpath under symlink HOME overlaps a Codex standalone carve-out', async () => {
      const standalone = join(realHome, '.codex', 'packages', 'standalone');
      const codexBin = join(standalone, 'releases', 'fixture', 'bin', 'codex');
      mkdirSync(join(codexBin, '..'), { recursive: true });
      writeFileSync(codexBin, 'fixture');

      // Target file does not exist on disk yet; canonicalReviewPath must resolve
      // the symlinked HOME ancestor before overlap detection.
      await expect(reviewSandboxArgs({
        cliId: 'codex',
        executable: codexBin,
        home: linkHome,
        botmuxRoot,
        scratch,
        profile: join(linkHome, '.codex'),
        profileCopy,
        work,
        paths: {
          deny: ['~/.codex/packages/standalone/releases/fixture/future-secret.txt'],
        },
      })).rejects.toThrow('isolated_cli_unsupported');
    });

    it('fails closed when a non-existent deny subpath under symlink HOME overlaps an isolated profile', async () => {
      const realCustomProfile = join(realHome, 'custom-profile');
      mkdirSync(realCustomProfile, { recursive: true });

      await expect(reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, 'custom-profile'),
        isolated: {
          profileSource: realCustomProfile,
          hostHome,
          executables: [],
        },
        paths: {
          deny: ['~/custom-profile/not-yet-created/secret.json'],
        },
      }))).rejects.toThrow('isolated_cli_unsupported');

      // Also when deny uses the canonical path while profile uses the symlinked path
      // and profileSource equals HOME.
      await expect(reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, 'custom-profile'),
        isolated: {
          profileSource: realHome,
          hostHome,
          executables: [],
        },
        paths: {
          deny: [join(realCustomProfile, 'not-yet-created', 'secret.json')],
        },
      }))).rejects.toThrow('isolated_cli_unsupported');
    });

    it('fails closed when a non-existent deny subpath overlaps an npm package carve-out via symlinked parent', async () => {
      const pkgRoot = join(realHome, 'node_modules', 'demo-cli');
      const pkgBin = join(pkgRoot, 'bin', 'cli.js');
      mkdirSync(join(pkgBin, '..'), { recursive: true });
      writeFileSync(pkgBin, '#!/usr/bin/env node\n');

      await expect(reviewSandboxArgs(isolatedInput({
        executable: pkgBin,
        home: linkHome,
        profile: join(linkHome, '.claude'),
        isolated: {
          profileSource: join(realHome, '.claude'),
          hostHome,
          executables: [],
        },
        paths: {
          deny: ['~/node_modules/demo-cli/nonexistent-subdir/token.json'],
        },
      }))).rejects.toThrow('isolated_cli_unsupported');
    });

    it('allows non-overlapping non-existent deny paths without throwing', async () => {
      const args = await reviewSandboxArgs(isolatedInput({
        home: linkHome,
        profile: join(linkHome, '.claude'),
        isolated: {
          profileSource: join(realHome, '.claude'),
          hostHome,
          executables: [],
        },
        paths: {
          deny: ['~/unrelated-dir/future-secret.txt'],
        },
      }));

      expect(args).toContain('--bind');
    });
  });
});
