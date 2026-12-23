import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { updateGlobalConfigBlock } from '../src/global-config.js';

/**
 * Regression for #5997: the nested-block writers in `src/global-config.ts`
 * read the whole block OUTSIDE the global config lock, compose the next block
 * in memory and then replace the whole top-level key through the locked
 * `mergeGlobalConfig()`. Two processes editing different subfields of the same
 * nested block therefore overwrite each other's subkeys.
 *
 * Every case is a real multi-process storm against one temp config.json:
 * N OS processes concurrently run the writer under test, each owning a
 * distinct subfield. After the storm every owned subfield must survive and the
 * document must remain a complete parseable JSON object. The shared
 * `config.json.lock` is what makes the fixed writers serialize the
 * read-latest → merge → atomic-write critical section.
 */
const MODULE_URL = new URL('../src/global-config.ts', import.meta.url).href;

const WORKERS = 8;
const ITERATIONS = 30;

interface StormOptions {
  workers?: number;
  iterations?: number;
  seed?: Record<string, unknown>;
}

/** Worker source: wait for the gate, then run `op` (loop body) each iteration.
 *  `worker` is the worker index, `iter` the iteration, `pad` a large value. */
function workerSource(op: string): string {
  return `
import { existsSync } from 'node:fs';
const mod = await import(${JSON.stringify(MODULE_URL)});
const worker = Number(process.env.WORKER_INDEX);
const iterations = Number(process.env.ITERATIONS);
const gate = process.env.START_GATE;
const deadline = Date.now() + 30_000;
while (!existsSync(gate)) {
  if (Date.now() > deadline) {
    console.error('start gate timeout for worker ' + worker);
    process.exit(4);
  }
  await new Promise(resolve => setTimeout(resolve, 5));
}
const pad = 'x'.repeat(49_152);
async function once(fn) {
  let lastError;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try { fn(); return; }
    catch (error) {
      lastError = error;
      // The global lock waits up to 5s; under a loaded host a waiter can
      // occasionally time out. Retry the whole writer (it re-reads on retry).
      if (!error || error.code !== 'FILE_LOCK_TIMEOUT') throw error;
      await new Promise(resolve => setTimeout(resolve, 20 + Math.random() * 60));
    }
  }
  throw lastError;
}
for (let iter = 0; iter < iterations; iter += 1) {
  await once(() => { ${op} });
}
`;
}

