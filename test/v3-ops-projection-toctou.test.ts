import { describe, expect, it } from 'vitest';
import fs, {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('v3 ops-projection fd-pinned reads', () => {
  it('does not read a journal substituted between realpath validation and open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'v3-ops-toctou-'));
    const runId = 'race-261228-0001';
    const runDir = join(root, runId);
    mkdirSync(runDir, { recursive: true });
    const journal = join(runDir, 'journal.ndjson');
    const outside = join(root, 'outside-journal.ndjson');
    writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [] }));
    writeFileSync(journal, `${JSON.stringify({ ts: 1, type: 'runStarted', runId })}\n`);
    writeFileSync(outside, [
      { ts: 1, type: 'runStarted', runId },
      { ts: 2, type: 'runFailed', failedNodeId: 'OUTSIDE_JOURNAL_WAS_READ' },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n');

    const originalOpenSync = fs.openSync;
    let swapped = false;
    const patchedOpenSync = (...args: Parameters<typeof originalOpenSync>): number => {
      const [path] = args;
      if (path === journal && !swapped) {
        unlinkSync(journal);
        symlinkSync(outside, journal);
        swapped = true;
      }
      return originalOpenSync(...args);
    };
    fs.openSync = patchedOpenSync;
    syncBuiltinESMExports();
    try {
      // Load after the builtin sync so the module's named openSync binding sees
      // the same deterministic check/open interposition as a filesystem race.
      const { projectRun } = await import('../src/workflows/v3/ops-projection.js');
      const view = projectRun(runId, runDir);
      expect(swapped).toBe(true);
      expect(view.runStatus).toBe('running');
      expect(view.failedNodeId).toBeUndefined();
      expect(JSON.stringify(view)).not.toContain('OUTSIDE_JOURNAL_WAS_READ');
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
