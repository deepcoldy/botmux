import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createV3GateRunner,
  requestV3RunCancel,
  resolveV3GateClick,
} from '../src/workflows/v3/daemon-run.js';
import type { RunChatBinding } from '../src/workflows/v3/grill-state.js';
import { birthRun, readGrillState, writeGrillState } from '../src/workflows/v3/grill-state.js';
import { readJournal } from '../src/workflows/v3/journal.js';

it.each(['gate decision', 'slow delivery'] as const)(
  'keeps independent gates and Worker admission moving while another run holds all permits (%s)', async scenario => {
    vi.stubEnv('BOTMUX_EXPERIMENT_V3_ACTIVE_WORKERS', '1');
    const baseDir = mkdtempSync(join(tmpdir(), 'v3-worker-cap-gates-'));
    const binding: RunChatBinding = { larkAppId: 'cli_test', chatId: 'oc_chat', rootMessageId: 'om_root' };
    function seed(runId: string, nodes: object[]): string {
      const { runDir } = birthRun({ goal: 'test', baseDir, runId, chatBinding: binding });
      const dagPath = join(runDir, 'dag.json');
      writeFileSync(dagPath, JSON.stringify({ runId, nodes }));
      writeGrillState(runDir, { ...readGrillState(runDir)!, status: 'dag_approved', dagPath });
      return join(runDir, 'journal.ndjson');
    }
    seed('permit-owner', [{ id: 'work', type: 'goal', goal: 'hold the permit' }]);
    const peerJournal = seed('queued-run', [
      { id: 'work', type: 'goal', goal: 'run after a permit becomes available' },
      { id: 'confirm', type: 'goal', goal: 'require approval', humanGate: { prompt: 'Approve?' } },
    ]);
    const closeOwner = Promise.withResolvers<void>();
    const finishDelivery = Promise.withResolvers<void>();
    const workers: string[] = [];
    const errors: unknown[] = [];
    const postCard = vi.fn(() => finishDelivery.promise);
    postCard.mockRejectedValueOnce(new Error('transient card delivery failure'));
    const runner = createV3GateRunner({
      baseDir,
      loadBots: () => [{ larkAppId: 'cli_test', larkAppSecret: 'test-only', cliId: 'claude-code' }],
      makeRunNode: () => async req => {
        workers.push(req.runId);
        if (req.runId === 'permit-owner') await closeOwner.promise;
        req.onWorkerProcessClosed?.();
        return { status: 'ok', manifestPath: join(req.runDir, 'manifest.json') };
      },
      validateManifest: async () => ({ ok: true, manifest: { schemaVersion: 1, status: 'ok', summary: '', files: [] } }),
      postCard,
      onError: (_runId, error) => errors.push(error),
    });
    const drives = [runner.drive('permit-owner')];
    try {
      await vi.waitFor(() => expect(workers).toEqual(['permit-owner']));
      drives.push(runner.drive('queued-run'));
      await vi.waitFor(() => expect(readJournal(peerJournal)).toContainEqual(
        expect.objectContaining({ type: 'gateDispatched', waitId: 'confirm#001-gate' }),
      ));
      await vi.waitFor(() => expect(postCard).toHaveBeenCalledTimes(2), { timeout: 2_500 });
      expect(workers).toEqual(['permit-owner']);
      expect(readJournal(peerJournal).some(event => event.type === 'nodeDispatched')).toBe(false);
      if (scenario === 'gate decision') {
        expect(resolveV3GateClick(baseDir, 'queued-run', {
          waitId: 'confirm#001-gate', selected: 'reject', by: 'ou_user',
        })).toMatchObject({ kind: 'resolved' });
        await vi.waitFor(() => expect(readJournal(peerJournal)).toContainEqual(
          expect.objectContaining({ type: 'runFailed', failedNodeId: 'confirm' }),
        ));
        expect(workers).toEqual(['permit-owner']);
      }
      closeOwner.resolve();
      if (scenario === 'slow delivery') {
        await vi.waitFor(() => expect(workers).toEqual(['permit-owner', 'queued-run']));
        finishDelivery.resolve();
      }
      await Promise.all(drives);
      expect(postCard).toHaveBeenCalledTimes(2);
      expect(errors).toEqual([]);
    } finally {
      closeOwner.resolve();
      finishDelivery.resolve();
      requestV3RunCancel(baseDir, 'queued-run', { by: 'fixture' });
      await Promise.allSettled(drives);
      vi.unstubAllEnvs();
      rmSync(baseDir, { recursive: true, force: true });
    }
  },
);
