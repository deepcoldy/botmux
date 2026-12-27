import { setSkillOverrideBody, setSkillDisabled } from '../src/services/customization-store.js';
import { runCustomizeCommand } from '../src/core/skills/customize-command.js';
import { parseAskQuestionsFile } from '../src/core/ask-args.js';
import { parseAskFormValues } from '../src/core/ask-form.js';
import { SEND_SKILL } from '../src/skills/definitions.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { resolveSessionId, runSkillSessionCommand } from '../src/core/skills/cli-session-command.js';
import { writeSessionSkillManifest } from '../src/core/skills/manifest-store.js';
import {
  filterAvailableSessionSkills,
  formatUnavailableSkillDiagnostic,
  repairGuidanceForSkill,
} from '../src/core/skills/source-health.js';
import { resolveSessionSkillManifest } from '../src/core/skills/session-resolver.js';
import { snapshotSessionSkills } from '../src/core/skills/snapshot.js';
import type { SessionSkillManifest } from '../src/core/skills/types.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { resolvePluginSkillPackages } from '../src/core/plugins/skills.js';
import { builtinSkillEntries } from '../src/skills/injection-mode.js';
import { whiteboardEnabled } from '../src/services/whiteboard-store.js';
import { workflowSessionKind } from '../src/workflows/session-kind.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

interface JsonSkill {
  name: string;
  description: string;
  source: Record<string, string>;
  tags: string[];
  version: string | null;
  priorityReason: string;
  snapshot: boolean;
}

interface JsonSkillList {
  sessionId: string | null;
  delivery: string | null;
  generatedAt: string | null;
  skills: JsonSkill[];
  diagnostics: Array<{ level: string; code: string; skillName?: string; message: string }>;
}

function parseListJson(stdout: string): JsonSkillList {
  return JSON.parse(stdout) as JsonSkillList;
}

