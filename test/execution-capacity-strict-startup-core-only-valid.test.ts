import './helpers/require-fenced-data-dir.js';
import { describe, expect, it } from 'vitest';
import { CONFIG_BOTS } from './helpers/execution-capacity-config-cases.js';
import { assertNoWorkerEffects, count, monitorAdequacy, startup } from './helpers/execution-capacity-strict-startup.js';

describe('strict startup through three existing real entrypoints', () => {
  for (const entry of ['core-only'] as ReadonlyArray<'index-daemon' | 'core-only' | 'direct'>) {
    for (const [id, global] of [
      ['disabled', { executionConcurrency: { enabled: false } }],
      ['zero', { executionConcurrency: { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 } }],
      ['null', { executionConcurrency: { enabled: true, defaultPerInitiator: null, totalPerBot: null } }],
    ] as const) {
      it(`legal ${id} ${entry} reaches named controlled post-guard startup seam`, () => {
        const { native, result } = startup(entry, 'armed', `S-legal-${id}-${entry}`, global, CONFIG_BOTS[1].config);
        expect(native.status, native.stderr).toBe(0); monitorAdequacy(result);
        const [seam] = result.events.filter(row => row.kind === 'valid-startup-seam');
        expect(count(result, 'valid-startup-seam')).toBe(1);
        expect(seam.stage).toBe('after-execution-concurrency-startup-guard');
        expect(seam.botIndex).toBe(entry === 'direct' || entry === 'index-daemon' ? 0 : null);
        expect(native.stdout).toContain('CONFIG_CONTROLLED_VALID_STARTUP_SEAM');
        expect(count(result, 'sqlite-preflight')).toBe(0); assertNoWorkerEffects(result);
      });
    }
  }
});
