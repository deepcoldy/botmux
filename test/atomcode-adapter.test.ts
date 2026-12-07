import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import { createCliAdapterSync, rawCliExecutable } from '../src/adapters/cli/registry.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { resolveCliSelection } from '../src/setup/cli-selection.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adapter-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('AtomCode CLI adapter', () => {
  it('registers stable id, display name, executable, and setup choice #37', () => {
    expect(CLI_DISPLAY_NAMES.atomcode).toBe('AtomCode');
    expect(rawCliExecutable('atomcode')).toBe('atomcode');
    expect(CLI_ID_CHOICES['37']).toBe('atomcode');
    expect(resolveCliId('37')).toBe('atomcode');
    expect(resolveCliId('atomcode')).toBe('atomcode');
    expect(resolveCliSelection('atomcode').cliId).toBe('atomcode');
    const adapter = createCliAdapterSync('atomcode', '/bin/true');
    expect(adapter.id).toBe('atomcode');
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
  });

  it('builds runner args with ATOMCODE_HOME data dir, model, effort, permission, and turn budget', () => {
    const dir = makeTempDir();
    const dataDir = join(dir, 'atomcode-home');
    const adapter = createAtomcodeAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-1',
      resume: true,
      resumeSessionId: 'acp-uuid-1',
      workingDir: dir,
      model: 'codingplan/glm-5',
      reasoningEffort: 'high',
      disableCliBypass: true,
      turnTimeoutMs: 120_000,
      env: { ATOMCODE_HOME: dataDir },
    });

    expect(args[args.indexOf('--atomcode-bin') + 1]).toBe('/bin/true');
    expect(args[args.indexOf('--data-dir') + 1]).toBe(realpathSync(dataDir));
    expect(args[args.indexOf('--cwd') + 1]).toBe(dir);
    expect(args[args.indexOf('--native-session-id') + 1]).toBe('acp-uuid-1');
    expect(args[args.indexOf('--model') + 1]).toBe('codingplan/glm-5');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
    expect(args[args.indexOf('--permission') + 1]).toBe('smart');
    expect(args[args.indexOf('--turn-timeout-ms') + 1]).toBe('120000');
    expect(adapter.authPaths).toEqual([realpathSync(dataDir)]);
    expect(adapter.skillsDir).toBe(join(realpathSync(dataDir), 'skills'));
    expect(adapter.mcpGateway).toEqual({
      configPath: join(realpathSync(dataDir), 'mcp.json'),
      format: 'atomcode-json',
    });
    expect(adapter.sandboxExtraExecPaths?.()).toHaveLength(1);
  });

  it('resolves mcpGateway configPath dynamically from ATOMCODE_HOME before buildArgs pins it', () => {
    const dir = makeTempDir();
    const first = join(dir, 'first-atomcode');
    const second = join(dir, 'second-atomcode');
    vi.stubEnv('ATOMCODE_HOME', first);
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(adapter.mcpGateway).toEqual({
      configPath: join(first, 'mcp.json'),
      format: 'atomcode-json',
    });
    vi.stubEnv('ATOMCODE_HOME', second);
    expect(adapter.mcpGateway?.configPath).toBe(join(second, 'mcp.json'));

    // A throwing buildArgs() clears any previously pinned dataDir instead of leaving stale state.
    adapter.buildArgs({ sessionId: 's1', resume: false, env: { ATOMCODE_HOME: first } });
    expect(adapter.mcpGateway?.configPath).toBe(join(realpathSync(first), 'mcp.json'));
    expect(() => adapter.buildArgs({ sessionId: 's2', resume: true, resumeSessionId: 'acp-1', forkSession: true }))
      .toThrow(/does not support session forks/);
    expect(adapter.mcpGateway?.configPath).toBe(join(second, 'mcp.json'));
  });

  it('applies envUnset to inherited ATOMCODE_HOME before the explicit env overlay', () => {
    const dir = makeTempDir();
    const ambient = join(dir, 'ambient-home');
    const explicit = join(dir, 'explicit-home');
    const home = join(dir, 'home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('ATOMCODE_HOME', ambient);
    const adapter = createAtomcodeAdapter('/bin/true');

    const inheritedUnset = adapter.buildArgs({
      sessionId: 'sess-unset', resume: false, envUnset: ['ATOMCODE_HOME'],
    });
    expect(inheritedUnset[inheritedUnset.indexOf('--data-dir') + 1])
      .toBe(realpathSync(join(home, '.atomcode')));

    const explicitWins = adapter.buildArgs({
      sessionId: 'sess-explicit', resume: false,
      env: { ATOMCODE_HOME: explicit }, envUnset: ['ATOMCODE_HOME'],
    });
    expect(explicitWins[explicitWins.indexOf('--data-dir') + 1]).toBe(realpathSync(explicit));
  });

  it('canonicalizes symlinked ATOMCODE_HOME for bwrap sandbox compatibility', () => {
    const dir = makeTempDir();
    const realHome = join(dir, 'real-home');
    const linkHome = join(dir, 'link-home');
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);
    const adapter = createAtomcodeAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-symlink',
      resume: false,
      workingDir: dir,
      env: { ATOMCODE_HOME: join(linkHome, '.atomcode') },
    });
    const canonical = realpathSync(join(realHome, '.atomcode'));
    expect(args[args.indexOf('--data-dir') + 1]).toBe(canonical);
    expect(adapter.authPaths).toEqual([canonical]);
  });

  it('omits unresolved bare binary names from sandboxExtraExecPaths to avoid leaking process.cwd()', () => {
    const adapter = createAtomcodeAdapter('nonexistent-atomcode-bin-never-found-xyz');
    expect(adapter.sandboxExtraExecPaths?.()).toEqual([]);

    const absAdapter = createAtomcodeAdapter('/bin/true');
    expect(absAdapter.sandboxExtraExecPaths?.()).toEqual(['/bin/true']);
  });

  it('refuses a symlinked or non-directory ATOMCODE_HOME leaf in buildArgs', () => {
    const dir = makeTempDir();
    const victimDir = join(dir, 'victim-dir');
    mkdirSync(victimDir, { recursive: true });
    const liveLink = join(dir, 'live-link-atomcode');
    symlinkSync(victimDir, liveLink);

    const adapter = createAtomcodeAdapter('/bin/true');
    for (const candidate of [liveLink, `${liveLink}/`]) {
      expect(() => adapter.buildArgs({
        sessionId: 'sess-symlink-leaf',
        resume: false,
        env: { ATOMCODE_HOME: candidate },
      })).toThrow('atomcode_data_dir_symlink_refused');
    }

    const danglingLink = join(dir, 'dangling-link-atomcode');
    symlinkSync(join(dir, 'missing-target'), danglingLink);
    expect(() => adapter.buildArgs({
      sessionId: 'sess-dangling-leaf',
      resume: false,
      env: { ATOMCODE_HOME: danglingLink },
    })).toThrow('atomcode_data_dir_symlink_refused');

    const regularFile = join(dir, 'not-a-dir');
    writeFileSync(regularFile, 'plain file\n');
    expect(() => adapter.buildArgs({
      sessionId: 'sess-file-leaf',
      resume: false,
      env: { ATOMCODE_HOME: regularFile },
    })).toThrow('invalid_atomcode_data_dir');
  });

  it('rejects session fork on resume', () => {
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(() => adapter.buildArgs({
      sessionId: 'sess-1',
      resume: true,
      resumeSessionId: 'acp-uuid-1',
      forkSession: true,
    })).toThrow(/does not support session forks/);
  });

  it('formats resume command by stripping the ACP wire prefix', () => {
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: undefined })).toBeNull();
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: 'acp-abc-123' }))
      .toBe("atomcode resume 'abc-123'");
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: 'raw-456' }))
      .toBe("atomcode resume 'raw-456'");
  });

  it('exports only the resolved custom data home for local resume', () => {
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(adapter.buildResumeCommandEnv?.({
      env: { HOME: '/tmp/home', ATOMCODE_HOME: '~/custom', SECRET_TOKEN: 'do-not-export' },
    })).toEqual({ ATOMCODE_HOME: '/tmp/home/custom' });

    vi.stubEnv('ATOMCODE_HOME', undefined);
    expect(adapter.buildResumeCommandEnv?.({ env: { SECRET_TOKEN: 'do-not-export' } })).toBeUndefined();
  });

  it('omits an ambient resume home removed by envUnset while explicit env still wins', () => {
    vi.stubEnv('ATOMCODE_HOME', '/srv/ambient-atomcode');
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(adapter.buildResumeCommandEnv?.({
      env: {}, envUnset: ['ATOMCODE_HOME'],
    })).toBeUndefined();
    expect(adapter.buildResumeCommandEnvUnset?.({
      env: {}, envUnset: ['ATOMCODE_HOME'],
    })).toEqual(['ATOMCODE_HOME']);
    expect(adapter.buildResumeCommandEnv?.({
      env: { HOME: '/tmp/home', ATOMCODE_HOME: '~/custom' }, envUnset: ['ATOMCODE_HOME'],
    })).toEqual({ ATOMCODE_HOME: '/tmp/home/custom' });
    expect(adapter.buildResumeCommandEnvUnset?.({
      env: { ATOMCODE_HOME: '~/custom' }, envUnset: ['ATOMCODE_HOME'],
    })).toBeUndefined();
  });

  it('encodes ::botmux-atomcode: framed messages and detects models from config.toml', async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'config.toml'), `
[models.fast]
account = "a"
model = "m-fast"
context_window = 262144
reasoning_effort = "high"

[providers.smart]
type = "openai"
model = "m-smart"
context_window = 512000
`);
    const adapter = createAtomcodeAdapter('/bin/true');
    expect(await adapter.detectModels?.({ env: { ATOMCODE_HOME: dir } })).toEqual(['fast', 'smart']);
    expect(await adapter.detectModelCapabilities?.({ env: { ATOMCODE_HOME: dir } })).toEqual([
      { slug: 'fast', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 262144, defaultReasoningEffort: 'high' },
      { slug: 'smart', serviceTiers: [], reasoningEfforts: ['high', 'max'], contextWindow: 512000 },
    ]);

    const writes: string[] = [];
    const pty = { write: vi.fn((chunk: string) => { writes.push(chunk); return true; }) };
    const result = await adapter.writeInput(pty as never, 'hello world', { turnId: 't-1', dispatchAttempt: 2 });
    expect(result).toMatchObject({ submitted: true });
    const rawLine = writes.join('').trim();
    expect(rawLine.startsWith('::botmux-atomcode:')).toBe(true);
    const decoded = JSON.parse(Buffer.from(rawLine.slice('::botmux-atomcode:'.length), 'base64').toString('utf8'));
    expect(decoded).toEqual({
      type: 'message',
      content: 'hello world',
      replyTurnId: 't-1',
      replyDispatchAttempt: 2,
    });
  });

  it('probes the native atomcode binary via versionCommand instead of process.execPath', () => {
    const dir = makeTempDir();
    const fakeBin = join(dir, 'fake-atomcode');
    const linkBin = join(dir, 'atomcode-link');
    writeFileSync(fakeBin, '#!/bin/sh\necho "atomcode 5.2.9 (test-build)"\n', { mode: 0o700 });
    symlinkSync(fakeBin, linkBin);

    const adapter = createAtomcodeAdapter(linkBin);
    expect(adapter.resolvedBin).toBe(process.execPath);
    const cmd = adapter.versionCommand?.();
    expect(cmd).toEqual({ bin: linkBin, args: ['--version'] });
    const raw = execFileSync(cmd!.bin, cmd!.args, { encoding: 'utf8', timeout: 5_000 }).trim();
    expect(raw.replace(/^[^0-9]*/, '')).toBe('5.2.9 (test-build)');
  });

  it('resolves effective skillsDir per spawn env and guards zero-prompt against global botmux skills', () => {
    const dir = makeTempDir();
    const ambientDirty = join(dir, 'ambient-dirty');
    const cleanHome = join(dir, 'clean-home');
    const explicitDirty = join(dir, 'explicit-dirty');
    mkdirSync(join(ambientDirty, 'skills', 'botmux-send'), { recursive: true });
    writeFileSync(join(ambientDirty, 'skills', 'botmux-send', 'SKILL.md'), '# botmux-send\n');
    mkdirSync(join(explicitDirty, 'skills', 'botmux-send'), { recursive: true });
    writeFileSync(join(explicitDirty, 'skills', 'botmux-send', 'SKILL.md'), '# botmux-send\n');
    vi.stubEnv('ATOMCODE_HOME', ambientDirty);

    const adapter = createAtomcodeAdapter('/bin/true');
    // Isolated ATOMCODE_HOME bypasses a dirty ambient home.
    expect(adapter.resolveSkillsDir?.({ env: { ATOMCODE_HOME: cleanHome } })).toBe(join(cleanHome, 'skills'));
    const cleanArgs = adapter.buildArgs({
      sessionId: 'sess-zero-clean',
      resume: false,
      promptInjection: 'none',
      env: { ATOMCODE_HOME: cleanHome },
    });
    expect(cleanArgs[cleanArgs.indexOf('--data-dir') + 1]).toBe(realpathSync(cleanHome));

    // Contaminated explicit ATOMCODE_HOME is refused even if ambient is clean.
    vi.stubEnv('ATOMCODE_HOME', cleanHome);
    expect(adapter.resolveSkillsDir?.({ env: { ATOMCODE_HOME: explicitDirty } })).toBe(join(explicitDirty, 'skills'));
    expect(() => adapter.buildArgs({
      sessionId: 'sess-zero-dirty',
      resume: false,
      promptInjection: 'none',
      env: { ATOMCODE_HOME: explicitDirty },
    })).toThrow(/零注入无法使用全局 botmux 技能目录/);

    // envUnset removes a dirty ambient ATOMCODE_HOME and falls back to clean HOME/.atomcode.
    const cleanUserHome = join(dir, 'user-home');
    vi.stubEnv('HOME', cleanUserHome);
    vi.stubEnv('ATOMCODE_HOME', ambientDirty);
    expect(adapter.resolveSkillsDir?.({ envUnset: ['ATOMCODE_HOME'] }))
      .toBe(join(cleanUserHome, '.atomcode', 'skills'));
    expect(() => adapter.buildArgs({
      sessionId: 'sess-zero-unset',
      resume: false,
      promptInjection: 'none',
      envUnset: ['ATOMCODE_HOME'],
    })).not.toThrow();

    // baseEnv (e.g. strict envPolicy) drops ambient ATOMCODE_HOME before resolution.
    expect(adapter.resolveSkillsDir?.({ baseEnv: { HOME: cleanUserHome } }))
      .toBe(join(cleanUserHome, '.atomcode', 'skills'));
    const strictArgs = adapter.buildArgs({
      sessionId: 'sess-zero-strict',
      resume: false,
      promptInjection: 'none',
      baseEnv: { HOME: cleanUserHome },
    });
    expect(strictArgs[strictArgs.indexOf('--data-dir') + 1])
      .toBe(realpathSync(join(cleanUserHome, '.atomcode')));
  });
});