describe('nested config block writers keep concurrent subfields (#5997)', () => {
  let root: string;
  let configPath: string;
  let gatePath: string;
  let children: ChildProcess[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-nested-lock-'));
    configPath = join(root, 'config.json');
    gatePath = join(root, 'start.gate');
    children = [];
    writeFileSync(configPath, JSON.stringify({}) + '\n');
  });

  afterEach(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function runStorm(op: string, options: StormOptions = {}): Promise<Record<string, unknown>> {
    const workers = options.workers ?? WORKERS;
    const iterations = options.iterations ?? ITERATIONS;
    if (options.seed) writeFileSync(configPath, JSON.stringify(options.seed) + '\n');

    const exits = Array.from({ length: workers }, (_unused, index) => {
      const child = spawnTsEvalWithRepoImports(workerSource(op), {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          BOTMUX_GLOBAL_CONFIG_FILE: configPath,
          // This fixture tests the file lock, not the coordinator ALS gate.
          BOTMUX_COORDINATION_MODE: '',
          WORKER_INDEX: String(index),
          ITERATIONS: String(iterations),
          START_GATE: gatePath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        child.on('exit', code => resolve({ code, stderr }));
        child.on('error', reject);
      });
    });

    writeFileSync(gatePath, 'go\n');
    const results = await Promise.all(exits);
    for (const result of results) {
      expect(result.code, `worker failed: ${result.stderr}`).toBe(0);
    }
    return JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  }

  function expectNoTmpLeftovers(): void {
    const leftovers = readdirSync(root).filter(name => name.includes('.tmp'));
    expect(leftovers).toEqual([]);
  }

  it('mergeDashboardConfig: 8 processes own 8 dashboard subfields', async () => {
    const config = await runStorm(
      `mod.mergeDashboardConfig({ ['raceSubfield' + worker]: { worker, iter, pad } });`,
      { seed: { preexisting: { kept: true }, unrelated: 42 } },
    );
    expect(config.preexisting).toEqual({ kept: true });
    expect(config.unrelated).toBe(42);
    const dashboard = config.dashboard as Record<string, { worker: number; iter: number }>;
    expect(Object.keys(dashboard).filter(k => k.startsWith('raceSubfield'))).toHaveLength(WORKERS);
    for (let worker = 0; worker < WORKERS; worker += 1) {
      const value = dashboard[`raceSubfield${worker}`];
      expect(value, `missing dashboard.raceSubfield${worker}`).toBeTruthy();
      expect(value.worker).toBe(worker);
      expect(value.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('mergeWorkerConfig + clearWorkerConfig: race subfields survive clearing', async () => {
    const config = await runStorm(`
      mod.mergeWorkerConfig({ ['raceSubfield' + worker]: { worker, iter, pad } });
      if (iter % 5 === 4) mod.clearWorkerConfig();
    `, {
      seed: {
        worker: {
          memoryAdmissionEnabled: true,
          minAvailableMemoryBytes: 1024,
          maxMemoryFullAvg10: 2,
          sessionMemoryMaxBytes: 2048,
          futureWorkerKey: { keep: true },
        },
      },
    });
    const workerBlock = config.worker as Record<string, { iter?: number } | unknown>;
    for (let index = 0; index < WORKERS; index += 1) {
      const value = workerBlock[`raceSubfield${index}`] as { iter?: number } | undefined;
      expect(value, `missing worker.raceSubfield${index}`).toBeTruthy();
      expect(value?.iter).toBe(ITERATIONS - 1);
    }
    // clearWorkerConfig owns exactly these four keys; the future key and the
    // concurrent race subfields must survive.
    expect(workerBlock.memoryAdmissionEnabled).toBeUndefined();
    expect(workerBlock.minAvailableMemoryBytes).toBeUndefined();
    expect(workerBlock.maxMemoryFullAvg10).toBeUndefined();
    expect(workerBlock.sessionMemoryMaxBytes).toBeUndefined();
    expect(workerBlock.futureWorkerKey).toEqual({ keep: true });
    expectNoTmpLeftovers();
  }, 180_000);

  it('writeCodexNotifierConfig: 8 processes own 8 notifier subfields', async () => {
    const config = await runStorm(
      `mod.writeCodexNotifierConfig({ ['raceSubfield' + worker]: { worker, iter, pad } });`,
    );
    const block = config.codexNotifier as Record<string, { worker: number; iter: number }>;
    for (let worker = 0; worker < WORKERS; worker += 1) {
      const value = block[`raceSubfield${worker}`];
      expect(value, `missing codexNotifier.raceSubfield${worker}`).toBeTruthy();
      expect(value.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('mergeMaintenanceConfig: 8 processes own 8 maintenance subfields', async () => {
    const config = await runStorm(
      `mod.mergeMaintenanceConfig({ ['raceSubfield' + worker]: { worker, iter, pad } });`,
    );
    const block = config.maintenance as Record<string, { worker: number; iter: number }>;
    for (let worker = 0; worker < WORKERS; worker += 1) {
      const value = block[`raceSubfield${worker}`];
      expect(value, `missing maintenance.raceSubfield${worker}`).toBeTruthy();
      expect(value.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('writeBugfixBotConfig: full-config writes preserve concurrent sibling subfields', async () => {
    // writeBugfixBotConfig is a full-known-config writer (omitted diagnosis
    // fields are intentionally cleared), so the writer workers send all five
    // known fields like the CLI callers do. The #5997 race it must survive is
    // the stale out-of-lock read of the block's OTHER (future/unknown) keys:
    // four workers add distinct sibling keys through the locked helper while
    // four workers repeatedly rewrite the full known config.
    const config = await runStorm(`
      if (worker < 4) {
        mod.writeBugfixBotConfig({
          enabled: true,
          targetBotAppId: 'bot-' + worker,
          diagnosisBotAppId: 'diag-' + worker,
          diagnosisModel: 'model-' + worker,
          autoRemediation: { enabled: true, restartStalledDaemon: true },
        });
      } else {
        mod.updateGlobalConfigBlock('bugfixBot', (current) => {
          const block = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
          return { ...block, ['raceSibling' + worker]: { worker, iter, pad } };
        });
      }
    `, { seed: { _stormPad: 'z'.repeat(262_144) } });
    const block = config.bugfixBot as Record<string, unknown>;
    expect(block.enabled, 'bugfixBot.enabled lost').toBeDefined();
    expect(block.targetBotAppId, 'bugfixBot.targetBotAppId lost').toBeTruthy();
    expect(block.diagnosisBotAppId, 'bugfixBot.diagnosisBotAppId lost').toBeTruthy();
    expect(block.diagnosisModel, 'bugfixBot.diagnosisModel lost').toBeTruthy();
    expect(block.autoRemediation, 'bugfixBot.autoRemediation lost').toBeTruthy();
    for (let worker = 4; worker < WORKERS; worker += 1) {
      const sibling = block[`raceSibling${worker}`] as { iter?: number } | undefined;
      expect(sibling, `missing bugfixBot.raceSibling${worker}`).toBeTruthy();
      expect(sibling?.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('writeScheduleBotGrantConfig: boolean toggles and concurrent siblings survive', async () => {
    // Four workers toggle the three owned booleans; four add distinct sibling
    // subfields through the locked helper with a strict final iteration marker.
    const config = await runStorm(`
      if (worker < 4) {
        const key = ['createEnabled', 'selfManageEnabled', 'childOneShotEnabled'][worker % 3];
        const patch = {};
        patch[key] = true;
        mod.writeScheduleBotGrantConfig(patch);
      } else {
        mod.updateGlobalConfigBlock('scheduleDelegation', (current) => {
          const block = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
          return { ...block, ['raceSibling' + worker]: { worker, iter, pad } };
        });
      }
    `, {
      seed: { scheduleDelegation: { futureSibling: { keep: true } }, _stormPad: 'z'.repeat(262_144) },
    });
    const block = config.scheduleDelegation as Record<string, unknown>;
    expect(block.createEnabled, 'createEnabled lost').toBe(true);
    expect(block.selfManageEnabled, 'selfManageEnabled lost').toBe(true);
    expect(block.childOneShotEnabled, 'childOneShotEnabled lost').toBe(true);
    expect(block.futureSibling).toEqual({ keep: true });
    for (let worker = 4; worker < WORKERS; worker += 1) {
      const sibling = block[`raceSibling${worker}`] as { iter?: number } | undefined;
      expect(sibling, `missing scheduleDelegation.raceSibling${worker}`).toBeTruthy();
      expect(sibling?.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('skills block (Dashboard /api/skills/global path): 8 processes own 8 subfields', async () => {
    // Dashboard's inline write now calls the same locked helper.
    const config = await runStorm(`
      mod.updateGlobalConfigBlock('skills', (current) => {
        const block = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
        return { ...block, ['raceSubfield' + worker]: { worker, iter, pad } };
      });
    `);
    const block = config.skills as Record<string, { worker: number; iter: number }>;
    for (let worker = 0; worker < WORKERS; worker += 1) {
      const value = block[`raceSubfield${worker}`];
      expect(value, `missing skills.raceSubfield${worker}`).toBeTruthy();
      expect(value.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('plugins block (Dashboard/CLI binding path): every concurrent id write survives', async () => {
    // Each (worker, iteration) adds a unique id that is never removed, so the
    // exact final count is a strict lost-update detector.
    const iterations = 20;
    const config = await runStorm(`
      mod.updateGlobalConfigBlock('plugins', (current) => {
        const list = Array.isArray(current) ? current : [];
        const id = 'p' + worker + '-i' + iter;
        return list.includes(id) ? list : [...list, id];
      });
    `, { iterations, seed: { _stormPad: 'z'.repeat(131_072) } });
    const plugins = Array.isArray(config.plugins) ? config.plugins as string[] : [];
    expect(plugins).toHaveLength(WORKERS * iterations);
    for (let worker = 0; worker < WORKERS; worker += 1) {
      expect(plugins, `missing final plugin id p${worker}-i${iterations - 1}`).toContain(`p${worker}-i${iterations - 1}`);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('vcMeetingAgent: catalog writes do not clobber concurrent sibling subfields', async () => {
    // Half the workers replace consumerCatalog (the named writer); the other
    // half own distinct sibling keys of the same vcMeetingAgent block.
    const config = await runStorm(`
      if (worker < 4) {
        mod.writeGlobalVcMeetingSharedConsumerCatalog({
          profiles: [],
          defaultMode: 'listenOnly',
          defaultConsumerIds: ['catalog-worker-' + worker + '-iter-' + iter],
        });
      } else {
        mod.updateGlobalConfigBlock('vcMeetingAgent', (current) => {
          const block = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
          return { ...block, ['raceSibling' + worker]: { worker, iter, pad } };
        });
      }
    `);
    const block = config.vcMeetingAgent as Record<string, unknown>;
    expect(block.consumerCatalog, 'consumerCatalog lost').toBeTruthy();
    for (let worker = 4; worker < WORKERS; worker += 1) {
      const sibling = block[`raceSibling${worker}`] as { iter?: number } | undefined;
      expect(sibling, `missing vcMeetingAgent.raceSibling${worker}`).toBeTruthy();
      expect(sibling?.iter).toBe(ITERATIONS - 1);
    }
    expectNoTmpLeftovers();
  }, 180_000);

  it('readNormalized falls back to the raw block when an unrelated field fails normalization', () => {
    // An invalid, hand-edited bytedcliBroker makes the WHOLE-document
    // normalizeGlobalConfig throw (its validator has no try/catch). The settings
    // applier must still be able to write an unrelated block instead of
    // surfacing an uncaught exception and blocking every settings save.
    const probeRoot = mkdtempSync(join(tmpdir(), 'botmux-normalize-fallback-'));
    const probeConfig = join(probeRoot, 'config.json');
    const previous = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = probeConfig;
    try {
      writeFileSync(probeConfig, JSON.stringify({
        bytedcliBroker: { unexpectedKey: true },
        workflow: { enabled: false },
      }) + '\n');
      let threw: unknown;
      let result: unknown;
      try {
        result = updateGlobalConfigBlock('workflow', (current) => ({
          ...(current && typeof current === 'object' ? current as Record<string, unknown> : {}),
          enabled: true,
        }), { readNormalized: true });
      } catch (error) { threw = error; }
      expect(threw, `helper should fall back instead of throwing: ${String(threw)}`).toBeUndefined();
      expect((result as { enabled?: boolean } | undefined)?.enabled).toBe(true);
      const onDisk = JSON.parse(readFileSync(probeConfig, 'utf8')) as Record<string, unknown>;
      expect((onDisk.workflow as { enabled?: boolean }).enabled).toBe(true);
      // The unrelated invalid block is left byte-for-byte owned by the user.
      expect(onDisk.bytedcliBroker).toEqual({ unexpectedKey: true });
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previous;
      rmSync(probeRoot, { recursive: true, force: true });
    }
  });
});
