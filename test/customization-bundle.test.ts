import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  exportBundle,
  parseBundle,
  previewBundleImport,
  applyBundle,
  serializeBundle,
  BundleError,
  BUNDLE_KIND,
} from '../src/skills/customization-bundle.js';
import {
  setPromptOverride,
  setConditionalLine,
  setSkillOverrideBody,
  setSkillDisabled,
  setResponseStyle,
  readCustomizationState,
  readSkillOverrideBody,
  invalidateCustomizationCache,
} from '../src/services/customization-store.js';
import { BUILTIN_SKILLS } from '../src/skills/definitions.js';

let tmp: string;
let prevDataDir: string | undefined;
const SKILL = BUILTIN_SKILLS[0].name;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'botmux-bundle-'));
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

describe('customization bundle', () => {
  it('exports the current state with skill bodies inlined', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'hi');
    setConditionalLine('ai.routing.no_visible_output_ok', true);
    setSkillOverrideBody(SKILL, 'SKILL BODY');
    setSkillDisabled('botmux-orchestrate', true);
    invalidateCustomizationCache();

    const bundle = exportBundle({ name: 'demo' });
    expect(bundle.kind).toBe(BUNDLE_KIND);
    expect(bundle.name).toBe('demo');
    expect(bundle.promptOverrides?.zh?.['ai.routing.intro']).toBe('hi');
    expect(bundle.conditionalLines?.['ai.routing.no_visible_output_ok']).toBe(true);
    // Body is inlined, not a reference.
    expect(bundle.builtinSkills?.[SKILL]?.body).toBe('SKILL BODY');
    expect(bundle.builtinSkills?.['botmux-orchestrate']?.disabled).toBe(true);
  });

  it('round-trips export → serialize → parse → apply into a clean store', () => {
    setPromptOverride('en', 'ai.routing.usage_helpers', 'custom helpers');
    setSkillOverrideBody(SKILL, 'BODY-X');
    invalidateCustomizationCache();
    const json = serializeBundle(exportBundle({ name: 'rt' }));

    // Wipe the store to simulate importing on a fresh machine.
    rmSync(join(tmp, 'customizations'), { recursive: true, force: true });
    invalidateCustomizationCache();
    expect(readCustomizationState()).toEqual({ schemaVersion: 1 });

    const parsed = parseBundle(json);
    const preview = previewBundleImport(parsed);
    expect(preview.summary.adds).toBe(2);
    expect(preview.summary.replaces).toBe(0);

    applyBundle(parsed, 'import');
    invalidateCustomizationCache();
    expect(readCustomizationState().promptOverrides?.en?.['ai.routing.usage_helpers']).toBe('custom helpers');
    expect(readSkillOverrideBody(SKILL)).toBe('BODY-X');
  });

  it('rejects a bundle with a broken placeholder template', () => {
    const bad = JSON.stringify({
      schemaVersion: 1, kind: BUNDLE_KIND,
      promptOverrides: { zh: { 'ai.available_bots.collapsed_line': '只有 {count} 个' } }, // drops {names}
    });
    expect(() => parseBundle(bad)).toThrow(BundleError);
  });

  it('rejects a non-bundle JSON', () => {
    expect(() => parseBundle('{"kind":"something-else"}')).toThrow(/kind/);
    expect(() => parseBundle('not json')).toThrow(/JSON/);
  });

  it('preview marks unchanged vs replace correctly', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'same');
    invalidateCustomizationCache();
    const bundleSame = parseBundle(JSON.stringify({
      schemaVersion: 1, kind: BUNDLE_KIND, promptOverrides: { zh: { 'ai.routing.intro': 'same' } },
    }));
    expect(previewBundleImport(bundleSame).summary.unchanged).toBe(1);

    const bundleDiff = parseBundle(JSON.stringify({
      schemaVersion: 1, kind: BUNDLE_KIND, promptOverrides: { zh: { 'ai.routing.intro': 'different' } },
    }));
    expect(previewBundleImport(bundleDiff).summary.replaces).toBe(1);
  });

  it('preview lists the overrides a replace-import would remove', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'kept-out');
    setConditionalLine('ai.routing.no_visible_output_ok', true);
    setResponseStyle('zh', 'style-zh');
    setResponseStyle('en', 'style-en');
    setSkillOverrideBody(SKILL, 'BODY-OLD');
    setSkillDisabled(SKILL, true);
    setSkillDisabled(BUILTIN_SKILLS[1].name, true);
    invalidateCustomizationCache();
    const bundle = parseBundle(JSON.stringify({
      schemaVersion: 1, kind: BUNDLE_KIND, responseStyle: { en: 'style-en' },
    }));

    const preview = previewBundleImport(bundle);
    const removals = preview.diff.filter((d) => d.action === 'remove');
    expect(removals.map((d) => `${d.kind}:${d.id}${d.locale ? `:${d.locale}` : ''}`).sort()).toEqual([
      'conditional:ai.routing.no_visible_output_ok',
      'prompt:ai.routing.intro:zh',
      'responseStyle:responseStyle:zh',
      `skill:${SKILL}`,
      `skill:${BUILTIN_SKILLS[1].name}`,
    ].sort());
    expect(preview.summary.removes).toBe(5);
    const bodyAndDisabled = removals.find((d) => d.id === SKILL)?.before;
    const disabledOnly = removals.find((d) => d.id === BUILTIN_SKILLS[1].name)?.before;
    expect(bodyAndDisabled).toContain('BODY-OLD');
    expect(disabledOnly).toBeTruthy();
    expect(bodyAndDisabled?.startsWith(disabledOnly!)).toBe(true);

    applyBundle(bundle, 'import');
    invalidateCustomizationCache();
    const after = readCustomizationState();
    expect(after.promptOverrides).toBeUndefined();
    expect(after.conditionalLines).toBeUndefined();
    expect(after.responseStyle).toEqual({ en: 'style-en' });
    expect(after.builtinSkills).toBeUndefined();
  });

  it('preview reports disabled-flag and body changes on a skill the bundle carries', () => {
    setSkillOverrideBody(SKILL, 'BODY-X');
    invalidateCustomizationCache();
    const exported = parseBundle(serializeBundle(exportBundle({ name: 'before-disable' })));
    setSkillDisabled(SKILL, true);
    invalidateCustomizationCache();

    const reenable = previewBundleImport(exported).diff.filter((d) => d.id === SKILL);
    expect(reenable.map((d) => d.action).sort()).toEqual(['remove', 'unchanged']);
    expect(reenable.find((d) => d.action === 'remove')?.before).not.toContain('BODY-X');
    expect(reenable.find((d) => d.action === 'unchanged')?.after).toContain('BODY-X');

    const disableOnly = parseBundle(JSON.stringify({
      schemaVersion: 1, kind: BUNDLE_KIND, builtinSkills: { [SKILL]: { disabled: true } },
    }));
    const dropBody = previewBundleImport(disableOnly).diff.filter((d) => d.id === SKILL);
    expect(dropBody.map((d) => d.action).sort()).toEqual(['remove', 'unchanged']);
    expect(dropBody.find((d) => d.action === 'remove')?.before).toContain('BODY-X');

    applyBundle(exported, 'import');
    invalidateCustomizationCache();
    expect(readCustomizationState().builtinSkills?.[SKILL]?.disabled).toBeUndefined();
    expect(readSkillOverrideBody(SKILL)).toBe('BODY-X');
  });

  it('preview does not list items the bundle carries as removals', () => {
    setPromptOverride('zh', 'ai.routing.intro', 'same');
    setSkillOverrideBody(SKILL, 'BODY-X');
    invalidateCustomizationCache();
    const bundle = parseBundle(serializeBundle(exportBundle({ name: 'self' })));

    const preview = previewBundleImport(bundle);
    expect(preview.summary.removes).toBe(0);
    expect(preview.summary.unchanged).toBe(2);
  });
});
