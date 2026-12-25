/**
 * Unit tests for ensureClaudeFolderTrust — pre-accepting Claude Code's
 * per-project folder-trust dialog so freshly spawned `claude` sessions in an
 * untrusted workingDir don't block on the interactive confirmation screen.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, realpathSync, mkdirSync, rmdirSync, statSync, symlinkSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { ensureClaudeFolderTrust } from '../src/core/worker-pool.js';
import { removeOwnedClaudeGateway } from '../src/core/plugins/mcp/gateway-installer.js';
import { hasExplicitClaudeFolderTrustDenial, prepareWorkflowClaudeTrust, updateClaudeStateFile } from '../src/core/claude-folder-trust.js';

describe('ensureClaudeFolderTrust', () => {
  let home: string;
  let workDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'bmx-trust-home-'));
    workDir = mkdtempSync(join(tmpdir(), 'bmx-trust-work-'));
    prevHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  const configPath = () => join(home, '.claude.json');
  const canonical = () => realpathSync(workDir);

  it('creates ~/.claude.json and marks the workingDir trusted (keyed by realpath)', () => {
    expect(existsSync(configPath())).toBe(false);
    ensureClaudeFolderTrust(workDir);
    const data = JSON.parse(readFileSync(configPath(), 'utf-8'));
    expect(data.projects[canonical()].hasTrustDialogAccepted).toBe(true);
    if (process.platform !== 'win32') expect(statSync(configPath()).mode & 0o777).toBe(0o600);
  });

  it('merges into an existing config without clobbering other keys', () => {
    writeFileSync(configPath(), JSON.stringify({
      numStartups: 7,
      projects: { '/some/other/dir': { hasTrustDialogAccepted: true, lastCost: 1.5 } },
    }, null, 2));
    ensureClaudeFolderTrust(workDir);
    const data = JSON.parse(readFileSync(configPath(), 'utf-8'));
    expect(data.numStartups).toBe(7);
    expect(data.projects['/some/other/dir']).toEqual({ hasTrustDialogAccepted: true, lastCost: 1.5 });
    expect(data.projects[canonical()].hasTrustDialogAccepted).toBe(true);
  });

  it('preserves other per-project fields when the entry already exists', () => {
    writeFileSync(configPath(), JSON.stringify({
      projects: { [canonical()]: { lastCost: 2.5, allowedTools: ['Bash'] } },
    }, null, 2));
    ensureClaudeFolderTrust(workDir);
    const entry = JSON.parse(readFileSync(configPath(), 'utf-8')).projects[canonical()];
    expect(entry.hasTrustDialogAccepted).toBe(true);
    expect(entry.lastCost).toBe(2.5);
    expect(entry.allowedTools).toEqual(['Bash']);
  });

  it('preserves an explicit negative decision and private permissions', () => {
    const before = JSON.stringify({ projects: { [canonical()]: { hasTrustDialogAccepted: false } } });
    writeFileSync(configPath(), before, { mode: 0o600 });
    ensureClaudeFolderTrust(workDir);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    const other = mkdtempSync(join(home, 'other-'));
    ensureClaudeFolderTrust(other);
    if (process.platform !== 'win32') expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).projects[canonical()].hasTrustDialogAccepted).toBe(false);
  });

  it('reads only the current realpath explicit denial for the auto-confirm guard', () => {
    expect(hasExplicitClaudeFolderTrustDenial(workDir, configPath())).toBe(false);
    writeFileSync(configPath(), JSON.stringify({ projects: {
      [canonical()]: { hasTrustDialogAccepted: false },
      '/other': { hasTrustDialogAccepted: false },
    } }));
    expect(hasExplicitClaudeFolderTrustDenial(workDir, configPath())).toBe(true);
    const other = mkdtempSync(join(home, 'unrelated-'));
    expect(hasExplicitClaudeFolderTrustDenial(other, configPath())).toBe(false);
    writeFileSync(configPath(), '{');
    expect(hasExplicitClaudeFolderTrustDenial(workDir, configPath())).toBe(false);
  });

  it('leaves a concurrent Claude writer alone and merges its committed state on the next attempt', () => {
    const lock = configPath() + '.lock';
    mkdirSync(lock);
    ensureClaudeFolderTrust(workDir);
    expect(existsSync(configPath())).toBe(false);
    expect(statSync(lock).isDirectory()).toBe(true);
    writeFileSync(configPath(), JSON.stringify({ projects: { '/other': { lastCost: 7 } } }));
    rmdirSync(lock);
    ensureClaudeFolderTrust(workDir);
    const state = JSON.parse(readFileSync(configPath(), 'utf8'));
    expect(state.projects['/other']).toEqual({ lastCost: 7 });
    expect(state.projects[canonical()].hasTrustDialogAccepted).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('merges after a competing writer releases the lock and respects cancellation while waiting', async () => {
    const lock = configPath() + '.lock';
    mkdirSync(lock);
    const controller = new AbortController();
    const cancelledDir = mkdtempSync(join(home, 'cancelled-'));
    const cancelled = prepareWorkflowClaudeTrust(cancelledDir, configPath(), controller.signal);
    const running = prepareWorkflowClaudeTrust(workDir, configPath());
    controller.abort();
    writeFileSync(configPath(), JSON.stringify({ projects: { concurrent: { keep: true } } }));
    rmdirSync(lock);
    await Promise.all([running, cancelled]);
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).projects).toEqual({
      concurrent: { keep: true }, [canonical()]: { hasTrustDialogAccepted: true },
    });
  });

  it('leaves a symlinked state file to Claude, including when several profiles share it', () => {
    const shared = join(home, 'shared-state');
    writeFileSync(shared, '{}');
    symlinkSync(shared, configPath());
    ensureClaudeFolderTrust(workDir);
    expect(lstatSync(configPath()).isSymbolicLink()).toBe(true);
    expect(readFileSync(shared, 'utf8')).toBe('{}');
  });

  it('carries a negative source decision into a new isolated profile and preserves it on resume', () => {
    const isolated = join(home, 'isolated.json');
    writeFileSync(configPath(), JSON.stringify({ projects: {
      [canonical()]: { hasTrustDialogAccepted: false }, '/other': { keepPrivate: true },
    } }));
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => true },
    );
    seed(isolated, workDir, () => {}, configPath());
    expect(JSON.parse(readFileSync(isolated, 'utf8')).projects).toEqual({ [canonical()]: { hasTrustDialogAccepted: false } });
    seed(isolated, workDir, () => {}, configPath());
    expect(JSON.parse(readFileSync(isolated, 'utf8')).projects[canonical()].hasTrustDialogAccepted).toBe(false);
    writeFileSync(isolated, JSON.stringify({ projects: { [canonical()]: { hasTrustDialogAccepted: true } } }));
    seed(isolated, workDir, () => {}, configPath());
    expect(JSON.parse(readFileSync(isolated, 'utf8')).projects[canonical()].hasTrustDialogAccepted).toBe(false);
    writeFileSync(isolated, JSON.stringify({ projects: { '/local': { keep: true } } }));
    seed(isolated, workDir, () => {}, configPath());
    expect(JSON.parse(readFileSync(isolated, 'utf8')).projects).toEqual({
      '/local': { keep: true }, [canonical()]: { hasTrustDialogAccepted: false },
    });
  });

  it.each([false, true])('drops the legacy gateway from seeded or existing isolated state (existing %s)', existing => {
    const isolated = join(home, 'isolated.json');
    const keep = { command: 'keep' };
    const state = JSON.stringify({
      hasCompletedOnboarding: true, projects: { [canonical()]: { hasTrustDialogAccepted: true } },
      mcpServers: { keep, botmux: { env: { BOTMUX_MCP_GATEWAY: '1' } } },
    });
    writeFileSync(configPath(), state);
    if (existing) writeFileSync(isolated, state);
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string, cliId: string) => void>(
      'seedAndTrustClaudeState', { readFileSync, realpathSync, updateClaudeStateFile, removeOwnedClaudeGateway, isWorkflowWorker: () => false },
    );
    seed(isolated, workDir, () => {}, configPath(), 'claude-code');
    expect(JSON.parse(readFileSync(isolated, 'utf8')).mcpServers).toEqual({ keep });
    expect(readFileSync(configPath(), 'utf8')).toBe(state);
  });

  it.each([false, true])('finishes onboarding without inferring trust from a damaged source (existing profile %s)', existing => {
    const isolated = join(home, 'isolated.json');
    if (existing) writeFileSync(isolated, JSON.stringify({ keep: 7, projects: { '/local': { hasTrustDialogAccepted: false } } }));
    writeFileSync(configPath(), '{');
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => false },
    );
    seed(isolated, workDir, () => {}, configPath());
    expect(existsSync(isolated)).toBe(true);
    const data = JSON.parse(readFileSync(isolated, 'utf8'));
    expect(data.hasCompletedOnboarding).toBe(true);
    expect(data.projects[canonical()]?.hasTrustDialogAccepted).toBeUndefined();
    if (existing) {
      expect(data.keep).toBe(7);
      expect(data.projects['/local'].hasTrustDialogAccepted).toBe(false);
    }
  });

  it.each([
    ['malformed JSON', '{', true, undefined],
    ['a projects:null map', JSON.stringify({ projects: null, keepTop: 1 }), false, 1],
    ['a projects array', JSON.stringify({ projects: [], keepTop: 2 }), false, 2],
  ])('repairs %s in an isolated profile so onboarding and trust are seeded (regression #3832)', (_label, damaged, expectBackup, keptTop) => {
    const isolated = join(home, 'isolated.json');
    writeFileSync(isolated, damaged, { mode: 0o600 });
    writeFileSync(configPath(), JSON.stringify({ projects: { [canonical()]: { hasTrustDialogAccepted: true } } }));
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => false },
    );
    seed(isolated, workDir, () => {}, configPath());
    const data = JSON.parse(readFileSync(isolated, 'utf8'));
    expect(data.hasCompletedOnboarding).toBe(true);
    expect(data.projects[canonical()].hasTrustDialogAccepted).toBe(true);
    if (keptTop !== undefined) expect(data.keepTop).toBe(keptTop);
    const backups = readdirSync(home).filter(name => name.startsWith('isolated.json.corrupt.'));
    if (expectBackup) {
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(home, backups[0]!), 'utf8')).toBe(damaged);
    } else {
      expect(backups).toEqual([]);
    }
    if (process.platform !== 'win32') expect(statSync(isolated).mode & 0o777).toBe(0o600);
  });

  it('repairs a non-object project entry in place without touching other projects', () => {
    const isolated = join(home, 'isolated.json');
    writeFileSync(isolated, JSON.stringify({
      keepTop: 3,
      projects: { [canonical()]: 'broken', '/other/project': { hasTrustDialogAccepted: false, note: 'keep' } },
    }));
    writeFileSync(configPath(), JSON.stringify({ projects: { [canonical()]: { hasTrustDialogAccepted: true } } }));
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => false },
    );
    seed(isolated, workDir, () => {}, configPath());
    const data = JSON.parse(readFileSync(isolated, 'utf8'));
    expect(data.keepTop).toBe(3);
    expect(data.projects[canonical()]).toEqual({ hasTrustDialogAccepted: true });
    expect(data.projects['/other/project']).toEqual({ hasTrustDialogAccepted: false, note: 'keep' });
    expect(readdirSync(home).filter(name => name.includes('.corrupt.'))).toEqual([]);
  });

  it('keeps an inherited negative decision when rebuilding a malformed target', () => {
    const isolated = join(home, 'isolated.json');
    writeFileSync(isolated, '{');
    writeFileSync(configPath(), JSON.stringify({ projects: { [canonical()]: { hasTrustDialogAccepted: false } } }));
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => false },
    );
    seed(isolated, workDir, () => {}, configPath());
    const data = JSON.parse(readFileSync(isolated, 'utf8'));
    expect(data.hasCompletedOnboarding).toBe(true);
    expect(data.projects[canonical()].hasTrustDialogAccepted).toBe(false);
    expect(readdirSync(home).filter(name => name.startsWith('isolated.json.corrupt.'))).toHaveLength(1);
  });

  it('persists a projects:null repair on a workflow worker even without a trust decision', () => {
    const isolated = join(home, 'isolated.json');
    writeFileSync(isolated, JSON.stringify({ hasCompletedOnboarding: true, projects: null }));
    const seed = loadWorkerFunction<(path: string, cwd: string, log: () => void, source: string) => void>(
      'seedAndTrustClaudeState', { existsSync, readFileSync, realpathSync, updateClaudeStateFile, isWorkflowWorker: () => true },
    );
    seed(isolated, workDir, () => {}, join(home, 'missing-source.json'));
    const data = JSON.parse(readFileSync(isolated, 'utf8'));
    expect(data.projects).toEqual({});
    expect(data.hasCompletedOnboarding).toBe(true);
  });

  it('leaves malformed JSON untouched by default and only rebuilds when repair is opted in', () => {
    const target = join(home, 'generic.json');
    writeFileSync(target, '{');
    expect(updateClaudeStateFile(target, () => ({ fixed: true }))).toBeUndefined();
    expect(readFileSync(target, 'utf8')).toBe('{');
    expect(updateClaudeStateFile(target, () => ({ fixed: true }), { repairCorruptTarget: true })).toBeUndefined();
    const repaired = JSON.parse(readFileSync(target, 'utf8'));
    expect(repaired).toEqual({ fixed: true });
    const backup = readdirSync(home).find(name => name.startsWith('generic.json.corrupt.'));
    expect(backup).toBeTruthy();
    expect(readFileSync(join(home, backup!), 'utf8')).toBe('{');
  });

  it('keeps a byte-faithful backup when the corrupt target contains invalid UTF-8', () => {
    const target = join(home, 'generic-utf8.json');
    // Invalid UTF-8 lead/continuation bytes interleaved with an ASCII '{'.
    const original = Buffer.from([0xff, 0xfe, 0xfd, 0x7b, 0x80]);
    writeFileSync(target, original);
    expect(() => updateClaudeStateFile(target, () => ({ fixed: true }), { repairCorruptTarget: true })).not.toThrow();
    const backupName = readdirSync(home).find(name => name.startsWith('generic-utf8.json.corrupt.'));
    expect(backupName).toBeTruthy();
    expect(readFileSync(join(home, backupName!)).equals(original)).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ fixed: true });
  });

  it('is idempotent and does not rewrite when already trusted', () => {
    ensureClaudeFolderTrust(workDir);
    const firstMtime = readFileSync(configPath(), 'utf-8');
    ensureClaudeFolderTrust(workDir);
    expect(readFileSync(configPath(), 'utf-8')).toBe(firstMtime);
  });

  it('swallows malformed JSON without throwing', () => {
    writeFileSync(configPath(), '{ not valid json');
    expect(() => ensureClaudeFolderTrust(workDir)).not.toThrow();
    // Left the corrupt file untouched (best-effort: never destroys user data).
    expect(readFileSync(configPath(), 'utf-8')).toBe('{ not valid json');
  });
});
