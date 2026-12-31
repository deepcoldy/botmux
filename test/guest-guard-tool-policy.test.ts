import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guestToolDecision, type GuestToolContext } from '../src/core/guest-guard/tool-policy.js';

let root = '';
let repo = '';
let ctx: GuestToolContext;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'guest-tool-')));
  const home = join(root, 'home');
  repo = join(home, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(home, '.botmux/data'), { recursive: true });
  mkdirSync(join(home, '.agent/skills/demo'), { recursive: true });
  writeFileSync(join(home, '.botmux/bots.json'), '[]');
  writeFileSync(join(repo, 'src/a.ts'), 'const answer = 1;\n');
  writeFileSync(join(repo, '.env'), 'PASSPHRASE=opensesame\n');
  writeFileSync(join(home, '.agent/skills/demo/SKILL.md'), 'x');
  mkdirSync(join(home, 'links'));
  symlinkSync(join(home, '.botmux'), join(home, 'links/state'));
  ctx = { home, cwd: repo, workspace: repo, dataDir: join(home, '.botmux/data'), external: false, delegation: true, readableRoots: [join(home, '.agent/skills')] };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const verdict = (name: string, input: Record<string, unknown>, overrides: Partial<GuestToolContext> = {}) => {
  const result = guestToolDecision({ name, input }, { ...ctx, ...overrides });
  return result.action === 'ask' && result.risk === 'high' ? 'high' : result.action;
};

