import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import ts from 'typescript';
import { larkToolBindingPath } from '../src/core/lark-tool-binding.js';
import { isMessageListenerTaskAnchor } from '../src/core/message-listener-silence.js';
import { describe, expect, it } from 'vitest';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { buildWrappedLaunch } from '../src/setup/cli-selection.js';
import {
  GIT_ASKPASS_BASENAME,
  IDENTITY_DENIED_EXIT_CODE,
  installIdentityWrapper,
  prepareTriggerUserCliEnv,
  publishActiveTurn,
  sessionIdentityBinDir,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import { capabilityOn } from '../src/services/trigger-user-auth.js';
import { buildSessionChildEnv } from '../src/core/env-policy.js';
import { isRemoteBackendType } from '../src/core/persistent-backend.js';
import { migrateLegacySandboxFields } from '../src/adapters/cli/fs-policy.js';
import { applyOncallBytedcliTraceBinEnv, applyOncallTraceDirEnv } from '../src/utils/child-env.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const applySpawnOncallBytedcliTracePath = loadWorkerFunction('applySpawnOncallBytedcliTracePath', {
  applyOncallBytedcliTraceBinEnv,
  delimiter,
  sessionBytedcliTracePath: () => { throw new Error('Capture should be disabled for this fixture'); },
});

