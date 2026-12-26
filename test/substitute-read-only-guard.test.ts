import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { substituteReadOnlyLocalReadAllowed } from '../src/skills/substitute-read-only-guard.js';
import { substituteReadOnlyAttachmentsRoot } from '../src/core/substitute-read-only-files.js';

let root: string;
let dataDir: string;
let work: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-substitute-guard-'));
  dataDir = join(root, '.botmux');
  work = join(root, 'work');
  mkdirSync(work, { recursive: true });
  env = { HOME: root, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: 'session-current' };
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function read(path: string) {
  return { tool_name: 'Read', tool_input: { file_path: path }, cwd: work };
}

describe('substitute local read guard', () => {
  it('allows workspace reads but denies other bots queues, state and config', () => {
    const project = join(work, 'notes.txt');
    const queue = join(dataDir, 'bots', 'other-bot', 'queue.json');
    mkdirSync(dirname(queue), { recursive: true });
    writeFileSync(project, 'project');
    writeFileSync(queue, 'OLD_GROUP_MESSAGES');
    expect(substituteReadOnlyLocalReadAllowed(read(project), env)).toBe(true);
    expect(substituteReadOnlyLocalReadAllowed(read(queue), env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Grep', tool_input: { path: dirname(queue), pattern: 'recent' }, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Glob', tool_input: { pattern: join(dataDir, 'bots', '*', 'queue.json') }, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(join(dataDir, 'config.json')), env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Grep', tool_input: { pattern: 'recent' }, cwd: root }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Grep', tool_input: { path: root, pattern: 'recent' }, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Glob', tool_input: { path: root, pattern: '**/*' }, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Glob', tool_input: { path: root, pattern: '**/.botmux/bots/*/queue.json' }, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Glob', tool_input: { path: work, pattern: '**/*.ts' }, cwd: work }, env)).toBe(true);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Grep', tool_input: { path: work, pattern: 'recent' }, cwd: work }, env)).toBe(true);
  });

  it('resolves relative traversal and symlink aliases instead of trusting lexical prefixes', () => {
    const queue = join(dataDir, 'bots', 'other-bot', 'queue.json');
    mkdirSync(dirname(queue), { recursive: true });
    writeFileSync(queue, 'OLD_GROUP_MESSAGES');
    const alias = join(work, 'alias.json');
    symlinkSync(queue, alias);
    expect(substituteReadOnlyLocalReadAllowed(read(alias), env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(join(work, '..', '.botmux', 'bots', 'other-bot', 'queue.json')), env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Grep', tool_input: { pattern: 'recent' }, cwd: dirname(queue) }, env)).toBe(false);
  });

  it('permits only the exact current-session controlled attachment root', () => {
    const attachmentRoot = substituteReadOnlyAttachmentsRoot(dataDir, 'session-current');
    const file = join(attachmentRoot, 'cli_current', 'om_same', 'chart.png');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'image');
    expect(substituteReadOnlyLocalReadAllowed(read(file), env)).toBe(true);
    const otherSession = substituteReadOnlyAttachmentsRoot(dataDir, 'session-other');
    expect(substituteReadOnlyLocalReadAllowed(read(join(otherSession, 'secret')), env)).toBe(false);
  });

  it('rejects a symlinked attachment carve-out rather than following it into another bot', () => {
    const attachmentRoot = substituteReadOnlyAttachmentsRoot(dataDir, 'session-current');
    const other = join(root, 'external-other-bot');
    mkdirSync(other, { recursive: true });
    mkdirSync(dirname(attachmentRoot), { recursive: true });
    symlinkSync(other, attachmentRoot, 'dir');
    expect(substituteReadOnlyLocalReadAllowed(read(join(attachmentRoot, 'queue.json')), env)).toBe(false);
  });

  it('rejects a file symlink inside the valid attachment root that resolves elsewhere', () => {
    const attachmentRoot = substituteReadOnlyAttachmentsRoot(dataDir, 'session-current');
    const external = join(root, 'external-other-bot');
    mkdirSync(attachmentRoot, { recursive: true });
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, 'queue.json'), 'OLD_GROUP_MESSAGES');
    symlinkSync(join(external, 'queue.json'), join(attachmentRoot, 'alias.json'));
    expect(substituteReadOnlyLocalReadAllowed(read(join(attachmentRoot, 'alias.json')), env)).toBe(false);
  });

  it('does not fold symlink `..` segments before kernel path resolution', () => {
    const botDir = join(dataDir, 'bots', 'other-bot');
    const parentQueue = join(dataDir, 'bots', 'queue.json');
    mkdirSync(botDir, { recursive: true });
    writeFileSync(parentQueue, 'OLD_GROUP_MESSAGES');
    const link = join(work, 'link');
    symlinkSync(botDir, link, 'dir');
    // Do not use path.join here: it lexically folds `..` before the guard sees
    // the path, which is the bypass being tested.
    const dottedQueue = `${link}/../queue.json`;
    const dottedDir = `${link}/..`;
    expect(substituteReadOnlyLocalReadAllowed(read(dottedQueue), env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Grep', tool_input: { path: dottedDir, pattern: 'recent' }, cwd: work,
    }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Glob',
      tool_input: { path: dottedDir, pattern: 'queue.json' },
      cwd: work,
    }, env)).toBe(false);

    const homeLink = join(root, 'home-link');
    symlinkSync(botDir, homeLink, 'dir');
    const homeDottedQueue = '~/home-link/../queue.json';
    expect(substituteReadOnlyLocalReadAllowed(read(homeDottedQueue), env)).toBe(false);
  });

  it('real hook blocks dotdot glob and tilde traversal', () => {
    const botDir = join(dataDir, 'bots', 'hook-other');
    const queue = join(dataDir, 'bots', 'hook-queue.json');
    mkdirSync(botDir, { recursive: true });
    writeFileSync(queue, 'OLD_GROUP_MESSAGES');
    const link = join(work, 'hook-link');
    symlinkSync(botDir, link, 'dir');
    const homeLink = join(root, 'hook-home-link');
    symlinkSync(botDir, homeLink, 'dir');
    const hookEnv = {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'session-current',
    };
    const payloads = [
      { tool_name: 'Read', tool_input: { file_path: `${link}/../hook-queue.json` }, cwd: work },
      { tool_name: 'Glob', tool_input: { path: `${link}/..`, pattern: 'hook-queue.json' }, cwd: work },
      { tool_name: 'Read', tool_input: { file_path: '~/hook-home-link/../hook-queue.json' }, cwd: work },
    ];
    for (const payload of payloads) {
      const result = spawnSyncTsScript(resolve('src/cli.ts'), ['hook', 'substitute-read-only-guard'], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: hookEnv,
      });
      expect(result.status, result.stderr).toBe(2);
    }
  });

  it('does not fold `..` in pinned config authority paths', () => {
    const protectedDir = join(root, 'protected-config');
    const authorityDir = join(root, 'authority');
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(authorityDir, { recursive: true });
    const globalFile = join(protectedDir, 'global.json');
    writeFileSync(globalFile, '{}');
    const link = join(authorityDir, 'link');
    symlinkSync(protectedDir, link, 'dir');
    const dottedConfig = `${link}/../global.json`;
    const configEnv = { ...env, BOTMUX_GLOBAL_CONFIG_FILE: dottedConfig };
    expect(substituteReadOnlyLocalReadAllowed(read(dottedConfig), configEnv)).toBe(false);

    const hook = spawnSyncTsScript(resolve('src/cli.ts'), ['hook', 'substitute-read-only-guard'], {
      input: JSON.stringify(read(dottedConfig)),
      encoding: 'utf8',
      env: { ...process.env, ...configEnv },
    });
    expect(hook.status, hook.stderr).toBe(2);
  });

  it('denies other bot homes beside a custom session data root', () => {
    const customDataDir = join(root, 'fleet-data', 'data');
    const otherBotCred = join(root, 'fleet-data', 'bots', 'other-bot', 'send-cred.json');
    mkdirSync(dirname(otherBotCred), { recursive: true });
    writeFileSync(otherBotCred, 'secret');
    const customEnv = { ...env, SESSION_DATA_DIR: customDataDir };
    expect(substituteReadOnlyLocalReadAllowed(read(otherBotCred), customEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Grep',
      tool_input: { path: join(root, 'fleet-data', 'bots'), pattern: 'secret' },
      cwd: work,
    }, customEnv)).toBe(false);
  });

  it('denies host-pinned config files outside the default Botmux roots', () => {
    const fleetDir = join(root, 'fleet');
    const botsConfig = join(fleetDir, 'bots.json');
    const globalConfig = join(fleetDir, 'global-config.json');
    mkdirSync(fleetDir, { recursive: true });
    writeFileSync(botsConfig, '{"bots":[]}');
    writeFileSync(globalConfig, '{}');
    const fleetEnv = { ...env, BOTS_CONFIG: botsConfig, BOTMUX_GLOBAL_CONFIG_FILE: globalConfig };

    expect(substituteReadOnlyLocalReadAllowed(read(botsConfig), fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(globalConfig), fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Grep', tool_input: { path: fleetDir, pattern: 'secret' }, cwd: work,
    }, fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Glob', tool_input: { path: fleetDir, pattern: 'bots.json' }, cwd: work,
    }, fleetEnv)).toBe(false);

    const botsTmp = join(fleetDir, 'bots.json.tmp');
    const globalTmp = join(fleetDir, `global-config.json.${process.pid}.tmp`);
    writeFileSync(botsTmp, '{"bots":[]}');
    writeFileSync(globalTmp, '{}');
    expect(substituteReadOnlyLocalReadAllowed(read(botsTmp), fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(globalTmp), fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({
      tool_name: 'Glob', tool_input: { path: fleetDir, pattern: 'bots.json.tmp' }, cwd: work,
    }, fleetEnv)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(join(fleetDir, 'unrelated.json')), fleetEnv)).toBe(true);

    const hookEnv = {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'session-current',
      BOTS_CONFIG: botsConfig,
      BOTMUX_GLOBAL_CONFIG_FILE: globalConfig,
    };
    const hook = spawnSyncTsScript(resolve('src/cli.ts'), ['hook', 'substitute-read-only-guard'], {
      input: JSON.stringify(read(globalConfig)),
      encoding: 'utf8',
      env: hookEnv,
    });
    expect(hook.status).toBe(2);
    expect(hook.stderr).toContain('配置');
  });

  it('fails closed for malformed file input and never changes unrelated tool policy', () => {
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Read', tool_input: {}, cwd: work }, env)).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed(read(join(work, 'ok')), { HOME: root })).toBe(false);
    expect(substituteReadOnlyLocalReadAllowed({ tool_name: 'Bash', tool_input: { command: 'anything' }, cwd: work }, env)).toBe(true);
  });
});
