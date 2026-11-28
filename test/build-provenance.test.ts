import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDistFreshness, distFingerprint, parseBuildProvenance, sourceFingerprint } from '../src/utils/build-provenance.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

const SHA = 'a'.repeat(40);
const DIST = 'd'.repeat(64);
const OTHER_SHA = 'b'.repeat(40);

function srcTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'provenance-src-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function recorded(sourceId: string, overrides: Partial<{ commit: string | null; dirty: boolean | null }> = {}): string {
  return JSON.stringify({ commit: SHA, dirty: false, sourceId, distId: DIST, ...overrides });
}

describe('dist build provenance gate', () => {
  it('accepts a dist compiled from the current clean commit and source', () => {
    const src = srcTree({ 'a.ts': 'export const a = 1;' });
    const id = sourceFingerprint(src)!;
    const result = checkDistFreshness(recorded(id), id, { currentDistId: DIST, currentCommit: SHA, allowDirty: false });
    expect(result).toEqual({ ok: true, provenance: { commit: SHA, dirty: false, sourceId: id, distId: DIST } });
  });

  it('rejects a dist compiled before src changed at the same HEAD', () => {
    const src = srcTree({ 'services/x.ts': 'export const v = "old";' });
    const before = sourceFingerprint(src)!;
    writeFileSync(join(src, 'services/x.ts'), 'export const v = "new";');
    const after = sourceFingerprint(src)!;
    const result = checkDistFreshness(recorded(before), after, { currentDistId: DIST, currentCommit: SHA, allowDirty: false });
    expect(result).toMatchObject({ ok: false, reason: 'source_changed' });
  });

  it('rejects a dist built at an older commit even when the source fingerprint matches', () => {
    const src = srcTree({ 'a.ts': 'x' });
    const id = sourceFingerprint(src)!;
    expect(checkDistFreshness(recorded(id), id, { currentDistId: DIST, currentCommit: OTHER_SHA, allowDirty: false }))
      .toMatchObject({ ok: false, reason: 'commit_changed' });
  });

  it('rejects a dirty build unless explicitly allowed, and passes a git-less build through as unknown', () => {
    const id = 'c'.repeat(64);
    expect(checkDistFreshness(recorded(id, { dirty: true }), id, { currentDistId: DIST, currentCommit: SHA, allowDirty: false }))
      .toMatchObject({ ok: false, reason: 'dirty_tree' });
    expect(checkDistFreshness(recorded(id, { commit: null, dirty: null }), id, { currentDistId: DIST, currentCommit: null, allowDirty: false }))
      .toMatchObject({ ok: true, provenance: { commit: null, dirty: null } });
    expect(checkDistFreshness(recorded(id, { dirty: true }), id, { currentDistId: DIST, currentCommit: SHA, allowDirty: true }))
      .toMatchObject({ ok: true });
  });

  it('rejects a missing or malformed provenance record', () => {
    const id = 'c'.repeat(64);
    for (const bad of [undefined, '', 'not json', '{}', JSON.stringify({ commit: 'short', dirty: false, sourceId: id })]) {
      expect(checkDistFreshness(bad, id, { currentDistId: DIST, currentCommit: SHA, allowDirty: true }))
        .toMatchObject({ ok: false, reason: 'provenance_missing' });
    }
    expect(parseBuildProvenance(recorded(id))).toEqual({ commit: SHA, dirty: false, sourceId: id, distId: DIST });
    expect(checkDistFreshness(JSON.stringify({ commit: SHA, dirty: false, sourceId: id }), id,
      { currentDistId: DIST, currentCommit: SHA, allowDirty: true })).toMatchObject({ ok: false, reason: 'provenance_missing' });
  });

  it('rejects a dist whose files changed after the build, even with matching source and commit', () => {
    const dist = srcTree({ 'standalone-entry.js': 'console.log("NEW")', 'dashboard-web/app.js': 'a' });
    const built = distFingerprint(dist)!;
    const id = 'c'.repeat(64);
    const record = JSON.stringify({ commit: SHA, dirty: false, sourceId: id, distId: built });
    writeFileSync(join(dist, '.build-provenance.json'), record);
    expect(distFingerprint(dist)).toBe(built);
    expect(checkDistFreshness(record, id, { currentDistId: distFingerprint(dist), currentCommit: SHA, allowDirty: false }))
      .toMatchObject({ ok: true });
    for (const [file, content] of [['standalone-entry.js', 'console.log("OLD")'], ['dashboard-web/app.js', 'b'], ['stray.js', 'x']]) {
      const before = readFileSync(join(dist, file), { flag: 'a+' });
      writeFileSync(join(dist, file), content);
      expect(checkDistFreshness(record, id, { currentDistId: distFingerprint(dist), currentCommit: SHA, allowDirty: false }))
        .toMatchObject({ ok: false, reason: 'dist_changed' });
      if (before.length) writeFileSync(join(dist, file), before); else rmSync(join(dist, file));
    }
    expect(distFingerprint(dist)).toBe(built);
  });

  it('fingerprints .ts content only and ignores declaration files', () => {
    const src = srcTree({ 'a.ts': 'x' });
    const id = sourceFingerprint(src);
    writeFileSync(join(src, 'types.d.ts'), 'declare const z: number;');
    writeFileSync(join(src, 'notes.md'), 'hi');
    expect(sourceFingerprint(src)).toBe(id);
  });
});
