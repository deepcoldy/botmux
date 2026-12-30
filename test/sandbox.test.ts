/**
 * sandbox.test.ts
 *
 * Tests for the DIRECT-mode file sandbox module: the relay security boundary
 * (validateRelayRequest / materializeOutboxFile — the sandbox↔host trust
 * boundary, unchanged by the fs-policy refactor) and the platform gate of
 * prepareDirectSandbox. The pure mount-plan logic lives in fs-policy.ts and is
 * covered by fs-policy.test.ts.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdtempSync, existsSync, writeFileSync, readFileSync, symlinkSync, realpathSync, mkdirSync, rmSync, statSync, lstatSync, chmodSync, utimesSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { once } from 'node:events';
import { bwrapLarkCliDataDirArgs, buildCredentialOnlySandboxArgs, buildRelayHostArgs, buildRelayHostEnv, validateRelayRequest, materializeOutboxFile, prepareDirectSandbox, sandboxTarOptions, attachSandboxOutbox, sandboxTreeSurvivesWorkerExit, sweepOrphanSandboxes, coreOnlyPidNamespaceDegrade, coreOnlyPidNamespaceDegradeDecision, bwrapCanUnsharePid, pidNsDualProbeCanUnshare, __testOnly_resetPidNamespaceProbe } from '../src/adapters/backend/sandbox.js';
import * as systemBwrap from '../src/core/system-bwrap.js';
import { linuxIsolationLaunch } from '../src/core/linux-isolation.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { usePlanOnlyBwrap } from './helpers/plan-only-bwrap.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { buildCredentialIsolationRules } from '../src/adapters/cli/read-isolation.js';
import { protectedMcpHomeDenyPaths, protectedMcpHomePaths, type ProtectedMcpWorkerPolicy } from '../src/core/protected-mcp-capabilities.js';
import { PROTECTED_HTTP_EGRESS_SOCKET_ENV, protectedHttpEgressAuthTokenPath } from '../src/core/protected-http-egress-host.js';
import { materializeProtectedHttpLoopbackArgs } from '../src/core/protected-http-egress-loopback.js';
import type { NetworkLaunchPlan } from '../src/core/sandbox-network-launch.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'sbx-'));

describe('codex-app sandboxExtraExecPaths', () => {
  it('returns exactly the resolved codex bin and never the working dir', () => {
    // pathOverride is absolute → resolveCommand short-circuits (no shell-out / flake).
    const runCodex = '/run/user/1001/fnm_multishells/abc_123/bin/codex';
    const adapter = createCodexAppAdapter(runCodex);
    // build args with a /run working dir — must NOT leak into the exec-path list.
    adapter.buildArgs({ sessionId: 's1', resume: false, workingDir: '/run/user/1001/proj' });
    const extra = adapter.sandboxExtraExecPaths?.();
    expect(extra).toEqual([runCodex]);
    expect(extra).not.toContain('/run/user/1001/proj');
  });
});

describe('bwrap 的 LARKSUITE_CLI_DATA_DIR 参数', () => {
  it('清除继承值或固定到指定绝对路径', () => {
    expect(bwrapLarkCliDataDirArgs(null)).toEqual(['--unsetenv', 'LARKSUITE_CLI_DATA_DIR']);
    expect(bwrapLarkCliDataDirArgs('/data/personal tools')).toEqual(['--setenv', 'LARKSUITE_CLI_DATA_DIR', '/data/personal tools']);
  });
});

describe('prepareDirectSandbox platform gate', () => {
  it('returns null off-linux (worker treats null as a hard error, never silent-unsandboxed)', () => {
    if (process.platform === 'linux') return; // gate only observable off-linux
    const r = prepareDirectSandbox({
      sessionId: 's1', dataDir: tmp(),
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: '/x', home: '/home/u', cliBin: '/usr/bin/true', cliArgs: [],
    });
    expect(r).toBeNull();
  });
});

describe.each([true, false])('prepareDirectSandbox 的嵌套 userns 封堵（原生支持=%s）', native => {
  usePlanOnlyBwrap(native);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); });

  it.each([
    { compact: false, broker: false }, { compact: true, broker: false },
    { compact: false, broker: true }, { compact: true, broker: true },
  ])('挂载选项与 seccomp 保持配对 %j', ({ compact, broker }) => {
    const root = realpathSync(tmp());
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const parent = join(root, 'readonly');
      const missing = join(parent, 'credential');
      mkdirSync(parent);
      plan = prepareDirectSandbox({
        sessionId: 'seal', dataDir: join(root, 'data'), home: root, chdir: '/',
        cliBin: '/bin/sh', cliArgs: [], useBwrapArgsFile: compact, bytedcliBroker: broker,
        policy: { net: true, writeRegexes: [], protectedDenyPaths: [missing], rules: [
          { path: parent, access: 'readOnly', source: 'mandatory' },
          { path: missing, access: 'deny', source: 'mandatory' },
        ] },
      });
      expect(plan).not.toBeNull();
      expect(!!plan!.argsFile).toBe(compact);
      const args = compact ? readFileSync(plan!.argsFile!, 'utf8').split('\0') : plan!.args;
      expect(args.includes('--disable-userns')).toBe(native);
      expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual(['--cap-drop', 'ALL']);
      if (broker) expect(args.some((arg, i) => arg === '--tmpfs' && args[i + 1] === parent)).toBe(true);
      const filter = (script: string) => script.match(/printf '([^']+)'/)?.[1];
      const expected = filter(linuxIsolationLaunch('bwrap', [], { blockUserns: !native }).args[1]!);
      expect(expected).toBeTruthy();
      expect(filter(plan!.args[1]!)).toBe(expected);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      plan?.cleanup();
      rmSandboxScratch(root);
    }
  });

  it('网络策略只使用 bwrap 原生封堵', () => {
    const root = realpathSync(tmp());
    const probe = vi.spyOn(systemBwrap, 'bwrapSupportsDisableUserns');
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const prepare = () => prepareDirectSandbox({
        sessionId: 'network', dataDir: root, home: root, chdir: '/', cliBin: '/bin/sh', cliArgs: [],
        policy: { rules: [], net: true, writeRegexes: [] },
        networkPolicy: { version: 1, public: { mode: 'allow' }, private: { mode: 'allow' } },
      });
      if (native) {
        plan = prepare();
        expect(plan).not.toBeNull();
        const network = JSON.parse(Buffer.from(plan!.args.at(-1)!, 'base64').toString('utf8')) as NetworkLaunchPlan;
        expect(network.args).toContain('--add-seccomp-fd');
        expect(network.args).toContain('--disable-userns');
        expect(network.args[1]).toBe(linuxIsolationLaunch('bwrap', []).args[1]);
      } else {
        expect(prepare).toThrow(/requires bwrap with --add-seccomp-fd and --disable-userns/);
      }
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
      Object.defineProperty(process, 'platform', platform);
      plan?.cleanup();
      rmSandboxScratch(root);
    }
  });
});

describe('prepareDirectSandbox protected egress socket mount', () => {
  usePlanOnlyBwrap();

  it('rejects a model bridge without network isolation or with a mismatched guard socket', () => {
    if (process.platform !== 'linux') return;
    const common = {
      sessionId: 'invalid-model-bridge', dataDir: '/unused',
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: '/unused', home: '/unused', cliBin: '/bin/true', cliArgs: [],
      protectedHttpBridge: {
        socketPath: '/guard/e.sock', policyId: 'fixture.write.v1', targetIndex: 0,
        placeholderOrigin: 'http://127.0.0.1:0',
      },
    };
    expect(() => prepareDirectSandbox(common)).toThrow();
    expect(() => prepareDirectSandbox({
      ...common,
      networkPolicy: { version: 1, public: { mode: 'allow' }, private: { mode: 'allow' } },
      protectedEgressSocketPath: '/other/e.sock',
    })).toThrow();
  });

  async function listen(path: string): Promise<Server> {
    const server = createServer();
    server.listen(path);
    await once(server, 'listening');
    return server;
  }

  it('carries the actual Codex argument boundary through the shell and bwrap launch plan', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-provider-argv-'));
    const socketDir = join(root, 'sockets');
    const dataDir = join(root, 'data');
    mkdirSync(socketDir, { mode: 0o700 });
    mkdirSync(dataDir);
    const gatewayPath = join(socketDir, 'g.sock');
    const egressPath = join(socketDir, 'e.sock');
    const gateway = await listen(gatewayPath);
    const egress = await listen(egressPath);
    const prompt = 'Keep http://127.0.0.1:0 in this prompt unchanged';
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'provider-argv', dataDir,
        policy: { rules: [], net: true, writeRegexes: [] },
        networkPolicy: { version: 1, public: { mode: 'allow' }, private: { mode: 'allow' } },
        chdir: root, home: root, cliBin: '/bin/true',
        cliArgs: ['-c', 'model_providers.fixture.base_url="http://127.0.0.1:0/relay"', '--', prompt],
        mcpGatewaySocketPath: gatewayPath,
        protectedEgressSocketPath: egressPath,
        protectedHttpBridge: {
          socketPath: egressPath, policyId: 'fixture.write.v1', targetIndex: 0,
          placeholderOrigin: 'http://127.0.0.1:0',
        },
      });
      expect(plan).not.toBeNull();
      const launch = JSON.parse(Buffer.from(plan!.args.at(-1)!, 'base64').toString('utf8')) as NetworkLaunchPlan;
      const result = materializeProtectedHttpLoopbackArgs(
        launch.args, 'http://127.0.0.1:0', 'http://127.0.0.1:43123', launch.protectedHttpBridgeArgsOffset,
      );
      const offset = launch.protectedHttpBridgeArgsOffset!;
      expect(result.slice(offset)).toEqual([
        '-c', 'model_providers.fixture.base_url="http://127.0.0.1:43123/relay"', '--', prompt,
      ]);
      expect(result[offset - 1]).toBe(realpathSync('/bin/true'));
      expect(result.slice(0, offset)).toEqual(launch.args.slice(0, offset));
    } finally {
      plan?.cleanup();
      await Promise.all([new Promise<void>(resolve => gateway.close(() => resolve())), new Promise<void>(resolve => egress.close(() => resolve()))]);
      rmSandboxScratch(root);
    }
  });

  it('mounts the shared private socket directory once and exposes only sandbox socket paths', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-protected-egress-'));
    const socketDir = join(root, 'sockets');
    const dataDir = join(root, 'data');
    mkdirSync(socketDir, { mode: 0o700 });
    mkdirSync(dataDir);
    const gatewayPath = join(socketDir, 'g.sock');
    const egressPath = join(socketDir, 'e.sock');
    const gateway = await listen(gatewayPath);
    const egress = await listen(egressPath);
    mkdirSync(dirname(protectedHttpEgressAuthTokenPath(egressPath)), { mode: 0o700 });
    writeFileSync(protectedHttpEgressAuthTokenPath(egressPath), 'host-auth-token-fixture\n', { mode: 0o600 });
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'protected-egress',
        dataDir,
        policy: { rules: [], net: true, writeRegexes: [] },
        chdir: root,
        home: root,
        cliBin: '/bin/true',
        cliArgs: [],
        mcpGatewaySocketPath: gatewayPath,
        protectedEgressSocketPath: egressPath,
      });
      expect(plan).not.toBeNull();
      const args = plan!.args;
      const mounts = args.filter((value, index) => value === '--ro-bind'
        && args[index + 1] === realpathSync(socketDir)
        && args[index + 2] === '/run/botmux-mcp');
      expect(mounts).toHaveLength(1);
      expect(plan!.env.BOTMUX_MCP_GATEWAY_SOCKET).toBe('/run/botmux-mcp/g.sock');
      expect(plan!.env[PROTECTED_HTTP_EGRESS_SOCKET_ENV]).toBe('/run/botmux-mcp/e.sock');
      expect(plan!.env.BOTMUX_PROTECTED_EGRESS_PROTOCOL).toBe('shared-read-v1');
      const childArgv = args.slice(args.lastIndexOf('--') + 1);
      expect(JSON.stringify({ childArgv, env: plan!.env })).not.toContain(socketDir);
      expect(JSON.stringify({ args, env: plan!.env })).not.toContain('host-auth-token-fixture');
    } finally {
      plan?.cleanup();
      await Promise.all([new Promise<void>(resolve => gateway.close(() => resolve())), new Promise<void>(resolve => egress.close(() => resolve()))]);
      rmSandboxScratch(root);
    }
  });

  it('routes model and local-service bridges without exposing host sockets when MCP is disabled', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-local-service-bridge-'));
    const socketDir = join(root, 'sockets');
    const dataDir = join(root, 'data');
    mkdirSync(socketDir, { mode: 0o700 });
    mkdirSync(dataDir);
    const egressPath = join(socketDir, 'e.sock');
    const egress = await listen(egressPath);
    mkdirSync(dirname(protectedHttpEgressAuthTokenPath(egressPath)), { mode: 0o700 });
    writeFileSync(protectedHttpEgressAuthTokenPath(egressPath), 'host-auth-token-fixture\n', { mode: 0o600 });
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'local-service-bridge',
        dataDir,
        policy: { rules: [], net: true, writeRegexes: [] },
        networkPolicy: { version: 1, public: { mode: 'allow' }, private: { mode: 'allow' } },
        chdir: root,
        home: root,
        cliBin: '/bin/true',
        cliArgs: ['-c', 'model_providers.fixture.base_url="http://127.0.0.1:0/relay"'],
        protectedHttpBridge: {
          socketPath: egressPath, policyId: 'fixture.write.v1', targetIndex: 0,
          placeholderOrigin: 'http://127.0.0.1:0',
        },
        localServiceBridges: [{
          socketPath: egressPath,
          serviceId: 'lark-tool-identity',
          listenPort: 7950,
          method: 'POST',
          path: '/api/sessions/session-a/lark-tool-identity',
          forwardHeaders: ['content-type', 'x-botmux-lark-session'],
          attestProcessPeer: true,
        }],
      });
      expect(plan).not.toBeNull();
      const encoded = plan!.args.at(-1)!;
      const launch = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      expect(launch.protectedHttpBridge).toEqual({
        socketPath: egressPath, policyId: 'fixture.write.v1', targetIndex: 0,
        placeholderOrigin: 'http://127.0.0.1:0',
      });
      expect(materializeProtectedHttpLoopbackArgs(
        launch.args, 'http://127.0.0.1:0', 'http://127.0.0.1:43123', launch.protectedHttpBridgeArgsOffset,
      ).slice(launch.protectedHttpBridgeArgsOffset)).toEqual([
        '-c', 'model_providers.fixture.base_url="http://127.0.0.1:43123/relay"',
      ]);
      expect(launch.args).not.toContain(socketDir);
      expect(launch.localServiceBridges).toEqual([{
        socketPath: egressPath,
        serviceId: 'lark-tool-identity',
        listenPort: 7950,
        method: 'POST',
        path: '/api/sessions/session-a/lark-tool-identity',
        forwardHeaders: ['content-type', 'x-botmux-lark-session'],
        attestProcessPeer: true,
      }]);
      expect(plan!.env.BOTMUX_MCP_GATEWAY_SOCKET).toBeUndefined();
      expect(plan!.env[PROTECTED_HTTP_EGRESS_SOCKET_ENV]).toBeUndefined();
    } finally {
      plan?.cleanup();
      await new Promise<void>(resolve => egress.close(() => resolve()));
      rmSandboxScratch(root);
    }
  });

  it('rejects an egress socket outside the MCP directory or a non-socket leaf', async () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-protected-egress-invalid-'));
    const socketDir = join(root, 'sockets');
    const otherDir = join(root, 'other');
    const dataDir = join(root, 'data');
    mkdirSync(socketDir, { mode: 0o700 });
    mkdirSync(otherDir, { mode: 0o700 });
    mkdirSync(dataDir);
    const gatewayPath = join(socketDir, 'g.sock');
    const outsidePath = join(otherDir, 'e.sock');
    const gateway = await listen(gatewayPath);
    const outside = await listen(outsidePath);
    const nonSocket = join(socketDir, 'not-a-socket');
    writeFileSync(nonSocket, 'x');
    const common = {
      sessionId: 'protected-egress-invalid', dataDir,
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: root, home: root, cliBin: '/bin/true', cliArgs: [],
      mcpGatewaySocketPath: gatewayPath,
    };
    try {
      expect(prepareDirectSandbox({ ...common, protectedEgressSocketPath: outsidePath })).toBeNull();
      expect(prepareDirectSandbox({ ...common, protectedEgressSocketPath: nonSocket })).toBeNull();
    } finally {
      await Promise.all([new Promise<void>(resolve => gateway.close(() => resolve())), new Promise<void>(resolve => outside.close(() => resolve()))]);
      rmSandboxScratch(root);
    }
  });

});

describe('credential-only managed-origin carve-out', () => {
  it('hides the shared parent before exposing only the owning rotating directory', () => {
    const parent = '/srv/botmux/data/read-isolation';
    const own = `${parent}/origin-${'a'.repeat(64)}`;
    const args = buildCredentialOnlySandboxArgs({
      hideDirectories: ['/srv/botmux/device-authority'],
      hideFiles: ['/srv/botmux/.dashboard-secret'],
      privateReadonlyDirectories: [{ parent, directory: own }],
      workingDir: '/workspace',
      cliBin: '/usr/bin/true',
      cliArgs: [],
    });
    const hideParentAt = args.findIndex((value, index) => value === '--tmpfs'
      && args[index + 1] === parent);
    const exposeOwnAt = args.findIndex((value, index) => value === '--ro-bind'
      && args[index + 1] === own && args[index + 2] === own);
    expect(hideParentAt).toBeGreaterThan(-1);
    expect(exposeOwnAt).toBe(hideParentAt + 2);
    expect(args).not.toContain(`${parent}/origin-${'b'.repeat(64)}`);
  });

  it('groups sibling private directories by parent so one tmpfs does not mask another', () => {
    const parent = '/srv/botmux/data/read-isolation';
    const ownA = `${parent}/origin-${'a'.repeat(64)}`;
    const ownB = `${parent}/origin-${'b'.repeat(64)}`;
    const args = buildCredentialOnlySandboxArgs({
      hideDirectories: ['/srv/botmux/device-authority'],
      hideFiles: ['/srv/botmux/.dashboard-secret'],
      privateReadonlyDirectories: [
        { parent, directory: ownB },
        { parent, directory: ownA },
        { parent, directory: ownA },
      ],
      workingDir: '/workspace',
      cliBin: '/usr/bin/true',
      cliArgs: [],
    });
    const parentTmpfs = args
      .map((value, index) => value === '--tmpfs' && args[index + 1] === parent ? index : -1)
      .filter(index => index >= 0);
    const binds = args
      .map((value, index) => value === '--ro-bind'
        && args[index + 1].startsWith(`${parent}/origin-`)
        && args[index + 1] === args[index + 2]
        ? args[index + 1]
        : null)
      .filter((value): value is string => value !== null);
    expect(parentTmpfs).toHaveLength(1);
    expect(binds).toEqual([ownA, ownB]);
    expect(parentTmpfs[0]).toBeLessThan(args.indexOf('--chdir'));
  });

  it('rejects a private directory outside the hidden parent', () => {
    expect(() => buildCredentialOnlySandboxArgs({
      hideDirectories: ['/srv/botmux/device-authority'],
      hideFiles: [],
      privateReadonlyDirectories: [{
        parent: '/srv/botmux/data/read-isolation',
        directory: '/srv/other/origin',
      }],
      workingDir: '/workspace',
      cliBin: '/usr/bin/true',
      cliArgs: [],
    })).toThrow(/must be below/);
  });
});

describe('configured protected MCP credential masks', () => {
  const policy: ProtectedMcpWorkerPolicy = {
    capabilities: [],
    protectedHomePaths: ['.fixture-credential', '.missing-fixture-credential'],
    redactEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN'],
  };

  it('keeps missing declared Home paths in credential-only deny masks', () => {
    const home = '/home/fixture';
    const protectedPaths = protectedMcpHomePaths(home, policy);
    const rules = buildCredentialIsolationRules({ homeDir: home, botmuxHome: `${home}/.botmux` }, protectedPaths);
    const missing = `${home}/.missing-fixture-credential`;
    expect(rules.denyPaths).toContain(missing);
    const args = buildCredentialOnlySandboxArgs({
      hideDirectories: [missing],
      hideFiles: [],
      workingDir: '/workspace',
      cliBin: '/usr/bin/true',
      cliArgs: [],
    });
    expect(args.slice(args.indexOf('--tmpfs', args.indexOf('--dev')))).toContain(missing);
  });

  it('keeps a protected symlink path lexical instead of resolving to its target', () => {
    const home = mkdtempSync(join(tmpdir(), 'protected-home-'));
    const target = join(home, 'credential-target');
    const link = join(home, '.fixture-credential');
    writeFileSync(target, 'secret');
    symlinkSync(target, link);
    try {
      const [protectedPath] = protectedMcpHomePaths(home, policy);
      expect(protectedPath).toBe(link);
      expect(lstatSync(protectedPath).isSymbolicLink()).toBe(true);
      const args = buildCredentialOnlySandboxArgs({
        hideDirectories: [],
        hideFiles: [protectedPath],
        workingDir: home,
        cliBin: '/usr/bin/true',
        cliArgs: [],
      });
      expect(args).toContain(link);
      expect(args).not.toContain(realpathSync(link));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails closed before a protected Home deny can follow an intermediate symlink', () => {
    const home = mkdtempSync(join(tmpdir(), 'protected-parent-home-'));
    const outside = mkdtempSync(join(tmpdir(), 'protected-parent-outside-'));
    symlinkSync(outside, join(home, 'nested'));
    const nestedPolicy: ProtectedMcpWorkerPolicy = {
      capabilities: [],
      protectedHomePaths: ['nested/credential.json'],
      redactEnv: ['FIXTURE_SECRET'],
    };
    try {
      expect(() => {
        const protectedPaths = protectedMcpHomeDenyPaths(home, nestedPolicy);
        buildCredentialIsolationRules(
          { homeDir: home, botmuxHome: join(home, '.botmux') },
          protectedPaths,
        );
      }).toThrow(/protected MCP Home path.*symbolic link/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// The pid-namespace degrade (drop --unshare-pid for a nested sandbox that can't
// mount /proc in a new pid ns) MUST be gated to core-only. On a normal/mixed
// fleet a sibling transport bot's worker carries LARK_APP_SECRET in its env, so
// dropping pid isolation would expose it via /proc/<pid>/environ. The gate is
// BOTMUX_CORE_ONLY=1 && !bwrapCanUnsharePid() — and BOTMUX_CORE_ONLY short-
// circuits FIRST, so the normal fleet never even runs the probe, never degrades.
describe('coreOnlyPidNamespaceDegrade gate (credential-safety)', () => {
  it('is FALSE without BOTMUX_CORE_ONLY, regardless of host pid-ns support (normal fleet keeps --unshare-pid)', () => {
    const prev = process.env.BOTMUX_CORE_ONLY;
    delete process.env.BOTMUX_CORE_ONLY;
    __testOnly_resetPidNamespaceProbe();
    try {
      expect(coreOnlyPidNamespaceDegrade()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prev;
      __testOnly_resetPidNamespaceProbe();
    }
  });

  it('under BOTMUX_CORE_ONLY, tracks the host probe: degrade IFF the host cannot unshare-pid', () => {
    const prev = process.env.BOTMUX_CORE_ONLY;
    process.env.BOTMUX_CORE_ONLY = '1';
    __testOnly_resetPidNamespaceProbe();
    try {
      // On this (non-nested) host the probe should succeed → NO degrade. In a
      // nested sandbox the same call returns true. We assert the invariant that
      // degrade === (core-only AND probe-says-cant): here core-only is on, so
      // the result must be the negation of the raw probe.
      const canUnshare = bwrapCanUnsharePid();
      expect(coreOnlyPidNamespaceDegrade()).toBe(!canUnshare);
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prev;
      __testOnly_resetPidNamespaceProbe();
    }
  });

  it('never drops the PID namespace when any credential-bearing host channel is exposed', () => {
    expect(coreOnlyPidNamespaceDegradeDecision({
      coreOnly: true,
      canUnsharePid: false,
      credentialBearingHostChannel: true,
    })).toBe(false);
    const prev = process.env.BOTMUX_CORE_ONLY;
    process.env.BOTMUX_CORE_ONLY = '1';
    __testOnly_resetPidNamespaceProbe();
    try {
      expect(coreOnlyPidNamespaceDegrade({ credentialBearingHostChannel: true })).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prev;
      __testOnly_resetPidNamespaceProbe();
    }
  });

  // codex review concern #2 (P1): a naive probe treats ANY bwrap failure as
  // "safe to drop --unshare-pid". Three-state classification (success /
  // clean-nonzero / inconclusive) is load-bearing — a timeout/spawn-error must
  // NOT be lumped with a clean nonzero exit. Degrade ONLY on the exact nested
  // signature: full=clean-nonzero (bwrap definitively rejected the pid-ns run)
  // AND weak=success (accepted it without pid-ns). Everything else fail-closed.
  describe('pidNsDualProbeCanUnshare (three-state, fail-closed)', () => {
    it('full success → CAN unshare-pid (no degrade), regardless of weak', () => {
      expect(pidNsDualProbeCanUnshare('success', 'success')).toBe(true);
      expect(pidNsDualProbeCanUnshare('success', 'clean-nonzero')).toBe(true);
      expect(pidNsDualProbeCanUnshare('success', 'inconclusive')).toBe(true);
    });
    it('full clean-nonzero + weak success → nested signature → CANNOT unshare-pid (the ONLY degrade case)', () => {
      expect(pidNsDualProbeCanUnshare('clean-nonzero', 'success')).toBe(false);
    });
    it('BOTH clean-nonzero (fake bwrap always exits 1 — codex repro) → bwrap broken, NOT pid-ns → CAN unshare-pid (fail-closed)', () => {
      expect(pidNsDualProbeCanUnshare('clean-nonzero', 'clean-nonzero')).toBe(true);
    });
    it('full INCONCLUSIVE (timeout / spawn-error / signal) + weak success → NOT evidence of pid-ns restriction → CAN unshare-pid (the timeout case codex flagged)', () => {
      expect(pidNsDualProbeCanUnshare('inconclusive', 'success')).toBe(true);
      expect(pidNsDualProbeCanUnshare('inconclusive', 'clean-nonzero')).toBe(true);
      expect(pidNsDualProbeCanUnshare('inconclusive', 'inconclusive')).toBe(true);
    });
    it('full clean-nonzero + weak NOT clean-success (nonzero/inconclusive) → do NOT degrade', () => {
      expect(pidNsDualProbeCanUnshare('clean-nonzero', 'clean-nonzero')).toBe(true);
      expect(pidNsDualProbeCanUnshare('clean-nonzero', 'inconclusive')).toBe(true);
    });
  });
});

// Regression for the symlinked-$HOME execvp bug: the worker hands the sandbox a
// LEXICAL cli bin (e.g. ~/.local/bin/claude → /home/u/.local/bin/claude on a
// /home/u → /data00/home/u shared-drive host), but the sandbox only binds
// CANONICAL exec dirs. bwrap's execvp then can't resolve the lexical /home/u
// prefix (absent in the fresh root) and the CLI dies instantly (pane gone →
// tmux pipe-pane fails). prepareDirectSandbox must realpath the bin so the exec
// target lands on a bound path.
describe('prepareDirectSandbox canonicalizes the exec bin (symlinked-$HOME)', () => {
  usePlanOnlyBwrap();

  it('replaces a symlinked cli bin path with its realpath in the bwrap argv', () => {
    if (process.platform !== 'linux') return; // bwrap path only built on linux
    const dir = mkdtempSync(join(tmpdir(), 'sbx-binlink-'));
    // Real target + a symlink pointing at it (models ~/.local/bin/claude → …/claude.exe).
    const realBin = join(dir, 'real-cli');
    writeFileSync(realBin, '#!/bin/sh\ntrue\n', { mode: 0o755 });
    const linkBin = join(dir, 'linked-cli');
    symlinkSync(realBin, linkBin);
    const plan = prepareDirectSandbox({
      sessionId: 'binlink', dataDir: tmp(),
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: dir, home: dir, cliBin: linkBin, cliArgs: ['--v'],
      tempDir: join(dir, 'session-temp'),
    });
    expect(plan).not.toBeNull();
    const r = plan!;
    const dashDash = r.args.lastIndexOf('--');
    expect(dashDash).toBeGreaterThan(-1);
    const execTarget = r.args[dashDash + 1];
    expect(execTarget).toBe(realpathSync(linkBin)); // canonical, not the lexical symlink
    expect(execTarget).not.toBe(linkBin);
    expect(r.args.slice(dashDash + 2)).toEqual(['--v']); // cliArgs preserved verbatim
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
      const index = r.args.indexOf(key);
      expect(index).toBeGreaterThan(0);
      expect(r.args[index - 1]).toBe('--setenv');
      expect(r.args[index + 1]).toBe(join(dir, 'session-temp'));
    }
    r.cleanup();
  });
});

// Root daemon + --unshare-user maps only uid 0, so GNU tar's default
// --same-owner chown of a foreign-owned archive fails inside the sandbox.
describe('sandbox TAR_OPTIONS', () => {
  usePlanOnlyBwrap();

  it('adds --no-same-owner for a root worker and keeps an operator value', () => {
    expect(sandboxTarOptions(undefined, 0)).toBe('--no-same-owner');
    expect(sandboxTarOptions('  ', 0)).toBe('--no-same-owner');
    expect(sandboxTarOptions('--warning=no-timestamp', 0)).toBe('--warning=no-timestamp --no-same-owner');
  });

  it('leaves an explicit owner choice and non-root workers alone', () => {
    expect(sandboxTarOptions('--same-owner', 0)).toBeUndefined();
    expect(sandboxTarOptions('-v --no-same-owner', 0)).toBeUndefined();
    expect(sandboxTarOptions(undefined, 1000)).toBeUndefined();
    expect(sandboxTarOptions(undefined, undefined)).toBeUndefined();
  });

  it('reaches the bwrap child of a root worker', () => {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'sbx-tar-'));
    const plan = prepareDirectSandbox({
      sessionId: 'taropts', dataDir: tmp(),
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: dir, home: dir, cliBin: '/bin/true', cliArgs: [],
    });
    expect(plan).not.toBeNull();
    const r = plan!;
    const index = r.args.indexOf('TAR_OPTIONS');
    expect(r.args[index - 1]).toBe('--setenv');
    expect(r.args[index + 1]).toContain('--no-same-owner');
    r.cleanup();
    // The bot's own value is the base, not the daemon's.
    const own = prepareDirectSandbox({
      sessionId: 'taropts2', dataDir: tmp(),
      policy: { rules: [], net: true, writeRegexes: [] },
      chdir: dir, home: dir, cliBin: '/bin/true', cliArgs: [],
      childTarOptions: '--warning=no-timestamp',
    })!;
    expect(own.args[own.args.indexOf('TAR_OPTIONS') + 1]).toBe('--warning=no-timestamp --no-same-owner');
    own.cleanup();
  });
});

describe('prepareDirectSandbox mcode data alias', () => {
  usePlanOnlyBwrap();

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sbx-mcode-alias-'));
    const data = join(root, 'native-data');
    mkdirSync(data);
    const target = realpathSync(data);
    const lexicalHome = join(root, 'lexical-home');
    symlinkSync(root, lexicalHome);
    const alias = join(lexicalHome, 'native-data');
    const opts = { sessionId: 'mcode-alias', dataDir: join(root, 'botmux'),
      policy: { rules: [{ path: target, access: 'readWrite' as const, source: 'internal' as const }], net: true, writeRegexes: [] },
      chdir: target, home: root, cliBin: '/bin/true', cliArgs: [] };
    return { root, target, alias, opts };
  }
  it.each([false, true])('preserves only the granted native data alias (args file: %s)', useBwrapArgsFile => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({ ...f.opts, minimaxDataDir: f.alias, useBwrapArgsFile });
      expect(plan).not.toBeNull();
      const args = plan!.argsFile ? readFileSync(plan!.argsFile, 'utf8').split('\0') : plan!.args;
      const aliasAt = args.findIndex((arg, i) => arg === '--symlink' && args[i + 2] === f.alias);
      expect(aliasAt).toBeGreaterThan(-1);
      expect(args[aliasAt + 1]).toBe(f.target);
      const bindAt = args.findIndex((arg, i) => arg === '--bind' && args[i + 1] === f.target);
      expect(bindAt).toBeGreaterThan(aliasAt);
      expect(args[bindAt + 2]).toBe(f.target);
      // No host bind of the lexical home or additional credential directory.
      expect(args.filter((arg, i) => ['--bind', '--ro-bind'].includes(args[i - 1])).includes(f.alias)).toBe(false);
    } finally { plan?.cleanup(); rmSandboxScratch(f.root); }
  });
  it.each([false, true])('does not add an alias for other CLIs or a canonical data path: %s', canonical => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({ ...f.opts, ...(canonical ? { minimaxDataDir: f.target } : {}) });
      expect(plan).not.toBeNull();
      expect(plan!.args).not.toContain(f.alias);
    } finally { plan?.cleanup(); rmSandboxScratch(f.root); }
  });
  it.each(['missing', 'parent-only', 'denied', 'collision'] as const)('rejects an alias with %s access instead of expanding the grant', scenario => {
    if (process.platform !== 'linux') return;
    const f = fixture();
    const baseline = prepareDirectSandbox(f.opts);
    try {
      expect(baseline).not.toBeNull();
      baseline!.cleanup();
      const rules = scenario === 'missing' ? [] : scenario === 'parent-only'
        ? [{ path: dirname(f.target), access: 'readWrite' as const, source: 'user' as const }]
        : [...f.opts.policy.rules,
        { path: scenario === 'denied' ? f.target : f.alias, access: 'deny' as const, source: 'user' as const }];
      expect(() => prepareDirectSandbox({ ...f.opts, policy: { ...f.opts.policy, rules }, minimaxDataDir: f.alias })).toThrow(/exact canonical writable grant/);
      expect(existsSync(join(f.opts.dataDir, 'sandboxes', f.opts.sessionId))).toBe(false);
    } finally { baseline?.cleanup(); rmSandboxScratch(f.root); }
  });
});

describe('prepareDirectSandbox tmux argument transport', () => {
  usePlanOnlyBwrap();

  it('stores long bwrap options in a private file while keeping CLI argv on the command line', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-tmux-args-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    const policyRoot = join(root, 'policy');
    mkdirSync(policyRoot);
    const rules = Array.from({ length: 360 }, (_, index) => {
      const path = join(policyRoot, `entry-${index}-${'x'.repeat(32)}`);
      mkdirSync(path);
      return { path, access: 'readOnly' as const, source: 'user' as const };
    });
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      plan = prepareDirectSandbox({
        sessionId: 'long-tmux',
        dataDir,
        policy: { rules, net: true, writeRegexes: [] },
        chdir: policyRoot,
        home: root,
        cliBin: '/bin/printf',
        cliArgs: ['%s', 'space value', '$literal', 'line\nbreak'],
        useBwrapArgsFile: true,
      });
      expect(plan).not.toBeNull();

      expect(plan!.argsFile).toBeDefined();
      expect(statSync(plan!.argsFile!).mode & 0o777).toBe(0o600);
      expect(Buffer.byteLength([plan!.bin, ...plan!.args].join('\0'))).toBeLessThan(8 * 1024);
      expect(plan!.args.slice(plan!.args.indexOf('--') + 1)).toEqual([
        realpathSync('/bin/printf'), '%s', 'space value', '$literal', 'line\nbreak',
      ]);
      const optionBytes = readFileSync(plan!.argsFile!);
      expect(optionBytes.length).toBeGreaterThan(16 * 1024);
      expect(optionBytes.includes(Buffer.from('space value'))).toBe(false);
      plan!.cleanup();
      expect(existsSync(join(dataDir, 'sandboxes', 'long-tmux'))).toBe(false);
    } finally {
      plan?.cleanup();
      if (plan?.argsFile) expect(existsSync(plan.argsFile)).toBe(false);
      rmSandboxScratch(root);
    }
  });

  it('reclaims the sandbox tree if compact launch preparation rejects invalid argv', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-tmux-invalid-'));
    const dataDir = join(root, 'data');
    const workingDir = join(root, 'work');
    mkdirSync(dataDir);
    mkdirSync(workingDir);
    const sessionRoot = join(realpathSync(dataDir), 'sandboxes', 'invalid-argv');
    try {
      expect(() => prepareDirectSandbox({
        sessionId: 'invalid-argv',
        dataDir,
        policy: {
          rules: [{ path: workingDir, access: 'readWrite', source: 'internal' }],
          net: true,
          writeRegexes: [],
        },
        chdir: workingDir,
        home: root,
        cliBin: '/bin/true',
        cliArgs: ['invalid\0argument'],
        useBwrapArgsFile: true,
      })).toThrow(/NUL/);
      expect(existsSync(sessionRoot)).toBe(false);
    } finally {
      rmSandboxScratch(root);
    }
  });
});


describe('sandbox tree across a detach-style worker exit', () => {
  it('outlives the worker only for a persistent pane that owns a tree', () => {
    for (const backendType of ['tmux', 'zellij', 'herdr', 'zmx', 'hc']) {
      expect(sandboxTreeSurvivesWorkerExit({ ownsTree: true, backendType, persistentSessionName: 'bmx-1' })).toBe(true);
    }
    // A persistent backend without a frozen target has nothing to reattach.
    expect(sandboxTreeSurvivesWorkerExit({ ownsTree: true, backendType: 'tmux', persistentSessionName: undefined })).toBe(false);
    // Unsandboxed: nothing to keep.
    expect(sandboxTreeSurvivesWorkerExit({ ownsTree: false, backendType: 'tmux', persistentSessionName: 'bmx-1' })).toBe(false);
  });

  it('re-serves the outbox a live pane bound and never recreates a lost one', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-reattach-'));
    const sessionId = 'live-session';
    const sessionRoot = join(root, 'sandboxes', sessionId);
    const outbox = join(sessionRoot, 'outbox');
    try {
      // Tree without its outbox (the pane's bind source is gone): a new
      // directory would be an inode the pane can never see.
      mkdirSync(join(sessionRoot, 'empties'), { recursive: true });
      expect(attachSandboxOutbox({ sessionId, dataDir: root })).toBeNull();
      expect(existsSync(outbox)).toBe(false);
      // A symlinked outbox is not the directory the pane bound either.
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, outbox);
      expect(attachSandboxOutbox({ sessionId, dataDir: root })).toBeNull();
      rmSync(outbox);
      // The preserved outbox is handed back as-is.
      mkdirSync(outbox);
      const inode = statSync(outbox).ino;
      const plan = attachSandboxOutbox({ sessionId, dataDir: root });
      expect(plan?.outbox).toBe(join(realpathSync(root), 'sandboxes', sessionId, 'outbox'));
      expect(statSync(plan!.outbox).ino).toBe(inode);
    } finally {
      rmSandboxScratch(root);
    }
  });
});

describe('sandbox tree cleanup', () => {
  it.each(['reattach', 'sweep'] as const)('removes a mode-000 mask during %s cleanup', method => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-cleanup-'));
    const sessionId = 'closed-session';
    const sessionRoot = join(root, 'sandboxes', sessionId);
    const empty = join(sessionRoot, 'empty');
    mkdirSync(empty, { recursive: true });
    mkdirSync(join(sessionRoot, 'outbox'));
    chmodSync(empty, 0o000);
    try {
      if (method === 'reattach') {
        const plan = attachSandboxOutbox({ sessionId, dataDir: root });
        expect(plan).not.toBeNull();
        plan!.cleanup();
      } else {
        const old = new Date(Date.now() - 120_000);
        utimesSync(sessionRoot, old, old);
        // An active session must retain its mask and outbox.
        sweepOrphanSandboxes(root, new Set([sessionId]));
        expect(existsSync(sessionRoot)).toBe(true);
        expect(statSync(empty).mode & 0o777).toBe(0);
        sweepOrphanSandboxes(root, new Set());
      }
      expect(existsSync(sessionRoot)).toBe(false);
    } finally {
      rmSandboxScratch(root);
    }
  });

  it('does not traverse a replaced session root during orphan cleanup', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-cleanup-root-link-'));
    const sessionRoot = join(root, 'sandboxes', 'replaced-session');
    const outside = join(root, 'outside');
    const outsideEmpty = join(outside, 'empty');
    mkdirSync(join(root, 'sandboxes'));
    mkdirSync(outsideEmpty, { recursive: true });
    symlinkSync(outside, sessionRoot);
    const old = new Date(Date.now() - 120_000);
    utimesSync(outside, old, old);
    try {
      sweepOrphanSandboxes(root, new Set());
      expect(existsSync(sessionRoot)).toBe(false);
      expect(existsSync(outsideEmpty)).toBe(true);
    } finally {
      rmSandboxScratch(root);
    }
  });

  it('does not follow a replacement mask symlink during cleanup', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'sbx-cleanup-symlink-'));
    const sessionId = 'closed-session';
    const sessionRoot = join(root, 'sandboxes', sessionId);
    const outside = join(root, 'outside');
    mkdirSync(join(sessionRoot, 'outbox'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'host data');
    symlinkSync(outside, join(sessionRoot, 'empty'));
    try {
      const plan = attachSandboxOutbox({ sessionId, dataDir: root });
      expect(plan).not.toBeNull();
      plan!.cleanup();
      expect(existsSync(sessionRoot)).toBe(false);
      expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('host data');
    } finally {
      rmSandboxScratch(root);
    }
  });
});

// ── validateRelayRequest: pure schema + flag-allowlist boundary ─────────────
// Regression for the "sandbox makes host read an arbitrary path" confused-deputy
// blocker: only plain outbox basenames + allowlisted flags pass; raw argv /
// path flags / sandbox-chosen session-id are rejected.
describe('validateRelayRequest', () => {
  it('rebuilds relayed images and files with their original media flags', () => {
    expect(buildRelayHostArgs({
      command: 'send',
      flags: ['--no-mention'],
      contentPath: '/stage/content',
      imagePaths: ['/stage/preview.png'],
      attachmentPaths: ['/stage/report.pdf'],
      videoPaths: [],
      videoCoverPaths: [],
      sessionId: 'session-1',
    })).toEqual([
      '--no-mention',
      '--content-file', '/stage/content',
      '--images', '/stage/preview.png',
      '--files', '/stage/report.pdf',
      '--session-id', 'session-1',
    ]);
  });

  it('forces host-relayed cards to use probe-free lexical link repair', () => {
    expect(buildRelayHostEnv({
      BOTMUX_SEND_RELAY: '/sandbox/outbox',
      BOTMUX_CARD_LOCAL_LINK_MODE: 'filesystem',
      KEEP_ME: 'yes',
    })).toMatchObject({
      BOTMUX_CARD_LOCAL_LINK_MODE: 'lexical',
      KEEP_ME: 'yes',
    });
    expect(buildRelayHostEnv({ BOTMUX_SEND_RELAY: '/sandbox/outbox' }))
      .not.toHaveProperty('BOTMUX_SEND_RELAY');

    expect(buildRelayHostEnv({}, '/private/staging/prepared.md')).toMatchObject({
      BOTMUX_CARD_LOCAL_LINK_MODE: 'disabled',
      BOTMUX_CARD_PREPARED_CONTENT_FILE: '/private/staging/prepared.md',
    });
  });

  it('accepts plain basenames + allowlisted presentation flags', () => {
    const r = validateRelayRequest({
      contentFile: 'c.content',
      preparedContentFile: 'c.card-content',
      completionProposalFile: 'c.completion-proposal.json',
      images: ['preview.png'],
      attachments: ['report.pdf'],
      videos: ['replay.mp4'],
      videoCovers: ['cover.png'],
      flags: ['--mention-back', '--mention', 'ou:X', '--voice'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.contentName).toBe('c.content');
    expect(r.value.preparedContentName).toBe('c.card-content');
    expect(r.value.completionProposalName).toBe('c.completion-proposal.json');
    expect(r.value.imageNames).toEqual(['preview.png']);
    expect(r.value.attachmentNames).toEqual(['report.pdf']);
    expect(r.value.videoNames).toEqual(['replay.mp4']);
    expect(r.value.videoCoverNames).toEqual(['cover.png']);
    expect(r.value.flags).toEqual(['--mention-back', '--mention', 'ou:X', '--voice']);
  });

  it('allows only validated reply formats through the sandbox relay', () => {
    for (const format of ['text', 'post', 'card']) {
      expect(validateRelayRequest({
        contentFile: 'c.content',
        flags: ['--response-kind', 'final', '--reply-format', format, '--no-mention'],
      })).toMatchObject({
        ok: true,
        value: { flags: ['--response-kind', 'final', '--reply-format', format, '--no-mention'] },
      });
    }
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--reply-format', 'bubble'],
    })).toMatchObject({ ok: false, error: 'flag --reply-format must be text, post, or card' });
  });

  it('allows only validated response kinds through the sandbox relay', () => {
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--response-kind', 'final', '--no-mention'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--response-kind', 'final', '--no-mention'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--response-kind', 'auxiliary'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--response-kind', 'auxiliary'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--response-kind', 'draft'],
    })).toMatchObject({ ok: false, error: 'flag --response-kind must be progress, final, or auxiliary' });
  });

  it('preserves every validated expected link through the sandbox relay', () => {
    const first = 'https://example.test/problem';
    const second = 'https://example.test/problem';
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--expected-link', first, '--expected-link', second, '--no-mention'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--expected-link', first, '--expected-link', second, '--no-mention'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--expected-link', 'not-a-url'],
    })).toMatchObject({ ok: false, error: 'flag --expected-link must be an http(s) URL' });
  });

  it('allows only the two cross-principal --as choices through the sandbox relay', () => {
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--as', 'independent', '--no-mention'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--as', 'independent', '--no-mention'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--as', 'suggestion'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--as', 'suggestion'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--as', 'maybe'],
    })).toMatchObject({ ok: false, error: 'flag --as must be independent or suggestion' });
  });

  it('allows only canonical reply layouts through the sandbox relay', () => {
    for (const layout of ['result', 'progress', 'risk', 'blocked', 'handoff']) {
      expect(validateRelayRequest({
        contentFile: 'c.content',
        flags: ['--layout', layout, '--no-mention'],
      })).toMatchObject({
        ok: true,
        value: { flags: ['--layout', layout, '--no-mention'] },
      });
    }
    for (const layout of ['diff', 'compare', 'green', '']) {
      expect(validateRelayRequest({
        contentFile: 'c.content',
        flags: ['--layout', layout],
      })).toMatchObject({
        ok: false,
        error: 'flag --layout must be result, progress, risk, blocked, or handoff',
      });
    }
  });

  it('allows only validated urgent modes through the sandbox relay', () => {
    for (const flag of ['--urgent', '--urgent=app', '--urgent=sms', '--urgent=phone']) {
      expect(validateRelayRequest({
        contentFile: 'c.content',
        flags: [flag, '--mention-back'],
      })).toMatchObject({ ok: true, value: { flags: [flag, '--mention-back'] } });
    }
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--urgent=all'],
    })).toMatchObject({ ok: false, error: 'flag not allowed: --urgent=all' });
  });

  it('allows final schedule self-removal through the sandbox relay', () => {
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--response-kind', 'final', '--schedule-remove-self', '--no-mention'],
    })).toMatchObject({
      ok: true,
      value: {
        flags: ['--response-kind', 'final', '--schedule-remove-self', '--no-mention'],
      },
    });
  });

  it('accepts a custom card file as a plain outbox basename', () => {
    const r = validateRelayRequest({
      contentFile: 'c.content',
      cardFile: 'card.json',
      flags: ['--no-mention'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.contentName).toBe('c.content');
    expect(r.value.cardName).toBe('card.json');
    expect(r.value.flags).toEqual(['--no-mention']);
  });

  it('allows only a valid plugin id with a relayed custom card', () => {
    expect(validateRelayRequest({
      contentFile: 'c.content',
      cardFile: 'card.json',
      flags: ['--plugin-card-action', 'happy-cloud-mr-review-fix'],
    })).toMatchObject({
      ok: true,
      value: { flags: ['--plugin-card-action', 'happy-cloud-mr-review-fix'] },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      cardFile: 'card.json',
      flags: ['--plugin-card-action', '../escape'],
    })).toMatchObject({
      ok: false,
      error: 'flag --plugin-card-action must be a valid plugin id',
    });
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--plugin-card-action', 'happy-cloud-mr-review-fix'],
    })).toMatchObject({
      ok: false,
      error: 'flag --plugin-card-action requires a card file',
    });
  });

  it('validates and preserves a frozen relay origin', () => {
    const r = validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--no-mention'],
      originTurnId: 'delivery-key',
      originDispatchAttempt: 3,
    });
    expect(r).toMatchObject({
      ok: true,
      value: { originTurnId: 'delivery-key', originDispatchAttempt: 3 },
    });
    expect(validateRelayRequest({
      contentFile: 'c.content', originDispatchAttempt: 1,
    })).toMatchObject({ ok: false });
    expect(validateRelayRequest({
      contentFile: 'c.content', originTurnId: 'delivery-key', originDispatchAttempt: 0,
    })).toMatchObject({ ok: false });
  });

  it('rejects the raw-hostArgs exploit (path-bearing flag not allowlisted)', () => {
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--content-file', '/root/.botmux/bots.json'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--files', '/root/.ssh/id_rsa'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--card-file', '/root/.botmux/card.json'] }).ok).toBe(false);
  });

  it('rejects a sandbox-supplied --session-id (cannot target another session)', () => {
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--session-id', 'other'] }).ok).toBe(false);
  });

  it('rejects sandbox-supplied --attention (receiver cannot emit an unledgered daemon hook)', () => {
    expect(validateRelayRequest({
      contentFile: 'c.content',
      flags: ['--attention'],
    })).toMatchObject({ ok: false, error: 'flag not allowed: --attention' });
  });

  it('rejects a value-taking flag whose value is itself a flag (--mention --session-id desync)', () => {
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--mention', '--session-id'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', flags: ['--quote', '--mention'] }).ok).toBe(false);
  });

  it('rejects non-basename content / attachment names (../ traversal)', () => {
    expect(validateRelayRequest({ contentFile: '../../etc/passwd' }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', preparedContentFile: '../prepared' }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', images: ['../preview.png'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', attachments: ['../secret'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', cardFile: '../card.json' }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', completionProposalFile: '../proposal.json' }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', videos: ['../secret.mp4'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'c.content', videoCovers: ['../cover.png'] }).ok).toBe(false);
    expect(validateRelayRequest({ contentFile: 'a/b' }).ok).toBe(false);
    expect(validateRelayRequest({ /* missing contentFile */ flags: [] }).ok).toBe(false);
  });

  it('rejects cards and every media field on a dispatch relay (send-only payloads)', () => {
    const dispatchBase = { command: 'dispatch' as const, contentFile: 'c.brief', flags: [] };
    expect(validateRelayRequest({ ...dispatchBase, images: ['preview.png'] }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, attachments: ['report.pdf'] }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, videos: ['replay.mp4'] }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, videoCovers: ['cover.png'] }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, preparedContentFile: 'c.card-content' }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, cardFile: 'c.card.json' }).ok).toBe(false);
    expect(validateRelayRequest({ ...dispatchBase, completionProposalFile: 'c.proposal.json' }).ok).toBe(false);
  });

  it('allowlists dispatch result-delivery and session-mode with enum bounds', () => {
    const base = { command: 'dispatch' as const, contentFile: 'c.brief' };
    const ok = validateRelayRequest({
      ...base,
      flags: [
        '--result-delivery', 'publish-and-relay', '--session-mode', 'fresh',
        '--kind', 'review', '--task-id', 'T-1', '--task-url', 'https://example.com/t',
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.flags).toEqual([
        '--result-delivery', 'publish-and-relay', '--session-mode', 'fresh',
        '--kind', 'review', '--task-id', 'T-1', '--task-url', 'https://example.com/t',
      ]);
    }
    expect(validateRelayRequest({ ...base, flags: ['--result-delivery', 'bogus'] }).ok).toBe(false);
    expect(validateRelayRequest({ ...base, flags: ['--session-mode', 'continue'] }).ok).toBe(false);
    // Governance/launch flags stay outside the dispatch relay allowlist.
    expect(validateRelayRequest({ ...base, flags: ['--result-delivery', 'relay', '--model', 'x'] }).ok).toBe(false);
  });

  it('validates the relayed topic directory for the multi-target dispatch path', () => {
    const base = { command: 'dispatch' as const, contentFile: 'c.brief' };
    const accepted = validateRelayRequest({
      ...base,
      flags: [
        '--into', 'om_root', '--bot-app', 'cli_a', '--bot-app', 'cli_b',
        '--start-in', '/workspace/project',
      ],
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.value.flags).toEqual([
        '--into', 'om_root', '--bot-app', 'cli_a', '--bot-app', 'cli_b',
        '--start-in', '/workspace/project',
      ]);
    }
    // The directory must be a single absolute path without control characters.
    expect(validateRelayRequest({
      ...base, flags: ['--into', 'om_root', '--bot-app', 'cli_a', '--start-in', 'relative/dir'],
    })).toMatchObject({ ok: false, error: 'dispatch topic directory must be a single absolute path' });
    expect(validateRelayRequest({
      ...base, flags: ['--into', 'om_root', '--bot-app', 'cli_a', '--start-in', '/a', '--start-in', '/b'],
    })).toMatchObject({ ok: false, error: 'dispatch topic directory must be a single absolute path' });
    expect(validateRelayRequest({
      ...base, flags: ['--into', 'om_root', '--bot-app', 'cli_a', '--start-in', '/a\x00b'],
    })).toMatchObject({ ok: false, error: 'dispatch topic directory must be a single absolute path' });
    // A directory launch needs both the existing root and at least one stable app target.
    expect(validateRelayRequest({ ...base, flags: ['--start-in', '/work'] }))
      .toMatchObject({ ok: false, error: 'dispatch topic directory requires --into and --bot-app' });
    expect(validateRelayRequest({ ...base, flags: ['--into', 'om_root', '--start-in', '/work'] }))
      .toMatchObject({ ok: false, error: 'dispatch topic directory requires --into and --bot-app' });
    // A dash-prefixed token is a flag, not a directory value.
    expect(validateRelayRequest({
      ...base, flags: ['--into', 'om_root', '--bot-app', 'cli_a', '--start-in', '--into'],
    })).toMatchObject({ ok: false, error: 'dispatch flag --start-in needs a bounded string value' });
  });
});

