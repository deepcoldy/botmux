import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter, getEventListeners } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer, type Server } from 'node:net';
import type { ChildProcess } from 'node:child_process';
import {
  NativeGatewayCoreReclaimError,
  generateNativeGatewayCoreCredential,
  forgetNativeGatewayCoreGeneration,
  nativeGatewayManagedCoreEnvironment,
  readNativeGatewayCoreGeneration,
  recordNativeGatewayCoreGeneration,
  reclaimNativeGatewayCoreGeneration,
  startNativeGatewayManagedCore,
  type NativeGatewayCoreGeneration,
  type NativeGatewayManagedCoreSettings,
  type NativeGatewayProcessRuntime,
} from '../packages/native-gateway-sdk/src/managed-core.js';
import { NATIVE_GATEWAY_CORE_CREDENTIAL_ENV } from '../src/core/native-gateway-credential.js';
import { readAuthorityFile } from '../packages/native-gateway-sdk/src/internal/authority-file.js';

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-gateway-managed-'));
  dirs.push(dir);
  return dir;
}

interface ProcState {
  identity?: string;
  descriptorIdentity?: string;
  namespace?: string;
  commandLine?: string;
  exists: boolean;
  zombie?: boolean;
}
function runtimeFor(states: Map<number, ProcState>) {
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const runtime: NativeGatewayProcessRuntime = {
    readIdentity: pid => states.get(pid)?.identity,
    readDescriptorIdentity: pid => states.get(pid)?.descriptorIdentity,
    readCommandLine: pid => states.get(pid)?.commandLine,
    readPidNamespace: pid => states.get(pid)?.namespace,
    pidExists: pid => states.get(pid)?.exists ?? false,
    isZombie: pid => states.get(pid)?.zombie === true,
    sendSignal: (pid, signal) => { signals.push({ pid, signal }); },
  };
  return { runtime, signals };
}

