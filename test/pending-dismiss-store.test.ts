import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearPendingDismiss,
  getPendingDismiss,
  mergePendingDismiss,
  PENDING_DISMISS_TTL_MS,
} from '../src/services/pending-dismiss-store.js';

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'botmux-pending-dismiss-')); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

describe('pending dismiss store', () => {
  it('persists and accumulates directories and newly closed counts across attempts', () => {
    expect(mergePendingDismiss(dataDir, 'oc_retry', ['/wt/a', '/wt/b'], 2, 1000)).toMatchObject({
      workingDirs: ['/wt/a', '/wt/b'], closedSessionCount: 2, createdAt: 1000,
    });
    expect(mergePendingDismiss(dataDir, 'oc_retry', ['/wt/b', '/wt/c'], 0, 2000)).toMatchObject({
      workingDirs: ['/wt/a', '/wt/b', '/wt/c'], closedSessionCount: 2, createdAt: 1000, updatedAt: 2000,
    });
    expect(getPendingDismiss(dataDir, 'oc_retry', 2000)).toMatchObject({
      workingDirs: ['/wt/a', '/wt/b', '/wt/c'], closedSessionCount: 2,
    });
  });

  it('expires abandoned records using their last completed attempt', () => {
    mergePendingDismiss(dataDir, 'oc_old', ['/wt/old'], 1, 1000);
    expect(getPendingDismiss(dataDir, 'oc_old', 1000 + PENDING_DISMISS_TTL_MS)).toBeDefined();
    expect(getPendingDismiss(dataDir, 'oc_old', 1001 + PENDING_DISMISS_TTL_MS)).toBeUndefined();
  });

  it('clears only the chat whose group is gone', () => {
    mergePendingDismiss(dataDir, 'oc_gone', ['/wt/a'], 1);
    mergePendingDismiss(dataDir, 'oc_kept', ['/wt/b'], 1);
    expect(clearPendingDismiss(dataDir, 'oc_gone')).toBe(true);
    expect(getPendingDismiss(dataDir, 'oc_gone')).toBeUndefined();
    expect(getPendingDismiss(dataDir, 'oc_kept')).toBeDefined();
    expect(clearPendingDismiss(dataDir, 'oc_gone')).toBe(false);
  });

  it('fails closed instead of overwriting an unreadable retry journal', () => {
    const path = join(dataDir, 'pending-dismiss.json');
    writeFileSync(path, '{broken');
    expect(() => mergePendingDismiss(dataDir, 'oc_retry', ['/wt/a'], 1)).toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{broken');
  });
});
