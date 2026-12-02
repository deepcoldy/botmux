/**
 * config.session.dataDir must be a LAZY getter, not a value frozen at import.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('config.session.dataDir laziness', () => {
  it('reflects SESSION_DATA_DIR set AFTER the module was imported', () => {
    vi.stubEnv('SESSION_DATA_DIR', undefined);
    const before = config.session.dataDir; // packaged default
    vi.stubEnv('SESSION_DATA_DIR', '/tmp/botmux-late-dir');
    const after = config.session.dataDir; // must pick up the value set just now

    expect(after).toBe('/tmp/botmux-late-dir');
    expect(after).not.toBe(before);
  });

  it('falls back to the packaged default when SESSION_DATA_DIR is unset', () => {
    vi.stubEnv('SESSION_DATA_DIR', undefined);
    expect(config.session.dataDir).toContain('/data');
  });
});
