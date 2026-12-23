import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readCliPidMarkers, readCliPidMarkersAsync } from '../src/core/resource-monitor/cli-markers.js';

it('collects marker batches with the same order and contents as the synchronous reader', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-cli-markers-'));
  try {
    expect(await readCliPidMarkersAsync(dataDir)).toEqual(new Map());
    const markerDir = join(dataDir, '.botmux-cli-pids');
    mkdirSync(markerDir);
    for (let pid = 10; pid < 30; pid++) {
      writeFileSync(join(markerDir, String(pid)), JSON.stringify({ sessionId: `session-${pid}`, procStart: `${pid * 2}` }));
    }
    writeFileSync(join(markerDir, '00017'), 'legacy-alias');
    writeFileSync(join(markerDir, '30'), 'legacy-session');
    writeFileSync(join(markerDir, '31'), '');
    writeFileSync(join(markerDir, '32'), '{"procStart":"123"}');
    writeFileSync(join(markerDir, 'notes'), 'ignore');
    mkdirSync(join(markerDir, '33'));
    const actual = await readCliPidMarkersAsync(dataDir);
    expect([...actual]).toEqual([...readCliPidMarkers(dataDir)]);
    expect(actual.size).toBe(21);
    expect(actual.get(30)).toEqual({ sessionId: 'legacy-session' });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
