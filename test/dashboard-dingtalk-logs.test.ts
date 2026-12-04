import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dingtalkDashboardLogs } from '../src/dashboard/dingtalk/logs.js';
import { DingtalkDashboardError } from '../src/dashboard/dingtalk/config.js';
import { dingtalkConfigId, dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { resolveDingtalkLogFiles } from '../src/im/dingtalk/config/logs.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { spawnSyncTsEval } from './helpers/ts-runner.js';

describe('DingTalk Dashboard controlled log diagnostics', () => {
  let f: Awaited<ReturnType<typeof dingtalkRuntimeFixture>>;
  let id: string, logDir: string;
  beforeEach(async () => {
    f = await dingtalkRuntimeFixture(); id = dingtalkConfigId(f.file);
    logDir = join(f.directory, 'fleet-logs'); mkdirSync(logDir);
  });
  afterEach(() => f.cleanup());
  const options = (inSandbox = false) => ({
    root: f.root, logDir, sandbox: () => ({ inSandbox, hostProcessesHidden: inSandbox }),
  });
  const files = (source: 'gateway' | 'core') => resolveDingtalkLogFiles({ file: f.file, root: f.root, logDir, source });
  function expectFailure(fn: () => unknown, status: number, message?: string) {
    try { fn(); throw new Error('expected rejection'); }
    catch (error) {
      expect(error).toBeInstanceOf(DingtalkDashboardError);
      expect(error).toMatchObject({ status, ...(message ? { message } : {}) });
    }
  }

  it('defaults to gateway/100 and returns structured missing streams with an explicit sandbox hint', () => {
    const result = dingtalkDashboardLogs(id, new URLSearchParams(), options());
    expect(result).toEqual({
      id, source: 'gateway', lines: 100, sandboxHint: false,
      streams: { out: { status: 'missing', text: '', truncated: false }, err: { status: 'missing', text: '', truncated: false } },
    });
    expect(dingtalkDashboardLogs(id, new URLSearchParams(), options(true)).sandboxHint).toBe(true);
  });

  it.each(['gateway', 'core'] as const)('reads %s logs while both config and desired JSON are damaged', source => {
    const selected = files(source), other = files(source === 'gateway' ? 'core' : 'gateway');
    writeFileSync(selected.out, 'old\nwanted-output'); writeFileSync(selected.err, 'wanted-error');
    writeFileSync(other.out, 'wrong-source-output');
    writeFileSync(f.file, '{private-invalid-config');
    writeFileSync(dingtalkDesiredStatePath(f.root), '{private-invalid-intent', { mode: 0o600 });
    const result = dingtalkDashboardLogs(id, new URLSearchParams({ source, lines: '1' }), options());
    expect(result).toEqual({
      id, source, lines: 1, sandboxHint: false,
      streams: { out: { status: 'ok', text: 'wanted-output', truncated: true }, err: { status: 'ok', text: 'wanted-error', truncated: false } },
    });
    expect(JSON.stringify(result)).not.toContain('wrong-source-output');
    expect(JSON.stringify(result)).not.toContain('private-invalid');
    expect(readFileSync(f.file, 'utf8')).toBe('{private-invalid-config');
    expect(readFileSync(dingtalkDesiredStatePath(f.root), 'utf8')).toBe('{private-invalid-intent');
  });

  it('does not dereference a credential-like config symlink merely to locate core logs', () => {
    const secret = join(f.directory, 'sensitive-source');
    writeFileSync(secret, 'credential-not-a-log', { mode: 0o600 });
    rmSync(f.file); symlinkSync(secret, f.file);
    writeFileSync(files('core').out, 'actual-core-log');
    const result = dingtalkDashboardLogs(id, new URLSearchParams({ source: 'core' }), options());
    expect(result.streams.out.text).toBe('actual-core-log');
    expect(JSON.stringify(result)).not.toContain('credential-not-a-log');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('rejects unsupported, duplicate, malformed, and path-bearing query parameters', () => {
    for (const query of [
      'source=', 'source=stdout', 'source=../core', 'source=core&source=gateway',
      'lines=1&lines=1', 'lines=', 'lines=0', 'lines=-1', 'lines=2001', 'lines=1.5',
      'lines=1e3', 'lines=0x10', 'lines=NaN', 'lines=Infinity', 'lines=%201',
      `lines=${'9'.repeat(400)}`, 'file=/tmp/log', 'path=/tmp/log', 'out=/tmp/log', '__proto__=x',
    ]) {
      expectFailure(() => dingtalkDashboardLogs(id, new URLSearchParams(query), options()), 400, 'dingtalk_invalid_log_query');
    }
  });

  it('refuses invalid or unknown IDs, including an empty pairing folder', () => {
    for (const target of ['../../config.json', id.slice(0, 63), 'f'.repeat(64)]) {
      expectFailure(() => dingtalkDashboardLogs(target, new URLSearchParams(), options()), 404, 'dingtalk_connection_not_found');
    }
    const draft = dingtalkConfigPath('empty-pairing', f.root); mkdirSync(dirname(draft), { mode: 0o700 });
    expectFailure(() => dingtalkDashboardLogs(dingtalkConfigId(draft), new URLSearchParams(), options()),
      404, 'dingtalk_connection_not_found');
  });

  it.each(['symlink', 'dangling', 'directory', 'fifo'])('returns unreadable for a %s stream and still returns its regular sibling', kind => {
    const selected = files('core');
    writeFileSync(selected.out, 'safe-output');
    const external = join(f.directory, 'sensitive');
    if (kind === 'directory') mkdirSync(selected.err);
    else if (kind === 'fifo') {
      if (process.platform === 'win32') return;
      const made = spawnSyncTsEval(`import { execFileSync } from 'node:child_process';
        execFileSync('mkfifo', [${JSON.stringify(selected.err)}]);`, { timeout: 5000 });
      expect(made.status).toBe(0);
    } else {
      if (kind === 'symlink') writeFileSync(external, 'sensitive-not-logs');
      symlinkSync(external, selected.err);
    }
    const result = dingtalkDashboardLogs(id, new URLSearchParams({ source: 'core' }), options());
    expect(result.streams).toEqual({
      out: { status: 'ok', text: 'safe-output', truncated: false },
      err: { status: 'unreadable', text: '', truncated: false },
    });
    expect(JSON.stringify(result)).not.toContain('sensitive-not-logs');
  });

  it('propagates bounded UTF-8-safe tail and truncation metadata through the Dashboard DTO', () => {
    const selected = files('gateway');
    writeFileSync(selected.out, `${'😀'.repeat(100000)}Z`);
    const lines = Array.from({ length: 2100 }, (_, i) => `line-${i}`);
    writeFileSync(selected.err, lines.join('\n'));
    const result = dingtalkDashboardLogs(id, new URLSearchParams({ source: 'gateway', lines: '2000' }), options());
    expect(result.lines).toBe(2000);
    expect(result.streams.out.status).toBe('ok');
    expect(result.streams.out.truncated).toBe(true);
    expect(Buffer.byteLength(result.streams.out.text)).toBeLessThanOrEqual(256 * 1024);
    expect(result.streams.out.text).not.toContain('\ufffd');
    expect(result.streams.out.text.endsWith('Z')).toBe(true);
    expect(result.streams.err).toEqual({ status: 'ok', text: lines.slice(-2000).join('\n'), truncated: true });
  });

  it('rejects private-tree redirection instead of reading another connection logs', () => {
    const other = dingtalkConfigPath('other-connection', f.root);
    mkdirSync(dirname(other), { mode: 0o700 }); writeFileSync(other, '{}', { mode: 0o600 });
    writeFileSync(join(dirname(other), 'core-out.log'), 'another-connections-log');
    rmSync(f.botRoot, { recursive: true }); symlinkSync(dirname(other), f.botRoot);
    expectFailure(() => dingtalkDashboardLogs(id, new URLSearchParams({ source: 'core' }), options()), 409);
  });
});
