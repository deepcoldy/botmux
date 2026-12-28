import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import {
  botReadOnlyCredentialReadAllowed,
  botReadOnlyHooksJson,
  ensureBotReadOnlyPluginDir,
  isBotReadOnlyToolCallAllowed,
} from '../src/skills/bot-read-only-guard.js';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-readonly-hook-')));
  const home = join(root, 'home');
  const dataDir = join(home, '.botmux');
  const work = join(root, 'work');
  mkdirSync(join(work, 'src'), { recursive: true });
  mkdirSync(join(home, '.ssh'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(work, 'src', 'main.ts'), 'export const ok = true;\n');
  writeFileSync(join(work, '.env'), 'TOKEN=fixture-only\n');
  writeFileSync(join(work, 'credentials.json'), '{"token":"fixture-only"}\n');
  writeFileSync(join(home, '.ssh', 'id_rsa'), 'fixture-only\n');
  writeFileSync(join(dataDir, 'bots.json'), '{}\n');
  const env = { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: 'session-current' };
  return { root, home, dataDir, work, env };
}

const options = { workspaceCode: true, webRead: true };

describe('Bot read-only default-deny PreToolUse guard', () => {
  it('blocks direct credentials and recursive searches that can include them', () => {
    const f = fixture();
    const read = (file_path: string) => ({ tool_name: 'Read', tool_input: { file_path }, cwd: f.work });
    expect(isBotReadOnlyToolCallAllowed(read(join(f.work, 'src', 'main.ts')), options, f.env)).toBe(true);
    expect(isBotReadOnlyToolCallAllowed(read(join(f.dataDir, 'bots.json')), options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed(read(join(f.home, '.ssh', 'id_rsa')), options, f.env)).toBe(false);
    for (const file_path of [
      join(f.home, '.kimi-code', 'oauth', 'token.json'),
      join(f.home, '.gemini', 'oauth_creds.json'),
      join(f.home, '.config', 'opencode', 'auth.json'),
      join(f.home, '.cursor', 'auth.json'),
      join(f.home, '.qoder', '.auth', 'token.json'),
    ]) expect(isBotReadOnlyToolCallAllowed(read(file_path), options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed(read(join(f.work, '.env')), options, f.env)).toBe(false);

    const grep = (glob?: string) => ({ tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture', ...(glob ? { glob } : {}) }, cwd: f.work });
    expect(isBotReadOnlyToolCallAllowed(grep(), options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed(grep('*.ts'), options, f.env)).toBe(true);
    expect(isBotReadOnlyToolCallAllowed(grep('[!x]redentials.json'), options, f.env)).toBe(false);
    for (const pattern of ['@(.env)', '@(credentials.json)']) {
      expect(isBotReadOnlyToolCallAllowed({
        tool_name: 'Glob', tool_input: { path: f.work, pattern }, cwd: f.work,
      }, options, f.env)).toBe(false);
    }
    expect(isBotReadOnlyToolCallAllowed({
      tool_name: 'Glob', tool_input: { path: f.work, pattern: '[!x]redentials.json' }, cwd: f.work,
    }, options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'Glob', tool_input: { path: f.work, pattern: '**/*' }, cwd: f.work }, options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'Glob', tool_input: { path: f.work, pattern: 'src/**/*.ts' }, cwd: f.work }, options, f.env)).toBe(true);
  });

  it('does not skip .git or build directories during recursive credential checks', () => {
    const f = fixture();
    mkdirSync(join(f.work, '.git'), { recursive: true });
    writeFileSync(join(f.work, '.git', 'config'), 'credential = fixture-only\n');
    expect(isBotReadOnlyToolCallAllowed({
      tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture', glob: '.git/config' }, cwd: f.work,
    }, options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({
      tool_name: 'Glob', tool_input: { path: f.work, pattern: '.git/config' }, cwd: f.work,
    }, options, f.env)).toBe(false);
  });

  it('blocks a source-looking symlink that resolves to a host credential', () => {
    const f = fixture();
    const link = join(f.work, 'src', 'alias.ts');
    symlinkSync(join(f.home, '.ssh', 'id_rsa'), link);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'Read', tool_input: { file_path: link }, cwd: f.work }, options, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({
      tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture', glob: '*.ts' }, cwd: f.work,
    }, options, f.env)).toBe(false);
    expect(botReadOnlyCredentialReadAllowed({ tool_name: 'Glob', tool_input: { path: f.work, pattern: 'src/**/*' }, cwd: f.work }, f.env)).toBe(false);
  });

  it('fails closed for every non-enumerated tool and honors the two CLI-side switches', () => {
    const f = fixture();
    const read = { tool_name: 'Read', tool_input: { file_path: join(f.work, 'src', 'main.ts') }, cwd: f.work };
    expect(isBotReadOnlyToolCallAllowed(read, { ...options, workspaceCode: false }, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'WebSearch', tool_input: { query: 'docs' } }, { ...options, webRead: false }, f.env)).toBe(false);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'WebSearch', tool_input: { query: 'docs' } }, options, f.env)).toBe(true);
    for (const tool_name of ['Bash', 'Write', 'Edit', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'Skill', 'Agent', 'Workflow']) {
      expect(isBotReadOnlyToolCallAllowed({ tool_name, tool_input: {} }, options, f.env), tool_name).toBe(false);
    }
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'mcp__botmux__botmux_history', tool_input: {} }, options, f.env)).toBe(true);
    expect(isBotReadOnlyToolCallAllowed({ tool_name: 'mcp__other__query', tool_input: {} }, options, f.env)).toBe(false);
  });

  it('enforces the same decisions through the real hook CLI', () => {
    const f = fixture();
    const invoke = (payload: unknown, workspace = '1', web = '1') => spawnSyncTsScript(resolve('src/cli.ts'), ['hook', 'bot-readonly-guard', workspace, web], {
      input: JSON.stringify(payload), encoding: 'utf8', env: f.env,
    });
    expect(invoke({ tool_name: 'Read', tool_input: { file_path: join(f.work, 'src', 'main.ts') }, cwd: f.work }).status).toBe(0);
    expect(invoke({ tool_name: 'Read', tool_input: { file_path: join(f.work, '.env') }, cwd: f.work }).status).toBe(2);
    expect(invoke({ tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture' }, cwd: f.work }).status).toBe(2);
    expect(invoke({ tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture', glob: '*.ts' }, cwd: f.work }).status).toBe(0);
    expect(invoke({ tool_name: 'Grep', tool_input: { path: f.work, pattern: 'fixture', glob: '[!x]redentials.json' }, cwd: f.work }).status).toBe(2);
    expect(invoke({ tool_name: 'Glob', tool_input: { path: f.work, pattern: '[!x]redentials.json' }, cwd: f.work }).status).toBe(2);
    expect(invoke({ tool_name: 'Glob', tool_input: { path: f.work, pattern: '@(credentials.json)' }, cwd: f.work }).status).toBe(2);
    if (process.platform === 'linux') {
      expect(invoke({ tool_name: 'Read', tool_input: { file_path: '/proc/self/environ' }, cwd: f.work }).status).toBe(2);
      expect(invoke({ tool_name: 'Read', tool_input: { file_path: '/proc/self/cmdline' }, cwd: f.work }).status).toBe(2);
    }
    expect(invoke({ tool_name: 'TodoWrite', tool_input: {} }).status).toBe(2);
    expect(invoke({ tool_name: 'WebSearch', tool_input: { query: 'docs' } }, '1', '0').status).toBe(2);
  }, 180_000);

  it('materializes a session-scoped wildcard guard plugin with category flags', () => {
    const f = fixture();
    const first = ensureBotReadOnlyPluginDir(join(f.root, 'plugins'), { sessionId: 'session-a', workspaceCode: true, webRead: false });
    const second = ensureBotReadOnlyPluginDir(join(f.root, 'plugins'), { sessionId: 'session-b', workspaceCode: true, webRead: false });
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    const hooks = botReadOnlyHooksJson({ workspaceCode: true, webRead: false });
    expect(JSON.parse(hooks).hooks.PreToolUse[0]).toMatchObject({ matcher: '*' });
    const command = JSON.parse(hooks).hooks.PreToolUse[0].hooks[0].command as string;
    expect(command).toContain('bot-readonly-guard');
    expect(command.endsWith(' 1 0')).toBe(true);
  });
});
