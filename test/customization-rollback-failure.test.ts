import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Forward to the real filesystem first so renameSync stays spyable. Without a
// vi.mock boundary the ESM namespace is non-configurable and vi.spyOn throws.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
}));
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  rollbackToSnapshot,
  setPromptOverride,
  setSkillOverrideBody,
  listSnapshots,
  readSnapshotState,
  readSnapshotSkillBody,
  readSkillOverrideBody,
  invalidateCustomizationCache,
  customizationsRoot,
} from '../src/services/customization-store.js';
import { BUILTIN_SKILLS } from '../src/skills/definitions.js';

let tmp: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'botmux-custom-rollback-fail-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = tmp;
  invalidateCustomizationCache();
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  invalidateCustomizationCache();
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** Full 50-entry history whose oldest target holds A1/A2 while live is B1/B2. */
function seedOldestTarget(): { targetId: string; name1: string; name2: string; root: string } {
  const name1 = BUILTIN_SKILLS[0].name;
  const name2 = BUILTIN_SKILLS[1].name;
  setSkillOverrideBody(name1, 'A1');
  setSkillOverrideBody(name2, 'A2');
  setPromptOverride('zh', 'ai.routing.intro', 'target-prompt');
  setPromptOverride('zh', 'ai.routing.intro', 'after-target-prompt');
  const targetId = listSnapshots()[0].id;
  setSkillOverrideBody(name1, 'B1');
  setSkillOverrideBody(name2, 'B2');
  for (let i = 0; i < 150; i++) {
    const snaps = listSnapshots();
    if (snaps.length === 50 && snaps.at(-1)?.id === targetId) break;
    setPromptOverride('zh', 'ai.routing.intro', `fill-${i}`);
  }
  expect(listSnapshots().length).toBe(50);
  expect(listSnapshots().at(-1)?.id).toBe(targetId);
  return { targetId, name1, name2, root: customizationsRoot() };
}

/** One-shot EIO on the staging -> live rename (the activation rename). */
function injectActivationRenameFailure(): { injected: () => boolean; restore: () => void } {
  const realRename = fs.renameSync;
  let fired = false;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
    if (!fired && String(from).endsWith('skills.rollback')) {
      fired = true;
      throw Object.assign(new Error('injected_rename_failure'), { code: 'EIO' });
    }
    return realRename(from as string, to as string);
  }) as typeof fs.renameSync);
  return { injected: () => fired, restore: () => spy.mockRestore() };
}

describe('rollbackToSnapshot failure atomicity (full history, oldest target)', () => {
  it('keeps the target retryable and restores live bodies when activation rename fails', () => {
    const { targetId, name1, name2, root } = seedOldestTarget();
    const stateBefore = readFileSync(join(root, 'state.json'), 'utf8');
    const fault = injectActivationRenameFailure();

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_rename_failure/);
    fault.restore();
    expect(fault.injected()).toBe(true);
    invalidateCustomizationCache();

    // Live state and bodies are restored to the pre-rollback B values.
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe(stateBefore);
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');
    // The target survived the failed attempt and keeps both bodies.
    expect(readSnapshotState(targetId)).toBeDefined();
    expect(readSnapshotSkillBody(targetId, name1)).toBe('A1');
    expect(readSnapshotSkillBody(targetId, name2)).toBe('A2');
    // No staging/backup leftovers and no cap debt from the compensated undo.
    expect(existsSync(join(root, 'skills.rollback'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(listSnapshots().length).toBe(50);

    // Retry now succeeds and applies the target bodies.
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('A1');
    expect(readSkillOverrideBody(name2)).toBe('A2');
  });

  it('the follow-up undo rollback restores B and the failed target stays readable first', () => {
    const { targetId, name1, name2 } = seedOldestTarget();
    const fault = injectActivationRenameFailure();
    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_rename_failure/);
    fault.restore();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');

    // The failed target is still recoverable before any further operation.
    expect(readSnapshotState(targetId)).toBeDefined();
    expect(readSnapshotSkillBody(targetId, name1)).toBe('A1');

    // The newest remaining snapshot holds the live B bodies; the UI undo path
    // rolls back to it and must succeed without touching the lost-copy bug.
    const undo = listSnapshots()[0];
    expect(readSnapshotSkillBody(undo.id, name1)).toBe('B1');
    rollbackToSnapshot(undo.id);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');
    expect(existsSync(join(customizationsRoot(), 'skills.rollback'))).toBe(false);
  });
});