describe('botmux skill session command', () => {
  let dataDir: string;
  let skillDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-skill-data-'));
    skillDir = mkdtempSync(join(tmpdir(), 'botmux-skill-dir-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    write(join(skillDir, 'SKILL.md'), '# Deploy');
    write(join(skillDir, 'references', 'release.md'), '# Release');
    writeSessionSkillManifest({
      sessionId: 's1',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: [{
        id: 'deploy',
        name: 'deploy',
        description: 'Deploy services',
        tags: [],
        rootDir: skillDir,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: skillDir },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-06-14T00:00:00.000Z',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(skillDir, { recursive: true, force: true });
  });

  it('lists skills from the current session manifest', () => {
    expect(runSkillSessionCommand(['list'], { BOTMUX_SESSION_ID: 's1' }).stdout).toContain('deploy');
  });

  it('shows SKILL.md entrypoint', () => {
    expect(runSkillSessionCommand(['show', 'deploy'], { BOTMUX_SESSION_ID: 's1' }).stdout).toContain('# Deploy');
  });

  it('renders botmux-send from the explicit per-session reply style env', () => {
    const result = runSkillSessionCommand(['show', 'botmux-send'], {
      BOTMUX_SESSION_ID: 's1',
      BOTMUX_LARK_APP_ID: 'app-1',
      BOTMUX_REPLY_STYLE: JSON.stringify({ recipes: false, layout: false }),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('name: botmux-send');
    expect(result.stdout).not.toContain('可选排版配方');
    expect(result.stdout).not.toContain('结果摘要');
    expect(result.stdout).not.toContain('--layout');
  });

  it('renders the default guide outside an injected session even with a stale ambient style', () => {
    const result = runSkillSessionCommand(['show', 'botmux-send'], {
      BOTMUX_REPLY_STYLE: JSON.stringify({ recipes: false, layout: false }),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('可选排版配方');
    expect(result.stdout).toContain('--layout result');
  });

  it('loads the advertised send references without a manifest and rejects non-resource paths', () => {
    const guide = runSkillSessionCommand(['show', 'botmux-send'], {}).stdout;
    const list = runSkillSessionCommand(['resources', 'botmux-send'], {});
    expect(list.code).toBe(0);
    expect(guide.length).toBeLessThan(SEND_SKILL.length / 2);
    for (const file of list.stdout.trim().split('\n')) {
      expect(guide).toContain(file);
      const ref = runSkillSessionCommand(['read', 'botmux-send', file], {});
      expect(ref.code).toBe(0);
      expect(ref.stdout.trim()).not.toBe('');
      expect(guide).not.toContain(ref.stdout.trim());
    }
    for (const path of ['../media.md', '/etc/passwd', 'constructor', '__proto__']) {
      expect(runSkillSessionCommand(['read', 'botmux-send', path], {})).toMatchObject({ code: 1, stdout: '' });
    }
  });

  it('applies the same layout snapshot to the guide and flag reference', () => {
    const read = (env: Record<string, string>) =>
      runSkillSessionCommand(['read', 'botmux-send', 'flags.md'], env).stdout;
    const stale = { BOTMUX_REPLY_STYLE: '{"layout":false}' };
    expect(read(stale)).toContain('--layout');
    expect(read({ ...stale, BOTMUX_SESSION_ID: 's', BOTMUX_LARK_APP_ID: 'app' })).not.toContain('--layout');
  });

  it.each(['BOTMUX_CODEX_COMMENTARY_SUPPORTED', 'BOTMUX_ANTIGRAVITY_COMMENTARY_SUPPORTED'])(
    'selects card-aware guidance only for enabled %s', key => {
      const show = (value: string) => runSkillSessionCommand(['show', 'botmux-send'], { [key]: value }).stdout;
      expect(show('1')).not.toEqual(show('0'));
      expect(show('0')).toEqual(runSkillSessionCommand(['show', 'botmux-send'], {}).stdout);
    });

  it('exports a self-contained template that survives override round-trip and respects disable', () => {
    vi.stubEnv('BOTMUX_XPI_ENABLED', 'false');
    const exported = runCustomizeCommand(['skill', 'show', 'botmux-send']);
    expect(exported.code).toBe(0);
    const template = exported.stdout;
    // The export is the complete inlined template, not the compact guide and
    // not the raw fragment table: it carries the dynamic layout chapter/row
    // and the when-to-send list, but no virtual resource index.
    expect(template).toContain('可选语义卡头');
    const layoutRow = '| `--layout <result\\|progress\\|risk\\|blocked\\|handoff>` | 可选语义卡头；只用于关键节点 |';
    expect(template.split(layoutRow).length - 1).toBe(1);
    const flagsStart = template.indexOf('\n## 参数');
    expect(flagsStart).toBeGreaterThan(0);
    expect(template.indexOf(layoutRow)).toBeGreaterThan(flagsStart);
    expect(template.slice(0, flagsStart)).not.toContain(layoutRow);
    expect(template).toContain('## 什么时候不用');
    expect(template).not.toContain('## 按需查阅');
    // XPI is off by default in this env: the experimental --as section is
    // gated out of the export so an override cannot bypass the gating.
    expect(template).not.toContain('对方正在执行任务时');
    expect(template).not.toContain('--as independent');

    // Export → save as override → session show must preserve the same
    // self-contained body (override bypasses the factory renderer).
    setSkillOverrideBody('botmux-send', template);
    const shown = runSkillSessionCommand(['show', 'botmux-send'], {}).stdout;
    expect(shown.trim()).toBe(template.trim());
    expect(shown).toContain('可选语义卡头');
    expect(shown).toContain('--layout <result');
    expect(shown).not.toContain('对方正在执行任务时');
    expect(runSkillSessionCommand(['resources', 'botmux-send'], {}).stdout.trim()).toBe('');
    expect(runSkillSessionCommand(['read', 'botmux-send', 'cards.md'], {}).code).not.toBe(0);

    setSkillOverrideBody('botmux-send', '# Local guide');
    expect(runSkillSessionCommand(['show', 'botmux-send'], {}).stdout.trim()).toBe('# Local guide');
    setSkillDisabled('botmux-send', true);
    expect(runSkillSessionCommand(['show', 'botmux-send'], {}).code).not.toBe(0);
    expect(runSkillSessionCommand(['read', 'botmux-send', 'cards.md'], {}).code).not.toBe(0);
  });

  it('carries recipe style through export → override → show instead of resurrecting factory recipes', () => {
    vi.stubEnv('BOTMUX_XPI_ENABLED', 'false');
    vi.stubEnv('BOTMUX_REPLY_STYLE', JSON.stringify({ recipes: false }));
    const exported = runCustomizeCommand(['skill', 'show', 'botmux-send']);
    expect(exported.stdout).not.toContain('可选排版配方');
    expect(exported.stdout).not.toContain('结果摘要');
    // Save the exported body as an override; the override path bypasses the
    // factory renderer, so the exported recipe decision must be self-contained.
    setSkillOverrideBody('botmux-send', exported.stdout);
    const shown = runSkillSessionCommand(['show', 'botmux-send'], {}).stdout;
    expect(shown.trim()).toBe(exported.stdout.trim());
    expect(shown).not.toContain('可选排版配方');
    expect(shown).not.toContain('结果摘要');
  });

  it('accepts skip, custom text, defaults and multiple choices in the shipped ask form', () => {
    const guide = runSkillSessionCommand(['show', 'botmux-ask'], {}).stdout;
    const json = guide.match(/```json\n(\[[\s\S]*?\])\n```/)![1];
    const questions = parseAskQuestionsFile(json);
    const [first, , multi] = questions;
    const selected = multi.options.slice(0, 2).map(o => o.key);
    expect(parseAskFormValues(questions, { q0: 'skip', q1: 'custom', q2: selected }))
      .toEqual({ answers: [['skip'], [], selected, []], inputs: [null, 'custom', null, null] });
    expect(parseAskFormValues(questions, { q0: first.defaultSelectedKeys, q2: ['skip'] })?.answers)
      .toEqual([first.defaultSelectedKeys, [], ['skip'], []]);
    expect(parseAskFormValues(questions, {})).toBeNull();
  });

  it('reads relative resources', () => {
    expect(runSkillSessionCommand(['read', 'deploy', 'references/release.md'], { BOTMUX_SESSION_ID: 's1' }).stdout).toContain('# Release');
  });

  it('enumerates an empty resource set for an in-memory built-in without a session manifest', () => {
    const result = runSkillSessionCommand(['resources', 'botmux-history'], {
      BOTMUX_SESSION_ID: 'missing-session',
    });
    expect(result).toEqual({ code: 0, stdout: '\n', stderr: '' });
  });

  it('reports that in-memory built-ins have no readable sidecar resources', () => {
    const result = runSkillSessionCommand(['read', 'botmux-history', 'references/demo.md'], {
      BOTMUX_SESSION_ID: 'missing-session',
    });
    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr: 'built-in skill botmux-history has no resources\n',
    });
  });

  it('refuses to run without a session id', () => {
    expect(runSkillSessionCommand(['list'], {}).stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('reports a corrupt manifest as unreadable, not not-found', () => {
    write(join(dataDir, 'skill-manifests', 'broken.json'), '{ nope');
    const res = runSkillSessionCommand(['show', 'deploy'], { BOTMUX_SESSION_ID: 'broken' });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('corrupt');
    expect(res.stderr).not.toContain('not found');
  });

  it('reports a present-but-unreadable manifest as unreadable (exit 1), for any uid', () => {
    // EISDIR stands in for a permission fault: root bypasses mode bits, so a
    // chmod-000 file would be readable exactly where the daemon runs.
    mkdirSync(join(dataDir, 'skill-manifests', 'locked.json'), { recursive: true });
    const res = runSkillSessionCommand(['show', 'deploy'], { BOTMUX_SESSION_ID: 'locked' });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('exists but is unreadable');
    expect(res.stderr).toContain('EISDIR');
    expect(res.stderr).not.toContain('not found');
  });

  it.each([
    [['--help']],
    [['-h']],
    [['help']],
    [['list', '--help']],
    [['show', '--help']],
    [['show', '-h']],
    [['resources', '--help']],
    [['read', 'deploy', '--help']],
  ])('prints usage for %j without needing a session id or manifest', (args) => {
    for (const env of [{}, { BOTMUX_SESSION_ID: 'absent' }, { BOTMUX_SESSION_ID: 's1' }]) {
      const res = runSkillSessionCommand(args, env);
      expect(res.code).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toMatch(/^usage:/);
    }
  });

  it('keeps first-position help as the help command even when a skill is named help', () => {
    const helpSkillDir = mkdtempSync(join(tmpdir(), 'botmux-skill-help-named-'));
    write(join(helpSkillDir, 'SKILL.md'), '# Help skill');
    writeSessionSkillManifest({
      sessionId: 's-help',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: [{
        id: 'help',
        name: 'help',
        description: 'A skill literally named help',
        tags: [],
        rootDir: helpSkillDir,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: helpSkillDir },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-06-14T00:00:00.000Z',
    });
    try {
      const helpCmd = runSkillSessionCommand(['help'], { BOTMUX_SESSION_ID: 's-help' });
      expect(helpCmd).toMatchObject({ code: 0, stderr: '' });
      expect(helpCmd.stdout).toMatch(/^usage:/);

      // Second-position help is a skill name, not the help command: the boundary
      // must stay at args[0] and never widen to args.includes('help').
      const shown = runSkillSessionCommand(['show', 'help'], { BOTMUX_SESSION_ID: 's-help' });
      expect(shown.code).toBe(0);
      expect(shown.stderr).toBe('');
      expect(shown.stdout).toContain('# Help skill');
      expect(shown.stdout).not.toMatch(/^usage:/);

      const read = runSkillSessionCommand(['read', 'help', 'SKILL.md'], { BOTMUX_SESSION_ID: 's-help' });
      expect(read.code).toBe(0);
      expect(read.stderr).toBe('');
      expect(read.stdout).toContain('# Help skill');
    } finally {
      rmSync(helpSkillDir, { recursive: true, force: true });
    }
  });

  it('still reports a genuinely absent manifest as not found', () => {
    const res = runSkillSessionCommand(['show', 'deploy'], { BOTMUX_SESSION_ID: 'absent' });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('manifest not found');
  });

  it.each([
    '../../etc/foo',
    '../other',
    '.',
    '..',
    's1\0evil',
    's1\\evil',
    's1\n',
    '   ',
    'x'.repeat(257),
  ])('fails closed with invalid BOTMUX_SESSION_ID for %j without reading outside JSON files', (badId) => {
    // Plant a valid JSON file at <dataDir>/other.json that ../other would hit if unguarded.
    write(join(dataDir, 'other.json'), JSON.stringify({
      sessionId: '../other',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: [{
        id: 'leaked',
        name: 'leaked',
        description: 'Should never be read',
        tags: [],
        rootDir: skillDir,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: skillDir },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-06-14T00:00:00.000Z',
    }));

    for (const args of [['list'], ['list', '--json'], ['show', 'deploy'], ['show', 'botmux-send'], ['read', 'deploy', 'SKILL.md'], ['resources', 'deploy']]) {
      const res = runSkillSessionCommand(args, { BOTMUX_SESSION_ID: badId });
      expect(res.code, `${JSON.stringify(args)} with ${JSON.stringify(badId)}`).toBe(2);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('invalid BOTMUX_SESSION_ID\n');
    }
  });

  it('reports a manifest with mismatched sessionId or non-object JSON as corrupt (exit 1)', () => {
    write(join(dataDir, 'skill-manifests', 'mismatch.json'), JSON.stringify({
      sessionId: 'some-other-session',
      prioritySkills: [],
      diagnostics: [],
    }));
    const mismatch = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'mismatch' });
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toBe('');
    expect(mismatch.stderr).toContain('corrupt');

    write(join(dataDir, 'skill-manifests', 'array-json.json'), '["not", "a", "manifest"]');
    const arr = runSkillSessionCommand(['list'], { BOTMUX_SESSION_ID: 'array-json' });
    expect(arr.code).toBe(1);
    expect(arr.stdout).toBe('');
    expect(arr.stderr).toContain('corrupt');
  });
});

describe('botmux skill list --json', () => {
  let dataDir: string;
  let skillDir: string;
  const ENV = { BOTMUX_SESSION_ID: 's1' };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-skill-json-data-'));
    skillDir = mkdtempSync(join(tmpdir(), 'botmux-skill-json-dir-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    write(join(skillDir, 'SKILL.md'), '# Deploy');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(skillDir, { recursive: true, force: true });
  });

  function seedManifest(overrides: Partial<SessionSkillManifest> = {}): void {
    writeSessionSkillManifest({
      sessionId: 's1',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      delivery: 'prompt',
      prioritySkills: [{
        id: 'deploy',
        name: 'deploy',
        description: 'Deploy services',
        tags: ['ops', 'release'],
        version: '1.2.3',
        rootDir: skillDir,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: skillDir },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-06-14T00:00:00.000Z',
      ...overrides,
    });
  }

  it('emits one parseable JSON object with safe metadata and built-ins', () => {
    seedManifest();
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    expect(parsed).toMatchObject({
      sessionId: 's1',
      delivery: 'prompt',
      generatedAt: '2026-06-14T00:00:00.000Z',
      diagnostics: [],
    });
    expect(parsed.skills.find((skill) => skill.name === 'deploy')).toEqual({
      name: 'deploy',
      description: 'Deploy services',
      source: { type: 'user' },
      tags: ['ops', 'release'],
      version: '1.2.3',
      priorityReason: 'bot:include',
      snapshot: false,
    });
    const builtin = parsed.skills.find((skill) => skill.name === 'botmux-send');
    expect(builtin?.source).toEqual({ type: 'builtin' });
    expect(builtin?.priorityReason).toBe('builtin');
  });

  it('handles an empty user skill list, keeping built-ins and empty diagnostics', () => {
    seedManifest({ prioritySkills: [], diagnostics: [] });
    const parsed = parseListJson(runSkillSessionCommand(['list', '--json'], ENV).stdout);
    expect(parsed.skills.length).toBeGreaterThan(0);
    expect(parsed.skills.every((skill) => skill.source.type === 'builtin')).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
  });

  it('lists built-ins as JSON when the session has no user manifest', () => {
    const parsed = parseListJson(runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'absent' }).stdout);
    expect(parsed.delivery).toBeNull();
    expect(parsed.generatedAt).toBeNull();
    expect(parsed.skills.some((skill) => skill.name === 'botmux-send')).toBe(true);
    expect(parsed.skills.every((skill) => skill.source.type === 'builtin')).toBe(true);
  });

  it('includes diagnostics with host paths redacted', () => {
    const storePath = join(dataDir, 'skills', 'store', 'deploy');
    seedManifest({
      diagnostics: [
        { level: 'warn', code: 'skill_source_missing', skillName: 'deploy', message: `skill "deploy" skipped: source unavailable at ${skillDir}.` },
        { level: 'error', code: 'skill_snapshot_untrusted_source', message: `skill "deploy" was not snapshotted: ${storePath} is not trusted` },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics[0]).toMatchObject({ level: 'warn', code: 'skill_source_missing', skillName: 'deploy' });
    expect(parsed.diagnostics[0].message).toBe('skill "deploy" skipped: source unavailable at <path>.');
    expect(parsed.diagnostics[1]).toMatchObject({ level: 'error', code: 'skill_snapshot_untrusted_source' });
    expect(parsed.diagnostics[1].message).toBe('skill "deploy" was not snapshotted: <path> is not trusted');
    expect(res.stdout).not.toContain(skillDir);
    expect(res.stdout).not.toContain(dataDir);
    expect(res.stdout).not.toContain(storePath);
  });

  it('prevents short workingDir prefixes from shadowing longer rootDir paths and absorbs subpaths', () => {
    const aliceHome = '/home/alice';
    const deployRoot = '/home/alice/.botmux/skills/store/deploy';
    seedManifest({
      workingDir: aliceHome,
      prioritySkills: [{
        id: 'deploy',
        name: 'deploy',
        description: 'Deploy services',
        tags: [],
        rootDir: deployRoot,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: deployRoot },
        priorityReason: 'bot:include',
      }],
      diagnostics: [
        {
          level: 'error',
          code: 'skill_snapshot_untrusted_source',
          skillName: 'deploy',
          message: `copy failed for ${deployRoot}, ${deployRoot}/secret/key.pem, and ${aliceHome}/secret/key.pem inside ${aliceHome}.`,
        },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics[0].message).toBe('copy failed for <path>, <path>, and <path> inside <path>.');
    expect(res.stdout).not.toContain('/home/alice');
    expect(res.stdout).not.toContain('.botmux');
    expect(res.stdout).not.toContain('secret/key.pem');
    expect(res.stdout).not.toContain('<path>/');
  });

  it('does not corrupt prose from git/github relative paths and preserves URLs and slash commands', () => {
    seedManifest({
      workingDir: '/repo',
      prioritySkills: [
        {
          id: 'git-skill',
          name: 'git-skill',
          description: 'Git skill',
          tags: [],
          rootDir: '/home/alice/.botmux/skills/store/git-skill',
          entrypoint: 'SKILL.md',
          source: { type: 'git', url: 'https://git.example.com/acme/private.git', path: 'skills', ref: 'main' },
          priorityReason: 'bot:include',
        },
        {
          id: 'gh-skill',
          name: 'gh-skill',
          description: 'GitHub skill',
          tags: [],
          rootDir: '/home/alice/.botmux/skills/store/gh-skill',
          entrypoint: 'SKILL.md',
          source: { type: 'github', owner: 'acme', repo: 'skills', path: 'deploy', ref: 'v1' },
          priorityReason: 'bot:include',
        },
      ],
      diagnostics: [
        {
          level: 'warn',
          code: 'empty_priority_skill_set',
          message: 'No skills matched bot skill policy for deploy; see https://github.com/acme/skills or http://example.org/repo and run /workflow or /compact (or "/workflow").',
        },
        {
          level: 'error',
          code: 'git_fetch_failed',
          message: 'clone failed for https://git.example.com/acme/private.git while checking https://github.com/acme/skills',
        },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics[0].message).toBe(
      'No skills matched bot skill policy for deploy; see https://github.com/acme/skills or http://example.org/repo and run /workflow or /compact (or "/workflow").',
    );
    expect(parsed.diagnostics[1].message).toBe(
      'clone failed for <path> while checking https://github.com/acme/skills',
    );
    expect(res.stdout).not.toContain('git.example.com');
    expect(res.stdout).not.toContain('https:<path>');
  });

  it('redacts file URIs, home paths, Windows drives, UNC, upward relative paths, and quoted paths with spaces', () => {
    seedManifest({
      workingDir: '/Users/alice',
      diagnostics: [
        { level: 'warn', code: 'd1', message: 'uri file:///Users/alice/skills/deploy.md failed.' },
        { level: 'warn', code: 'd2', message: 'home ~/.botmux/skills/deploy and ~/Users/alice/secret denied' },
        { level: 'warn', code: 'd3', message: 'win C:/Users/alice/skills/deploy and D:\\repo\\secret\\key.pem denied' },
        { level: 'warn', code: 'd4', message: 'unc \\\\host\\share\\skills\\deploy denied' },
        { level: 'warn', code: 'd5', message: 'rel ../secret/key.pem and ..\\..\\private\\token denied' },
        { level: 'warn', code: 'd6', message: 'quoted "/Users/alice/Library/Application Support/lark-cli" and \'C:\\Program Files\\Acme Tool\\SKILL.md\' denied' },
        { level: 'warn', code: 'd7', message: 'posix /var/lib/botmux/token.json and /etc denied; keep /workflow and /compact' },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics.map((d) => d.message)).toEqual([
      'uri <path> failed.',
      'home <path> and <path> denied',
      'win <path> and <path> denied',
      'unc <path> denied',
      'rel <path> and <path> denied',
      'quoted "<path>" and \'<path>\' denied',
      'posix <path> and <path> denied; keep /workflow and /compact',
    ]);
    for (const leaked of ['file://', '/Users/alice', 'C:', 'D:', '\\\\host', '../', '..\\', 'Application Support', 'lark-cli', 'Program Files', '/var/lib', '/etc', '~<path>']) {
      expect(res.stdout).not.toContain(leaked);
    }
  });

  it('redacts unquoted space-bearing paths and SCP/non-HTTP git URLs in real diagnostic shapes', () => {
    // The real skill_source_missing formatter embeds sourcePath UNQUOTED
    // (`at ${sourcePath}.`); spaced home / Program Files paths and SCP or
    // ssh:// source addresses must still be fully redacted. The generic token
    // rules stop at whitespace and only cover http(s) URL preservation.
    seedManifest({
      workingDir: '/repo',
      diagnostics: [
        {
          level: 'warn', code: 'skill_source_missing', skillName: 'spaced-mac',
          message: 'skill "spaced-mac" (local-link) skipped: source unavailable (missing_root: ENOENT) at /Users/Alice/Library/Application Support/Some Skill/foo. Reinstall or run doctor.',
        },
        {
          level: 'warn', code: 'skill_source_missing', skillName: 'spaced-linux',
          message: 'skipped at /home/alice/My Skills/deploy/SKILL.md because missing',
        },
        {
          level: 'warn', code: 'skill_source_missing', skillName: 'spaced-win',
          message: 'skill "spaced-win" (local-link) skipped: source unavailable (missing_root: ENOENT) at D:\\Program Files\\Acme Tool\\SKILL.md. Repair it.',
        },
        {
          level: 'error', code: 'git_fetch_failed',
          message: 'git fetch failed: fatal: unable to access git@git.internal.example:team/secret-skill.git/ : Could not read from remote repository.',
        },
        {
          level: 'error', code: 'git_fetch_failed',
          message: 'clone failed for ssh://git@git.internal.example/team/secret-skill.git while fetching',
        },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics.map((d) => d.message)).toEqual([
      'skill "spaced-mac" (local-link) skipped: source unavailable (missing_root: ENOENT) at <path>. Reinstall or run doctor.',
      'skipped at <path> because missing',
      'skill "spaced-win" (local-link) skipped: source unavailable (missing_root: ENOENT) at <path>. Repair it.',
      'git fetch failed: fatal: unable to access <path> : Could not read from remote repository.',
      'clone failed for <path> while fetching',
    ]);
    for (const leaked of [
      '/Users/Alice', 'Alice', 'Application Support', 'Some Skill',
      '/home/alice', 'My Skills', 'deploy/SKILL.md',
      'D:', 'Program Files', 'Acme Tool',
      'git.internal.example', 'git@', 'ssh://',
    ]) {
      expect(res.stdout).not.toContain(leaked);
    }
  });

  it('fully redacts final path components that contain spaces through the real preflight → manifest → skill list chain', () => {
    const cases = [
      { name: 'spaced-final-posix-skills', path: '/home/alice/My Skills', leaks: ['/home/alice', 'My Skills', 'Skills'] },
      { name: 'spaced-final-posix-support', path: '/Users/Alice/Library/Application Support', leaks: ['/Users/Alice', 'Application Support', 'Support'] },
      { name: 'spaced-final-win-program', path: 'D:\\Program Files', leaks: ['D:', 'Program Files', 'Files'] },
      { name: 'spaced-final-posix-confidential', path: '/home/alice/Acme Confidential Plans', leaks: ['/home/alice', 'Acme', 'Confidential', 'Plans'] },
      { name: 'spaced-final-win-confidential', path: 'D:\\Acme Confidential Plans', leaks: ['D:', 'Acme', 'Confidential', 'Plans'] },
      { name: 'spaced-final-file-uri', path: 'file:///home/alice/Acme Confidential Plans', leaks: ['file://', '/home/alice', 'Acme', 'Confidential', 'Plans'] },
    ];
    const preflight = filterAvailableSessionSkills({
      sessionId: 'spaced-final-e2e',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: cases.map(({ name, path }) => ({
        id: name,
        name,
        description: name,
        tags: [],
        rootDir: path,
        entrypoint: 'SKILL.md',
        source: { type: 'local-link' as const, path },
        priorityReason: 'bot:include',
      })),
      diagnostics: [],
      generatedAt: '2026-12-04T00:00:00.000Z',
    });
    expect(preflight.availableSkills).toHaveLength(0);
    expect(preflight.unavailableSkills).toHaveLength(cases.length);
    writeSessionSkillManifest(preflight.manifest);
    const res = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'spaced-final-e2e' });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics).toHaveLength(cases.length);
    const diagnosticText = parsed.diagnostics.map((d) => d.message).join('\n');
    preflight.unavailableSkills.forEach((entry, i) => {
      const expected = formatUnavailableSkillDiagnostic({ ...entry, sourcePath: '<path>' });
      expect(parsed.diagnostics[i].message).toBe(expected);
      expect(parsed.diagnostics[i].message).toContain('at <path>. ');
      expect(parsed.diagnostics[i].message.endsWith(repairGuidanceForSkill(entry))).toBe(true);
    });
    for (const { leaks } of cases) {
      for (const leak of leaks) {
        expect(diagnosticText).not.toContain(leak);
        expect(res.stdout).not.toContain(leak);
      }
    }
  });

  it('keeps redaction complete when several components contain spaces and preserves guidance', () => {
    // R4 hardening on top of the author's R3 fix: a path with spaces in MORE
    // than one component (`/data00/work trees/my project/Acme Plans`) must be
    // claimed whole by the context-anchored final rule before the unanchored
    // intermediate rule can grab a strict inner word and leave the final tail
    // (`Plans`); and the user-source guidance containing a `package/source`
    // slash must survive the greedy spaced-component matching.
    const multiSpacePath = '/data00/work trees/my project/Acme Plans';
    const multiSpaceMessage = formatUnavailableSkillDiagnostic({
      name: 'proj-skill',
      sourceType: 'project',
      reason: 'missing_root',
      detail: 'ENOENT',
      sourcePath: multiSpacePath,
    } as never);
    const userGuidancePath = '/Users/Alice/Library/Application Support';
    const userMessage = formatUnavailableSkillDiagnostic({
      name: 'user-skill',
      sourceType: 'user',
      reason: 'missing_root',
      detail: 'ENOENT',
      sourcePath: userGuidancePath,
    } as never);
    seedManifest({
      prioritySkills: [],
      diagnostics: [
        { level: 'warn', code: 'skill_source_missing', skillName: 'proj', message: multiSpaceMessage },
        { level: 'warn', code: 'skill_source_missing', skillName: 'user', message: userMessage },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    const [projOut, userOut] = parsed.diagnostics.map((d) => d.message);
    expect(projOut).toContain('at <path>.');
    expect(projOut).not.toContain('Plans');
    expect(projOut).not.toContain('Acme');
    expect(projOut).not.toContain('work trees');
    expect(projOut).toContain('Restore the project Skill directory');
    expect(userOut).toContain('at <path>.');
    expect(userOut).not.toContain('Support');
    expect(userOut).toContain('Repair or reinstall the package/source directory that provides "user-skill"');
    expect(userOut).toContain('then restart the session.');
    expect(res.stdout).not.toContain('Acme Plans');
  });

  it('redacts multi-spaced source paths and dot/word-boundary tails through the real preflight → manifest chain', () => {
    const cases = [
      { name: 'spaced-multi-win', path: 'D:\\Program Files\\Acme Tool\\Confidential Plans' },
      { name: 'spaced-multi-posix', path: '/work trees/my project/Confidential Plans' },
      { name: 'spaced-multi-uri', path: 'file:///D:/Program Files/Acme Tool/Confidential Plans' },
      { name: 'spaced-multi-dot', path: '/home/alice/Acme Corp. Confidential Plans' },
      { name: 'spaced-multi-words', path: '/home/alice/one two three four five six seven eight' },
    ];
    const preflight = filterAvailableSessionSkills({
      sessionId: 'spaced-multi-e2e',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: cases.map(({ name, path }) => ({
        id: name,
        name,
        description: name,
        tags: [],
        rootDir: path,
        entrypoint: 'SKILL.md',
        source: { type: 'local-link' as const, path },
        priorityReason: 'bot:include',
      })),
      diagnostics: [],
      generatedAt: '2026-12-04T00:00:00.000Z',
    });
    expect(preflight.availableSkills).toHaveLength(0);
    expect(preflight.unavailableSkills).toHaveLength(cases.length);
    expect(preflight.manifest.redactionCandidates).toEqual(expect.arrayContaining(cases.map(({ path }) => path)));
    writeSessionSkillManifest(preflight.manifest);
    const res = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'spaced-multi-e2e' });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics).toHaveLength(cases.length);
    preflight.unavailableSkills.forEach((entry, i) => {
      const expected = formatUnavailableSkillDiagnostic({ ...entry, sourcePath: '<path>' });
      expect(parsed.diagnostics[i].message).toBe(expected);
      expect(parsed.diagnostics[i].message).toContain('at <path>. ');
      expect(parsed.diagnostics[i].message.endsWith(repairGuidanceForSkill(entry))).toBe(true);
    });
    const serialized = JSON.stringify(parsed);
    for (const { path } of cases) expect(serialized).not.toContain(path);
    for (const leak of ['Acme', 'Confidential', 'Plans', 'Program Files', 'work trees', 'my project', 'seven eight', 'Corp.', 'file://', 'D:']) {
      expect(serialized).not.toContain(leak);
    }
    expect(parsed).not.toHaveProperty('redactionCandidates');
    expect(serialized).not.toContain('redactionCandidates');
    const textRes = runSkillSessionCommand(['list'], { BOTMUX_SESSION_ID: 'spaced-multi-e2e' });
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).not.toContain('redactionCandidates');
    expect(textRes.stdout).not.toContain('Acme');
  });

  it('falls back to generic multi-spaced path rules for an old manifest without redaction candidates', () => {
    const paths = [
      'D:\\Program Files\\Acme Tool\\Confidential Plans',
      '/work trees/my project/Confidential Plans',
      'file:///D:/Program Files/Acme Tool/Confidential Plans',
      // Legacy manifests predate redactionCandidates; dotted and over-long
      // directory names must be recovered as exact candidates from the
      // formatter diagnostics instead of being truncated by the capped regex.
      '/home/alice/Acme Corp. Confidential Plans',
      '/home/alice/one two three four five six seven eight',
    ];
    const diagnostics = paths.map((path, i) => ({
      level: 'warn' as const,
      code: 'skill_source_missing',
      skillName: `legacy-spaced-${i}`,
      message: formatUnavailableSkillDiagnostic({
        name: `legacy-spaced-${i}`,
        sourceType: 'local-link',
        reason: 'missing_root',
        detail: 'ENOENT',
        sourcePath: path,
      } as never),
    }));
    seedManifest({ prioritySkills: [], diagnostics });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = parseListJson(res.stdout);
    expect(parsed.diagnostics).toHaveLength(paths.length);
    paths.forEach((_path, i) => {
      expect(parsed.diagnostics[i].message).toBe(formatUnavailableSkillDiagnostic({
        name: `legacy-spaced-${i}`,
        sourceType: 'local-link',
        reason: 'missing_root',
        detail: 'ENOENT',
        sourcePath: '<path>',
      } as never));
    });
    const serialized = JSON.stringify(parsed);
    for (const leak of [
      'Acme', 'Confidential', 'Plans', 'Program Files', 'work trees', 'my project',
      'file://', 'D:', 'Corp.', 'seven eight', 'one two three',
    ]) {
      expect(serialized).not.toContain(leak);
    }
    expect(serialized).not.toContain('redactionCandidates');
  });

  it('preserves user-source repair guidance while redacting a dotted multi-spaced path', () => {
    const path = '/home/alice/Acme Corp. Confidential Plans';
    const preflight = filterAvailableSessionSkills({
      sessionId: 'spaced-user-guidance',
      cliId: 'codex',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: [{
        id: 'user-spaced',
        name: 'user-spaced',
        description: 'user-spaced',
        tags: [],
        rootDir: path,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: path },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-12-04T00:00:00.000Z',
    });
    expect(preflight.unavailableSkills).toHaveLength(1);
    expect(preflight.unavailableSkills[0].sourceType).toBe('user');
    writeSessionSkillManifest(preflight.manifest);
    const res = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'spaced-user-guidance' });
    expect(res.code).toBe(0);
    const parsed = parseListJson(res.stdout);
    const message = parsed.diagnostics[0].message;
    expect(message).toBe(formatUnavailableSkillDiagnostic({
      ...preflight.unavailableSkills[0],
      sourcePath: '<path>',
    }));
    expect(message).toContain('at <path>.');
    expect(message).toContain('Repair or reinstall the package/source directory that provides "user-spaced"');
    expect(message).toContain('then restart the session.');
    expect(message).not.toContain('Confidential');
    expect(message).not.toContain('Plans');
    expect(JSON.stringify(parsed)).not.toContain('redactionCandidates');
  });

  it('includes plugin skills resolved through the real plugin resolution and snapshot pipeline', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'botmux-skill-plugin-home-'));
    try {
      const pluginSource = join(fakeHome, 'plugin-src');
      const pluginDist = join(pluginSource, 'dist');
      const workspaceDir = join(fakeHome, 'workspace');
      const pluginSessionDataDir = join(fakeHome, '.botmux', 'data');
      mkdirSync(workspaceDir, { recursive: true });
      write(join(pluginSource, 'package.json'), JSON.stringify({
        name: '@botmux-ai/plugin-demo-release',
        version: '1.0.0',
        type: 'module',
        keywords: ['botmux-plugin'],
        botmux: {
          schemaVersion: 1,
          id: 'demo-release',
        },
      }));
      write(join(pluginDist, 'package.json'), JSON.stringify({ type: 'module' }));
      write(
        join(pluginDist, 'skills', 'release', 'SKILL.md'),
        [
          '---',
          'name: release',
          'description: Plugin release flow',
          'version: 2.0.0',
          'tags: [plugin, ops]',
          '---',
          '# Release',
        ].join('\n'),
      );

      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('SESSION_DATA_DIR', pluginSessionDataDir);

      installLocalPlugin(pluginSource);
      const resolvedPlugins = resolvePluginSkillPackages(['demo-release']);
      expect(resolvedPlugins.diagnostics).toEqual([]);
      expect(resolvedPlugins.skills).toHaveLength(1);

      const resolvedManifest = resolveSessionSkillManifest({
        sessionId: 's-plugin',
        cliId: 'codex',
        workingDir: workspaceDir,
        botPolicy: undefined,
        pluginSkills: resolvedPlugins.skills,
        registrySkills: [],
        projectSkills: [],
        now: () => '2026-06-14T00:00:00.000Z',
      });
      expect(resolvedManifest).not.toBeNull();

      const snapshotted = snapshotSessionSkills(resolvedManifest!, { dataDir: pluginSessionDataDir });
      expect(snapshotted.diagnostics).toEqual([]);
      writeSessionSkillManifest(snapshotted.manifest);

      const res = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 's-plugin' });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe('');
      const parsed = parseListJson(res.stdout);
      expect(parsed.skills.find((skill) => skill.name === 'release')).toEqual({
        name: 'release',
        description: 'Plugin release flow',
        source: { type: 'plugin', pluginId: 'demo-release' },
        tags: ['plugin', 'ops'],
        version: '2.0.0',
        priorityReason: 'plugin:demo-release',
        snapshot: true,
      });
      expect(res.stdout).not.toContain(fakeHome);
      expect(res.stdout).not.toContain('.botmux/plugins');
      expect(res.stdout).not.toContain('runtime-skills');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('tolerates missing source or unknown future source kinds without crashing or leaking paths', () => {
    write(join(dataDir, 'skill-manifests', 'legacy.json'), JSON.stringify({
      sessionId: 'legacy',
      cliId: 'codex',
      workingDir: '/home/alice/repo',
      policyMode: 'priority',
      delivery: 'prompt',
      prioritySkills: [
        {
          id: 'no-source',
          name: 'no-source',
          description: 'Legacy entry without source',
          tags: [],
          rootDir: '/home/alice/legacy-skill',
          entrypoint: 'SKILL.md',
          priorityReason: 'bot:include',
        },
        {
          id: 'future',
          name: 'future',
          description: 'Future source entry',
          tags: ['next'],
          rootDir: '/home/alice/future-skill',
          entrypoint: 'SKILL.md',
          source: { type: 'registry-v2', root: '/home/alice/future-store' },
          priorityReason: 'bot:include',
        },
      ],
      diagnostics: [
        { level: 'warn', code: 'legacy_warn', message: 'checked /home/alice/legacy-skill/SKILL.md' },
      ],
      generatedAt: '2026-06-14T00:00:00.000Z',
    }));
    const res = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'legacy' });
    expect(res.code).toBe(0);
    const parsed = parseListJson(res.stdout);
    expect(parsed.skills.find((skill) => skill.name === 'no-source')?.source).toEqual({ type: 'unknown' });
    expect(parsed.skills.find((skill) => skill.name === 'future')?.source).toEqual({ type: 'registry-v2' });
    expect(parsed.diagnostics[0].message).toBe('checked <path>');
    expect(res.stdout).not.toContain('/home/alice');
    expect(res.stdout).not.toContain('future-store');

    write(join(dataDir, 'skill-manifests', 'minimal.json'), JSON.stringify({
      sessionId: 'minimal',
      workingDir: '/home/alice/minimal',
    }));
    const minimal = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'minimal' });
    expect(minimal.code).toBe(0);
    const parsedMinimal = parseListJson(minimal.stdout);
    expect(parsedMinimal.skills.every((skill) => skill.source.type === 'builtin')).toBe(true);
    expect(parsedMinimal.diagnostics).toEqual([]);
  });

  it('never emits host roots, absolute file paths, or snapshot origins', () => {
    seedManifest({
      workingDir: '/home/alice/work/project',
      prioritySkills: [
        {
          id: 'linked', name: 'linked', description: 'Linked skill', tags: [],
          rootDir: '/home/alice/skills/linked', entrypoint: 'SKILL.md',
          source: { type: 'local-link', path: '/home/alice/skills/linked' },
          priorityReason: 'bot:include', snapshotOf: '/home/alice/originals/linked',
        },
        {
          id: 'git-skill', name: 'git-skill', description: 'Git skill', tags: [],
          rootDir: '/home/alice/.botmux/skills/store/git-skill', entrypoint: 'SKILL.md',
          source: { type: 'git', url: 'https://example.com/acme/skills.git', path: 'packages/git-skill', ref: 'main', commit: 'abc123' },
          priorityReason: 'bot:include',
        },
        {
          id: 'gh-skill', name: 'gh-skill', description: 'GitHub skill', tags: [],
          rootDir: '/home/alice/.botmux/skills/store/gh-skill', entrypoint: 'SKILL.md',
          source: { type: 'github', owner: 'acme', repo: 'skills', path: 'packages/gh-skill', ref: 'v1', commit: 'def456' },
          priorityReason: 'bot:include',
        },
      ],
    });
    const res = runSkillSessionCommand(['list', '--json'], ENV);
    expect(res.stdout).not.toContain('/home/alice');
    expect(res.stdout).not.toContain('example.com/acme');
    expect(res.stdout).not.toContain('packages/git-skill');
    expect(res.stdout).not.toMatch(/"(?:rootDir|filePath|originalPath|snapshotOf)"/);
    const parsed = parseListJson(res.stdout);
    expect(parsed.skills.find((skill) => skill.name === 'linked')).toMatchObject({
      source: { type: 'local-link' },
      snapshot: true,
    });
    expect(parsed.skills.find((skill) => skill.name === 'git-skill')?.source).toEqual({ type: 'git', ref: 'main', commit: 'abc123' });
    expect(parsed.skills.find((skill) => skill.name === 'gh-skill')?.source).toEqual({
      type: 'github', owner: 'acme', repo: 'skills', ref: 'v1', commit: 'def456',
    });
  });

  it('keeps the default text output byte-identical to the pre-JSON listing', () => {
    seedManifest();
    const res = runSkillSessionCommand(['list'], ENV);
    const builtinLines = builtinSkillEntries({
      asksViaHook: false,
      whiteboardEnabled: whiteboardEnabled(),
      sessionKind: workflowSessionKind(ENV),
    }).map((entry) => `${entry.name}\t${entry.description}`.trimEnd());
    expect(res).toEqual({
      code: 0,
      stdout: ['deploy\tDeploy services', ...builtinLines].join('\n') + '\n',
      stderr: '',
    });
  });

  it('strictly validates skill list arguments and rejects unknown flags or extra positionals with exit 2', () => {
    seedManifest();
    for (const args of [
      ['list', '--session-id', 's2'],
      ['list', '--json', '--session-id', 's2'],
      ['list', '--json=1'],
      ['list', '--JSON'],
      ['list', '--verbose'],
      ['list', 'extra'],
      ['list', '--json', 'extra'],
    ]) {
      const res = runSkillSessionCommand(args, ENV);
      expect(res.code).toBe(2);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('unknown argument for skill list:');
      expect(res.stderr).toContain('usage: botmux skill list [--json]');
    }
    // Invalid arguments fail fast before session/manifest lookup.
    const noSessionBadArg = runSkillSessionCommand(['list', '--unknown'], {});
    expect(noSessionBadArg.code).toBe(2);
    expect(noSessionBadArg.stdout).toBe('');
    expect(noSessionBadArg.stderr).toContain('--unknown');

    // Repeated --json is idempotent and yields the same structured JSON payload.
    const repeated = runSkillSessionCommand(['list', '--json', '--json'], ENV);
    expect(repeated.code).toBe(0);
    expect(repeated.stderr).toBe('');
    expect(parseListJson(repeated.stdout).sessionId).toBe('s1');
  });

  it('leaves non-list subcommands untouched by a stray --json flag', () => {
    seedManifest();
    const res = runSkillSessionCommand(['show', 'deploy', '--json'], ENV);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('# Deploy');
    expect(res.stdout).not.toContain('"skills"');
  });

  it('keeps error paths as text, never partial JSON', () => {
    const missing = runSkillSessionCommand(['list', '--json'], {});
    expect(missing).toEqual({ code: 2, stdout: '', stderr: 'missing BOTMUX_SESSION_ID\n' });

    write(join(dataDir, 'skill-manifests', 'broken.json'), '{ nope');
    const corrupt = runSkillSessionCommand(['list', '--json'], { BOTMUX_SESSION_ID: 'broken' });
    expect(corrupt.code).toBe(1);
    expect(corrupt.stdout).toBe('');
    expect(corrupt.stderr).toContain('corrupt');
  });

  it('documents --json in the skill usage', () => {
    const res = runSkillSessionCommand(['list', '--help'], {});
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('botmux skill list [--json]');
  });
});

describe('botmux skill under the doubao sbox shell (no BOTMUX_SESSION_ID)', () => {
  let dataDir: string;
  let skillDir: string;
  const NATIVE_ID = '38450000000000001';

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-skill-doubao-'));
    skillDir = mkdtempSync(join(tmpdir(), 'botmux-skill-doubao-dir-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    write(join(skillDir, 'SKILL.md'), '# Deploy');
    writeSessionSkillManifest({
      sessionId: 's1',
      cliId: 'doubao',
      workingDir: '/repo',
      policyMode: 'priority',
      prioritySkills: [{
        id: 'deploy',
        name: 'deploy',
        description: 'Deploy services',
        tags: [],
        rootDir: skillDir,
        entrypoint: 'SKILL.md',
        source: { type: 'user', root: skillDir },
        priorityReason: 'bot:include',
      }],
      diagnostics: [],
      generatedAt: '2026-06-14T00:00:00.000Z',
    });
    seedPersistedSessionRows(dataDir, 'cli_capture_a', {
      s1: { sessionId: 's1', status: 'active', cliId: 'doubao', cliSessionId: NATIVE_ID },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(skillDir, { recursive: true, force: true });
  });

  it('resolves the session from MCP_VM_CONVERSATION_ID', () => {
    const result = runSkillSessionCommand(['show', 'deploy'], { MCP_VM_CONVERSATION_ID: NATIVE_ID });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('# Deploy');
  });

  it('fails closed for an unknown native conversation id', () => {
    const result = runSkillSessionCommand(['show', 'deploy'], { MCP_VM_CONVERSATION_ID: '38450000000000002' });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('rejects a malformed conversation id instead of probing the store', () => {
    const result = runSkillSessionCommand(['show', 'deploy'], { MCP_VM_CONVERSATION_ID: 'not-a-snowflake' });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('fails closed when the native id is bound to two botmux sessions', () => {
    seedPersistedSessionRows(dataDir, 'cli_capture_b', {
      s2: { sessionId: 's2', status: 'active', cliId: 'doubao', cliSessionId: NATIVE_ID },
    });
    const result = runSkillSessionCommand(['show', 'deploy'], { MCP_VM_CONVERSATION_ID: NATIVE_ID });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('fails closed when an active peer row is malformed', () => {
    seedPersistedSessionRows(dataDir, 'cli_capture_b', {
      s2: { sessionId: null, status: 'active', cliId: 'doubao', cliSessionId: NATIVE_ID },
    });

    const result = runSkillSessionCommand(['show', 'deploy'], { MCP_VM_CONVERSATION_ID: NATIVE_ID });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('keeps an explicit BOTMUX_SESSION_ID authoritative and never consults the native id', () => {
    // The native id resolves to a DIFFERENT session: precedence inversion would
    // load s2's (absent) manifest instead of s1's deployed skill.
    seedPersistedSessionRows(dataDir, 'cli_capture_b', {
      s2: { sessionId: 's2', status: 'active', cliId: 'doubao', cliSessionId: '99999999999999999' },
    });
    const result = runSkillSessionCommand(['show', 'deploy'], {
      BOTMUX_SESSION_ID: 's1',
      MCP_VM_CONVERSATION_ID: '99999999999999999',
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('# Deploy');
  });

  it('does not reopen stale opencode2 env after native loss, conflict, or store failure', () => {
    const nativeId = 'ses_currentBBBBBBBBBBBBBBBB';
    const env = { BOTMUX_SESSION_ID: 's1', OPENCODE_SESSION_ID: nativeId };
    seedPersistedSessionRows(dataDir, 'cli_capture_a', {
      s1: { sessionId: 's1', status: 'active', cliId: 'opencode2', cliSessionId: 'ses_ambientAAAAAAAAAAAAAAAA' },
      s2: { sessionId: 's2', status: 'closed', cliId: 'opencode2', cliSessionId: nativeId },
    });
    const missing = runSkillSessionCommand(['list', '--json'], env);
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('missing BOTMUX_SESSION_ID');

    seedPersistedSessionRows(dataDir, 'cli_capture_a', {
      s2: { sessionId: 's2', status: 'active', cliId: 'opencode2', cliSessionId: nativeId },
    });
    seedPersistedSessionRows(dataDir, 'cli_capture_b', {
      s3: { sessionId: 's3', status: 'active', cliId: 'opencode2', cliSessionId: nativeId },
    });
    const duplicated = runSkillSessionCommand(['list', '--json'], env);
    expect(duplicated.code).toBe(2);
    expect(duplicated.stdout).toBe('');

    seedPersistedSessionRows(dataDir, 'cli_capture_b', {
      s3: { sessionId: 's3', status: 'closed', cliId: 'opencode2', cliSessionId: nativeId },
    });
    const corrupt = join(dataDir, 'session-stores', 'cli_z_corrupt');
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, 'sessions.db'), 'not a sqlite database');
    const unreadable = runSkillSessionCommand(['list', '--json'], env);
    expect(unreadable.code).toBe(2);
    expect(unreadable.stdout).toBe('');
    expect(unreadable.stderr).toContain('missing BOTMUX_SESSION_ID');
  });

  it('preserves explicit OpenCode v1 env when no active opencode2 binding exists', () => {
    const nativeId = 'ses_currentBBBBBBBBBBBBBBBB';
    seedPersistedSessionRows(dataDir, 'cli_capture_a', {
      s1: { sessionId: 's1', status: 'active', cliId: 'opencode', cliSessionId: 'ses_ambientAAAAAAAAAAAAAAAA' },
      s2: { sessionId: 's2', status: 'closed', cliId: 'opencode', cliSessionId: nativeId },
    });
    const result = runSkillSessionCommand(['show', 'deploy'], {
      BOTMUX_SESSION_ID: 's1', OPENCODE_SESSION_ID: nativeId,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('# Deploy');
  });
});

describe('resolveSessionId gating (recording lookup, no store)', () => {
  it('returns the explicit session id and never invokes the lookup, even with a resolvable native id', () => {
    const lookup = vi.fn(() => 's2');
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 's1',
      MCP_VM_CONVERSATION_ID: '38450000000000001',
    }, lookup)).toBe('s1');
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['non-numeric', 'not-a-snowflake'],
    ['too short', '123456789'],
    ['too long', '1234567890123456789012345'],
  ])('does not invoke the lookup for a %s native conversation id', (_label, nativeId) => {
    const lookup = vi.fn(() => 's1');
    expect(resolveSessionId({ MCP_VM_CONVERSATION_ID: nativeId }, lookup)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('passes a well-formed native id to the lookup with the doubao cliId and returns its result', () => {
    const lookup = vi.fn(() => 's7');
    expect(resolveSessionId({ MCP_VM_CONVERSATION_ID: '  38450000000000001  ' }, lookup)).toBe('s7');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith({ cliId: 'doubao', cliSessionId: '38450000000000001' });
  });

  it('returns undefined when the lookup finds no unique owner', () => {
    expect(resolveSessionId({ MCP_VM_CONVERSATION_ID: '38450000000000001' }, vi.fn(() => undefined))).toBeUndefined();
  });

  it('fails closed to undefined when the lookup throws', () => {
    const lookup = vi.fn(() => { throw new Error('store unreadable'); });
    expect(resolveSessionId({ MCP_VM_CONVERSATION_ID: '38450000000000001' }, lookup)).toBeUndefined();
  });

  it('resolves Antigravity shared-server sessions via ANTIGRAVITY_ROOT_CONVERSATION_ID / ANTIGRAVITY_CONVERSATION_ID', () => {
    const rootUuid = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
    const childUuid = 'f7425129-8cdf-4cd2-952a-abed5ec354fe';
    const lookup = vi.fn(() => 's-agy');
    expect(resolveSessionId({
      ANTIGRAVITY_ROOT_CONVERSATION_ID: rootUuid,
      ANTIGRAVITY_CONVERSATION_ID: childUuid,
    }, lookup)).toBe('s-agy');
    expect(lookup).toHaveBeenCalledWith({
      cliId: 'antigravity',
      cliSessionId: rootUuid,
      requireSharedServerTransport: 'agy-connect',
    });

    const lookupChild = vi.fn(() => 's-agy-2');
    expect(resolveSessionId({ ANTIGRAVITY_CONVERSATION_ID: childUuid }, lookupChild)).toBe('s-agy-2');
    expect(lookupChild).toHaveBeenCalledWith({
      cliId: 'antigravity',
      cliSessionId: childUuid,
      requireSharedServerTransport: 'agy-connect',
    });

    const lookupBad = vi.fn(() => 's-never');
    expect(resolveSessionId({ ANTIGRAVITY_CONVERSATION_ID: 'not-a-uuid' }, lookupBad)).toBeUndefined();
    expect(resolveSessionId({
      ANTIGRAVITY_ROOT_CONVERSATION_ID: '',
      ANTIGRAVITY_CONVERSATION_ID: childUuid,
    }, lookupBad)).toBeUndefined();
    expect(resolveSessionId({
      ANTIGRAVITY_ROOT_CONVERSATION_ID: '   ',
      ANTIGRAVITY_CONVERSATION_ID: childUuid,
    }, lookupBad)).toBeUndefined();
    expect(lookupBad).not.toHaveBeenCalled();

    const lookupUpper = vi.fn(() => 's-agy-upper');
    expect(resolveSessionId({
      ANTIGRAVITY_CONVERSATION_ID: rootUuid.toUpperCase(),
    }, lookupUpper)).toBe('s-agy-upper');
    expect(lookupUpper).toHaveBeenCalledWith({
      cliId: 'antigravity',
      cliSessionId: rootUuid.toLowerCase(),
      requireSharedServerTransport: 'agy-connect',
    });
  });

  it('resolves mixed Doubao/Antigravity identities without letting variable order select another session', () => {
    const env = {
      MCP_VM_CONVERSATION_ID: '38450000000000001',
      ANTIGRAVITY_CONVERSATION_ID: '278299f3-8715-4d67-b7e6-35d28d2f4f74',
    };
    const conflict = vi.fn((opts: { cliId: string }) => opts.cliId === 'doubao' ? 's-doubao' : 's-agy');
    expect(resolveSessionId(env, conflict)).toBeUndefined();
    expect(conflict).toHaveBeenCalledWith({ cliId: 'doubao', cliSessionId: env.MCP_VM_CONVERSATION_ID });
    expect(conflict).toHaveBeenCalledWith({
      cliId: 'antigravity',
      cliSessionId: env.ANTIGRAVITY_CONVERSATION_ID,
      requireSharedServerTransport: 'agy-connect',
    });

    const onlyAgy = vi.fn((opts: { cliId: string }) => opts.cliId === 'antigravity' ? 's-agy' : undefined);
    expect(resolveSessionId(env, onlyAgy)).toBe('s-agy');
    expect(onlyAgy).toHaveBeenCalledTimes(2);

    const sameOwner = vi.fn(() => 's-shared');
    expect(resolveSessionId(env, sameOwner)).toBe('s-shared');
    expect(sameOwner).toHaveBeenCalledTimes(2);
  });

  it('resolves OpenCode 2 shared-service sessions via OPENCODE_SESSION_ID and fails closed on conflicts', () => {
    const ocSid = 'ses_0123456789abcdef0123456789';
    const agyUuid = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
    const lookup = vi.fn(() => 's-oc2');
    expect(resolveSessionId({ OPENCODE_SESSION_ID: `  ${ocSid}  ` }, lookup)).toBe('s-oc2');
    expect(lookup).toHaveBeenCalledWith({ cliId: 'opencode2', cliSessionId: ocSid });

    const lookupBad = vi.fn(() => 's-never');
    expect(resolveSessionId({ OPENCODE_SESSION_ID: 'bad-id' }, lookupBad)).toBeUndefined();
    expect(resolveSessionId({ OPENCODE_SESSION_ID: 'ses_' }, lookupBad)).toBeUndefined();
    expect(lookupBad).not.toHaveBeenCalled();

    const conflict = vi.fn((opts: { cliId: string }) => opts.cliId === 'opencode2' ? 's-oc2' : 's-agy');
    expect(resolveSessionId({
      ANTIGRAVITY_CONVERSATION_ID: agyUuid,
      OPENCODE_SESSION_ID: ocSid,
    }, conflict)).toBeUndefined();
  });

  it('lets a unique OpenCode 2 native binding outrank stale explicit env but preserves v1 fallback', () => {
    const ocSid = 'ses_0123456789abcdef0123456789';
    const agyUuid = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
    const native = vi.fn((opts: { cliId: string }) => opts.cliId === 'opencode2' ? 's-current' : undefined);
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 'sid-stale-ambient', OPENCODE_SESSION_ID: ocSid,
    }, native)).toBe('s-current');
    expect(native).toHaveBeenCalledWith({ cliId: 'opencode2', cliSessionId: ocSid });

    // No opencode2 hit: this may be OpenCode v1, so explicit env remains valid.
    const v1 = vi.fn(() => undefined);
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 's-v1', OPENCODE_SESSION_ID: ocSid,
    }, v1)).toBe('s-v1');

    const vanished = vi.fn(() => undefined);
    const opencode2Ambient = vi.fn(() => ({ cliId: 'opencode2' as const, conflicted: false }));
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 'sid-stale-ambient', OPENCODE_SESSION_ID: ocSid,
    }, vanished, opencode2Ambient)).toBeUndefined();

    const ambiguous = vi.fn((opts: { cliId: string }) => opts.cliId === 'opencode2' ? ['s-a', 's-b'] : undefined);
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 'sid-stale-ambient', OPENCODE_SESSION_ID: ocSid,
    }, ambiguous)).toBeUndefined();

    const conflict = vi.fn((opts: { cliId: string }) => opts.cliId === 'opencode2' ? 's-current' : 's-agy');
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 'sid-stale-ambient',
      ANTIGRAVITY_CONVERSATION_ID: agyUuid,
      OPENCODE_SESSION_ID: ocSid,
    }, conflict)).toBeUndefined();

    const unreadable = vi.fn(() => { throw new Error('store unreadable'); });
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: 'sid-stale-ambient', OPENCODE_SESSION_ID: ocSid,
    }, unreadable)).toBeUndefined();
  });

  it.each([
    '../../etc/foo',
    '../other',
    '.',
    '..',
    's1\0evil',
    's1\\evil',
    's1\n',
    '   ',
    'x'.repeat(257),
  ])('fails closed to undefined when BOTMUX_SESSION_ID is unsafe (%j) and never consults native lookup', (badId) => {
    const lookup = vi.fn(() => 's-safe');
    expect(resolveSessionId({
      BOTMUX_SESSION_ID: badId,
      MCP_VM_CONVERSATION_ID: '38450000000000001',
    }, lookup)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('fails closed to undefined when native lookup returns an unsafe sessionId', () => {
    const badDoubao = vi.fn(() => '../escape');
    expect(resolveSessionId({ MCP_VM_CONVERSATION_ID: '38450000000000001' }, badDoubao)).toBeUndefined();

    const badAgy = vi.fn(() => '../../etc/foo');
    expect(resolveSessionId({
      ANTIGRAVITY_CONVERSATION_ID: '278299f3-8715-4d67-b7e6-35d28d2f4f74',
    }, badAgy)).toBeUndefined();

    const badOc2 = vi.fn(() => '..');
    expect(resolveSessionId({
      OPENCODE_SESSION_ID: 'ses_0123456789abcdef0123456789',
    }, badOc2)).toBeUndefined();
  });
});
