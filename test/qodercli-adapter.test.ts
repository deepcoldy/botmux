import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createQodercliAdapter,
  qoderConfigDir,
  resolveLaunchAdditionalDirs,
  resolveQoderAdditionalDirs,
} from '../src/adapters/cli/qodercli.js';
import {
  createCliAdapterSync,
  createQodercliAdapter as registryCreateQodercliAdapter,
  rawCliExecutable,
  resolveCliName,
} from '../src/adapters/cli/registry.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { resolveCliSelection } from '../src/setup/cli-selection.js';
import {
  APP_RUNNER_OSC_CLI_IDS,
  hasAppRunnerOscControlChannel,
  hasTurnTerminalCapability,
} from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import {
  QODERCLI_REASONING_EFFORTS,
  cliModelSupportsReasoningEffort,
  isConfigurableReasoningCliId,
  reasoningEffortsForCliModel,
} from '../src/services/codex-reasoning-effort.js';
import { LAUNCH_MODEL_CLI_IDS, botAcceptsLaunchModel } from '../src/core/launch-model-capability.js';
import { cliHasNoRawPassthroughSurface, cliSupportsCompactAction } from '../src/core/passthrough-commands.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../src/core/inject-queue-policy.js';
import { V3_SUPPORTED_CLIS, isV3SupportedCli } from '../src/workflows/v3/contract.js';
import { applyNativeReasoningObservation } from '../src/core/native-reasoning-observation.js';
import { withCardRuntimeIdentity } from '../src/core/card-runtime-identity.js';
import type { DaemonSession } from '../src/core/types.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-qodercli-adapter-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Qoder CLI adapter', () => {
  it('registers stable id, display name, aliases, executable, and setup choice #39', () => {
    expect(CLI_DISPLAY_NAMES.qodercli).toBe('Qoder CLI');
    expect(rawCliExecutable('qodercli')).toBe('qodercli');
    expect(resolveCliName('qoder')).toEqual({ kind: 'cli', cliId: 'qodercli' });
    expect(resolveCliName('qodercli')).toEqual({ kind: 'cli', cliId: 'qodercli' });
    expect(CLI_ID_CHOICES['39']).toBe('qodercli');
    expect(resolveCliId('39')).toBe('qodercli');
    expect(resolveCliId('qodercli')).toBe('qodercli');
    expect(resolveCliSelection('qodercli').cliId).toBe('qodercli');
    expect(registryCreateQodercliAdapter).toBe(createQodercliAdapter);

    const adapter = createCliAdapterSync('qodercli', '/bin/true');
    expect(adapter.id).toBe('qodercli');
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.supportsProgramStatus).toBe(true);
    expect(adapter.supportsTypeAhead).toBe(false);
    expect(adapter.allowExtraArgs).toBe(false);
    expect(adapter.resumeRequiresCliSessionId).toBe(true);
    expect(adapter.supportsReadIsolation).toBe(true);
    expect(adapter.injectsSessionContext).toBe(true);
  });

  it('keeps the named symlink entry as the spawn/version target and sandbox exec path', () => {
    const dir = makeTempDir();
    const realBinDir = join(dir, 'qoder-home', 'bin', 'qodercli');
    const linkDir = join(dir, 'local-bin');
    mkdirSync(realBinDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const realBin = join(realBinDir, 'qodercli-1.1.103');
    const linkBin = join(linkDir, 'qodercli');
    writeFileSync(realBin, '#!/bin/sh\necho 1.1.103\n', { mode: 0o755 });
    symlinkSync(realBin, linkBin);

    const adapter = createQodercliAdapter(linkBin);
    // The lexical entry (symlink name / argv[0]) is retained instead of being
    // collapsed to the canonical target, so name-sensitive launchers work.
    expect(adapter.versionCommand?.()).toEqual({ bin: linkBin, args: ['--version'] });
    expect(adapter.sandboxExtraExecPaths?.()).toEqual([linkBin]);
    expect(execFileSync(adapter.versionCommand!().bin, ['--version'], { encoding: 'utf8' }).trim())
      .toBe('1.1.103');
  });

  it('builds runner args with QODER_CONFIG_DIR, model, effort, permission mode, system prompt, plugin dir, and turn budget', () => {
    const dir = makeTempDir();
    const cfgDir = join(dir, 'qoder-cfg');
    const pluginDir = join(dir, 'plugins');
    mkdirSync(pluginDir, { recursive: true });
    const adapter = createQodercliAdapter('/bin/true');

    const args = adapter.buildArgs({
      sessionId: 'sess-1',
      resume: true,
      resumeSessionId: '550e8400-e29b-41d4-a716-446655440000',
      workingDir: dir,
      botName: 'TestBot',
      botOpenId: 'ou_bot_1',
      model: 'qoder-pro',
      reasoningEffort: 'high',
      disableCliBypass: true,
      turnTimeoutMs: 120_000,
      skillPluginDir: pluginDir,
      env: { QODER_CONFIG_DIR: cfgDir },
    });

    expect(args[args.indexOf('--qoder-bin') + 1]).toBe('/bin/true');
    expect(args[args.indexOf('--config-dir') + 1]).toBe(realpathSync(cfgDir));
    expect(args[args.indexOf('--cwd') + 1]).toBe(dir);
    expect(args[args.indexOf('--native-session-id') + 1]).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(args[args.indexOf('--model') + 1]).toBe('qoder-pro');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(args[args.indexOf('--turn-timeout-ms') + 1]).toBe('120000');
    expect(args[args.indexOf('--plugin-dir') + 1]).toBe(pluginDir);
    expect(args).toContain('--append-system-prompt');
    expect(adapter.authPaths).toEqual([realpathSync(cfgDir)]);
    expect(adapter.skillsDir).toBe(join(realpathSync(cfgDir), 'skills'));
  });

  it('uses yolo permission mode when bypass is enabled and omits system prompt/plugin when promptInjection is none', () => {
    const dir = makeTempDir();
    const cfgDir = join(dir, 'qoder-cfg');
    const adapter = createQodercliAdapter('/bin/true');

    const args = adapter.buildArgs({
      sessionId: 'sess-2',
      resume: false,
      workingDir: dir,
      disableCliBypass: false,
      promptInjection: 'none',
      skillPluginDir: join(dir, 'plugins'),
      env: { QODER_CONFIG_DIR: cfgDir },
    });

    expect(args[args.indexOf('--permission-mode') + 1]).toBe('yolo');
    expect(args).not.toContain('--append-system-prompt');
    expect(args).not.toContain('--plugin-dir');
    expect(args).not.toContain('--native-session-id');
  });

  it('applies envUnset to inherited QODER_CONFIG_DIR before explicit env overlay and canonicalizes symlinks', () => {
    const dir = makeTempDir();
    const realHome = join(dir, 'real-home');
    const linkHome = join(dir, 'link-home');
    const ambient = join(dir, 'ambient-qoder');
    const explicit = join(dir, 'explicit-qoder');
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    vi.stubEnv('HOME', linkHome);
    vi.stubEnv('QODER_CONFIG_DIR', ambient);
    const adapter = createQodercliAdapter('/bin/true');

    const unsetArgs = adapter.buildArgs({
      sessionId: 'sess-unset',
      resume: false,
      envUnset: ['QODER_CONFIG_DIR'],
    });
    const canonicalHomeCfg = realpathSync(join(realHome, '.qoder'));
    expect(unsetArgs[unsetArgs.indexOf('--config-dir') + 1]).toBe(canonicalHomeCfg);
    expect(adapter.authPaths).toEqual([canonicalHomeCfg]);

    const explicitArgs = adapter.buildArgs({
      sessionId: 'sess-explicit',
      resume: false,
      env: { QODER_CONFIG_DIR: explicit },
      envUnset: ['QODER_CONFIG_DIR'],
    });
    expect(explicitArgs[explicitArgs.indexOf('--config-dir') + 1]).toBe(realpathSync(explicit));
    expect(qoderConfigDir({ HOME: realHome, QODER_CONFIG_DIR: '   ' })).toBe(join(realHome, '.qoder'));
  });

  it('passes --fork-session on resume fork and rejects fork without source session id', () => {
    const dir = makeTempDir();
    const cfgDir = join(dir, 'qoder-cfg');
    const adapter = createQodercliAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-fork',
      resume: true,
      resumeSessionId: 'uuid-1',
      forkSession: true,
      env: { QODER_CONFIG_DIR: cfgDir },
    });
    expect(args[args.indexOf('--native-session-id') + 1]).toBe('uuid-1');
    expect(args).toContain('--fork-session');

    expect(() => adapter.buildArgs({
      sessionId: 'sess-fork',
      resume: true,
      forkSession: true,
      env: { QODER_CONFIG_DIR: cfgDir },
    })).toThrow(/requires a source session ID to fork/);

    expect(() => adapter.buildArgs({
      sessionId: 'sess-fork',
      resume: true,
      resumeSessionId: '   ',
      forkSession: true,
      env: { QODER_CONFIG_DIR: cfgDir },
    })).toThrow(/requires a source session ID to fork/);
  });

  it('formats resume command and resume env allowlist for QODER_CONFIG_DIR', () => {
    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: undefined })).toBeNull();
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: 'uuid-123' }))
      .toBe("qodercli --resume='uuid-123'");
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: "--help'bad" }))
      .toBe("qodercli --resume='--help'\\''bad'");
    expect(adapter.buildResumeCommandEnv?.({ env: { QODER_CONFIG_DIR: '/tmp/qoder-custom', SECRET: 'no' } }))
      .toEqual({ QODER_CONFIG_DIR: '/tmp/qoder-custom' });
    expect(adapter.buildResumeCommandEnvUnset?.({ envUnset: ['QODER_CONFIG_DIR'] }))
      .toEqual(['QODER_CONFIG_DIR']);
    expect(adapter.buildResumeCommandEnvUnset?.({ env: { QODER_CONFIG_DIR: '/tmp/x' }, envUnset: ['QODER_CONFIG_DIR'] }))
      .toBeUndefined();
  });

  it('never throws synchronously when qodercli binary is missing and avoids leaking cwd in sandboxExtraExecPaths', () => {
    const emptyPathDir = makeTempDir();
    vi.stubEnv('PATH', emptyPathDir);
    const adapter = createQodercliAdapter('definitely-missing-qodercli-bin-xyz');
    expect(() => adapter.sandboxExtraExecPaths?.()).not.toThrow();
    expect(adapter.sandboxExtraExecPaths?.()).toEqual([]);
    expect(() => adapter.versionCommand?.()).not.toThrow();
    expect(adapter.versionCommand?.()).toEqual({
      bin: 'definitely-missing-qodercli-bin-xyz',
      args: ['--version'],
    });
  });

  it('preserves dash-prefixed and multiline model/effort/cwd values safely in buildArgs and keeps CLI_ID_CHOICES tail-only', () => {
    const dir = makeTempDir();
    const weirdCwd = join(dir, '-weird dir\nname');
    const cfgDir = join(dir, 'qoder-cfg');
    const adapter = createQodercliAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-weird',
      resume: false,
      workingDir: weirdCwd,
      model: '-custom-model',
      reasoningEffort: 'high',
      env: { QODER_CONFIG_DIR: cfgDir },
    });
    expect(args[args.indexOf('--cwd') + 1]).toBe(weirdCwd);
    expect(args[args.indexOf('--model') + 1]).toBe('-custom-model');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');

    // Verify CLI_ID_CHOICES did not shift any prior numeric keys.
    expect(CLI_ID_CHOICES['1']).toBe('claude-code');
    expect(CLI_ID_CHOICES['30']).toBe('minimax');
    expect(CLI_ID_CHOICES['37']).toBe('atomcode');
    expect(CLI_ID_CHOICES['38']).toBe('codebuddy');
    expect(CLI_ID_CHOICES['39']).toBe('qodercli');
    expect(Object.keys(CLI_ID_CHOICES).at(-1)).toBe('39');
  });

  it('encodes framed stdin lines with ::botmux-qodercli: prefix and turn metadata', async () => {
    const adapter = createQodercliAdapter('/bin/true');
    const written: string[] = [];
    const result = await adapter.writeInput(
      { write(data) { written.push(data); return true; } },
      'hello qoder',
      { turnId: 'turn-1', dispatchAttempt: 2 },
    );

    expect(result).toEqual({ submitted: true, submissionDisposition: 'submitted' });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^::botmux-qodercli:[A-Za-z0-9+/=]+\r$/);
    const decoded = JSON.parse(
      Buffer.from(written[0]!.slice('::botmux-qodercli:'.length, -1), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual({
      type: 'message',
      content: 'hello qoder',
      replyTurnId: 'turn-1',
      replyDispatchAttempt: 2,
    });
  });

  it('wires OSC control channel, final outcomes, reasoning efforts, compact, and v3 workflow admission', () => {
    expect(APP_RUNNER_OSC_CLI_IDS.has('qodercli')).toBe(true);
    expect(hasAppRunnerOscControlChannel('qodercli')).toBe(true);
    expect(hasTurnTerminalCapability({ cliId: 'qodercli' })).toBe(true);

    expect(runnerFinalOutcome('qodercli', undefined)).toEqual({ status: 'completed' });
    expect(runnerFinalOutcome('qodercli', 'cancelled')).toEqual({ status: 'cancelled', errorCode: 'cancelled' });
    expect(runnerFinalOutcome('qodercli', 'turn_budget_exhausted')).toEqual({
      status: 'failed',
      errorCode: 'turn_budget_exhausted',
    });
    expect(runnerFinalOutcome('qodercli', 'unknown_err')).toEqual({
      status: 'failed',
      errorCode: 'execution_failed',
    });

    expect(LAUNCH_MODEL_CLI_IDS.has('qodercli')).toBe(true);
    expect(botAcceptsLaunchModel({ cliId: 'qodercli' })).toBe(true);
    expect(isConfigurableReasoningCliId('qodercli')).toBe(true);
    expect(reasoningEffortsForCliModel('qodercli', 'qoder-pro')).toEqual(QODERCLI_REASONING_EFFORTS);
    expect(cliModelSupportsReasoningEffort('qodercli', undefined, 'high')).toBe(true);
    expect(cliModelSupportsReasoningEffort('qodercli', undefined, 'ultra')).toBe(false);

    expect(cliHasNoRawPassthroughSurface('qodercli')).toBe(true);
    expect(cliSupportsCompactAction('qodercli')).toBe(true);
    expect(minimaxCompactQueueSuppressesPromptReady('qodercli', [{ content: '/compact' }])).toBe(true);
    expect(V3_SUPPORTED_CLIS).toContain('qodercli');
    expect(isV3SupportedCli('qodercli')).toBe(true);

    const workerStub = {} as DaemonSession['worker'];
    const ds = {
      worker: workerStub,
      workerGeneration: 1,
      session: { cliId: 'qodercli', cliSessionId: 'q-sid-1', workerGeneration: 1, model: 'qoder-pro', reasoningEffort: 'high' },
    } as unknown as DaemonSession;
    expect(applyNativeReasoningObservation(ds, {
      cliId: 'qodercli',
      nativeSessionId: 'q-sid-1',
      reasoningEffort: 'medium',
      source: 'acp-config',
    }, { worker: workerStub, workerGeneration: 1, cliId: 'qodercli' })).toBe(true);
    expect(withCardRuntimeIdentity(ds, {}, 'qodercli')).toMatchObject({
      model: 'qoder-pro',
      reasoningEffort: 'medium',
      reasoningEffortSource: 'selected',
    });
  });

  it('forwards sanitized --add-dir entries from additionalDirs and extraArgs with ~ expansion, dedup, and workingDir exclusion', () => {
    const dir = makeTempDir();
    const fakeHome = join(dir, 'home');
    const cfgDir = join(dir, 'qoder-cfg');
    const workspace = join(fakeHome, 'workspace');
    const extraA = join(fakeHome, 'extra-a');
    const extraB = join(dir, 'extra-b');
    const extraC = join(dir, 'extra-c');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(extraA, { recursive: true });
    mkdirSync(extraB, { recursive: true });
    mkdirSync(extraC, { recursive: true });

    const adapter = createQodercliAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-add-dir',
      resume: false,
      workingDir: workspace,
      additionalDirs: [
        '~/extra-a',
        workspace, // redundant with --cwd → excluded
        `${extraA}/`, // duplicate after canonicalization → excluded
        extraB,
      ],
      extraArgs: [
        '--model', 'ignored-override',
        '--add-dir', extraC,
        `--add-dir=${extraB}`, // duplicate → excluded
        '--add-dir', '-flag-injection',
        '--add-dir=--also-flag',
        '--add-dir',
      ],
      env: { HOME: fakeHome, QODER_CONFIG_DIR: cfgDir },
    });

    const addDirValues: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--add-dir') addDirValues.push(args[i + 1]!);
    }
    expect(addDirValues).toEqual([
      realpathSync(extraA),
      realpathSync(extraB),
      realpathSync(extraC),
    ]);
    // Fixed runner contract preserved: non-add-dir extraArgs are never forwarded.
    expect(args).not.toContain('ignored-override');
    expect(args).not.toContain('-flag-injection');
    expect(args).not.toContain('--also-flag');
  });

  it('rejects forbidden, relative, control-char, non-directory, dangling-symlink, and Qoder/Botmux credential paths in --add-dir', () => {
    const dir = makeTempDir();
    const fakeHome = join(dir, 'home');
    const hostQoder = join(fakeHome, '.qoder');
    const hostQoderAuth = join(hostQoder, '.auth');
    const botmuxHome = join(fakeHome, '.botmux');
    const customCfgDir = join(dir, 'custom-qoder-cfg');
    const customCfgAuth = join(customCfgDir, '.auth');
    const allowedDir = join(fakeHome, 'projects', 'repo-b');
    const regularFile = join(fakeHome, 'projects', 'notes.txt');
    const symlinkToAuth = join(fakeHome, 'projects', 'sneaky-auth-link');
    const danglingLink = join(fakeHome, 'projects', 'dangling-link');

    mkdirSync(hostQoderAuth, { recursive: true });
    mkdirSync(botmuxHome, { recursive: true });
    mkdirSync(customCfgAuth, { recursive: true });
    mkdirSync(allowedDir, { recursive: true });
    writeFileSync(regularFile, 'not a dir\n');
    symlinkSync(hostQoderAuth, symlinkToAuth);
    symlinkSync(join(hostQoderAuth, 'missing-target'), danglingLink);

    const resolved = resolveQoderAdditionalDirs({
      additionalDirs: [
        '',
        '   ',
        './relative',
        '../parent',
        '~other/repo',
        `${allowedDir}\n/injected`,
        `${allowedDir}\0null`,
        '-evil',
        '/',
        '/usr',
        '/etc',
        '/tmp',
        '/proc',
        '/run',
        '/run/lock',
        fakeHome, // HOME itself
        dir, // ancestor of customCfgDir & fakeHome
        hostQoder,
        hostQoderAuth,
        '~/.qoder',
        '~/.qoder/.auth',
        customCfgDir,
        customCfgAuth,
        botmuxHome,
        '~/.botmux',
        regularFile,
        symlinkToAuth,
        danglingLink,
        allowedDir,
      ],
      configDir: customCfgDir,
      nativeEnv: { HOME: fakeHome, QODER_CONFIG_DIR: customCfgDir },
    });

    expect(resolved).toEqual([realpathSync(allowedDir)]);
  });

  it('resolveLaunchAdditionalDirs merges sandboxPaths readWrite+readOnly, enforces deny/sensitiveRoots/existing-dir, and skips scratch mode', () => {
    const dir = makeTempDir();
    const fakeHome = join(dir, 'home');
    const botmuxHome = join(fakeHome, '.botmux');
    const hostQoder = join(dir, 'host-qoder-custom');
    const activeCfg = join(botmuxHome, 'bots', 'cli_1', 'qoder');
    const workspace = join(fakeHome, 'repo-main');
    const rwDir = join(fakeHome, 'repo-rw');
    const roDir = join(fakeHome, 'repo-ro');
    const deniedDir = join(fakeHome, 'repo-denied');
    const deniedSub = join(deniedDir, 'child');
    const missingDir = join(fakeHome, 'repo-missing');
    const fileEntry = join(fakeHome, 'single-file.txt');

    mkdirSync(hostQoder, { recursive: true });
    mkdirSync(activeCfg, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    mkdirSync(deniedSub, { recursive: true });
    writeFileSync(fileEntry, 'file\n');

    const sandboxPaths = {
      readWrite: [rwDir, workspace, fakeHome, '/', botmuxHome, deniedSub, missingDir],
      readOnly: ['~/repo-ro', hostQoder, fileEntry],
      deny: [deniedDir],
    };

    const resolved = resolveLaunchAdditionalDirs({
      sandboxPaths,
      scratchRequested: false,
      home: fakeHome,
      protectedRoots: { homeDirs: [fakeHome], botmuxHomes: [botmuxHome] },
      workingDir: workspace,
      configDir: activeCfg,
      nativeEnv: { HOME: fakeHome, QODER_CONFIG_DIR: activeCfg },
      sensitiveRoots: [hostQoder],
    });

    expect(resolved).toEqual([realpathSync(rwDir), realpathSync(roDir)]);

    // Scratch mode does not consult sandboxPaths.
    expect(resolveLaunchAdditionalDirs({
      sandboxPaths,
      scratchRequested: true,
      home: fakeHome,
      protectedRoots: { homeDirs: [fakeHome], botmuxHomes: [botmuxHome] },
      workingDir: workspace,
      configDir: activeCfg,
      nativeEnv: { HOME: fakeHome, QODER_CONFIG_DIR: activeCfg },
    })).toEqual([]);
  });
});
