import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  V3DistillationRunnerError,
  runV3DistillationModel as runV3DistillationModelImpl,
  sweepAbandonedV3DistillationScratch as sweepAbandonedV3DistillationScratchImpl,
} from '../src/workflows/v3/distillation-runner.js';
import type { V3DistillationModelFieldV1 } from '../src/workflows/v3/distillation-compiler.js';
import type { BotSnapshot } from '../src/workflows/v3/contract.js';
import { logger } from '../src/utils/logger.js';

const roots: string[] = [];
const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
const AMBIENT_PROVIDER_KEY = /^(?:ANTHROPIC_|AWS_|GOOGLE_|AZURE_|CLOUD_ML_REGION|VERTEX_REGION|CLAUDE_CODE_)/;
const strippedAmbientEnv: Record<string, string> = {};
const SYNTHETIC_BOOT_ID = '11111111-2222-3333-4444-555555555555';

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (AMBIENT_PROVIDER_KEY.test(key)) {
      strippedAmbientEnv[key] = process.env[key]!;
      delete process.env[key];
    }
  }
  process.env.ANTHROPIC_API_KEY = 'synthetic-test-api-key';
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  if (originalAnthropicApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
  for (const [key, value] of Object.entries(strippedAmbientEnv)) {
    process.env[key] = value;
    delete strippedAmbientEnv[key];
  }
});

function fixture(): { root: string; scratchParent: string; managedPolicyRoot: string } {
  const root = mkdtempSync(join(tmpdir(), 'v3-distill-harden-'));
  roots.push(root);
  const scratchParent = join(root, 'scratch');
  const managedPolicyRoot = join(root, 'managed-policy');
  mkdirSync(scratchParent, { recursive: true });
  return { root, scratchParent, managedPolicyRoot };
}

function syntheticClaudeBin(scratchParent: string): string {
  const executable = join(dirname(scratchParent), 'synthetic-claude');
  writeFileSync(executable, '#!/usr/bin/env node\n', { mode: 0o700 });
  return executable;
}