describe('guest tool policy', () => {
  // The same operation as each CLI names it.
  it.each([
    ['Read', () => ({ file_path: join(repo, 'src/a.ts') })],
    ['read', () => ({ filePath: 'src/a.ts' })],
    ['read_file', () => ({ target_file: 'src/a.ts' })],
    ['view_file', () => ({ AbsolutePath: pathToFileURL(join(repo, 'src/a.ts')).href })],
    ['read', () => ({ path: '@src/a.ts:1-20' })],
    ['Grep', () => ({ pattern: 'const answer', path: 'src' })],
    ['grep_search', () => ({ Query: 'answer', SearchPath: repo })],
    ['Glob', () => ({ pattern: '**/*.ts' })],
    ['list_dir', () => ({ DirectoryPath: repo })],
    ['bash', () => ({ command: 'ls', workdir: 'src' })],
    ['run_command', () => ({ CommandLine: 'cat a.ts', Cwd: join(repo, 'src') })],
    ['shell', () => ({ command: ['bash', '-lc', 'git --version && ls'] })],
    ['exec_command', () => ({ cmd: 'ls', shell: '/bin/bash', workdir: repo, yield_time_ms: 100, login: true })],
    ['Bash', () => ({ command: 'ls', description: 'List', timeout: 1000, run_in_background: false, dangerouslyDisableSandbox: true })],
    ['TodoWrite', () => ({ todos: [] })],
    ['Agent', () => ({ prompt: 'look around' })],
    ['invoke_subagent', () => ({ TypeName: 'research', Role: 'Reader', Prompt: 'look around' })],
    ['update_steps', () => ({ steps: [{ title: 'Read', status: 'done' }] })],
    ['manage_task', () => ({ Action: 'status', TaskId: '1' })],
    ['exec', () => ({ input: 'text(1)' })],
    ['WebFetch', () => ({ url: 'https://example.com/a', prompt: 'x' })],
    ['Skill', () => ({ skill: 'demo', args: 'one two' })],
  ])('allows reading through %s', (name, input) => {
    expect(verdict(name, input())).toBe('allow');
  });

  it.each([
    ['Write', { file_path: 'src/b.ts', content: 'x' }, 'ask'],
    ['write_to_file', { TargetFile: 'src/b.ts' }, 'ask'],
    ['Edit', { command: 'Edit src/a.ts' }, 'ask'],
    ['apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch' }, 'ask'],
    ['apply_patch', { patchText: '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: ../../out.ts\n*** End Patch' }, 'high'],
    ['apply_patch', { command: '*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch' }, 'high'],
    ['edit', { filePath: '.git/config' }, 'high'],
    ['MultiEdit', { edits: [{ file_path: 'src/a.ts' }, { file_path: '../elsewhere.ts' }], file_path: 'src/a.ts' }, 'high'],
    ['Write', { content: 'no path' }, 'ask'],
    ['Read', { file_path: '.env' }, 'high'],
    ['Read', { file_path: '/etc/ssh/ssh_host_ed25519_key' }, 'high'],
    ['Read', { file_path: '.git/modules/sub/config' }, 'high'],
    ['Read', { file_path: '.git/worktrees/wt/config.worktree' }, 'high'],
    ['Read', { file_path: '~/.config/git/credentials' }, 'high'],
    ['read', { path: '@.env' }, 'high'],
    ['read', { path: '.env:1-5' }, 'high'],
    ['Read', { offset: 1 }, 'ask'],
    ['Grep', { pattern: 'opensesame' }, 'high'],
    ['Grep', { pattern: '.' }, 'high'],
    ['Glob', { pattern: '../../**/*' }, 'high'],
    ['shell', { command: ['cat', '.env'] }, 'high'],
    ['Bash', { cmd: 5 }, 'ask'],
    ['WebFetch', { url: 'http://127.0.0.1:8080/' }, 'ask'],
    ['WebFetch', { url: 'http://metadata.internal/' }, 'ask'],
    ['WebFetch', { url: 'file:///etc/hosts' }, 'ask'],
    ['WebFetch', { url: 'http://metadata.internal./' }, 'ask'],
    ['WebFetch', { url: 'http://localhost./' }, 'ask'],
    // A field that may be the command, or change what it does, is not ignored.
    ['Bash', { cmd: 'ls', command: 'id > x' }, 'ask'],
    ['Bash', { command: 'ls', script: ['id'] }, 'ask'],
    ['Bash', { command: 'ls', env: { PATH: '.' } }, 'ask'],
    ['exec_command', { cmd: 'ls', shell: './sh' }, 'ask'],
    ['bash', { command: 'ls', cwd: 'src', workdir: '/' }, 'ask'],
    ['Skill', { skill: 'demo', args: 'x; id' }, 'ask'],
    ['SendMessage', { to: 'someone' }, 'high'],
    ['manage_task', { Action: 'send_input', TaskId: '1', Input: 'rm x' }, 'ask'],
    ['mcp__board__create', { title: 'x' }, 'ask'],
    ['brand_new_tool', {}, 'ask'],
  ])('needs approval: %s %j', (name, input, expected) => {
    expect(verdict(name, input as Record<string, unknown>)).toBe(expected);
  });

  it('keeps Botmux state out of reach through every kind of tool', () => {
    for (const [name, input] of [
      ['Read', { file_path: '~/.botmux/bots.json' }], ['Read', { file_path: '../links/state/bots.json' }], ['Write', { file_path: '../links/state/bots.json' }],
      ['Glob', { pattern: '../links/state/*' }], ['Grep', { pattern: 'x', path: '../links/state' }], ['Bash', { command: 'cat bots.json', workdir: '../links/state' }],
      ['read_file', { files: [{ path: 'src/a.ts' }, { path: '../links/state/bots.json' }] }],
    ] as const) expect(verdict(name, input), `${name} ${JSON.stringify(input)}`).toBe('deny');
  });

  it('refuses sub-agents whose calls would not be checked', () => {
    expect(verdict('Agent', { prompt: 'x' }, { delegation: false })).toBe('deny');
    expect(verdict('invoke_subagent', { Prompt: 'x' }, { delegation: false })).toBe('deny');
    expect(verdict('Agent', { prompt: 'x', isolation: 'remote' })).toBe('deny');
    expect(verdict('exec', { input: 'x' }, { delegation: false })).toBe('ask');
  });

  it('reads host-chosen directories but not credentials inside them', () => {
    const skills = join(root, 'home/.agent/skills/demo');
    expect(verdict('Read', { file_path: join(skills, 'SKILL.md') })).toBe('allow');
    expect(verdict('Read', { file_path: join(skills, '.env') })).toBe('high');
    expect(verdict('Write', { file_path: join(skills, 'SKILL.md') })).toBe('high');
  });

  it('asks before fetching pages for people outside the organisation', () => {
    expect(verdict('WebFetch', { url: 'https://example.com/' }, { external: true })).toBe('ask');
  });
});
