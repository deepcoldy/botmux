import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  customizationsRoot,
  invalidateCustomizationCache,
  listSnapshots,
  MAX_PROMPT_OVERRIDE_BYTES,
  MAX_SKILL_BODY_BYTES,
  MAX_SNAPSHOTS,
  readCustomizationState,
  readCustomizationStateAt,
  readSkillOverrideBody,
  readSkillOverrideBodyAt,
  readSnapshotSkillBody,
  replaceState,
  resetAllToFactory,
  rollbackToSnapshot,
  setConditionalLine,
  setPromptOverride,
  setResponseStyle,
  setSkillOverrideBody,
  type CustomizationState,
} from '../src/services/customization-store.js';
import { BUILTIN_SKILLS } from '../src/skills/definitions.js';

const SKILL_A = BUILTIN_SKILLS[0].name;
const SKILL_B = BUILTIN_SKILLS[1].name;

let workspace: string;
let dataDir: string;
let outsideDir: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'botmux-custom-harden-'));
  dataDir = join(workspace, 'data');
  outsideDir = join(workspace, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
  invalidateCustomizationCache();
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  invalidateCustomizationCache();
  try { rmSync(workspace, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('symlink containment, regular-file checks, and least-privilege modes', () => {
  it('blocks reads and writes through a symlinked state.json without touching external sentinel', () => {
    const sentinel = join(outsideDir, 'sentinel-state.json');
    const sentinelContent = JSON.stringify({
      schemaVersion: 1,
      promptOverrides: { zh: { 'ai.routing.intro': 'LEAKED_FROM_OUTSIDE' } },
    });
    writeFileSync(sentinel, sentinelContent, 'utf-8');

    const root = customizationsRoot();
    mkdirSync(root, { recursive: true });
    symlinkSync(sentinel, join(root, 'state.json'));

    // Reads must fail closed to empty baseline and never leak sentinel data.
    expect(readCustomizationState()).toEqual({ schemaVersion: 1 });
    invalidateCustomizationCache();
    expect(readCustomizationStateAt(root)).toEqual({ schemaVersion: 1 });

    // Writes must fail closed with symlink_not_allowed and leave sentinel untouched.
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'overwrite')).toThrow(/symlink_not_allowed/);
    expect(readFileSync(sentinel, 'utf-8')).toBe(sentinelContent);
  });

  it('blocks reads and writes through a symlinked skill body file without touching external sentinel', () => {
    const sentinel = join(outsideDir, 'secret.md');
    writeFileSync(sentinel, 'TOP_SECRET_SENTINEL', 'utf-8');

    const root = customizationsRoot();
    mkdirSync(join(root, 'skills'), { recursive: true });
    symlinkSync(sentinel, join(root, 'skills', `${SKILL_A}.md`));

    expect(readSkillOverrideBody(SKILL_A)).toBeUndefined();
    expect(readSkillOverrideBodyAt(root, SKILL_A)).toBeUndefined();

    expect(() => setSkillOverrideBody(SKILL_A, 'new body')).toThrow(/symlink_not_allowed/);
    expect(readFileSync(sentinel, 'utf-8')).toBe('TOP_SECRET_SENTINEL');
  });

  it('blocks writes and reads when skills/ directory itself is a symlink', () => {
    const extSkills = join(outsideDir, 'ext-skills');
    mkdirSync(extSkills, { recursive: true });
    const sentinelFile = join(extSkills, `${SKILL_A}.md`);
    writeFileSync(sentinelFile, 'EXT_SKILL_SECRET', 'utf-8');

    const root = customizationsRoot();
    mkdirSync(root, { recursive: true });
    symlinkSync(extSkills, join(root, 'skills'));

    expect(readSkillOverrideBody(SKILL_A)).toBeUndefined();
    expect(() => setSkillOverrideBody(SKILL_A, 'hijack')).toThrow(/symlink_not_allowed/);
    expect(() => resetAllToFactory()).toThrow(/symlink_not_allowed/);
    expect(() => replaceState(
      { schemaVersion: 1, builtinSkills: { [SKILL_A]: { body: 'x' } } },
      { [SKILL_A]: 'hijack' },
      'import',
    )).toThrow(/symlink_not_allowed/);

    // External directory and its sentinel file must remain intact.
    expect(readFileSync(sentinelFile, 'utf-8')).toBe('EXT_SKILL_SECRET');
  });

  it('blocks writes and reads when the store root itself is a symlink', () => {
    const extRoot = join(outsideDir, 'ext-root');
    mkdirSync(extRoot, { recursive: true });
    writeFileSync(join(extRoot, 'state.json'), JSON.stringify({
      schemaVersion: 1,
      promptOverrides: { zh: { 'ai.routing.intro': 'EXTERNAL_ROOT' } },
    }));

    symlinkSync(extRoot, customizationsRoot());

    expect(readCustomizationState()).toEqual({ schemaVersion: 1 });
    expect(() => setPromptOverride('zh', 'ai.routing.intro', 'x')).toThrow(/symlink_not_allowed/);
  });

  it('does not leak or overwrite external files through a symlinked history/index.json', () => {
    const sentinel = join(outsideDir, 'sentinel-index.json');
    const sentinelJson = JSON.stringify({
      schemaVersion: 1,
      snapshots: [{
        id: 'snap_external001',
        at: '2026-01-01T00:00:00.000Z',
        label: 'EXTERNAL_INDEX',
        summary: { promptKeys: 1, skills: 0, enabled: true },
      }],
    });
    writeFileSync(sentinel, sentinelJson, 'utf-8');

    const root = customizationsRoot();
    mkdirSync(join(root, 'history'), { recursive: true });
    symlinkSync(sentinel, join(root, 'history', 'index.json'));

    expect(listSnapshots()).toEqual([]);

    // Best-effort snapshot must fail closed on the symlinked index without modifying sentinel.
    setPromptOverride('zh', 'ai.routing.intro', 'hello');
    expect(readFileSync(sentinel, 'utf-8')).toBe(sentinelJson);
  });

  it('never copies symlinks into snapshots and rejects symlinked snapshot skill files on rollback', () => {
    const sentinel = join(outsideDir, 'secret-skill.md');
    writeFileSync(sentinel, 'SECRET_FROM_OUTSIDE', 'utf-8');

    setSkillOverrideBody(SKILL_A, 'legit-body');
    const root = customizationsRoot();

    // Plant a symlink alongside the legitimate skill body in live skills/.
    symlinkSync(sentinel, join(root, 'skills', `${SKILL_B}.md`));
    // Trigger a snapshot via a prompt edit.
    setPromptOverride('zh', 'ai.routing.intro', 'trigger-snapshot');
    const snapId = listSnapshots()[0].id;

    // Snapshot copied SKILL_A as a regular file, and skipped the symlinked SKILL_B.
    expect(readSnapshotSkillBody(snapId, SKILL_A)).toBe('legit-body');
    expect(existsSync(join(root, 'history', snapId, 'skills', `${SKILL_B}.md`))).toBe(false);

    // Now tamper with the snapshot itself by replacing SKILL_A.md with a symlink to sentinel.
    rmSync(join(root, 'skills', `${SKILL_B}.md`), { force: true });
    const snapSkillPath = join(root, 'history', snapId, 'skills', `${SKILL_A}.md`);
    rmSync(snapSkillPath, { force: true });
    symlinkSync(sentinel, snapSkillPath);

    // Direct snapshot read must not leak sentinel content.
    expect(readSnapshotSkillBody(snapId, SKILL_A)).toBeUndefined();

    // Rollback must reject the symlinked snapshot and leave live skills/ untouched.
    expect(() => rollbackToSnapshot(snapId)).toThrow(/symlink_not_allowed/);
    expect(lstatSync(join(root, 'skills', `${SKILL_A}.md`)).isSymbolicLink()).toBe(false);
    expect(readSkillOverrideBody(SKILL_A)).toBe('legit-body');
    expect(existsSync(join(root, 'skills.rollback'))).toBe(false);
  });

  it('rejects reading an externally bloated skill file exceeding MAX_SKILL_BODY_BYTES', () => {
    setSkillOverrideBody(SKILL_A, 'normal');
    const root = customizationsRoot();
    writeFileSync(join(root, 'skills', `${SKILL_A}.md`), 'a'.repeat(MAX_SKILL_BODY_BYTES + 128), 'utf-8');

    expect(readSkillOverrideBody(SKILL_A)).toBeUndefined();
  });

  if (process.platform !== 'win32') {
    it('creates store directories with 0o700 and state/skill/history files with 0o600', () => {
      setPromptOverride('zh', 'ai.routing.intro', 'v1');
      setSkillOverrideBody(SKILL_A, 'body-v1');
      const root = customizationsRoot();
      const snapId = listSnapshots()[0].id;

      const mode = (p: string) => statSync(p).mode & 0o777;
      expect(mode(root)).toBe(0o700);
      expect(mode(join(root, 'skills'))).toBe(0o700);
      expect(mode(join(root, 'history'))).toBe(0o700);
      expect(mode(join(root, 'history', snapId))).toBe(0o700);

      expect(mode(join(root, 'state.json'))).toBe(0o600);
      expect(mode(join(root, 'skills', `${SKILL_A}.md`))).toBe(0o600);
      expect(mode(join(root, 'history', 'index.json'))).toBe(0o600);
      expect(mode(join(root, 'history', snapId, 'state.json'))).toBe(0o600);
    });
  }
});

describe('prototype-pollution guards, runtime key/locale validation, and size ceilings', () => {
  it('strips __proto__/constructor/prototype and array shapes when loading malformed state.json', () => {
    const root = customizationsRoot();
    mkdirSync(root, { recursive: true });
    const maliciousJson = JSON.stringify({
      schemaVersion: 1,
      promptOverrides: {
        zh: JSON.parse('{"__proto__":"evil","constructor":"evil","prototype":"evil","ai.routing.intro":"safe"}'),
      },
      conditionalLines: JSON.parse('{"__proto__":true,"constructor":true,"prototype":true,"ok.cond":false}'),
      responseStyle: ['not-an-object'],
      builtinSkills: JSON.parse(
        `{"__proto__":{"body":"pwn","disabled":true},"constructor":{"disabled":true},"prototype":{"disabled":true},"${SKILL_A}":{"disabled":true}}`,
      ),
    });
    writeFileSync(join(root, 'state.json'), maliciousJson, 'utf-8');
    invalidateCustomizationCache();

    const state = readCustomizationState();
    expect(state.builtinSkills).toBeDefined();
    expect(Object.getPrototypeOf(state.builtinSkills)).toBe(Object.prototype);
    expect((state.builtinSkills as Record<string, unknown>).disabled).toBeUndefined();
    expect((state.builtinSkills as Record<string, unknown>).body).toBeUndefined();
    expect(Object.keys(state.builtinSkills!)).toEqual([SKILL_A]);

    expect(Object.getPrototypeOf(state.promptOverrides!.zh)).toBe(Object.prototype);
    expect(Object.keys(state.promptOverrides!.zh!)).toEqual(['ai.routing.intro']);
    expect(state.promptOverrides!.zh!['ai.routing.intro']).toBe('safe');

    expect(Object.getPrototypeOf(state.conditionalLines)).toBe(Object.prototype);
    expect(Object.keys(state.conditionalLines!)).toEqual(['ok.cond']);
    expect(state.conditionalLines!['ok.cond']).toBe(false);

    expect(state.responseStyle).toBeUndefined();

    // Array-shaped top-level maps are also ignored cleanly.
    writeFileSync(join(root, 'state.json'), JSON.stringify({
      schemaVersion: 1,
      promptOverrides: [],
      conditionalLines: [true],
      builtinSkills: [{ disabled: true }],
    }), 'utf-8');
    invalidateCustomizationCache();
    expect(readCustomizationState()).toEqual({ schemaVersion: 1 });
  });

  it('rejects invalid locales and dangerous/empty keys at mutation entrypoints without writing to disk', () => {
    const root = customizationsRoot();

    for (const badLocale of ['__proto__', 'constructor', 'prototype', 'fr', '']) {
      expect(() => setPromptOverride(badLocale as any, 'ai.routing.intro', 'x')).toThrow(/invalid_locale/);
      expect(() => setResponseStyle(badLocale as any, 'concise')).toThrow(/invalid_locale/);
    }
    for (const badKey of ['', '__proto__', 'constructor', 'prototype']) {
      expect(() => setPromptOverride('zh', badKey, 'x')).toThrow(/invalid_key/);
      expect(() => setConditionalLine(badKey, true)).toThrow(/invalid_key/);
    }

    expect(existsSync(root)).toBe(false);
  });

  it('validates skill names, byte limits, and own-property skillBodies in replaceState before touching disk', () => {
    setSkillOverrideBody(SKILL_A, 'EXISTING_BODY');
    setPromptOverride('zh', 'ai.routing.intro', 'EXISTING_PROMPT');

    // Invalid / dangerous skill names must fail before deleting existing live skills.
    for (const badName of ['../escape', '__proto__', 'constructor', 'prototype']) {
      const next = JSON.parse(`{"schemaVersion":1,"builtinSkills":{"${badName}":{"body":"x","disabled":true}}}`) as CustomizationState;
      expect(() => replaceState(next, { [badName]: 'body' }, 'bad-import')).toThrow(/invalid_skill_name/);
    }

    // Oversized prompt override, response style, and skill body must all be rejected.
    expect(() => replaceState(
      { schemaVersion: 1, promptOverrides: { zh: { 'ai.routing.intro': 'p'.repeat(MAX_PROMPT_OVERRIDE_BYTES + 1) } } },
      {},
      'huge-prompt',
    )).toThrow(/prompt_override_too_large/);

    expect(() => replaceState(
      { schemaVersion: 1, responseStyle: { en: 'r'.repeat(MAX_PROMPT_OVERRIDE_BYTES + 1) } },
      {},
      'huge-style',
    )).toThrow(/prompt_override_too_large/);

    expect(() => replaceState(
      { schemaVersion: 1, builtinSkills: { [SKILL_A]: { body: 'x' } } },
      { [SKILL_A]: 'b'.repeat(MAX_SKILL_BODY_BYTES + 1) },
      'huge-skill',
    )).toThrow(/skill_body_too_large/);

    // Original state and live skill file must be completely intact after all rejected calls.
    invalidateCustomizationCache();
    expect(readSkillOverrideBody(SKILL_A)).toBe('EXISTING_BODY');
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('EXISTING_PROMPT');

    // Inherited properties on skillBodies must not be materialized as skill files.
    const inheritedBodies = Object.create({ [SKILL_A]: 'INHERITED_SHOULD_NOT_WRITE' }) as Record<string, string>;
    const applied = replaceState(
      { schemaVersion: 1, builtinSkills: { [SKILL_A]: { body: 'marker', disabled: true } } },
      inheritedBodies,
      'own-prop-check',
    );
    invalidateCustomizationCache();
    expect(applied.builtinSkills?.[SKILL_A]?.body).toBeUndefined();
    expect(applied.builtinSkills?.[SKILL_A]?.disabled).toBe(true);
    expect(readSkillOverrideBody(SKILL_A)).toBeUndefined();
  });

  it('filters corrupt and path-traversal entries from history/index.json without breaking retention pruning', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'seed');
    const root = customizationsRoot();
    const validSnap = listSnapshots()[0];

    // Seed an index with corrupt/null/traversal entries plus enough valid entries to trigger cap pruning.
    const extraValid = Array.from({ length: MAX_SNAPSHOTS + 2 }, (_, i) => {
      const id = `snap_valid${String(i).padStart(4, '0')}`;
      mkdirSync(join(root, 'history', id), { recursive: true });
      writeFileSync(join(root, 'history', id, 'state.json'), JSON.stringify({ schemaVersion: 1 }), 'utf-8');
      return {
        id,
        at: '2026-01-01T00:00:00.000Z',
        label: `valid-${i}`,
        summary: { promptKeys: 0, skills: 0, enabled: true },
      };
    });

    writeFileSync(join(root, 'history', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      snapshots: [
        null,
        'not-an-object',
        { id: '../escape', at: '2026-01-01T00:00:00.000Z', label: 'bad', summary: { promptKeys: 0, skills: 0, enabled: true } },
        { id: '__proto__', at: '2026-01-01T00:00:00.000Z', label: 'bad', summary: { promptKeys: 0, skills: 0, enabled: true } },
        validSnap,
        ...extraValid,
      ],
    }), 'utf-8');

    const listed = listSnapshots();
    expect(listed.every((s) => /^snap_[a-zA-Z0-9]+$/.test(s.id))).toBe(true);
    expect(listed.some((s) => s.id === '../escape')).toBe(false);

    // Next mutation trims the history cleanly to MAX_SNAPSHOTS and deletes oldest valid dirs.
    setPromptOverride('zh', 'ai.routing.intro', 'trigger-prune');
    const afterPrune = listSnapshots();
    expect(afterPrune.length).toBe(MAX_SNAPSHOTS);
    expect(existsSync(join(root, 'history', extraValid[extraValid.length - 1].id))).toBe(false);
  });
});