function writeExecutableScript(dir: string, name: string, body: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  const wrapperPath = join(dir, name);
  writeFileSync(jsPath, `${body}\n`, { mode: 0o600 });
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsPath)} "$@"\n`,
    { mode: 0o700 },
  );
  return wrapperPath;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function bot(): BotSnapshot {
  return {
    larkAppId: 'cli_test_distiller',
    cliId: 'claude-code',
    model: 'test-model',
    workingDir: '/private/must-not-be-exposed',
  };
}

const FIELDS: V3DistillationModelFieldV1[] = [{
  ref: 'field-001',
  path: '/dagTemplate/nodes/0/goal',
  category: 'goal',
  nodeOrdinal: 1,
  text: 'Generate quarterly summary for BetaCorp',
}];

function runModel(
  input: Parameters<typeof runV3DistillationModelImpl>[0],
  deps: NonNullable<Parameters<typeof runV3DistillationModelImpl>[1]> = {},
) {
  const scratchParent = deps.scratchParent!;
  return runV3DistillationModelImpl(input, {
    platform: 'linux',
    etcSnapshot: ['hosts'],
    adapterBin: deps.adapterBin ?? syntheticClaudeBin(scratchParent),
    ...deps,
  });
}

function sweepScratch(
  input: Parameters<typeof sweepAbandonedV3DistillationScratchImpl>[0] = {},
) {
  return sweepAbandonedV3DistillationScratchImpl({
    platform: 'linux',
    ...input,
  });
}

describe('sweepAbandonedV3DistillationScratch hardening', () => {
  it('rejects non-finite and negative nowMs without deleting fresh markerless scratch', async () => {
    const dirs = fixture();
    const fresh = join(dirs.scratchParent, 'botmux-v3-distill-fresh1');
    mkdirSync(fresh, { mode: 0o700 });

    for (const badNowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      await expect(sweepScratch({
        scratchParent: dirs.scratchParent,
        nowMs: badNowMs,
        maxAgeMs: 31 * 60_000,
      })).rejects.toMatchObject({ code: 'INVALID_MODEL_INPUT' });
    }
    expect(existsSync(fresh)).toBe(true);
  });

  it('isolates per-directory removal failures, continues sweeping, and never logs absolute paths', async () => {
    const dirs = fixture();
    const locked = join(dirs.scratchParent, 'botmux-v3-distill-a-locked');
    const removable1 = join(dirs.scratchParent, 'botmux-v3-distill-b-old1');
    const removable2 = join(dirs.scratchParent, 'botmux-v3-distill-c-old2');
    for (const dir of [locked, removable1, removable2]) {
      mkdirSync(dir, { mode: 0o700 });
      utimesSync(dir, new Date(1_000), new Date(1_000));
    }

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const removed = await sweepScratch({
        scratchParent: dirs.scratchParent,
        nowMs: 10 * 3_600_000,
        maxAgeMs: 31 * 60_000,
        removeDir: async (target) => {
          if (target.endsWith('botmux-v3-distill-a-locked')) {
            const err = Object.assign(new Error(`EACCES: permission denied, unlink '${target}'`), {
              code: 'EACCES',
            });
            throw err;
          }
          rmSync(target, { recursive: true, force: true });
        },
      });

      expect(removed).toBe(2);
      expect(existsSync(locked)).toBe(true);
      expect(existsSync(removable1)).toBe(false);
      expect(existsSync(removable2)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      const warningText = String(warn.mock.calls[0]?.[0] ?? '');
      expect(warningText).toContain('EACCES');
      expect(warningText).not.toContain(dirs.root);
      expect(warningText).not.toContain('botmux-v3-distill-a-locked');
    } finally {
      warn.mockRestore();
    }
  });

  it('fails closed when /proc/<ownerPid> exists but start identity is unreadable', async () => {
    const dirs = fixture();
    const withProcess = join(dirs.scratchParent, 'botmux-v3-distill-unreadable-proc');
    const withPreparing = join(dirs.scratchParent, 'botmux-v3-distill-unreadable-prep');
    mkdirSync(withProcess, { mode: 0o700 });
    mkdirSync(withPreparing, { mode: 0o700 });

    writeFileSync(join(withProcess, '.model-process.json'), `${JSON.stringify({
      schemaVersion: 2,
      isolation: 'bwrap-pid-namespace',
      bootId: SYNTHETIC_BOOT_ID,
      ownerPid: 42420,
      ownerProcStart: 'owner-start-1',
      pid: 42421,
      procStart: 'monitor-start-1',
      namespacePid: 42422,
      namespaceProcStart: 'ns-start-1',
    })}\n`, { mode: 0o600 });
    writeFileSync(join(withPreparing, '.model-preparing.json'), `${JSON.stringify({
      schemaVersion: 1,
      ownerPid: 42420,
      ownerProcStart: 'owner-start-1',
      bootId: SYNTHETIC_BOOT_ID,
    })}\n`, { mode: 0o600 });
    utimesSync(withPreparing, new Date(1_000), new Date(1_000));

    const killProcess = vi.fn();
    const removed = await sweepScratch({
      scratchParent: dirs.scratchParent,
      nowMs: 10 * 3_600_000,
      maxAgeMs: 31 * 60_000,
      readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
      readProcessStartIdentity: (pid) => {
        if (pid === 42420) return undefined; // transient /proc read error / hidepid
        if (pid === 42421) return 'monitor-start-1';
        if (pid === 42422) return 'ns-start-1';
        return undefined;
      },
      procEntryExists: (pid) => pid === 42420 || pid === 42421 || pid === 42422,
      killProcess,
    });

    expect(removed).toBe(0);
    expect(killProcess).not.toHaveBeenCalled();
    expect(existsSync(withProcess)).toBe(true);
    expect(existsSync(withPreparing)).toBe(true);
  });

  it('fails closed in termination wait loop when /proc/<namespacePid> exists with unreadable start identity', async () => {
    const dirs = fixture();
    const scratch = join(dirs.scratchParent, 'botmux-v3-distill-wait-unreadable');
    mkdirSync(scratch, { mode: 0o700 });
    writeFileSync(join(scratch, '.model-process.json'), `${JSON.stringify({
      schemaVersion: 2,
      isolation: 'bwrap-pid-namespace',
      bootId: SYNTHETIC_BOOT_ID,
      ownerPid: 55000,
      ownerProcStart: 'dead-owner',
      pid: 55001,
      procStart: 'monitor-start',
      namespacePid: 55002,
      namespaceProcStart: 'ns-start',
    })}\n`, { mode: 0o600 });

    const killProcess = vi.fn();
    let monitorReads = 0;
    let nsReads = 0;

    // Initial reads confirm exact monitor & namespace identity so SIGKILL is sent.
    // Subsequent wait-loop reads simulate `/proc/55002` still present while unreadable.
    const removedWhileUnreadable = await sweepScratch({
      scratchParent: dirs.scratchParent,
      readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
      readProcessStartIdentity: (pid) => {
        if (pid === 55001) {
          monitorReads++;
          return monitorReads === 1 ? 'monitor-start' : undefined;
        }
        if (pid === 55002) {
          nsReads++;
          return nsReads === 1 ? 'ns-start' : undefined;
        }
        return undefined;
      },
      procEntryExists: (pid) => pid === 55002,
      killProcess,
      quiescencePollMs: 5,
      maxTerminateAttempts: 3,
    });

    expect(killProcess).toHaveBeenCalledWith(55001, 'SIGKILL');
    expect(killProcess).toHaveBeenCalledWith(55002, 'SIGKILL');
    expect(removedWhileUnreadable).toBe(0);
    expect(existsSync(scratch)).toBe(true);

    // Once `/proc/55002` actually disappears, recovery succeeds and removes scratch.
    const removedAfterGone = await sweepScratch({
      scratchParent: dirs.scratchParent,
      readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
      readProcessStartIdentity: () => undefined,
      procEntryExists: () => false,
      killProcess,
      quiescencePollMs: 5,
      maxTerminateAttempts: 3,
    });
    expect(removedAfterGone).toBe(1);
    expect(existsSync(scratch)).toBe(false);
  });
});

describe('invokeStructuredModel lifecycle, race, and cancellation hardening', () => {
  it('settles immediately with MODEL_FAILED and cleans scratch when spawn emits ENOENT without close', async () => {
    const dirs = fixture();
    const missingSandbox = join(dirs.root, 'nonexistent-bwrap');
    const startedAt = Date.now();

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: missingSandbox,
      subprocessSeam: {
        readProcessStartIdentity: (pid) => (pid === process.pid ? 'owner-start' : undefined),
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        procEntryExists: () => false,
      },
    })).rejects.toMatchObject({ code: 'MODEL_FAILED' });

    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });

  it('never writes .model-start, never injects stdin, discards post-failure stdout, and signals late namespacePid when stderr overflows during setup', async () => {
    const dirs = fixture();
    const reportPath = join(dirs.root, 'child-report.json');
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-stderr-overflow', `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      let stdinBytes = 0;
      let sawGate = false;
      let sawProcessMarker = false;
      const gateFile = join(process.cwd(), '.model-start');
      const processMarkerFile = join(process.cwd(), '.model-process.json');
      const checkFiles = () => {
        if (existsSync(gateFile)) sawGate = true;
        if (existsSync(processMarkerFile)) sawProcessMarker = true;
      };
      process.stdin.on('data', (chunk) => { stdinBytes += chunk.length; });
      process.stderr.write('x'.repeat(70 * 1024));
      process.stdout.write('late-stdout-chunk-after-overflow');
      const timer = setInterval(checkFiles, 5);
      const finish = (reason) => {
        clearInterval(timer);
        checkFiles();
        writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ reason, stdinBytes, sawGate, sawProcessMarker }));
        process.exit(1);
      };
      process.on('SIGTERM', () => finish('SIGTERM'));
      setTimeout(() => finish('TIMEOUT'), 2000);
    `);

    const fakeNamespacePid = 777001;
    let namespaceAlive = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 10_000,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          if (pid === fakeNamespacePid) return namespaceAlive ? 'ns-start' : undefined;
          return isPidAlive(pid) ? `proc-${pid}` : undefined;
        },
        procEntryExists: (pid) => (pid === fakeNamespacePid ? namespaceAlive : isPidAlive(pid)),
        discoverNamespaceInit: async (_pid, _start, shouldAbort) => {
          // Wait deterministically for stderr overflow to trigger fail() while setup is in flight.
          for (let i = 0; i < 400 && !shouldAbort(); i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          expect(shouldAbort()).toBe(true);
          return { pid: fakeNamespacePid, procStart: 'ns-start' };
        },
        killProcess: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === fakeNamespacePid) {
            namespaceAlive = false;
            return;
          }
          process.kill(pid, signal);
        },
        killGraceMs: 500,
        quiescencePollMs: 10,
        maxQuiescenceAttempts: 20,
      },
    })).rejects.toMatchObject({ code: 'MODEL_FAILED' });

    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      reason: string;
      stdinBytes: number;
      sawGate: boolean;
      sawProcessMarker: boolean;
    };
    expect(report.sawGate).toBe(false);
    expect(report.sawProcessMarker).toBe(false);
    expect(report.stdinBytes).toBe(0);
    expect(signals.some((entry) => entry.pid === fakeNamespacePid && (entry.signal === 'SIGTERM' || entry.signal === 'SIGKILL'))).toBe(true);
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });

  it('escalates a late-discovered namespacePid directly to SIGKILL when kill grace elapsed during setup', async () => {
    const dirs = fixture();
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-ignore-term', `
      process.on('SIGTERM', () => {});
      process.stderr.write('e'.repeat(70 * 1024));
      setInterval(() => {}, 1000);
    `);

    const fakeNamespacePid = 777002;
    let namespaceAlive = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 10_000,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          if (pid === fakeNamespacePid) return namespaceAlive ? 'ns-start-2' : undefined;
          try {
            process.kill(pid, 0);
            return `proc-${pid}`;
          } catch {
            return undefined;
          }
        },
        procEntryExists: (pid) => {
          if (pid === fakeNamespacePid) return namespaceAlive;
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        },
        discoverNamespaceInit: async (_pid, _start, shouldAbort) => {
          // Wait for stderr overflow to trigger fail(), then let killGraceMs elapse before returning.
          for (let i = 0; i < 400 && !shouldAbort(); i++) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          expect(shouldAbort()).toBe(true);
          await new Promise((resolve) => setTimeout(resolve, 75));
          return { pid: fakeNamespacePid, procStart: 'ns-start-2' };
        },
        killProcess: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === fakeNamespacePid) {
            if (signal === 'SIGKILL') namespaceAlive = false;
            return;
          }
          process.kill(pid, signal);
        },
        killGraceMs: 25,
        quiescencePollMs: 10,
        maxQuiescenceAttempts: 40,
      },
    })).rejects.toMatchObject({ code: 'MODEL_FAILED' });

    expect(signals.some((entry) => entry.pid === fakeNamespacePid && entry.signal === 'SIGKILL')).toBe(true);
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });

  it('bounds quiescence polling, preserves .model-process.json and scratch on SCRATCH_CLEANUP_FAILED, and never blind-kills unreadable PIDs', async () => {
    const dirs = fixture();
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-quick-exit', `
      import { existsSync } from 'node:fs';
      import { join } from 'node:path';
      const gateFile = join(process.cwd(), '.model-start');
      const timer = setInterval(() => {
        if (existsSync(gateFile)) {
          clearInterval(timer);
          process.exit(1);
        }
      }, 5);
    `);

    const unreadableNamespacePid = 777003;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const removeScratch = vi.fn(async () => {});

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 10_000,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      removeScratch,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          if (pid === unreadableNamespacePid) return undefined; // /proc exists, unreadable
          try {
            process.kill(pid, 0);
            return `proc-${pid}`;
          } catch {
            return undefined;
          }
        },
        procEntryExists: (pid) => {
          if (pid === unreadableNamespacePid) return true;
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        },
        discoverNamespaceInit: async () => ({
          pid: unreadableNamespacePid,
          procStart: 'ns-start-3',
        }),
        killProcess: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === unreadableNamespacePid) return;
          process.kill(pid, signal);
        },
        killGraceMs: 30,
        quiescencePollMs: 10,
        maxQuiescenceAttempts: 4,
      },
    })).rejects.toMatchObject({ code: 'SCRATCH_CLEANUP_FAILED' });

    expect(removeScratch).not.toHaveBeenCalled();
    expect(signals.filter((entry) => entry.pid === unreadableNamespacePid)).toEqual([]);
    const remaining = readdirSync(dirs.scratchParent);
    expect(remaining).toHaveLength(1);
    expect(existsSync(join(dirs.scratchParent, remaining[0]!, '.model-process.json'))).toBe(true);
  });

  it('prevents concurrent quiescence poll timer re-entry across killTimer, close, and setup finally', async () => {
    const dirs = fixture();
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-reentry', `
      process.on('SIGTERM', () => {
        setTimeout(() => process.exit(1), 25);
      });
      setInterval(() => {}, 1000);
    `);

    const stuckNamespacePid = 777004;
    let nsSigkillCount = 0;
    const removeScratch = vi.fn(async () => {});
    const controller = new AbortController();

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 10_000,
      signal: controller.signal,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      removeScratch,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          if (pid === stuckNamespacePid) return 'stuck-ns-start';
          try {
            process.kill(pid, 0);
            return `proc-${pid}`;
          } catch {
            return undefined;
          }
        },
        procEntryExists: (pid) => {
          if (pid === stuckNamespacePid) return true;
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        },
        discoverNamespaceInit: async () => {
          setTimeout(() => controller.abort(), 5);
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { pid: stuckNamespacePid, procStart: 'stuck-ns-start' };
        },
        killProcess: (pid, signal) => {
          if (pid === stuckNamespacePid) {
            if (signal === 'SIGKILL') nsSigkillCount++;
            return;
          }
          process.kill(pid, signal);
        },
        killGraceMs: 15,
        quiescencePollMs: 15,
        maxQuiescenceAttempts: 3,
      },
    })).rejects.toMatchObject({ code: 'SCRATCH_CLEANUP_FAILED' });

    // Single-instance bounded polling: at most 1 kill-escalation SIGKILL + 1 late-setup SIGKILL + 3 bounded poll SIGKILLs.
    expect(nsSigkillCount).toBeGreaterThanOrEqual(3);
    expect(nsSigkillCount).toBeLessThanOrEqual(5);
    expect(removeScratch).not.toHaveBeenCalled();
  });

  it('fails fast with zero side effects when AbortSignal is already aborted', async () => {
    const dirs = fixture();
    const controller = new AbortController();
    controller.abort();
    const invokeStructuredModel = vi.fn();

    await expect(runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      signal: controller.signal,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      invokeStructuredModel,
    })).rejects.toMatchObject({ code: 'MODEL_FAILED' });

    expect(invokeStructuredModel).not.toHaveBeenCalled();
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });

  it('cancels an in-flight run via AbortSignal, cleans up scratch, and removes abort listeners', async () => {
    const dirs = fixture();
    const gateObservedPath = join(dirs.root, 'gate-observed.txt');
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-abortable', `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const gateFile = join(process.cwd(), '.model-start');
      const timer = setInterval(() => {
        if (existsSync(gateFile)) {
          clearInterval(timer);
          writeFileSync(${JSON.stringify(gateObservedPath)}, 'started');
        }
      }, 5);
      process.on('SIGTERM', () => process.exit(1));
      setInterval(() => {}, 1000);
    `);

    const controller = new AbortController();
    let addedListeners = 0;
    let removedListeners = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    vi.spyOn(controller.signal, 'addEventListener').mockImplementation((...args: Parameters<AbortSignal['addEventListener']>) => {
      addedListeners++;
      return origAdd(...args);
    });
    vi.spyOn(controller.signal, 'removeEventListener').mockImplementation((...args: Parameters<AbortSignal['removeEventListener']>) => {
      removedListeners++;
      return origRemove(...args);
    });

    const fakeNamespacePid = 777005;
    let namespaceAlive = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const observed = runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 30_000,
      signal: controller.signal,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          if (pid === fakeNamespacePid) return namespaceAlive ? 'ns-start-5' : undefined;
          return isPidAlive(pid) ? `proc-${pid}` : undefined;
        },
        procEntryExists: (pid) => (pid === fakeNamespacePid ? namespaceAlive : isPidAlive(pid)),
        discoverNamespaceInit: async () => ({ pid: fakeNamespacePid, procStart: 'ns-start-5' }),
        killProcess: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === fakeNamespacePid) {
            namespaceAlive = false;
            return;
          }
          process.kill(pid, signal);
        },
        killGraceMs: 200,
        quiescencePollMs: 10,
        maxQuiescenceAttempts: 20,
      },
    }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    // Wait until the subprocess actually crossed the `.model-start` gate, then abort.
    for (let i = 0; i < 200 && !existsSync(gateObservedPath); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(gateObservedPath)).toBe(true);
    controller.abort();

    const result = await observed;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ code: 'MODEL_FAILED' });
    expect(signals.some((entry) => entry.pid === fakeNamespacePid && entry.signal === 'SIGTERM')).toBe(true);
    expect(addedListeners).toBeGreaterThan(0);
    expect(removedListeners).toBe(addedListeners);
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });

  it('aborts in-flight setup discovery immediately without writing .model-start or leaking listeners', async () => {
    const dirs = fixture();
    const fakeSandbox = writeExecutableScript(dirs.root, 'fake-bwrap-setup-abort', `
      process.on('SIGTERM', () => process.exit(1));
      setInterval(() => {}, 1000);
    `);

    const controller = new AbortController();
    let observedShouldAbort = false;

    const observed = runModel({
      fields: FIELDS,
      botSnapshot: bot(),
      timeoutMs: 30_000,
      signal: controller.signal,
    }, {
      scratchParent: dirs.scratchParent,
      managedPolicyRoot: dirs.managedPolicyRoot,
      sandboxBin: fakeSandbox,
      subprocessSeam: {
        readLinuxBootIdentity: () => SYNTHETIC_BOOT_ID,
        readProcessStartIdentity: (pid) => {
          if (pid === process.pid) return 'owner-start';
          return isPidAlive(pid) ? `proc-${pid}` : undefined;
        },
        procEntryExists: (pid) => isPidAlive(pid),
        discoverNamespaceInit: async (_pid, _start, shouldAbort) => {
          for (let i = 0; i < 100; i++) {
            if (shouldAbort()) {
              observedShouldAbort = true;
              return undefined;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return { pid: 777006, procStart: 'never' };
        },
        killGraceMs: 200,
        quiescencePollMs: 10,
      },
    }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await new Promise((resolve) => setTimeout(resolve, 25));
    controller.abort();

    const result = await observed;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ code: 'MODEL_FAILED' });
    expect(observedShouldAbort).toBe(true);
    expect(readdirSync(dirs.scratchParent)).toEqual([]);
  });
});

describe('runV3DistillationModel setup-phase classification hardening', () => {
  it('classifies post-mkdtemp chmod errors as SCRATCH_SETUP_FAILED, logs warning, and removes empty scratch', async () => {
    const dirs = fixture();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const invokeStructuredModel = vi.fn();
    try {
      await expect(runModel({
        fields: FIELDS,
        botSnapshot: bot(),
      }, {
        scratchParent: dirs.scratchParent,
        managedPolicyRoot: dirs.managedPolicyRoot,
        chmodScratch: async () => {
          throw new Error('EPERM simulated chmod failure');
        },
        invokeStructuredModel,
      })).rejects.toMatchObject({ code: 'SCRATCH_SETUP_FAILED' });

      expect(invokeStructuredModel).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPERM simulated chmod failure'));
      expect(readdirSync(dirs.scratchParent)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});