// ── materializeOutboxFile: TOCTOU-safe read of an outbox file (UNCHANGED) ────
describe('materializeOutboxFile (TOCTOU)', () => {
  it('copies a regular outbox file into the private dest', () => {
    const outbox = tmp(); const stage = tmp();
    writeFileSync(join(outbox, 'c.content'), 'hello');
    const dest = join(stage, 'out');
    expect(materializeOutboxFile(outbox, 'c.content', dest)).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('hello');
  });

  it('refuses a symlink swapped into the outbox pointing at a host file (no exfil)', () => {
    const outbox = tmp(); const stage = tmp(); const secretDir = tmp();
    const secret = join(secretDir, 'bots.json');
    writeFileSync(secret, 'SECRET_FROM_HOST');
    symlinkSync(secret, join(outbox, 'c.content'));
    const dest = join(stage, 'out');
    expect(materializeOutboxFile(outbox, 'c.content', dest)).toBe(false);  // O_NOFOLLOW rejects
    expect(existsSync(dest)).toBe(false);  // nothing materialized → nothing to exfil
  });

  it('refuses a missing or non-regular file', () => {
    const outbox = tmp(); const stage = tmp();
    expect(materializeOutboxFile(outbox, 'nope', join(stage, 'o'))).toBe(false);
  });

  it('does NOT hang on a FIFO and rejects it (O_NONBLOCK + fstat-reject)', () => {
    // Regression: a malicious agent drops a FIFO into the rw-bound outbox; without
    // O_NONBLOCK the synchronous openSync blocks forever (no writer), freezing the
    // worker event loop. With O_NONBLOCK the open returns immediately and the
    // fstat reject (isFile() false) refuses it — no hang, no materialization.
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const outbox = tmp(); const stage = tmp();
    try { execFileSync('mkfifo', [join(outbox, 'evil')], { stdio: 'ignore' }); }
    catch { return; } // mkfifo unavailable in this env — skip
    const dest = join(stage, 'o');
    const start = Date.now();
    const r = materializeOutboxFile(outbox, 'evil', dest);
    const elapsed = Date.now() - start;
    expect(r).toBe(false);            // rejected (not a regular file)
    expect(existsSync(dest)).toBe(false);
    expect(elapsed).toBeLessThan(2000); // returned immediately, did NOT block
  });
});