const CORE_PID = 6100;
const GATEWAY_PID = 5100;
function record(overrides: Partial<NativeGatewayCoreGeneration> = {}): NativeGatewayCoreGeneration {
  return {
    version: 1,
    configId: 'config-a',
    gateway: { pid: GATEWAY_PID, processStart: 'gateway-birth', pidNamespace: 'pid:[old]' },
    core: { pid: CORE_PID, processStart: 'core-birth', pidNamespace: 'pid:[core]' },
    coreBotId: 'local_sdk',
    port: 19222,
    stateDir: '/tmp/unused-state',
    spawnedAt: 1,
    generationId: 'a'.repeat(22),
    ...overrides,
  };
}
function writeRecord(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
function orphanStates() {
  return new Map<number, ProcState>([
    [GATEWAY_PID, { exists: false }],
    [CORE_PID, {
      exists: true, identity: 'core-birth', descriptorIdentity: 'raw-core-birth',
      namespace: 'pid:[core]', commandLine: 'node /opt/botmux/index-core-only.js',
    }],
  ]);
}

describe('managed-core generation reclaim', () => {
  it('refuses another configId or a live/unverifiable previous gateway without signalling', async () => {
    for (const mode of ['config', 'alive', 'unverifiable'] as const) {
      const file = join(temp(), 'generation.json');
      const saved = record();
      writeRecord(file, saved);
      const states = orphanStates();
      if (mode === 'alive') states.set(GATEWAY_PID, { exists: true, identity: 'gateway-birth', namespace: 'pid:[old]' });
      if (mode === 'unverifiable') states.set(GATEWAY_PID, { exists: true });
      const { runtime, signals } = runtimeFor(states);
      await expect(reclaimNativeGatewayCoreGeneration({
        file, configId: mode === 'config' ? 'config-b' : 'config-a', graceMs: 0, killWaitMs: 0, runtime,
      })).rejects.toBeInstanceOf(NativeGatewayCoreReclaimError);
      expect(signals).toEqual([]);
      expect(readNativeGatewayCoreGeneration(file)).toEqual(saved);
    }
  });

  it('keeps a legacy local-time record when inspection changes with the timezone', async () => {
    const file = join(temp(), 'generation.json');
    const saved = record();
    saved.core = { ...saved.core, processStart: 'Wed Dec 16 12:00:00 2026' };
    writeRecord(file, saved);
    const states = orphanStates();
    states.get(CORE_PID)!.identity = 'Wed Dec 16 20:00:00 2026';
    const { runtime, signals } = runtimeFor(states);
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
    })).rejects.toThrow('native_gateway_core_unverifiable');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(saved);
  });

  it('keeps a legacy record when its local-time identity changes before signal', async () => {
    const file = join(temp(), 'generation.json');
    const saved = record();
    saved.core = { ...saved.core, processStart: 'Wed Dec 16 12:00:00 2026' };
    writeRecord(file, saved);
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    let changed = false;
    runtime.readIdentity = (pid, _recorded) => pid === CORE_PID
      ? changed ? 'Wed Dec 16 20:00:00 2026' : saved.core.processStart
      : undefined;
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
      log: line => { if (line === 'reclaiming_previous_native_gateway_core') changed = true; },
    })).rejects.toThrow('native_gateway_core_unverifiable');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(saved);
  });

  it('does not treat a legacy local-time change after TERM as process death', async () => {
    const file = join(temp(), 'generation.json');
    const saved = record();
    saved.core = { ...saved.core, processStart: 'Wed Dec 16 12:00:00 2026' };
    writeRecord(file, saved);
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    let changed = false;
    runtime.readIdentity = pid => pid === CORE_PID
      ? changed ? 'Wed Dec 16 20:00:00 2026' : saved.core.processStart
      : undefined;
    runtime.sendSignal = (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === 'SIGTERM') changed = true;
    };
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
    })).rejects.toThrow('native_gateway_core_unverifiable');
    expect(signals).toEqual([{ pid: CORE_PID, signal: 'SIGTERM' }]);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(saved);
  });

  it.each([
    ['pid-reuse', { identity: 'new-process-birth' }],
    ['namespace-reuse', { namespace: 'pid:[different]' }],
    ['foreign-command', { commandLine: 'node /tmp/ordinary.js' }],
  ])('treats %s as stale without signalling the replacement', async (_name, patch) => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    states.set(CORE_PID, { ...states.get(CORE_PID)!, ...patch });
    const { runtime, signals } = runtimeFor(states);
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
    })).resolves.toBe('stale');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toBeUndefined();
  });

  it('fails closed when a live core birth, namespace or command line cannot be verified', async () => {
    for (const patch of [
      { identity: undefined }, { namespace: undefined }, { commandLine: undefined },
    ]) {
      const file = join(temp(), 'generation.json');
      writeRecord(file, record());
      const states = orphanStates();
      states.set(CORE_PID, { ...states.get(CORE_PID)!, ...patch });
      const { runtime, signals } = runtimeFor(states);
      await expect(reclaimNativeGatewayCoreGeneration({
        file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
      })).rejects.toThrow('native_gateway_core_unverifiable');
      expect(signals).toEqual([]);
      expect(readNativeGatewayCoreGeneration(file)).toBeDefined();
    }
  });

  it('enforces a descriptor that names the recorded PID, but does not use it as standalone authority', async () => {
    const root = temp();
    const stateDir = join(root, 'state');
    mkdirSync(join(stateDir, 'dashboard-daemons'), { recursive: true });
    const file = join(root, 'generation.json');
    const saved = record({ stateDir });
    writeRecord(file, saved);
    const descriptor = join(stateDir, 'dashboard-daemons', 'local_sdk.json');
    writeFileSync(descriptor, JSON.stringify({ pid: CORE_PID, processStartIdentity: 'different', ipcPort: 19222 }));
    const { runtime, signals } = runtimeFor(orphanStates());
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
    })).rejects.toThrow('native_gateway_core_descriptor_mismatch');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(saved);
  });

  it('reclaims the exact orphan with TERM and forgets only its record', async () => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    runtime.sendSignal = (pid, signal) => {
      signals.push({ pid, signal });
      states.set(pid, { exists: false });
    };
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 20, killWaitMs: 20, pollMs: 1, runtime,
    })).resolves.toBe('reclaimed');
    expect(signals).toEqual([{ pid: CORE_PID, signal: 'SIGTERM' }]);
    expect(readNativeGatewayCoreGeneration(file)).toBeUndefined();
  });

  it('escalates to KILL only within the same attested generation', async () => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    runtime.sendSignal = (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === 'SIGKILL') states.set(pid, { exists: false });
    };
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 20, pollMs: 1, runtime,
    })).resolves.toBe('reclaimed');
    expect(signals.map(entry => entry.signal)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it.each([false, true])('does not signal on abort (during inspection=%s)', async duringInspection => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    const controller = new AbortController();
    if (!duringInspection) controller.abort();
    else {
      const read = runtime.readIdentity;
      let coreReads = 0;
      runtime.readIdentity = (pid, recorded) => {
        const result = read(pid, recorded);
        if (pid === CORE_PID && ++coreReads === 2) controller.abort();
        return result;
      };
    }
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime, signal: controller.signal,
    })).rejects.toThrow('native_gateway_core_start_aborted');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toBeDefined();
  });

  it('never treats an unreadable identity plus a live PID as gone after TERM', async () => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    runtime.sendSignal = (pid, signal) => {
      signals.push({ pid, signal });
      states.set(pid, { exists: true });
    };
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, pollMs: 1, runtime,
    })).rejects.toThrow('native_gateway_core_unverifiable');
    expect(signals).toEqual([{ pid: CORE_PID, signal: 'SIGTERM' }]);
    expect(readNativeGatewayCoreGeneration(file)).toBeDefined();
  });

  it('keeps the recovery record when TERM preflight is transiently unverifiable', async () => {
    const file = join(temp(), 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    const { runtime, signals } = runtimeFor(states);
    const read = runtime.readIdentity;
    let coreReads = 0;
    runtime.readIdentity = (pid, recorded) => {
      if (pid === CORE_PID && ++coreReads === 3) return undefined;
      return read(pid, recorded);
    };
    await expect(reclaimNativeGatewayCoreGeneration({
      file, configId: 'config-a', graceMs: 0, killWaitMs: 0, runtime,
    })).rejects.toThrow('native_gateway_core_unverifiable');
    expect(signals).toEqual([]);
    expect(readNativeGatewayCoreGeneration(file)).toBeDefined();
  });

  it('does not let an old exit handler delete a newer generation with the same PID and birth', () => {
    const root = temp();
    const file = join(root, 'generation.json');
    const states = new Map<number, ProcState>([
      [process.pid, { exists: true, identity: 'gateway-birth' }],
      [CORE_PID, { exists: true, identity: 'core-birth' }],
    ]);
    const { runtime } = runtimeFor(states);
    const first = recordNativeGatewayCoreGeneration({
      file, configId: 'config-a', corePid: CORE_PID, coreBotId: 'local_sdk', port: 19222, stateDir: root, runtime,
    });
    const second = recordNativeGatewayCoreGeneration({
      file, configId: 'config-a', corePid: CORE_PID, coreBotId: 'local_sdk', port: 19222, stateDir: root, runtime,
    });
    expect(first?.generationId).not.toBe(second?.generationId);
    forgetNativeGatewayCoreGeneration(file, first!);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(second);
    forgetNativeGatewayCoreGeneration(file, second!);
    expect(readNativeGatewayCoreGeneration(file)).toBeUndefined();
  });

  it('does not let a legacy reader delete a later generationId record with the same PID and birth', () => {
    const root = temp();
    const file = join(root, 'generation.json');
    const legacy = record({ generationId: undefined });
    writeRecord(file, legacy);
    const legacyRead = readNativeGatewayCoreGeneration(file)!;
    const states = new Map<number, ProcState>([
      [process.pid, { exists: true, identity: 'gateway-birth' }],
      [CORE_PID, { exists: true, identity: 'core-birth' }],
    ]);
    const { runtime } = runtimeFor(states);
    const next = recordNativeGatewayCoreGeneration({
      file, configId: 'config-a', corePid: CORE_PID, coreBotId: 'local_sdk', port: 19222, stateDir: root, runtime,
    });
    expect(next?.generationId).toBeDefined();
    forgetNativeGatewayCoreGeneration(file, legacyRead);
    expect(readNativeGatewayCoreGeneration(file)).toEqual(next);
  });

  it('fails closed on corrupt or symlinked records and refuses to start without readable births', () => {
    const root = temp();
    const corrupt = join(root, 'corrupt.json');
    writeFileSync(corrupt, '{broken');
    expect(() => readNativeGatewayCoreGeneration(corrupt)).toThrow('native_gateway_core_generation_unavailable');
    const valid = join(root, 'valid.json');
    writeRecord(valid, record());
    const link = join(root, 'link.json');
    symlinkSync(valid, link);
    expect(() => readNativeGatewayCoreGeneration(link)).toThrow('native_gateway_core_generation_unavailable');
    const { runtime } = runtimeFor(new Map());
    expect(recordNativeGatewayCoreGeneration({
      file: join(root, 'new.json'), configId: 'config-a', corePid: CORE_PID,
      coreBotId: 'local_sdk', port: 19222, stateDir: root, runtime,
    })).toBeUndefined();
  });
  it.skipIf(process.platform === 'win32')('rejects a FIFO without blocking the authority reader', () => {
    const file = join(temp(), 'authority.fifo');
    execFileSync('mkfifo', [file]);
    const started = Date.now();
    expect(() => readAuthorityFile(file, 1024)).toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

interface FakeChild {
  child: ChildProcess;
  stdout: PassThrough;
  signals: NodeJS.Signals[];
  emitExit(code?: number | null, signal?: NodeJS.Signals | null): void;
}
function fakeChild(pid = CORE_PID, autoExitOnKill = true): FakeChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  const child = emitter as ChildProcess;
  Object.assign(child, { pid, stdout, stderr, exitCode: null, signalCode: null });
  const emitExit = (code: number | null = 0, signal: NodeJS.Signals | null = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = signal ? null : code;
    child.signalCode = signal;
    emitter.emit('exit', code, signal);
  };
  child.kill = signal => {
    signals.push(signal);
    if (autoExitOnKill) queueMicrotask(() => emitExit(signal === 'SIGKILL' ? null : 0, signal));
    return true;
  };
  return { child, stdout, signals, emitExit };
}

function settingsFor(root: string): NativeGatewayManagedCoreSettings {
  return {
    botId: 'local_sdk', cli: 'codex', backend: 'hc', workingDirectory: root,
    stateDir: join(root, 'state'), port: 19222, webProxyBasePort: 19800,
  };
}
function runningStates() {
  return new Map<number, ProcState>([
    [process.pid, { exists: true, identity: 'gateway-birth', namespace: 'pid:[gateway]' }],
    [CORE_PID, { exists: true, identity: 'core-birth', namespace: 'pid:[core]' }],
  ]);
}

describe('managed-core direct launch and lifetime', () => {
  it('projects a clean environment, direct-spawns, requires ready+proof and stops idempotently', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    let spawnArgs: { command: string; args: string[]; env: NodeJS.ProcessEnv; shell: boolean | undefined } | undefined;
    let proved: { pid: number; credential: string; url: string } | undefined;
    const exits: Array<number | null> = [];
    const handle = await startNativeGatewayManagedCore({ ...settingsFor(root), backend: 'pty' }, {
      schemaVersion: 1, command: process.execPath, args: ['/opt/botmux/index-core-only.js'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      env: {
        PATH: '/usr/bin', HOME: '/home/test', BOTMUX_SESSION_ID: 'foreign-session', BOTMUX: '1',
        BOTMUX_FENCED_RUN: '1', BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL: 'x'.repeat(43), DINGTALK_CLIENT_SECRET: 'secret',
        WECOM_SECRET: 'secret', LARK_APP_SECRET: 'secret', WORKFLOW_RUN_ID: 'workflow',
        CLAUDE_CONFIG_DIR: '/foreign', NODE_OPTIONS: '--require /tmp/evil.js', CUSTOM_IM_SECRET: 'secret',
        LD_PRELOAD: '/tmp/evil-preload.so', LD_AUDIT: '/tmp/evil-audit.so',
      },
      secretEnv: ['CUSTOM_IM_SECRET'],
      spawn: (command, args, options) => {
        spawnArgs = { command, args, env: options.env as NodeJS.ProcessEnv, shell: options.shell };
        setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n'));
        return fake.child;
      },
      portProbe: async () => {},
      prove: async input => { proved = input; },
      onExit: code => exits.push(code),
    });
    expect(spawnArgs?.command).toBe(process.execPath);
    expect(spawnArgs?.args).toEqual(['/opt/botmux/index-core-only.js']);
    expect(spawnArgs?.shell).toBe(false);
    expect(spawnArgs?.env.PATH).toBe('/usr/bin');
    for (const key of ['BOTMUX_SESSION_ID', 'BOTMUX', 'DINGTALK_CLIENT_SECRET', 'WECOM_SECRET',
      'LARK_APP_SECRET', 'WORKFLOW_RUN_ID', 'CLAUDE_CONFIG_DIR', 'NODE_OPTIONS', 'CUSTOM_IM_SECRET', 'LD_PRELOAD', 'LD_AUDIT']) {
      expect(spawnArgs?.env[key]).toBeUndefined();
    }
    expect(spawnArgs?.env.BOTMUX_CORE_ONLY).toBe('1');
    expect(spawnArgs?.env.BOTMUX_CORE_BACKEND).toBe('hc');
    expect(spawnArgs?.env.BOTMUX_FENCED_RUN).toBe('1');
    expect(spawnArgs?.env.BOTMUX_NATIVE_GATEWAY_CORE).toBe('1');
    expect(spawnArgs?.env[NATIVE_GATEWAY_CORE_CREDENTIAL_ENV]).toBe(handle.credential);
    expect(handle.credential).not.toBe('x'.repeat(43));
    expect(generateNativeGatewayCoreCredential()).not.toBe(handle.credential);
    expect(proved).toMatchObject({ pid: CORE_PID, credential: handle.credential, url: handle.url });
    expect(readNativeGatewayCoreGeneration(join(root, 'generation.json'))?.core.pid).toBe(CORE_PID);
    const first = handle.stop();
    expect(handle.stop()).toBe(first);
    await first;
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(exits).toEqual([]);
    expect(readNativeGatewayCoreGeneration(join(root, 'generation.json'))).toBeUndefined();
  });

  it('rejects an invalid configId before spawning any child', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    let spawned = false;
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'not/a/safe/config' }, runtime,
      spawn: () => { spawned = true; return fake.child; }, portProbe: async () => {}, prove: async () => {},
    })).rejects.toThrow('invalid_native_gateway_core_generation');
    expect(spawned).toBe(false);
    expect(fake.signals).toEqual([]);
  });

  it('uses child cleanup for a synchronous generation-record failure', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    const read = runtime.readIdentity;
    runtime.readIdentity = (pid, recorded) => {
      if (pid === CORE_PID) throw new Error('injected_record_probe_failure');
      return read(pid, recorded);
    };
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    })).rejects.toThrow('injected_record_probe_failure');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('cleans a committed generation when post-rename directory durability fails', async () => {
    const root = temp();
    const file = join(root, 'generation.json');
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    let committedPid: number | undefined;
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file, configId: 'config-a' }, runtime,
      generationDirectorySync: () => {
        committedPid = readNativeGatewayCoreGeneration(file)?.core.pid;
        throw new Error('injected_post_rename_directory_EIO');
      },
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    })).rejects.toThrow('native_gateway_core_generation_durability_unconfirmed');
    expect(committedPid).toBe(CORE_PID);
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(readNativeGatewayCoreGeneration(file)).toBeUndefined();
  });

  it('reaps the child and withholds a handle when authenticated proof fails', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => { throw new Error('wrong_pid'); },
    })).rejects.toThrow('wrong_pid');
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(readNativeGatewayCoreGeneration(join(root, 'generation.json'))).toBeUndefined();
  });

  it('times out a wrong ready line and terminates before returning', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      startupTimeoutMs: 5,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli other)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => { throw new Error('must_not_be_called'); },
    })).rejects.toThrow('native_gateway_core_ready_timeout');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('rejects an unbounded unterminated stdout line before the ready timeout', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      startupTimeoutMs: 100,
      spawn: () => { setImmediate(() => fake.stdout.write(Buffer.alloc(128 * 1024, 120))); return fake.child; },
      portProbe: async () => {}, prove: async () => { throw new Error('must_not_be_called'); },
    })).rejects.toThrow('native_gateway_core_stdout_line_too_long');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('fails and reaps when the generation cannot be persisted', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'missing', 'generation.json'), configId: 'config-a' }, runtime,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    })).rejects.toThrow('native_gateway_core_generation_not_recorded');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('stops an unrecorded child without waiting for the ready timeout', async () => {
    const root = temp();
    const fake = fakeChild();
    const states = runningStates();
    states.set(CORE_PID, { exists: true }); // live, but no readable birth identity
    const { runtime } = runtimeFor(states);
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      startupTimeoutMs: 100, shutdownTimeoutMs: 0, killWaitMs: 0,
      spawn: () => fake.child, portProbe: async () => {}, prove: async () => {},
    })).rejects.toThrow('native_gateway_core_generation_not_recorded');
    // Waiting for readiness would produce ready_timeout instead of this error.
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('aborts an in-flight proof and reaps the child instead of returning a handle', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    const controller = new AbortController();
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      signal: controller.signal,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {},
      prove: async () => { controller.abort(); await new Promise<void>(() => {}); },
    })).rejects.toThrow('native_gateway_core_start_aborted');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('bounds proof timeout and uses the same cleanup path', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    let proofAborted = false;
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      proofTimeoutMs: 5,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async input => {
        input.signal?.addEventListener('abort', () => { proofAborted = true; }, { once: true });
        await new Promise<void>(() => {});
      },
    })).rejects.toThrow('native_gateway_core_proof_timeout');
    expect(proofAborted).toBe(true);
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('escalates a managed child from TERM to KILL only after the graceful window', async () => {
    const root = temp();
    const fake = fakeChild(CORE_PID, false);
    const { runtime } = runtimeFor(runningStates());
    fake.child.kill = signal => {
      fake.signals.push(signal);
      if (signal === 'SIGKILL') queueMicrotask(() => fake.emitExit(null, 'SIGKILL'));
      return true;
    };
    const handle = await startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      shutdownTimeoutMs: 0, killWaitMs: 20,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    });
    await handle.stop();
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('fails stop in bounded time when even KILL does not produce an exit', async () => {
    const root = temp();
    const fake = fakeChild(CORE_PID, false);
    const { runtime } = runtimeFor(runningStates());
    const handle = await startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      shutdownTimeoutMs: 0, killWaitMs: 0,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    });
    await expect(handle.stop()).rejects.toThrow('native_gateway_core_stop_timeout');
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(readNativeGatewayCoreGeneration(join(root, 'generation.json'))).toBeDefined();
  });

  it('preserves the startup generation when cleanup cannot confirm child exit', async () => {
    const root = temp();
    const file = join(root, 'generation.json');
    const fake = fakeChild(CORE_PID, false);
    const { runtime } = runtimeFor(runningStates());
    let spawned = 0;
    const options = {
      generation: { file, configId: 'config-a' }, runtime,
      startupTimeoutMs: 5, shutdownTimeoutMs: 0, killWaitMs: 0,
      spawn: () => { spawned++; return fake.child; },
      portProbe: async () => {}, prove: async () => {},
    };
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, options)).rejects.toThrow('native_gateway_core_start_failed');
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(readNativeGatewayCoreGeneration(file)?.core.pid).toBe(CORE_PID);

    // The still-live previous gateway/core record must fail closed on retry.
    await expect(startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, options)).rejects.toThrow('native_gateway_core_previous_gateway_alive');
    expect(spawned).toBe(1);

    // A later confirmed exit remains sufficient to clear the exact record.
    fake.emitExit(null, 'SIGKILL');
    expect(readNativeGatewayCoreGeneration(file)).toBeUndefined();
  });

  it('reports an unexpected post-ready exit once and cleans its exact record', async () => {
    const root = temp();
    const fake = fakeChild();
    const { runtime } = runtimeFor(runningStates());
    const exits: Array<number | null> = [];
    const controller = new AbortController();
    const listenerBaseline = getEventListeners(controller.signal, 'abort').length;
    const handle = await startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' }, runtime,
      signal: controller.signal,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => {}, prove: async () => {}, onExit: code => exits.push(code),
    });
    expect(handle.pid).toBe(CORE_PID);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(listenerBaseline + 1);
    fake.emitExit(7);
    fake.emitExit(8);
    expect(exits).toEqual([7]);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(listenerBaseline);
    expect(readNativeGatewayCoreGeneration(join(root, 'generation.json'))).toBeUndefined();
  });

  it('waits for port release when an attested orphan exits before TERM', async () => {
    const root = temp();
    const file = join(root, 'generation.json');
    writeRecord(file, record());
    const states = orphanStates();
    // The replacement gateway is alive when the post-reclaim child is recorded.
    states.set(process.pid, { exists: true, identity: 'new-gateway-birth', namespace: 'pid:[new-gateway]' });
    const { runtime } = runtimeFor(states);
    runtime.sendSignal = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
    const fake = fakeChild();
    let portProbes = 0;
    const handle = await startNativeGatewayManagedCore(settingsFor(root), {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file, configId: 'config-a' }, runtime, killWaitMs: 50,
      spawn: () => { setImmediate(() => fake.stdout.write('[core-only] listening on 127.0.0.1:19222 (bot local_sdk, cli codex)\n')); return fake.child; },
      portProbe: async () => { if (++portProbes === 1) throw new Error('temporarily_occupied'); },
      prove: async () => {},
    });
    expect(portProbes).toBe(2);
    await handle.stop();
  });

  it('does not spawn or signal an incumbent when the fixed port is occupied', async () => {
    const root = temp();
    const incumbent = createServer();
    servers.push(incumbent);
    await new Promise<void>((resolve, reject) => {
      incumbent.once('error', reject);
      incumbent.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (incumbent.address() as { port: number }).port;
    let spawned = false;
    await expect(startNativeGatewayManagedCore({ ...settingsFor(root), port }, {
      schemaVersion: 1, command: process.execPath, args: ['__core-only'],
    }, {
      generation: { file: join(root, 'generation.json'), configId: 'config-a' },
      spawn: () => { spawned = true; return fakeChild().child; }, prove: async () => {},
    })).rejects.toThrow('native_gateway_core_port_unavailable');
    expect(spawned).toBe(false);
    expect(incumbent.listening).toBe(true);
  });
});

