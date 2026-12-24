import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { skillRegistryPath } from '../src/core/skills/registry-paths.js';
import { decideDashboardAuth, decideWorkbenchH5Auth } from '../src/dashboard/auth.js';
import { sessionWriteOriginAllowed } from '../src/dashboard/session-write-origin.js';
import {
  installLocalSkill,
  MAX_SKILL_CONTENT_BYTES,
  MAX_SKILL_CONTENT_REQUEST_BYTES,
  readInstalledSkillContent,
  readSkillRegistry,
  saveInstalledSkillContent,
} from '../src/services/skill-registry-store.js';

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf-8');
}

describe('installed skill content read & save service', () => {
  let home: string;
  let src: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-skill-content-home-'));
    src = mkdtempSync(join(tmpdir(), 'botmux-skill-content-src-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  });

  it('reads installed SKILL.md with revision hash, metadata, and source overwrite hint', () => {
    const skillDir = join(src, 'deploy');
    const raw = '---\nname: deploy\ndisplayName: Deploy API\ndescription: Ship services\ntags: [ops, release]\n---\n\n# Deploy\n\nRun checks first.\n';
    write(join(skillDir, 'SKILL.md'), raw);
    installLocalSkill(skillDir, { link: false });

    const res = readInstalledSkillContent('deploy');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.entrypoint).toBe('SKILL.md');
    expect(res.content).toBe(raw);
    expect(res.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(res.sizeBytes).toBe(Buffer.byteLength(raw, 'utf-8'));
    expect(res.editable).toBe(true);
    expect(res.sourceType).toBe('local-copy');
    expect(res.overwriteWarning).toBe('local-copy');
    expect(res.skill.displayName).toBe('Deploy API');
  });

  it('saves updated SKILL.md atomically, syncs frontmatter metadata to registry, and preserves file mode', () => {
    const skillDir = join(src, 'review');
    write(
      join(skillDir, 'SKILL.md'),
      '---\nname: review\ndisplayName: Old Title\ndescription: Old desc\nversion: 1.0.0\ntags: [old]\n---\n\n# Old\n',
    );
    const installed = installLocalSkill(skillDir, { link: true });
    chmodSync(join(installed.rootDir, 'SKILL.md'), 0o640);

    const readBefore = readInstalledSkillContent('review');
    expect(readBefore.ok).toBe(true);
    if (!readBefore.ok) return;
    expect(readBefore.overwriteWarning).toBe('local-link');

    const updatedMarkdown = '---\nname: review\ndescription: Updated review guide\ntags: [code, quality]\n---\n\n# Review Guide\n\n- Check tests\n';
    const saved = saveInstalledSkillContent('review', {
      content: updatedMarkdown,
      expectedRevision: readBefore.revision,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    expect(saved.content).toBe(updatedMarkdown);
    expect(saved.revision).not.toBe(readBefore.revision);
    expect(saved.skill.description).toBe('Updated review guide');
    expect(saved.skill.displayName).toBeUndefined();
    expect(saved.skill.version).toBeUndefined();
    expect(saved.skill.tags).toEqual(['code', 'quality']);

    // File on disk and registry.json both reflect the saved update.
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf-8')).toBe(updatedMarkdown);
    expect(statSync(join(skillDir, 'SKILL.md')).mode & 0o777).toBe(0o640);
    const reg = readSkillRegistry().skills.review;
    expect(reg.description).toBe('Updated review guide');
    expect(reg.displayName).toBeUndefined();
    expect(reg.tags).toEqual(['code', 'quality']);
  });

  it('rejects frontmatter name changes so registry identity cannot drift', () => {
    const skillDir = join(src, 'alpha');
    const original = '---\nname: alpha\ndescription: Alpha skill\n---\n\n# Alpha\n';
    write(join(skillDir, 'SKILL.md'), original);
    installLocalSkill(skillDir, { link: false });

    const before = readInstalledSkillContent('alpha');
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const saved = saveInstalledSkillContent('alpha', {
      content: '---\nname: beta\ndescription: Renamed\n---\n\n# Beta\n',
      expectedRevision: before.revision,
    });
    expect(saved).toMatchObject({
      ok: false,
      error: 'skill_name_immutable',
      expectedName: 'alpha',
      actualName: 'beta',
    });

    const after = readInstalledSkillContent('alpha');
    expect(after.ok).toBe(true);
    if (after.ok) expect(after.content).toBe(original);
  });

  it('detects concurrent external edits via expectedRevision and returns latest content', () => {
    const skillDir = join(src, 'notes');
    write(join(skillDir, 'SKILL.md'), '---\nname: notes\n---\n\n# v1\n');
    const pkg = installLocalSkill(skillDir, { link: false });

    const before = readInstalledSkillContent('notes');
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    const externalText = '---\nname: notes\n---\n\n# v2 from disk\n';
    writeFileSync(join(pkg.rootDir, 'SKILL.md'), externalText, 'utf-8');

    const conflict = saveInstalledSkillContent('notes', {
      content: '---\nname: notes\n---\n\n# stale browser edit\n',
      expectedRevision: before.revision,
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error).toBe('skill_content_conflict');
    expect(conflict.content).toBe(externalText);
    expect(conflict.currentRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(conflict.currentRevision).not.toBe(before.revision);
    expect(readFileSync(join(pkg.rootDir, 'SKILL.md'), 'utf-8')).toBe(externalText);
  });

  it('blocks symlink escape outside the skill root on both read and save', () => {
    const outsideFile = join(src, 'secret.txt');
    write(outsideFile, 'TOP_SECRET_CONTENT');
    const skillDir = join(src, 'escape');
    write(join(skillDir, 'SKILL.md'), '---\nname: escape\n---\n\n# Safe\n');
    const pkg = installLocalSkill(skillDir, { link: false });

    rmSync(join(pkg.rootDir, 'SKILL.md'));
    symlinkSync(outsideFile, join(pkg.rootDir, 'SKILL.md'));

    expect(readInstalledSkillContent('escape')).toEqual({
      ok: false,
      error: 'skill_entrypoint_outside_root',
    });
    expect(saveInstalledSkillContent('escape', { content: '# Overwrite' })).toEqual({
      ok: false,
      error: 'skill_entrypoint_outside_root',
    });
    expect(readFileSync(outsideFile, 'utf-8')).toBe('TOP_SECRET_CONTENT');
  });

  it('rejects empty content, NUL bytes, oversized payloads, and prototype/unknown names', () => {
    const skillDir = join(src, 'check');
    write(join(skillDir, 'SKILL.md'), '---\nname: check\n---\n\n# Check\n');
    installLocalSkill(skillDir, { link: false });

    expect(readInstalledSkillContent('constructor')).toEqual({ ok: false, error: 'skill_not_installed' });
    expect(readInstalledSkillContent('missing-skill')).toEqual({ ok: false, error: 'skill_not_installed' });
    expect(saveInstalledSkillContent('check', { content: '   \n\t  ' })).toEqual({ ok: false, error: 'skill_content_empty' });
    expect(saveInstalledSkillContent('check', { content: 'abc\0def' })).toEqual({ ok: false, error: 'invalid_content' });
    expect(saveInstalledSkillContent('check', { content: 123 })).toEqual({ ok: false, error: 'invalid_content' });
    expect(saveInstalledSkillContent('check', { content: 'a'.repeat(MAX_SKILL_CONTENT_BYTES + 1) })).toEqual({
      ok: false,
      error: 'skill_content_too_large',
      maxBytes: MAX_SKILL_CONTENT_BYTES,
    });
  });

  it('request envelope cap admits every payload the content limit accepts, including worst-case JSON escaping', () => {
    // C0 control bytes serialize as 6-char \u00XX escapes, the densest JSON
    // expansion possible; the UI always sends expectedRevision too.
    const worstCase = '\u0001'.repeat(MAX_SKILL_CONTENT_BYTES);
    const wireBody = JSON.stringify({ content: worstCase, expectedRevision: 'a'.repeat(64) });
    expect(Buffer.byteLength(worstCase, 'utf8')).toBe(MAX_SKILL_CONTENT_BYTES);
    expect(Buffer.byteLength(wireBody, 'utf8')).toBeLessThanOrEqual(MAX_SKILL_CONTENT_REQUEST_BYTES);

    // Quote/newline-heavy markdown (2x escaping) at the exact decoded limit.
    const quoteHeavy = `"\\\n`.repeat(MAX_SKILL_CONTENT_BYTES).slice(0, MAX_SKILL_CONTENT_BYTES);
    const quoteBody = JSON.stringify({ content: quoteHeavy, expectedRevision: 'a'.repeat(64) });
    expect(Buffer.byteLength(quoteHeavy, 'utf8')).toBe(MAX_SKILL_CONTENT_BYTES);
    expect(Buffer.byteLength(quoteBody, 'utf8')).toBeLessThanOrEqual(MAX_SKILL_CONTENT_REQUEST_BYTES);
  });

  it('marks remote-sourced skills with remote overwrite warning and bundled skills as read-only', () => {
    const skillDir = join(src, 'bundled-one');
    write(join(skillDir, 'SKILL.md'), '---\nname: bundled-one\n---\n\n# Bundled\n');
    const remoteDir = join(src, 'remote-one');
    write(join(remoteDir, 'SKILL.md'), '---\nname: remote-one\n---\n\n# Remote\n');

    write(
      skillRegistryPath(),
      JSON.stringify({
        schemaVersion: 1,
        skills: {
          'bundled-one': {
            id: 'bundled-one',
            name: 'bundled-one',
            tags: [],
            rootDir: skillDir,
            entrypoint: 'SKILL.md',
            source: { type: 'bundled', packageName: 'botmux' },
          },
          'remote-one': {
            id: 'remote-one',
            name: 'remote-one',
            tags: [],
            rootDir: remoteDir,
            entrypoint: 'SKILL.md',
            source: { type: 'github', owner: 'acme', repo: 'skills', path: 'remote-one' },
          },
        },
      }),
    );

    const bundledRead = readInstalledSkillContent('bundled-one');
    expect(bundledRead.ok).toBe(true);
    if (bundledRead.ok) {
      expect(bundledRead.editable).toBe(false);
      expect(bundledRead.readOnlyReason).toBe('bundled_read_only');
    }
    expect(saveInstalledSkillContent('bundled-one', { content: '# Hack' })).toEqual({
      ok: false,
      error: 'bundled_read_only',
    });

    const remoteRead = readInstalledSkillContent('remote-one');
    expect(remoteRead.ok).toBe(true);
    if (remoteRead.ok) {
      expect(remoteRead.editable).toBe(true);
      expect(remoteRead.overwriteWarning).toBe('remote');
    }
  });

  it('keeps /api/skills/:name/content fail-closed under publicReadOnly, H5 auth, and cross-origin writes', () => {
    const path = '/api/skills/deploy/content';
    expect(decideDashboardAuth({
      method: 'GET',
      pathname: path,
      hasTokenParam: false,
      presentedToken: undefined,
      activeToken: 'tok-secret',
      publicReadOnly: true,
    }).kind).toBe('deny401');
    expect(decideDashboardAuth({
      method: 'PUT',
      pathname: path,
      hasTokenParam: false,
      presentedToken: undefined,
      activeToken: 'tok-secret',
      publicReadOnly: true,
    }).kind).toBe('deny401');
    expect(decideWorkbenchH5Auth({ method: 'GET', pathname: path }).kind).toBe('deny401');
    expect(decideWorkbenchH5Auth({ method: 'PUT', pathname: path }).kind).toBe('deny401');
    expect(sessionWriteOriginAllowed({
      method: 'PUT',
      headers: { host: '127.0.0.1:3847', origin: 'https://evil.example' },
    } as any, path)).toBe(false);
    expect(sessionWriteOriginAllowed({
      method: 'PUT',
      headers: { host: '127.0.0.1:3847', origin: 'http://127.0.0.1:3847' },
    } as any, path)).toBe(true);
  });
});