// worker.ts is a process entrypoint: execute its actual environment-assembly
// block without starting a worker, rather than recreating that block in a fixture.
const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const start = worker.indexOf('const identityShellEnv: Record<string, string> = {');
const end = worker.indexOf('const args = cliAdapter.buildArgs({', start);
if (start < 0 || end <= start) throw new Error('Cannot locate worker identity environment assembly');
const assembly = ts.transpileModule(worker.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const assemble = new Function('cfg', 'process', 'sessionIdentityBinDir', 'join', 'GIT_ASKPASS_BASENAME',
  'perBotInjectEnv', 'sandboxRequested', 'fileSandboxMode', 'effectiveResume',
  'effectiveAdapterSessionId', 'boundLark', 'larkToolBindingPath', 'identityDataDir',
  'isMessageListenerTaskAnchor', 'capabilityOn', 'applyOncallTraceDirEnv',
  // The extracted assembly's pre-buildArgs re-check reads the spawn-local
  // AtomCode isolation pin (worker.ts `isolatedAtomcodeHome`).
  'isolatedAtomcodeHome',
  // PR #4362 added the sibling Qoder pin (`else if (isolatedQoderHome)`) in the
  // same childEnv block inside this slice; the shell-env scenarios never launch
  // Qoder, so the injected value is inert but the binding must exist.
  'isolatedQoderHome',
  // The slice now also spans the Antigravity terminal launch-prep block
  // (PR #4543), which reads spawn-local transport/cli identity. These shell-env
  // contract scenarios never launch Antigravity; inert values make every
  // Antigravity branch short-circuit before its other free variables.
  'agyTransport', 'effectiveCliId',
  // Doubao ACP transport guard (PR #5578) sits in the same extracted slice.
  // These scenarios never launch Doubao; an inert value skips both transport
  // verify branches before their imported helper is touched.
  'dbTransport',
  // The Herdr resume-target wiring (PR #4287) added an unconditional
  // `let nativeResumeTarget = effectiveCliSessionId;` inside this slice; the
  // spawn-local native id is inert for these shell-env contract scenarios.
  'effectiveCliSessionId',
  // PR #4757's --add-dir wiring hoisted the child-env builder and the legacy
  // sandbox-path migration into the tail of this extracted slice (the
  // `buildArgsBaseEnv` const and the `launchAdditionalDirs` IIFE). The
  // shell-env scenarios run non-scratch with no sandboxPaths, so the IIFE
  // returns right after the migration no-op; bind the two real helpers and
  // the scratch flag the executed path references.
  'buildSessionChildEnv', 'migrateLegacySandboxFields', 'scratchRequested',
  'applySpawnOncallBytedcliTracePath', 'sessionScratchDir', 'willReattachPersistent',
  'isRemoteBackendType', 'effectiveBackendType', 'spawnNetworkShape', 'launchEnv',
  `${assembly}\nreturn identityShellEnv;`);

function workerShellEnv(sessionDataDir: string | undefined, enabled = true, tools = ['bytedcli'], boundLark = false, path?: string, sandboxRequested = false, launch: { cliId?: string; wrapperCli?: string; path?: string; oncallTraceDir?: string } = {}): Record<string, string> {
  return assemble(
    { sessionId: 'botmux-session', chatId: 'oc_chat', larkAppId: 'cli_app', cliId: launch.cliId ?? 'traex', wrapperCli: launch.wrapperCli, oncallTraceDir: launch.oncallTraceDir, triggerUserAuth: { enabled, tools } },
    { env: { PATH: path, ...(sessionDataDir === undefined ? {} : { SESSION_DATA_DIR: sessionDataDir, BOTMUX_DAEMON_IPC_PORT: '12345' }) } },
    sessionIdentityBinDir, join, GIT_ASKPASS_BASENAME, { PATH: launch.path }, sandboxRequested, sandboxRequested ? 'oncall' : 'off', false, 'native-session', boundLark, larkToolBindingPath, sessionDataDir,
    isMessageListenerTaskAnchor, capabilityOn, applyOncallTraceDirEnv,
    // These shell-env contract scenarios never launch AtomCode read isolation;
    // the `isolatedAtomcodeHome && ...` guard short-circuits on undefined.
    undefined,
    // Inert Qoder isolation pin for the PR #4362 branch in the same slice.
    undefined,
    // Inert Antigravity spawn locals (see the Function parameter list).
    undefined, undefined,
    // Inert Doubao transport local (PR #5578).
    undefined,
    // Inert spawn-local native resume id for the PR #4287 slice line.
    undefined,
    // PR #4757 slice-tail bindings (see the Function parameter list).
    buildSessionChildEnv, migrateLegacySandboxFields, false,
    applySpawnOncallBytedcliTracePath, sessionDataDir, false,
    isRemoteBackendType, 'pty', { loopbackShared: true }, { PATH: launch.path },
  );
}

function shellOverrides(args: string[]): Record<string, string> {
  const prefix = 'shell_environment_policy.set.';
  return Object.fromEntries(args.flatMap((arg, index) => {
    if (!arg.startsWith(prefix)) return [];
    expect(args[index - 1]).toBe('-c');
    const separator = arg.indexOf('=');
    return [[arg.slice(prefix.length, separator), JSON.parse(arg.slice(separator + 1))]];
  }));
}

const routingEnv = { BOTMUX_SESSION_ID: 'botmux-session', BOTMUX_CHAT_ID: 'oc_chat', BOTMUX_LARK_APP_ID: 'cli_app', BOTMUX_SESSION_SCOPE: 'chat' };

describe('worker trigger-user shell contract', () => {
  it('passes the assigned Oncall trace path to Codex tools even without trigger-user auth', () => {
    const oncallTraceDir = '/tmp/oncall trace/session';
    const shellSubprocessEnv = workerShellEnv(undefined, false, [], false, undefined, false, { cliId: 'codex', oncallTraceDir });
    const args = createCodexAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', resume: false, shellSubprocessEnv });
    expect(shellOverrides(args).BOTMUX_ONCALL_TRACE_DIR).toBe(oncallTraceDir);
  });
  it('uses the configured per-bot PATH ahead of the daemon PATH', () => {
    const env = workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { path: '/bot/bin:/usr/bin' });
    expect(env.PATH).toBe(env.BOTMUX_IDENTITY_BIN + ':/bot/bin:/usr/bin');
  });
  it.each(['aiden x codex', 'cjadk codex'])('leaves final %s gateway composition unchanged', wrapperCli => {
    const createAdapter = createCodexAdapter;
    const current = workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { cliId: 'codex', wrapperCli });
    const prior = { ...current }; delete prior.PATH;
    const compose = (shellSubprocessEnv: Record<string, string>) => buildWrappedLaunch(wrapperCli,
      createAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', shellSubprocessEnv }), bin => '/bin/' + bin);
    expect(compose(current)).toEqual(compose(prior));
    expect(current).not.toHaveProperty('PATH');
  });
  it('does not change other CLI tool PATH policies', () => {
    expect(workerShellEnv('/tmp/data', false, [], true, '/daemon/bin', false, { cliId: 'codex' })).not.toHaveProperty('PATH');
  });
  it('preserves the sandbox-owned command PATH instead of overriding it with host paths', () => {
    expect(workerShellEnv('/tmp/data', false, [], true, '/usr/bin:/bin', true)).not.toHaveProperty('PATH');
  });
  it('pins the managed wrapper PATH in explicit tool policy after a CLI launcher resets its inherited PATH', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'managed-tool-path-'));
    try {
      const inheritedPath = '/usr/bin:/bin';
      const shellEnv = workerShellEnv(dataDir, false, [], true, inheritedPath);
      const bin = shellEnv.BOTMUX_IDENTITY_BIN;
      // Install a harmless wrapper fixture through the same generated layout.
      const wrapper = installIdentityWrapper(bin, 'bytedcli', '/bin/true')!;
      for (const createAdapter of [createTraexAdapter]) {
        const args = createAdapter('/bin/cli').buildArgs({ sessionId: 'native-session', shellSubprocessEnv: shellEnv });
        const overrides = shellOverrides(args);
        // CLI tool processes may reset PATH and use sh without reading BASH_ENV.
        // Only explicit .set entries cross that boundary reliably.
        const result = spawnSync('/bin/sh', ['-c', 'command -v bytedcli'], {
          env: { PATH: inheritedPath, ...overrides }, encoding: 'utf8', timeout: 5000,
        });
        expect(result.stdout.trim()).toBe(wrapper);
        expect(overrides.PATH.split(':')[0]).toBe(bin);
      }
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
  it('uses the credential file identity, not the native CLI resume identity', () => {
    const dataDir = '/tmp/data "quoted"';
    expect(workerShellEnv(dataDir)).toEqual({
      ...routingEnv,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_IDENTITY_BIN: sessionIdentityBinDir(dataDir, 'botmux-session'),
      ZDOTDIR: join(sessionIdentityBinDir(dataDir, 'botmux-session'), 'shell'),
      BASH_ENV: join(sessionIdentityBinDir(dataDir, 'botmux-session'), 'shell', 'bash_env.sh'),
      GIT_ASKPASS: join(sessionIdentityBinDir(dataDir, 'botmux-session'), GIT_ASKPASS_BASENAME),
    });
  });

  it('retains routing without identity wrappers when auth is off or has no data root', () => {
    expect(workerShellEnv('/tmp/data', false)).toEqual(routingEnv);
    expect(workerShellEnv(undefined)).toEqual(routingEnv);
  });

  it.each([false, true])('forwards a bound lark entry with trigger-user auth enabled=%s', (enabled) => {
    const dataDir = '/tmp/data "quoted"';
    const bin = sessionIdentityBinDir(dataDir, 'botmux-session');
    expect(workerShellEnv(dataDir, enabled, ['lark-cli'], true)).toEqual({
      ...routingEnv,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_IDENTITY_BIN: bin,
      ZDOTDIR: join(bin, 'shell'),
      BASH_ENV: join(bin, 'shell', 'bash_env.sh'),
      BOTMUX_LARK_TOOL_BINDING: larkToolBindingPath(dataDir, 'botmux-session'),
      BOTMUX_DAEMON_IPC_PORT: '12345',
    });
  });

  it('does not request git askpass for lark-only authentication', () => {
    expect(workerShellEnv('/tmp/data', true, ['lark-cli'])).not.toHaveProperty('GIT_ASKPASS');
  });
});