describe('managed-core environment projection', () => {
  it('normalizes a historical pty backend at the public environment boundary', () => {
    const env = nativeGatewayManagedCoreEnvironment({ ...settingsFor(temp()), backend: 'pty' }, {});
    expect(env.BOTMUX_CORE_BACKEND).toBe('hc');
  });

  it('rebuilds explicit Core config while preserving only the fenced-run safety marker', () => {
    const root = temp();
    const env = nativeGatewayManagedCoreEnvironment(settingsFor(root), {
      BOTMUX_FENCED_RUN: '1', BOTMUX_CORE_MODEL: 'inherited', BOTMUX_CORE_BOT_CONFIG: '{"env":{}}',
      BOTMUX_OWNER_OPEN_ID: 'ou_foreign', __OWNER_OPEN_ID: 'ou_foreign', SESSION_DATA_DIR: '/foreign',
      WEB_EXTERNAL_PORT: '123', BOTS_CONFIG: '/foreign/bots.json', PATH: '/bin',
    });
    expect(env.BOTMUX_FENCED_RUN).toBe('1');
    expect(env.BOTMUX_CORE_MODEL).toBeUndefined();
    expect(env.BOTMUX_CORE_BOT_CONFIG).toBe('{}');
    expect(env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
    expect(env.__OWNER_OPEN_ID).toBeUndefined();
    expect(env.SESSION_DATA_DIR).toBeUndefined();
    expect(env.BOTS_CONFIG).toBeUndefined();
    expect(env.BOTMUX_API_ONLY_BOT).toBe('local_sdk');
    expect(env.BOTMUX_API_PORT).toBe('19222');
    expect(env.BOTMUX_CORE_WEB_PROXY_BASE_PORT).toBe('19800');
    expect(env.BOTMUX_NO_CLAIM).toBe('1');
    expect(env.WEB_EXTERNAL_HOST).toBe('127.0.0.1');
  });
});
