import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSkillSessionCommand } from '../src/core/skills/cli-session-command.js';
import { builtinSkillEntries, buildBuiltinSkillCatalogBlock } from '../src/skills/injection-mode.js';
import { ensurePluginSkills, ensureSkills } from '../src/skills/installer.js';
import { BUILTIN_SKILLS, DOC_COMMENT_SKILL } from '../src/skills/definitions.js';

const name = 'botmux-doc-comment';

describe('on-demand document comment skill', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-comment-skill-'));
    vi.stubEnv('SESSION_DATA_DIR', join(dir, 'data'));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it('shows the built-in body in an existing session without a manifest', () => {
    const result = runSkillSessionCommand(['show', name], { BOTMUX_SESSION_ID: 'existing-without-manifest' });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(DOC_COMMENT_SKILL);
  });

  it('does not advertise the on-demand skill or install it into CLI skill directories', () => {
    const env = { BOTMUX_SESSION_ID: 'existing-without-manifest' };
    expect(BUILTIN_SKILLS.map(skill => skill.name)).not.toContain(name);
    expect(runSkillSessionCommand(['list'], env).stdout).not.toContain(name);
    const json = runSkillSessionCommand(['list', '--json'], env);
    expect(json.code).toBe(0);
    expect(json.stdout).not.toContain(name);
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: true, chatManagerEnabled: true });
    expect(entries.map(entry => entry.name)).not.toContain(name);
    expect(buildBuiltinSkillCatalogBlock(entries)).not.toContain(name);
    const global = join(dir, 'global');
    const plugin = join(dir, 'plugin');
    ensureSkills('codex', global);
    ensurePluginSkills('claude-code', plugin);
    expect(existsSync(join(global, name))).toBe(false);
    expect(existsSync(join(plugin, 'skills', name))).toBe(false);
  });
});
