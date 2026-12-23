import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexCwdTrustOverrideArgs } from '../src/adapters/cli/codex-family-trust.js';
import { createCocoAdapter } from '../src/adapters/cli/coco.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';

function trustValue(workingDir: string): string {
  return `projects={${JSON.stringify(workingDir)}={trust_level="trusted"}}`;
}

function writeTrust(configPath: string, workingDir: string, trustLevel: 'trusted' | 'untrusted'): void {
  writeFileSync(configPath, `[projects.${JSON.stringify(workingDir)}]\ntrust_level = "${trustLevel}"\n`);
}

function writeGitDir(path: string): void {
  mkdirSync(join(path, 'objects'), { recursive: true });
  writeFileSync(join(path, 'HEAD'), 'ref: refs/heads/main\n');
}

describe('codex-family cwd trust override', () => {
  let root: string;
  let configPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codex-family-trust-'));
    configPath = join(root, 'config.toml');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    '/opt/app-1.2.3/work',
    '/tmp/folder with spaces/work',
    '/tmp/folder-with-"quote"/work',
  ])('emits one inline-table process override for %s', workingDir => {
    expect(codexCwdTrustOverrideArgs(workingDir, { configPath })).toEqual(['-c', trustValue(workingDir)]);
  });

  it('emits nothing without a working directory', () => {
    expect(codexCwdTrustOverrideArgs(undefined, { configPath })).toEqual([]);
  });

  it('preserves an explicit untrusted decision for the exact cwd', () => {
    const work = join(root, 'work');
    writeTrust(configPath, work, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual([]);
  });

  it('does not let an unrelated project denial suppress this cwd', () => {
    const work = join(root, 'work');
    writeTrust(configPath, join(root, 'other'), 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual(['-c', trustValue(work)]);
  });

  it('preserves a git root denial when launching from its subdirectory', () => {
    const repo = join(root, 'repo');
    const work = join(repo, 'nested', 'work');
    mkdirSync(work, { recursive: true });
    writeGitDir(join(repo, '.git'));
    writeTrust(configPath, repo, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual([]);
  });

  it('ignores a broken .git marker instead of inventing a denial boundary', () => {
    const repo = join(root, 'broken-repo');
    const work = join(repo, 'nested');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(work, { recursive: true });
    writeTrust(configPath, repo, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual(['-c', trustValue(work)]);
  });

  it('uses a linked worktree root rather than its main checkout', () => {
    const linked = join(root, 'linked');
    const work = join(linked, 'nested');
    mkdirSync(work, { recursive: true });
    const gitDir = join(root, 'main.git');
    writeGitDir(gitDir);
    writeFileSync(join(linked, '.git'), `gitdir: ${gitDir}\n`);
    writeTrust(configPath, join(root, 'main-checkout'), 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual(['-c', trustValue(work)]);
    writeTrust(configPath, linked, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual([]);
  });

  it('does not treat an ordinary parent directory as inherited trust', () => {
    const parent = join(root, 'plain');
    const work = join(parent, 'nested');
    mkdirSync(work, { recursive: true });
    writeTrust(configPath, parent, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual(['-c', trustValue(work)]);
  });

  it('checks the lexical symlink key, not the realpath key', () => {
    const real = join(root, 'real');
    const link = join(root, 'link');
    mkdirSync(real);
    symlinkSync(real, link, 'dir');
    writeTrust(configPath, real, 'untrusted');
    expect(codexCwdTrustOverrideArgs(link, { configPath })).toEqual(['-c', trustValue(link)]);
    writeTrust(configPath, link, 'untrusted');
    expect(codexCwdTrustOverrideArgs(link, { configPath })).toEqual([]);
  });

  it('does not guess trust around malformed config', () => {
    writeFileSync(configPath, '[projects\nnot valid TOML');
    expect(codexCwdTrustOverrideArgs(join(root, 'work'), { configPath })).toEqual([]);
  });

  it('checks both legacy and file-backed Codex profile overrides', () => {
    const work = join(root, 'work');
    writeFileSync(configPath, `[profiles.legacy.projects.${JSON.stringify(work)}]\ntrust_level = "untrusted"\n`);
    expect(codexCwdTrustOverrideArgs(work, { configPath, profile: 'legacy' })).toEqual([]);

    writeTrust(configPath, join(root, 'other'), 'trusted');
    writeTrust(join(root, 'layered.config.toml'), work, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath, profile: 'layered' })).toEqual([]);
  });

  it('checks a legacy config-selected default profile unless CLI overrides it', () => {
    const work = join(root, 'work');
    writeFileSync(configPath, `profile = "legacy"\n[profiles.legacy.projects.${JSON.stringify(work)}]\ntrust_level = "untrusted"\n`);
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual([]);
    expect(codexCwdTrustOverrideArgs(work, { configPath, profile: 'different' }))
      .toEqual(['-c', trustValue(work)]);
  });

  it('checks a config-selected file-backed profile', () => {
    const work = join(root, 'work');
    writeFileSync(configPath, 'profile = "layered"\n');
    writeTrust(join(root, 'layered.config.toml'), work, 'untrusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual([]);
  });

  it('keeps the override when the active project is explicitly trusted', () => {
    const work = join(root, 'work');
    writeTrust(configPath, work, 'trusted');
    expect(codexCwdTrustOverrideArgs(work, { configPath })).toEqual(['-c', trustValue(work)]);
  });
});

describe('codex-family adapter cwd trust wiring', () => {
  it('adds trust beside -C on a TraeX workflow fresh launch with existing configs', () => {
    const workingDir = '/workflow/repo with spaces';
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'goal-session', resume: false, workflowNodeSession: true, workingDir,
      model: 'Seed-Code', reasoningEffort: 'high', hideRateLimitModelNudge: true,
      nativeSubagentRuntimeHookCommand: '/opt/botmux hook runtime',
    });
    const index = args.indexOf(trustValue(workingDir));
    expect(index).toBeGreaterThan(0);
    expect(args[index - 1]).toBe('-c');
    expect(args.slice(index + 1, index + 3)).toEqual(['-C', workingDir]);
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args).toContain('notice.hide_rate_limit_model_nudge=true');
    expect(args.some(arg => arg.startsWith('hooks.PreToolUse='))).toBe(true);
  });

  it.each([false, true])('keeps TraeX native resume/fork arguments without re-granting trust (fork=%s)', forkSession => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'child', resume: true, resumeSessionId: 'native-parent', forkSession,
      workingDir: '/workflow/repo',
    });
    expect(args[0]).toBe(forkSession ? 'fork' : 'resume');
    expect(args.at(-1)).toBe('native-parent');
    expect(args[args.indexOf('-C') + 1]).toBe('/workflow/repo');
    expect(args.some(arg => arg.startsWith('projects='))).toBe(false);
  });

  it('pre-trusts a TraeX resume fallback that actually starts fresh', () => {
    const workingDir = '/workflow/fresh-fallback';
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'no-native-session-for-this-test', resume: true, workingDir,
    });
    expect(args[0]).not.toBe('resume');
    expect(args).toContain(trustValue(workingDir));
    expect(args[args.indexOf('-C') + 1]).toBe(workingDir);
  });

  it('does not attach cwd trust to the TraeX remote viewer', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'viewer', resume: true, workingDir: '/workflow/repo',
      remoteWsUrl: 'ws://127.0.0.1:9932', remoteThreadId: 'native-thread',
    });
    expect(args.some(arg => arg.startsWith('projects='))).toBe(false);
  });

  it('adds trust to a CoCo workflow fresh launch alongside existing args', () => {
    const workingDir = '/workflow/coco repo';
    const args = createCocoAdapter('/bin/coco').buildArgs({
      sessionId: 'coco-goal', resume: false, workflowNodeSession: true, workingDir,
      model: 'Seed-Code', hideRateLimitModelNudge: true,
    });
    const index = args.indexOf(trustValue(workingDir));
    expect(index).toBeGreaterThan(0);
    expect(args[index - 1]).toBe('-c');
    expect(args.slice(0, 2)).toEqual(['--session-id', 'coco-goal']);
    expect(args).toContain('model.name=Seed-Code');
    expect(args).toContain('notice.hide_rate_limit_model_nudge=true');
    expect(args).toContain('EnterPlanMode');
  });

  it('keeps CoCo native resume free of a new trust grant', () => {
    const args = createCocoAdapter('/bin/coco').buildArgs({
      sessionId: 'coco-resume', resume: true, workingDir: '/workflow/coco repo',
    });
    expect(args.slice(0, 2)).toEqual(['--resume', 'coco-resume']);
    expect(args.some(arg => arg.startsWith('projects='))).toBe(false);
  });

  it.each(['traex', 'coco'] as const)('%s adapter honors the disk untrusted decision', cliId => {
    const home = mkdtempSync(join(tmpdir(), `${cliId}-trust-home-`));
    const previous = process.env.TRAE_HOME;
    const workingDir = join(home, 'denied');
    try {
      process.env.TRAE_HOME = home;
      writeTrust(join(home, 'traecli.toml'), workingDir, 'untrusted');
      const adapter = cliId === 'traex' ? createTraexAdapter('/bin/traex') : createCocoAdapter('/bin/coco');
      const args = adapter.buildArgs({ sessionId: 'denied-session', resume: false, workingDir });
      expect(args.some(arg => arg.startsWith('projects='))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('Codex uses its selected config home for the same denial boundary', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-trust-home-'));
    const workingDir = join(home, 'denied');
    try {
      writeTrust(join(home, 'config.toml'), workingDir, 'untrusted');
      const args = createCodexAdapter('/bin/codex', home).buildArgs({
        sessionId: 'denied-session', resume: false, workingDir,
      });
      expect(args.some(arg => arg.startsWith('projects='))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