describe('atomic state swaps, rollback on write failure, and strict WAL recovery', () => {
  it('preserves existing live skill files when state.json commit fails during resetAllToFactory, replaceState, and setSkillOverrideBody', () => {
    setSkillOverrideBody(SKILL_A, 'LIVE_BODY_A');
    const root = customizationsRoot();

    // Turn state.json into a directory so atomicWriteFileSync rename fails with EISDIR.
    const stateFile = join(root, 'state.json');
    rmSync(stateFile, { force: true });
    mkdirSync(stateFile);

    // 1. resetAllToFactory must fail and restore skills/ instead of permanently wiping it.
    expect(() => resetAllToFactory()).toThrow();
    expect(readSkillOverrideBody(SKILL_A)).toBe('LIVE_BODY_A');
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);

    // 2. replaceState must fail and restore original SKILL_A without leaving SKILL_B or staging behind.
    expect(() => replaceState(
      { schemaVersion: 1, builtinSkills: { [SKILL_B]: { body: 'NEW_B' } } },
      { [SKILL_B]: 'NEW_B' },
      'failing-import',
    )).toThrow();
    expect(readSkillOverrideBody(SKILL_A)).toBe('LIVE_BODY_A');
    expect(readSkillOverrideBody(SKILL_B)).toBeUndefined();
    expect(existsSync(join(root, 'skills.staging'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);

    // 3. setSkillOverrideBody(SKILL_A, 'UPDATED') must roll back the .md file to LIVE_BODY_A.
    expect(() => setSkillOverrideBody(SKILL_A, 'UPDATED_A')).toThrow();
    expect(readSkillOverrideBody(SKILL_A)).toBe('LIVE_BODY_A');

    // 4. setSkillOverrideBody(SKILL_B, 'NEW_B') must remove the newly created .md file on failure.
    expect(() => setSkillOverrideBody(SKILL_B, 'NEW_B')).toThrow();
    expect(readSkillOverrideBody(SKILL_B)).toBeUndefined();

    // 5. setSkillOverrideBody(SKILL_A, null) must NOT delete the existing .md before state commits.
    expect(() => setSkillOverrideBody(SKILL_A, null)).toThrow();
    expect(readSkillOverrideBody(SKILL_A)).toBe('LIVE_BODY_A');

    // Clean up directory obstacle for teardown / subsequent operations.
    rmSync(stateFile, { recursive: true, force: true });
  });

  it('fails closed on skills-swap.json with empty tx or invalid targetId/phase', () => {
    setSkillOverrideBody(SKILL_A, 'GOOD_BODY');
    const root = customizationsRoot();
    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${SKILL_A}.md`), 'BACKUP_BODY', 'utf-8');

    for (const badMarker of [
      { tx: '', targetId: 'snap_replace', hadLive: true, phase: 'moved' },
      { tx: 'valid_tx', targetId: '../escape', hadLive: true, phase: 'moved' },
      { tx: 'valid_tx', targetId: 'snap_replace', hadLive: true, phase: 'unknown-phase' },
    ]) {
      writeFileSync(join(root, 'skills-swap.json'), JSON.stringify(badMarker), 'utf-8');
      expect(() => setPromptOverride('zh', 'ai.routing.intro', 'blocked')).toThrow(/skills_swap_marker_unreadable/);
      expect(readFileSync(join(root, 'skills.pre-rollback', `${SKILL_A}.md`), 'utf-8')).toBe('BACKUP_BODY');
    }
  });

  it('recovers an interrupted replace/reset swap from skills.pre-rollback and invalidates stale cache', () => {
    setSkillOverrideBody(SKILL_A, 'OLD_BODY');
    const root = customizationsRoot();

    // Prime readCache before simulating a crash where live skills/ was replaced
    // by uncommitted staging content while state.json still lacks the tx token.
    expect(readCustomizationState().builtinSkills?.[SKILL_A]?.body).toBe('OLD_BODY');

    mkdirSync(join(root, 'skills.pre-rollback'), { recursive: true });
    writeFileSync(join(root, 'skills.pre-rollback', `${SKILL_A}.md`), 'OLD_BODY', 'utf-8');
    writeFileSync(join(root, 'skills', `${SKILL_A}.md`), 'UNCOMMITTED_NEW', 'utf-8');
    writeFileSync(join(root, 'skills-swap.json'), JSON.stringify({
      tx: 'replace_crashedtx123',
      targetId: 'snap_replace',
      hadLive: true,
      phase: 'activated',
    }), 'utf-8');

    setPromptOverride('zh', 'ai.routing.intro', 'after-recovery');
    expect(readSkillOverrideBody(SKILL_A)).toBe('OLD_BODY');
    expect(existsSync(join(root, 'skills-swap.json'))).toBe(false);
    expect(existsSync(join(root, 'skills.pre-rollback'))).toBe(false);
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('after-recovery');
  });
});

describe('readCache canonicalization, bounded eviction, and defensive cloning', () => {
  it('returns defensive clones so caller mutations cannot poison the process read cache', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'ORIGINAL');
    setConditionalLine('ai.routing.no_visible_output_ok', true);
    setSkillOverrideBody(SKILL_A, 'BODY_ORIG');

    const root = customizationsRoot();
    const first = readCustomizationStateAt(root);
    first.promptOverrides!.zh!['ai.routing.intro'] = 'POISONED';
    first.conditionalLines!['ai.routing.no_visible_output_ok'] = false;
    first.builtinSkills![SKILL_A].disabled = true;

    // Second read (cache hit) must return the unpolluted cached state.
    const second = readCustomizationStateAt(root);
    expect(second.promptOverrides?.zh?.['ai.routing.intro']).toBe('ORIGINAL');
    expect(second.conditionalLines?.['ai.routing.no_visible_output_ok']).toBe(true);
    expect(second.builtinSkills?.[SKILL_A]?.disabled).toBeUndefined();

    // Mutating the cache-hit return value must not poison subsequent cache hits either.
    second.promptOverrides!.zh!['ai.routing.intro'] = 'POISONED_ON_HIT';
    second.conditionalLines!['ai.routing.no_visible_output_ok'] = false;
    second.builtinSkills![SKILL_A].disabled = true;

    const third = readCustomizationStateAt(root);
    expect(third.promptOverrides?.zh?.['ai.routing.intro']).toBe('ORIGINAL');
    expect(third.conditionalLines?.['ai.routing.no_visible_output_ok']).toBe(true);
    expect(third.builtinSkills?.[SKILL_A]?.disabled).toBeUndefined();
  });

  it('canonicalizes trailing slashes so writes invalidate cached reads under every spelling', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'v1');
    const root = customizationsRoot();
    const withSlash = `${root}/`;

    expect(readCustomizationStateAt(root).promptOverrides?.zh?.['ai.routing.intro']).toBe('v1');
    expect(readCustomizationStateAt(withSlash).promptOverrides?.zh?.['ai.routing.intro']).toBe('v1');

    // Mutate without calling invalidateCustomizationCache(); both spellings must see v2 immediately.
    setPromptOverride('zh', 'ai.routing.intro', 'v2');
    expect(readCustomizationStateAt(root).promptOverrides?.zh?.['ai.routing.intro']).toBe('v2');
    expect(readCustomizationStateAt(withSlash).promptOverrides?.zh?.['ai.routing.intro']).toBe('v2');
  });

  it('evicts oldest entries once distinct roots exceed the cache capacity', () => {
    const totalRoots = 72; // Exceeds MAX_READ_CACHE_ENTRIES (64)
    const roots: string[] = [];
    for (let i = 0; i < totalRoots; i++) {
      const dir = join(workspace, `tenant-${i}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'state.json'), JSON.stringify({
        schemaVersion: 1,
        promptOverrides: { zh: { k: `v1-${i}` } },
      }), 'utf-8');
      roots.push(dir);
      expect(readCustomizationStateAt(dir).promptOverrides?.zh?.k).toBe(`v1-${i}`);
    }

    // Mutate disk directly (without invalidating cache) for both the oldest and newest roots.
    writeFileSync(join(roots[0], 'state.json'), JSON.stringify({
      schemaVersion: 1,
      promptOverrides: { zh: { k: 'v2-oldest' } },
    }), 'utf-8');
    writeFileSync(join(roots[totalRoots - 1], 'state.json'), JSON.stringify({
      schemaVersion: 1,
      promptOverrides: { zh: { k: 'v2-newest' } },
    }), 'utf-8');

    // Oldest entry was evicted by the cap, so it re-reads v2 from disk immediately;
    // newest entry is still hot in cache and returns v1 within TTL.
    expect(readCustomizationStateAt(roots[0]).promptOverrides?.zh?.k).toBe('v2-oldest');
    expect(readCustomizationStateAt(roots[totalRoots - 1]).promptOverrides?.zh?.k).toBe(`v1-${totalRoots - 1}`);
  });
});
