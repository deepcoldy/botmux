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

/**
 * Regression for #5991: `mergeGlobalConfig()` was a lock-free
 * read-modify-write, so two processes (e.g. `botmux bind` and a Dashboard
 * settings save) could overwrite each other's disjoint top-level keys.
 *
 * The assertion is behavioral: N real OS processes merge distinct keys
 * concurrently into one temp config.json; every key must survive and the
 * document must remain a complete, parseable JSON object. The shared
 * `config.json.lock` serializes the RMW sections.
 */
describe('mergeGlobalConfig cross-process RMW lock (#5991)', () => {
  let root: string;
  let configPath: string;
  let gatePath: string;
  let children: ChildProcess[];

  const WORKERS = 12;
  const ITERATIONS = 40;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-merge-lock-'));
    configPath = join(root, 'config.json');
    gatePath = join(root, 'start.gate');
    children = [];
    writeFileSync(
      configPath,
      JSON.stringify({ preexisting: { kept: true }, unrelated: 42 }) + '\n',
    );
  });

  afterEach(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps every disjoint key when many processes merge concurrently', async () => {
    const moduleUrl = new URL('../src/global-config.ts', import.meta.url).href;
    const settled = Array.from({ length: WORKERS }, (_unused, index) => {
      const child = spawnTsEvalWithRepoImports(`
        import { existsSync } from 'node:fs';
        const { mergeGlobalConfig } = await import(${JSON.stringify(moduleUrl)});
        const worker = Number(process.env.WORKER_INDEX);
        const iterations = Number(process.env.ITERATIONS);
        const gate = process.env.START_GATE;
        const deadline = Date.now() + 20_000;
        while (!existsSync(gate)) {
          if (Date.now() > deadline) {
            console.error('start gate timeout for worker ' + worker);
            process.exit(4);
          }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        // A large payload widens the read→write window so the storm actually
        // overlaps on a fast multi-core host; each worker overwrites only its
        // own key, so the document stays bounded to WORKERS × this size.
        const pad = 'x'.repeat(65_536);
        for (let i = 0; i < iterations; i += 1) {
          const patch = { ['raceKey' + worker]: { worker, iteration: i, pad } };
          let lastError;
          for (let attempt = 0; attempt < 10; attempt += 1) {
            try {
              mergeGlobalConfig(patch);
              lastError = undefined;
              break;
            } catch (error) {
              lastError = error;
              // The global lock waits up to 5s; under a loaded CI host a
              // waiter can occasionally time out. Retry the same RMW.
              if (!error || error.code !== 'FILE_LOCK_TIMEOUT') throw error;
              await new Promise(resolve => setTimeout(resolve, 25 + Math.random() * 50));
            }
          }
          if (lastError !== undefined) throw lastError;
        }
      `, {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          BOTMUX_GLOBAL_CONFIG_FILE: configPath,
          // Explicitly leave primary-coordination mode: this fixture tests
          // the file lock, not the coordinator ALS gate.
          BOTMUX_COORDINATION_MODE: '',
          WORKER_INDEX: String(index),
          ITERATIONS: String(ITERATIONS),
          START_GATE: gatePath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      const exit = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        child.on('exit', code => resolve({ code, stderr }));
        child.on('error', reject);
      });
      return exit;
    });

    // Release all workers once they are spawned; each polls the gate itself.
    writeFileSync(gatePath, 'go\n');

    const results = await Promise.all(settled);
    for (const result of results) {
      expect(result.code, `worker failed: ${result.stderr}`).toBe(0);
    }

    // The document must be complete and parseable after the rename storm.
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(config.preexisting).toEqual({ kept: true });
    expect(config.unrelated).toBe(42);

    for (let worker = 0; worker < WORKERS; worker += 1) {
      const key = `raceKey${worker}`;
      expect(config, `missing disjoint key ${key}`).toHaveProperty(key);
      const value = config[key] as { worker?: number; iteration?: number };
      expect(value.worker).toBe(worker);
      // The last write this worker issued must be the surviving one for its
      // own key (a stale earlier write must not clobber it after the lock).
      expect(value.iteration).toBe(ITERATIONS - 1);
    }

    // Every write used pid-suffixed temp files that were renamed into place.
    const leftovers = readdirSync(root).filter(name => name.includes('.tmp'));
    expect(leftovers).toEqual([]);
  }, 180_000);
});
