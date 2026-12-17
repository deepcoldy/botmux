import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';

describe.sequential('unit-test session persistence', () => {
  const fenceRoot = process.env.__TEST_DATA_DIR_FENCE;
  if (!fenceRoot) throw new Error('unit-data-dir-isolation requires the session data dir fence');
  // The fence binds SESSION_DATA_DIR to <fenceRoot>/data and publishes
  // __TEST_DATA_DIR_FENCE=fenceRoot. Anchor the boundary at fenceRoot itself:
  // under bare `bun test` the fence is a mkdtemp directly under the system
  // tmpdir, so dirname(fenceRoot) is the shared /tmp and would accept another
  // process's sibling directory. Override paths also stay under this unique root
  // instead of a fixed /tmp/<name> that unrelated processes could collide on.
  const managedDataDir = join(fenceRoot, 'data');
  let isolatedDataDir: string;

  it('isolates both DATA_DIR and BOTMUX_HOME from the invoking environment', () => {
    isolatedDataDir = config.session.dataDir;
    expect(isolatedDataDir).toBe(managedDataDir);
    expect(process.env.SESSION_DATA_DIR).toBe(managedDataDir);

    sessionStore.init('unit_isolation_probe');
    sessionStore.createSession('oc_probe', 'om_probe', 'unit isolation probe');

    expect(existsSync(join(isolatedDataDir, 'session-stores', 'unit_isolation_probe', 'sessions.db'))).toBe(true);

    process.env.SESSION_DATA_DIR = join(fenceRoot, 'leaked-test-override');
  });

  it('repairs a SESSION_DATA_DIR override leaked by the previous test', () => {
    expect(process.env.SESSION_DATA_DIR).toBe(isolatedDataDir);
  });

  describe('with an explicit test override', () => {
    const explicitDataDir = join(fenceRoot, 'explicit-test-override');

    beforeEach(() => {
      process.env.SESSION_DATA_DIR = explicitDataDir;
    });

    it('preserves the override selected by the test hook', () => {
      expect(config.session.dataDir).toBe(explicitDataDir);
    });
  });

  it('returns to the managed data directory after an explicit override', () => {
    expect(process.env.SESSION_DATA_DIR).toBe(isolatedDataDir);
  });
});