describe('wrapper rendering model (review gate: no resolver argv on legacy paths)', () => {
  function install(model: 'single' | 'proven', execution?: { appId: string; ipcPort?: number }): { outer: string; identity: string } {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-wrapper-model-'));
    const realTool = join(dataDir, 'bytedcli');
    writeFileSync(realTool, '#!/bin/sh\nprintf ok\n', { mode: 0o755 });
    const shellEnv: Record<string, string> = { PATH: dataDir };
    const log = () => {};
    prepareTriggerUserCliEnv(
      shellEnv, dataDir, 'gate-session',
      { enabled: true, tools: ['bytedcli'] } as any, log, model, execution,
    );
    const binDir = shellEnv.BOTMUX_IDENTITY_BIN!;
    // The governed `bytedcli` entry is the invocation-audit supervisor; the
    // identity renderer is layered behind it as `.bytedcli-identity`.
    return {
      outer: readFileSync(join(binDir, 'bytedcli'), 'utf8'),
      identity: readFileSync(join(binDir, '.bytedcli-identity'), 'utf8'),
    };
  }

  it('renders NO cli-identity-runner argv and NO --ipc-port for the single model', () => {
    const { outer, identity } = install('single');
    // The identity model contract lives in the inner identity wrapper.
    expect(identity).not.toContain('cli-identity-runner');
    expect(identity).not.toContain('--ipc-port');
    // It uses the legacy single-file source block instead.
    expect(identity).toContain('.data"');
    // The outer entry is the audit supervisor chaining that inner wrapper.
    expect(outer).toContain('bytedcli-audit-runner');
    expect(outer).toContain('.bytedcli-identity');
  });

  it('renders the runner argv and eval block for the proven model', () => {
    const { outer, identity } = install('proven', { appId: 'cli_app', ipcPort: 12345 });
    expect(identity).toContain('cli-identity-runner');
    expect(identity).toContain('--ipc-port');
    expect(identity).toContain('12345');
    expect(identity).toContain('eval "$__botmux_cred_body"');
    // Proven wrapper must never name a turns/ path or source a disk file.
    expect(identity).not.toContain('turns/');
    expect(identity).not.toContain('. "$__botmux_cred"');
    // The audit supervisor sits in front of the proven identity wrapper.
    expect(outer).toContain('bytedcli-audit-runner');
    expect(outer).toContain('.bytedcli-identity');
  });
});

