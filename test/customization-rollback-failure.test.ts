import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Forward to the real filesystem first so renameSync stays spyable. Without a
// vi.mock boundary the ESM namespace is non-configurable and vi.spyOn throws.
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
}));
import * as fs from 'node:fs';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  rollbackToSnapshot,
  setPromptOverride,
  setSkillOverrideBody,
  listSnapshots,
  readCustomizationState,
  readSnapshotState,
  readSnapshotSkillBody,
  readSkillOverrideBody,
  invalidateCustomizationCache,
  customizationsRoot,
  MAX_SNAPSHOTS,
} from '../src/services/customization-store.js';
import { BUILTIN_SKILLS } from '../src/skills/definitions.js';
import { effectiveBuiltinSkillContent } from '../src/skills/effective-builtins.js';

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

const [name1, name2] = BUILTIN_SKILLS.map((skill) => skill.name);

/** Fill history to the cap with `targetId` as the oldest entry. The cap is read
 *  from the implementation so a future limit change does not silently weaken
 *  the fixture. */
function seedFullHistoryWithOldestTarget(): { targetId: string; root: string } {
  setSkillOverrideBody(name1, 'A1');
  setSkillOverrideBody(name2, 'A2');
  setPromptOverride('zh', 'ai.routing.intro', 'target-prompt');
  setPromptOverride('zh', 'ai.routing.intro', 'after-target-prompt');
  const targetId = listSnapshots()[0].id;
  setSkillOverrideBody(name1, 'B1');
  setSkillOverrideBody(name2, 'B2');
  for (let i = 0; i < MAX_SNAPSHOTS * 4; i++) {
    const snaps = listSnapshots();
    if (snaps.length === MAX_SNAPSHOTS && snaps.at(-1)?.id === targetId) break;
    setPromptOverride('zh', 'ai.routing.intro', `fill-${i}`);
  }
  expect(listSnapshots().length).toBe(MAX_SNAPSHOTS);
  expect(listSnapshots().at(-1)?.id).toBe(targetId);
  return { targetId, root: customizationsRoot() };
}

/** One-shot EIO on the staging -> live activation rename. */
function failActivationRename(): { restore: () => void; fired: () => boolean } {
  const realRename = fs.renameSync;
  let fired = false;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
    if (!fired && String(from).endsWith('skills.rollback')) {
      fired = true;
      throw Object.assign(new Error('injected_rename_failure'), { code: 'EIO' });
    }
    return realRename(from as string, to as string);
  }) as typeof fs.renameSync);
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

