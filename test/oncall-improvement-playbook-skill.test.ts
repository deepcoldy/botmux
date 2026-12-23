import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, linkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ensurePlaybookSkill, inspectPlaybookSkill } from '../src/services/oncall-improvement/playbook-skill.js';

it('previews without writing, creates a renamed playbook and preserves edits when repeated', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-playbook-'));
  try {
    const preview = inspectPlaybookSkill(root, 'payments-oncall', 'zh');
    expect(preview.relativePath).toBe('.botmux/skills/payments-oncall/SKILL.md');
    expect(existsSync(join(root, '.botmux'))).toBe(false);
    const created = ensurePlaybookSkill(root, 'payments-oncall', 'zh');
    expect(created.created).toBe(true);
    expect(readFileSync(created.path, 'utf8')).toContain('name: payments-oncall');
    writeFileSync(created.path, 'Owner notes');
    expect(ensurePlaybookSkill(root, 'payments-oncall', 'zh').created).toBe(false);
    expect(readFileSync(created.path, 'utf8')).toBe('Owner notes');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('refuses traversal names, symlinked ancestors and a symlinked SKILL.md', () => {
  const root = mkdtempSync(join(tmpdir(), 'oncall-playbook-'));
  try {
    expect(() => ensurePlaybookSkill(root, '../escape', 'en')).toThrow('invalid_playbook_skill_name');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(root, '.botmux'));
    expect(() => ensurePlaybookSkill(root, 'oncall-playbook', 'en')).toThrow('invalid_skill_path');
    expect(existsSync(join(outside, 'skills'))).toBe(false);
    rmSync(join(root, '.botmux'));
    const dir = join(root, '.botmux', 'skills', 'oncall-playbook');
    mkdirSync(dir, { recursive: true });
    const foreign = join(outside, 'SKILL.md');
    writeFileSync(foreign, 'existing');
    symlinkSync(foreign, join(dir, 'SKILL.md'));
    expect(() => ensurePlaybookSkill(root, 'oncall-playbook', 'en')).toThrow('invalid_skill_path');
    expect(() => inspectPlaybookSkill(root, 'oncall-playbook', 'en')).toThrow('invalid_skill_path');
    expect(readFileSync(foreign, 'utf8')).toBe('existing');
    rmSync(join(dir, 'SKILL.md'));
    linkSync(foreign, join(dir, 'SKILL.md'));
    expect(() => ensurePlaybookSkill(root, 'oncall-playbook', 'en')).toThrow('invalid_skill_path');
    expect(() => inspectPlaybookSkill(root, 'oncall-playbook', 'en')).toThrow('invalid_skill_path');
    expect(readFileSync(foreign, 'utf8')).toBe('existing');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