describe.each([
  ['traex', createTraexAdapter],
  ['codex', createCodexAdapter],
] as const)('%s explicit identity environment', (_name, createAdapter) => {
  it('emits each routing override once and skips undefined config values', () => {
    const args = createAdapter('/bin/cli').buildArgs({
      sessionId: 'native-session',
      shellSubprocessEnv: { ...routingEnv, UNSET: undefined } as unknown as Record<string, string>,
    });
    expect(args.filter(arg => arg.startsWith('shell_environment_policy.set.BOTMUX_SESSION_ID='))).toHaveLength(1);
    expect(shellOverrides(args)).toMatchObject(routingEnv);
    expect(shellOverrides(args)).not.toHaveProperty('UNSET');
  });

  it('forwards the bound lark entry to shell commands without legacy authentication', () => {
    const shellEnv = workerShellEnv('/tmp/bound-lark', false, [], true);
    const args = createAdapter('/bin/cli').buildArgs({
      sessionId: 'native-session', shellSubprocessEnv: shellEnv,
    });
    expect(shellOverrides(args)).toEqual(shellEnv);
    expect(args.filter(arg => arg.startsWith('shell_environment_policy.set.BOTMUX_LARK_TOOL_BINDING='))).toHaveLength(1);
  });

  it.each([false, true])('runs the real wrapper without inherited identity variables, resume=%s', (resume) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-shell-env-'));
    try {
      const shellEnv = workerShellEnv(dataDir);
      const realTool = join(dataDir, 'real-tool');
      writeFileSync(realTool, '#!/bin/sh\nprintf "%s" "$BYTEDCLI_USER_CLOUD_JWT"\n', { mode: 0o755 });
      const wrapper = installIdentityWrapper(shellEnv.BOTMUX_IDENTITY_BIN, 'bytedcli', realTool, 'single')!;
      const args = createAdapter('/bin/cli').buildArgs({
        sessionId: 'native-session',
        resume,
        resumeSessionId: resume ? 'native-session' : undefined,
        shellSubprocessEnv: shellEnv,
      });
      // Model a shell receiving ONLY the adapter's explicit .set entries. This
      // tests our contract, not any particular TRAE version's inheritance policy.
      const toolEnv = { PATH: '/usr/bin:/bin', ...shellOverrides(args) };
      expect(toolEnv).not.toHaveProperty('BYTEDCLI_USER_CLOUD_JWT');
      const run = (env: Record<string, string> = toolEnv) => spawnSync('/bin/sh', [wrapper, 'x'], {
        env, encoding: 'utf8', timeout: 5_000,
      });
      const publish = (token: string, turnId: string) => {
        writeSessionIdentity(dataDir, 'botmux-session', { tool: 'bytedcli', cloudJwt: token, turnId });
        publishActiveTurn(dataDir, 'botmux-session', turnId);
      };
      publish('test-alice', 'turn-a');
      expect(run()).toMatchObject({ status: 0, stdout: 'test-alice' });
      publish('test-bob', 'turn-b');
      expect(run()).toMatchObject({ status: 0, stdout: 'test-bob' });

      for (const key of ['BOTMUX_SESSION_ID', 'SESSION_DATA_DIR']) {
        const missing: Record<string, string> = { ...toolEnv };
        delete missing[key];
        expect(run(missing)).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
      }
      publishActiveTurn(dataDir, 'botmux-session', 'turn-a');
      // Single-snapshot model: B's publication overwrote the only file (stamped
      // turn-b), so pointing the marker back at turn-a is a mismatch and denies.
      // Per-turn tail access across overwrite is the proven model's contract.
      expect(run()).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
      publishActiveTurn(dataDir, 'botmux-session', 'turn-unprepared');
      expect(run()).toMatchObject({ status: IDENTITY_DENIED_EXIT_CODE, stdout: '' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
