import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { observedCleanupOk, type ObservedCleanupState } from './helpers/busy-input-cleanup.js';

const { readControl, writeControl } = createRequire(import.meta.url)('./helpers/busy-input-control.cjs');

describe('isolated CLI control envelopes', () => {
  it('ignores incomplete and stale records, then accepts an atomically replaced update', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-busy-control-'));
    const file = join(root, 'control.json');
    try {
      writeFileSync(file, '{"sequence":');
      expect(readControl(file, 0)).toBeUndefined();
      writeControl(file, { sequence: 2, type: 'hold', policy: 'fifo' });
      expect(readControl(file, 0)).toEqual({ sequence: 2, type: 'hold', policy: 'fifo' });
      expect(readControl(file, 2)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('observed fixture cleanup verdict', () => {
  const clean: ObservedCleanupState = {
    serverStopped: true, socketAbsent: true,
    serverState: 'absent', paneState: 'absent', cliState: 'absent',
  };
  it('accepts a stopped server, reaped zombies, or a server that never started', () => {
    expect(observedCleanupOk(clean)).toBe(true);
    expect(observedCleanupOk({ ...clean, serverState: 'Z', paneState: 'Z', cliState: 'Z' })).toBe(true);
    expect(observedCleanupOk({
      serverStopped: false, socketAbsent: true,
      serverState: 'not_started', paneState: 'not_started',
    })).toBe(true);
  });
  it.each([
    ['server stop failure', { serverStopped: false, serverPid: '123' }],
    ['remaining socket', { socketAbsent: false }],
    ['live server', { serverState: 'S' }],
    ['live pane', { paneState: 'S' }],
    ['live CLI', { cliState: 'S' }],
  ])('rejects %s', (_name, patch) => {
    expect(observedCleanupOk({ ...clean, ...patch })).toBe(false);
  });
});
