import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createV3ActiveWorkerPermits } from '../src/workflows/v3/active-worker-permits.js';
import type { RunNodeRequest } from '../src/workflows/v3/contract.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readJournal } from '../src/workflows/v3/journal.js';
import { runWorkflow, type V3RuntimeDeps } from '../src/workflows/v3/runtime.js';
import { activateV3AttemptWorkerFence, closeV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';

const failedJournal = { path: '', failures: 0, descriptors: new Set<number>() };

vi.mock('node:fs', () => {
  // Resolve the real module inside the factory for both Vitest and Bun.
  const fs = require('node:fs') as typeof import('node:fs');
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      if (args[0] === failedJournal.path) failedJournal.descriptors.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      failedJournal.descriptors.delete(fd);
      fs.closeSync(fd);
    },
    fsyncSync: (fd: number) => {
      if (failedJournal.descriptors.has(fd) &&
          fs.readFileSync(failedJournal.path, 'utf8').includes('"type":"nodeSucceeded"')) {
        failedJournal.failures++;
        throw Object.assign(new Error('injected journal fsync failure'), { code: 'EIO' });
      }
      fs.fsyncSync(fd);
    },
  };
});

it('admits an unrelated run after Worker close while the first run journal fsync keeps failing', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'v3-worker-cap-'));
  const releaseFirstWorker = Promise.withResolvers<void>();
  const cancel = new AbortController();
  const requests: RunNodeRequest[] = [];
  const original = validateDag({ runId: 'first-run', nodes: [{ id: 'node', type: 'goal', goal: 'first' }] });
  const peer = validateDag({ runId: 'peer-run', nodes: [{ id: 'node', type: 'goal', goal: 'second' }] });
  failedJournal.path = join(baseDir, original.runId, 'journal.ndjson');
  failedJournal.failures = 0;
  const deps: V3RuntimeDeps = {
    activeWorkerPermits: createV3ActiveWorkerPermits(1),
    resolveBotSnapshot: () => ({ larkAppId: 'cli_test', cliId: 'claude-code', workingDir: baseDir }),
    validateManifest: async () => ({ ok: true, manifest: { schemaVersion: 1, status: 'ok', summary: '', files: [] } }),
    runNode: async req => {
      requests.push(req);
      const fence = activateV3AttemptWorkerFence({ attemptDir: req.attemptDir, armed: req.workerFence!, workerPid: process.pid });
      if (req.runId === original.runId) await releaseFirstWorker.promise;
      closeV3AttemptWorkerFence(req.attemptDir, fence);
      req.onWorkerProcessClosed?.();
      return { status: 'ok', manifestPath: req.env.BOTMUX_GOAL_MANIFEST_PATH! };
    },
  };
  const start = (dag: typeof original) => runWorkflow(dag, deps, { baseDir, cancelSignal: cancel.signal });
  const firstDrive = start(original);
  void firstDrive.catch(() => {});
  let peerDrive: typeof firstDrive | undefined;
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    peerDrive = start(peer);
    await vi.waitFor(() => {
      expect(readJournal(join(baseDir, peer.runId, 'journal.ndjson')).map(event => event.type)).toEqual(['runStarted']);
    });
    expect(requests).toHaveLength(1);
    releaseFirstWorker.resolve();
    await expect(firstDrive).rejects.toThrow('injected journal fsync failure');
    expect(failedJournal.failures).toBeGreaterThanOrEqual(2);
    expect(readJournal(failedJournal.path).map(event => event.type)).not.toContain('nodeAttemptDrained');
    await vi.waitFor(() => expect(requests.map(req => req.runId)).toEqual([original.runId, peer.runId]));
    await expect(peerDrive).resolves.toMatchObject({ runStatus: 'succeeded' });
  } finally {
    cancel.abort('fixture cleanup');
    releaseFirstWorker.resolve();
    await Promise.allSettled([firstDrive, peerDrive]);
    failedJournal.path = '';
    rmSync(baseDir, { recursive: true, force: true });
  }
});