describe('rollbackToSnapshot failure atomicity (full history, oldest target)', () => {
  it('keeps the oldest target retryable when activation rename fails, then retry restores both bodies', () => {
    const { targetId, root } = seedFullHistoryWithOldestTarget();
    const stateBefore = readFileSync(join(root, 'state.json'), 'utf8');
    const fault = failActivationRename();

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_rename_failure/);
    fault.restore();
    expect(fault.fired()).toBe(true);
    invalidateCustomizationCache();

    // The failed attempt is atomic: live B bodies and state are restored...
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe(stateBefore);
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');
    // ...and the target snapshot was never pruned, so it stays retryable.
    expect(readSnapshotState(targetId)).toBeDefined();
    expect(readSnapshotSkillBody(targetId, name1)).toBe('A1');
    expect(readSnapshotSkillBody(targetId, name2)).toBe('A2');
    // The undo point was captured unindexed; no residue and no cap debt.
    expect(existsSync(join(root, 'skills.rollback'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(listSnapshots().length).toBe(MAX_SNAPSHOTS);

    // A retry after the fault is consumed succeeds and applies A1/A2.
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('A1');
    expect(readSkillOverrideBody(name2)).toBe('A2');
  });

  it('the follow-up undo rollback restores B after an activation failure', () => {
    const { targetId } = seedFullHistoryWithOldestTarget();
    const fault = failActivationRename();
    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_rename_failure/);
    fault.restore();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');

    // The newest remaining snapshot holds the live B bodies; the UI undo path
    // rolls back to it and must succeed.
    const undo = listSnapshots()[0];
    expect(readSnapshotSkillBody(undo.id, name1)).toBe('B1');
    rollbackToSnapshot(undo.id);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');
    expect(existsSync(join(customizationsRoot(), 'skills.rollback'))).toBe(false);
  });

  it('does not report failure or leave a dangling target when the post-commit index write fails', () => {
    const { targetId } = seedFullHistoryWithOldestTarget();
    const realRename = fs.renameSync;
    let indexWrites = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      // The rollback commits its undo+prune index in a single write; fail it.
      if (String(to).endsWith('history/index.json')) {
        indexWrites += 1;
        if (indexWrites === 1) throw Object.assign(new Error('injected_prune_failure'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);

    // State and bodies already committed; retention failure must not surface.
    expect(() => rollbackToSnapshot(targetId)).not.toThrow();
    spy.mockRestore();
    invalidateCustomizationCache();

    expect(readSkillOverrideBody(name1)).toBe('A1');
    expect(readSkillOverrideBody(name2)).toBe('A2');
    // Index write failed before any directory was removed: target is still
    // indexed and fully readable, and every indexed entry is intact.
    expect(listSnapshots().some((s) => s.id === targetId)).toBe(true);
    expect(readSnapshotState(targetId)).toBeDefined();
    for (const snap of listSnapshots()) expect(readSnapshotState(snap.id)).toBeDefined();
  });

  it('keeps every indexed snapshot readable after an activation failure and a later ordinary edit', () => {
    const { targetId } = seedFullHistoryWithOldestTarget();
    const fault = failActivationRename();
    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_rename_failure/);
    fault.restore();
    invalidateCustomizationCache();

    // A normal mutation adds + prunes history; it must never leave an indexed
    // entry whose directory was removed by failed compensation. The oldest
    // target may itself be aged out by the cap, which is normal retention.
    setPromptOverride('zh', 'ai.routing.intro', 'next-ordinary-edit');
    invalidateCustomizationCache();
    for (const snap of listSnapshots()) expect(readSnapshotState(snap.id)).toBeDefined();
  });

  it('recovers the newest live bodies when both activation and backup-restore renames fail', () => {
    // Short history so B2 exists only in the live directory (then the backup),
    // with no snapshot containing it.
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'target-prompt');
    setPromptOverride('zh', 'ai.routing.intro', 'after-target-prompt');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    for (const snap of listSnapshots()) {
      expect(readSnapshotSkillBody(snap.id, name2)).not.toBe('B2');
    }
    const root = customizationsRoot();

    const realRename = fs.renameSync;
    let activationFired = false;
    let restoreFired = false;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const f = String(from);
      if (!activationFired && f.endsWith('skills.rollback')) {
        activationFired = true;
        throw Object.assign(new Error('injected_activation_failure'), { code: 'EIO' });
      }
      if (!restoreFired && f.endsWith('skills.pre-rollback')) {
        restoreFired = true;
        throw Object.assign(new Error('injected_restore_failure'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_activation_failure/);
    spy.mockRestore();
    invalidateCustomizationCache();

    // The live dir is absent but the backup still holds the newest B2.
    expect(existsSync(join(root, 'skills'))).toBe(false);
    expect(readFileSync(join(root, 'skills.pre-rollback', `${name2}.md`), 'utf8')).toBe('B2');

    // The retry must recover the backup before swapping, so B2 stays reachable
    // from the new undo snapshot instead of being deleted with the backup.
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name2)).toBe('A2');
    const b2Locations = listSnapshots()
      .filter((s) => readSnapshotSkillBody(s.id, name2) === 'B2')
      .map((s) => s.id);
    expect(b2Locations.length).toBeGreaterThan(0);
  });

  it('restores the previous bodies when the state write fails, then a retry succeeds', () => {
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    // Prompt writes snapshot the current A1/A2 bodies so the target contains both.
    setPromptOverride('zh', 'ai.routing.intro', 'target-prompt');
    setPromptOverride('zh', 'ai.routing.intro', 'after-target-prompt');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');

    const realRename = fs.renameSync;
    let stateWriteFired = false;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const t = String(to);
      // The live state.json atomic rename (not a history/<id>/state.json).
      if (!stateWriteFired && t.endsWith('state.json') && !t.includes('history')) {
        stateWriteFired = true;
        throw Object.assign(new Error('injected_state_failure'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_state_failure/);
    spy.mockRestore();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');

    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('A1');
    expect(readSkillOverrideBody(name2)).toBe('A2');
  });

  it('removes activated target bodies when the state write fails with no pre-existing live skills dir', () => {
    // Target snapshot carries A1.
    setSkillOverrideBody(name1, 'A1');
    setPromptOverride('zh', 'ai.routing.intro', 'capture-a1');
    const targetId = listSnapshots()[0].id;

    // Move live to B1, then recreate the legacy corruption left by the old
    // bug: state.json keeps a body marker but the live skills/ directory is
    // missing, so effective content falls back to the shipped body.
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    const stateBefore = readFileSync(join(root, 'state.json'), 'utf8');
    rmSync(join(root, 'skills'), { recursive: true, force: true });
    expect(existsSync(join(root, 'skills'))).toBe(false);
    const shipped = BUILTIN_SKILLS.find((s) => s.name === name1)!.content;
    invalidateCustomizationCache();
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);

    const realRename = fs.renameSync;
    let stateWriteFired = false;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const t = String(to);
      if (!stateWriteFired && t.endsWith('state.json') && !t.includes('history')) {
        stateWriteFired = true;
        throw Object.assign(new Error('injected_state_failure'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_state_failure/);
    spy.mockRestore();
    invalidateCustomizationCache();

    // State is unchanged and the activated A1 directory must be undone so the
    // failed rollback does not change effective content.
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe(stateBefore);
    expect(existsSync(join(root, 'skills'))).toBe(false);
    expect(readSkillOverrideBody(name1)).toBeUndefined();
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);

    // The target stays retryable.
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('A1');
  });

  it('does not restore a committed rollback backup on the next edit when backup cleanup failed', () => {
    // A legacy target whose state has an A1 marker but whose snapshot skills
    // directory is missing (the corruption class this PR fixes).
    setSkillOverrideBody(name1, 'A1');
    setPromptOverride('zh', 'ai.routing.intro', 'capture-a1');
    const targetId = listSnapshots()[0].id;
    const root = customizationsRoot();
    rmSync(join(root, 'history', targetId, 'skills'), { recursive: true, force: true });

    // Current live bodies are B1/B2.
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const shipped = BUILTIN_SKILLS.find((s) => s.name === name1)!.content;
    invalidateCustomizationCache();

    // Fail only the POST-COMMIT backup removal (the 2nd rmSync on the backup
    // path): the swap-start rmSync is call #1.
    const realRm = fs.rmSync;
    let backupRmCalls = 0;
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (String(p).endsWith('skills.pre-rollback')) {
        backupRmCalls += 1;
        if (backupRmCalls === 2) throw Object.assign(new Error('injected_backup_cleanup_failure'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    // Rollback commits successfully; only the backup cleanup throws (swallowed).
    expect(() => rollbackToSnapshot(targetId)).not.toThrow();
    spy.mockRestore();
    invalidateCustomizationCache();
    // Target has no bodies dir, so live skills were moved aside and not replaced.
    expect(existsSync(join(root, 'skills'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(true);
    // Marker A1 without a body file falls back to shipped content.
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);

    // The next ordinary edit must treat the leftover backup as stale (the
    // rollback committed) and remove it, not restore old B1 over the target.
    setPromptOverride('zh', 'ai.routing.intro', 'next-edit');
    invalidateCustomizationCache();
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(readSkillOverrideBody(name1)).toBeUndefined();
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);
  });

  it('recovers the pre-rollback bodies when the state write and activated-dir cleanup both fail', () => {
    // Target carries A1/A2; the current live bodies are B1/B2.
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'capture-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();

    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    let stateWriteFired = false;
    let skillsRmFired = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const t = String(to);
      if (!stateWriteFired && t.endsWith('state.json') && !t.includes('history')) {
        stateWriteFired = true;
        throw Object.assign(new Error('injected_state_failure'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      // The state-failure catch removes the activated live dir (exact path).
      if (!skillsRmFired && String(p) === join(root, 'skills')) {
        skillsRmFired = true;
        throw Object.assign(new Error('injected_skills_rm_failure'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/injected_state_failure/);
    renameSpy.mockRestore();
    rmSpy.mockRestore();
    invalidateCustomizationCache();

    // Ambiguous现场: activated A still live AND old B2 in backup, marker pending.
    expect(existsSync(join(root, 'skills'))).toBe(true);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(true);

    // Retry with healthy filesystem: recovery must replace the activated dir
    // with the backup before the rollback proceeds, so B2 stays reachable.
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name2)).toBe('A2');
    const b2Locations = listSnapshots()
      .filter((s) => readSnapshotSkillBody(s.id, name2) === 'B2')
      .map((s) => s.id);
    expect(b2Locations.length).toBeGreaterThan(0);
  });

  it('fail-closes on an unreadable swap marker instead of deleting the backup', () => {
    const root = customizationsRoot();
    setSkillOverrideBody(name1, 'B1');
    // A stale backup plus a corrupt marker: commit state cannot be determined.
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'B1');
    writeFileSync(join(root, 'skills-swap.json'), '{not-json');

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'x')).toThrow(/skills_swap_marker/);
    // Nothing is removed: backup and marker survive for inspection/retry.
    expect(existsSync(join(root, 'skills.pre-rollback', `${name1}.md`))).toBe(true);
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);
  });

  it('fail-closes when the committed state token cannot be read instead of restoring old bodies', () => {
    // Commit a rollback to A, then reconstruct a leftover matching marker.
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('A1');

    const tx = (JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as { __rollbackTx?: string }).__rollbackTx;
    expect(typeof tx).toBe('string');
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({ tx, targetId, hadLive: true }));

    const realRead = fs.readFileSync;
    let stateReadFired = false;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: unknown, ...args: unknown[]) => {
      if (!stateReadFired && String(p).endsWith('state.json')) {
        stateReadFired = true;
        throw Object.assign(new Error('injected_state_read_failure'), { code: 'EIO' });
      }
      return realRead(p as any, ...(args as []));
    }) as typeof fs.readFileSync);

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'x')).toThrow(/skills_swap_state_unreadable/);
    spy.mockRestore();
    invalidateCustomizationCache();
    // Committed A is untouched; the read failure must not trigger an old-body restore.
    expect(readSkillOverrideBody(name1)).toBe('A1');
  });

  it('blocks the write when pending marker removal fails during recovery, then recovers on retry', () => {
    // Build the double-failure scene: state write fails and the catch's live-dir
    // cleanup fails, leaving live=A, backup=B, marker pending.
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();

    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    let stateWriteFired = false;
    let skillsRmFired = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const t = String(to);
      if (!stateWriteFired && t.endsWith('state.json') && !t.includes('history')) {
        stateWriteFired = true;
        throw Object.assign(new Error('state EIO'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!skillsRmFired && String(p) === join(root, 'skills')) {
        skillsRmFired = true;
        throw Object.assign(new Error('skills rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);
    expect(() => rollbackToSnapshot(targetId)).toThrow(/state EIO/);
    renameSpy.mockRestore();
    rmSpy.mockRestore();
    invalidateCustomizationCache();
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(true);

    // Marker removal during recovery fails once: the mutation must be blocked
    // before it can write C1.
    let markerRmFired = false;
    const markerRmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!markerRmFired && String(p).endsWith('skills-swap.json')) {
        markerRmFired = true;
        throw Object.assign(new Error('marker rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'C1')).toThrow(/marker rm EIO/);
    markerRmSpy.mockRestore();
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).not.toBe('C1');

    // Healthy retry resolves via the undo snapshot fallback and then writes C1.
    setPromptOverride('zh', 'ai.routing.intro', 'C1');
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('C1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
  });

  it('keeps the undo when activation-catch marker removal fails and later writes self-heal', () => {
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();

    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    let activationFired = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      if (!activationFired && String(from).endsWith('skills.rollback')) {
        activationFired = true;
        throw Object.assign(new Error('activation EIO'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);
    let markerRmFired = false;
    const markerRmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!markerRmFired && String(p).endsWith('skills-swap.json')) {
        markerRmFired = true;
        throw Object.assign(new Error('marker rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/activation EIO/);
    renameSpy.mockRestore();
    markerRmSpy.mockRestore();
    invalidateCustomizationCache();
    // Previous bodies were restored; backup consumed; marker+undo kept.
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);

    // Two consecutive ordinary writes must self-heal via the retained undo
    // instead of failing with skills_restore_source_missing.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'W1')).not.toThrow();
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'W2')).not.toThrow();
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('W2');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
  });

  it('keeps the undo when state-catch marker removal fails and later writes self-heal', () => {
    setSkillOverrideBody(name1, 'A1');
    setSkillOverrideBody(name2, 'A2');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();

    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    let stateWriteFired = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: unknown, to: unknown) => {
      const t = String(to);
      if (!stateWriteFired && t.endsWith('state.json') && !t.includes('history')) {
        stateWriteFired = true;
        throw Object.assign(new Error('state EIO'), { code: 'EIO' });
      }
      return realRename(from as string, to as string);
    }) as typeof fs.renameSync);
    let markerRmFired = false;
    const markerRmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!markerRmFired && String(p).endsWith('skills-swap.json')) {
        markerRmFired = true;
        throw Object.assign(new Error('marker rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    expect(() => rollbackToSnapshot(targetId)).toThrow(/state EIO/);
    renameSpy.mockRestore();
    markerRmSpy.mockRestore();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'W1')).not.toThrow();
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'W2')).not.toThrow();
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('W2');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
  });

  it('aborts before a new transaction when a marker-less stale backup cannot be removed', () => {
    // A stale backup from a committed rollback whose cleanup failed, with no marker.
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'OLD-STALE');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);

    const realRm = fs.rmSync;
    let staleRmFired = false;
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!staleRmFired && String(p).endsWith('skills.pre-rollback')) {
        staleRmFired = true;
        throw Object.assign(new Error('stale backup rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    // Recovery must fail closed rather than swallow the cleanup error and proceed.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'C1')).toThrow(/stale backup rm EIO/);
    rmSpy.mockRestore();
    invalidateCustomizationCache();
    // The mutation did not commit and no new transaction marker was published.
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).not.toBe('C1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(true);

    // Healthy retry removes the stale backup and the write proceeds.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'C1')).not.toThrow();
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('C1');
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
  });

  it('keeps an intact live directory when recovery stops before the first rename and undo is partial', () => {
    // Complete current live bodies B1/B2.
    setSkillOverrideBody(name1, 'B1');
    setSkillOverrideBody(name2, 'B2');
    const root = customizationsRoot();

    // Simulate the crash window "marker written, before the first rename":
    // no backup exists, but the best-effort undo snapshot is incomplete
    // (only name1 was copied).
    const undoId = 'snap_partialundo';
    const undoSkills = join(root, 'history', undoId, 'skills');
    mkdirSync(undoSkills, { recursive: true });
    writeFileSync(join(undoSkills, `${name1}.md`), 'B1'); // intentionally no name2
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-crash-prepare', targetId: 'snap_target', undoId, hadLive: true, phase: 'prepared',
    }));

    // The next write's recovery must NOT delete the complete live and overwrite
    // it with the partial undo; it should keep B1/B2 and clear the marker.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'after-crash')).not.toThrow();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(readSkillOverrideBody(name2)).toBe('B2');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('after-crash');
  });

  it('removes an activated live when hadLive=false even if no backup exists', () => {
    // Target snapshot T carries A1.
    setSkillOverrideBody(name1, 'A1');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    // Current state has a B marker but the live dir is missing (legacy shape).
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    rmSync(join(root, 'skills'), { recursive: true, force: true });
    const shipped = BUILTIN_SKILLS.find((s) => s.name === name1)!.content;
    invalidateCustomizationCache();
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);

    // Interrupted activation with hadLive=false: the target A1 was renamed into
    // live after the marker, but state never committed; no backup exists because
    // there was no previous live to move aside.
    mkdirSync(join(root, 'skills'), { recursive: true });
    writeFileSync(join(root, 'skills', `${name1}.md`), 'A1');
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-hadlive-false', targetId, hadLive: false, phase: 'activated',
    }));

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'after-crash')).not.toThrow();
    invalidateCustomizationCache();
    // The uncommitted A1 must be removed: back to the legacy no-live shape,
    // whose B marker resolves to the shipped body.
    expect(existsSync(join(root, 'skills'))).toBe(false);
    expect(readSkillOverrideBody(name1)).toBeUndefined();
    expect(effectiveBuiltinSkillContent(name1, shipped)).toBe(shipped);
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
  });

  it('fail-closes on a valid-JSON but non-object state instead of treating it as uncommitted', () => {
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    // Committed-looking marker + backup, but state.json is the JSON null (valid
    // JSON, not a CustomizationState object).
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'OLD');
    writeFileSync(join(root, 'state.json'), 'null');
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-nonobject', targetId: 'snap_t', hadLive: true, phase: 'committed',
    }));

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'x')).toThrow(/skills_swap_state_unreadable/);
    // Fail-closed: marker and backup preserved, nothing restored/deleted.
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);
    expect(existsSync(join(root, 'skills.pre-rollback', `${name1}.md`))).toBe(true);
  });

  it('fail-closes on a present but malformed __rollbackTx (null) distinct from an absent token', () => {
    // Live currently holds B1; a backup holds stale OLD. State is a valid object
    // with a committed A marker but a malformed null token.
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'OLD-BACKUP');
    writeFileSync(join(root, 'state.json'), JSON.stringify({
      schemaVersion: 1,
      builtinSkills: { [name1]: { body: 'A1' } },
      __rollbackTx: null,
    }));
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-malformed', targetId: 'snap_t', hadLive: true, phase: 'committed',
    }));

    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'x')).toThrow(/skills_swap_state_unreadable/);
    invalidateCustomizationCache();
    // Fail-closed before any restore: live B1 is untouched and the stale backup
    // / marker are preserved.
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);
    expect(existsSync(join(root, 'skills.pre-rollback', `${name1}.md`))).toBe(true);
  });

  it('treats an absent __rollbackTx property as uncommitted (no false corruption)', () => {
    // Valid object state without the token property: legitimate uncommitted shape.
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'B1');
    writeFileSync(join(root, 'state.json'), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-absent', targetId: 'snap_t', hadLive: true, phase: 'prepared',
    }));
    // backup exists -> restored from backup; no throw.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'ok')).not.toThrow();
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(name1)).toBe('B1');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
  });

  it('does not clear the marker when the committed backup cannot be removed', () => {
    // A committed transaction (state token matches marker) with a stale backup
    // whose removal fails once.
    setSkillOverrideBody(name1, 'A1');
    setPromptOverride('zh', 'ai.routing.intro', 'cap-a');
    const targetId = listSnapshots()[0].id;
    setSkillOverrideBody(name1, 'B1');
    const root = customizationsRoot();
    rollbackToSnapshot(targetId);
    invalidateCustomizationCache();
    const tx = (JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as { __rollbackTx?: string }).__rollbackTx;
    // Recreate the committed-marker + backup leftover.
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${name1}.md`), 'OLD-BACKUP');
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({ tx, targetId, hadLive: true, phase: 'committed' }));

    const realRm = fs.rmSync;
    let backupRmFired = false;
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((p: unknown, opts: unknown) => {
      if (!backupRmFired && String(p).endsWith('skills.pre-rollback')) {
        backupRmFired = true;
        throw Object.assign(new Error('backup rm EIO'), { code: 'EIO' });
      }
      return realRm(p as string, opts as any);
    }) as typeof fs.rmSync);

    // Recovery must fail before clearing the marker.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'C1')).toThrow(/backup rm EIO/);
    rmSpy.mockRestore();
    invalidateCustomizationCache();
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(true);
    expect(existsSync(join(root, 'skills.pre-rollback', `${name1}.md`))).toBe(true);

    // Healthy retry removes the backup, clears the marker, and writes.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'C1')).not.toThrow();
    invalidateCustomizationCache();
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('C1');
  });

  it('treats a missing state.json (ENOENT, pre-first-commit) as no token and self-heals', () => {
    // Natural scene: a marker from a rollback interrupted before its first
    // state commit; state.json has never existed, there is no live/backup.
    const root = customizationsRoot();
    mkdirSync(root, { recursive: true });
    expect(existsSync(join(root, 'state.json'))).toBe(false);
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'tx-no-state', targetId: 'snap_visible', hadLive: false, phase: 'prepared',
    }));

    // Must not fail closed on ENOENT: recovery resolves to absent-as-expected,
    // removes the marker, and the first real write creates state.json.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'first')).not.toThrow();
    invalidateCustomizationCache();
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
    expect(existsSync(join(root, 'state.json'))).toBe(true);
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('first');

    // A second write still works (no permanent block).
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'second')).not.toThrow();
  });
});
