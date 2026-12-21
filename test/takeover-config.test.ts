import fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TakeoverConfig } from '../src/services/takeover-config.js';
import {
  UnknownFaultDomainSignalProvider,
  type FaultDomainSignal,
  type FaultDomainSignalProvider,
} from '../src/services/fault-domain-signal.js';

describe('TakeoverConfig', () => {
  let dir: string;
  let path: string;
  let now: number;
  let generation: number;
  let config: TakeoverConfig;

  beforeEach(() => {
    dir = fs.mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'takeover-config-'));
    path = join(dir, 'takeover.json');
    now = 10_000;
    generation = 1_700_000_000_000;
    config = new TakeoverConfig(path, () => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(raw: string): void {
    fs.writeFileSync(path, raw);
    generation += 1_000;
    fs.utimesSync(path, new Date(generation), new Date(generation));
  }

  function writeConfig(value: unknown): void {
    write(JSON.stringify(value));
  }

  it('defaults off without creating a missing file or its parent', () => {
    expect(config.enabled('cli_a')).toBe(false);
    expect(fs.existsSync(path)).toBe(false);
    const missingParent = join(dir, 'absent', 'takeover.json');
    expect(new TakeoverConfig(missingParent).enabled('cli_a')).toBe(false);
    expect(fs.existsSync(join(dir, 'absent'))).toBe(false);
  });

  it('reads synchronously at ingress and notices enable/disable mtime changes', () => {
    writeConfig({ version: 1, enabled: false });
    expect(config.enabled('cli_a')).toBe(false);
    writeConfig({ version: 1, enabled: true });
    expect(config.enabled('cli_a')).toBe(true);
    expect(config.enabled('cli_b')).toBe(true);
    writeConfig({ version: 1, enabled: false });
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('matches receiver app IDs exactly, with an empty allowlist enabling none', () => {
    writeConfig({ version: 1, enabled: true, apps: ['cli_a', 'cli_a'] });
    expect(config.enabled('cli_a')).toBe(true);
    for (const appId of ['cli_b', 'CLI_A', 'cli_a ', 'cli']) {
      expect(config.enabled(appId)).toBe(false);
    }
    writeConfig({ version: 1, enabled: true, apps: [] });
    expect(config.enabled('cli_a')).toBe(false);
    writeConfig({ version: 1, enabled: false, apps: ['cli_a'] });
    expect(config.enabled('cli_a')).toBe(false);
  });

  it.each([
    { label: 'empty', raw: '' },
    { label: 'malformed JSON', raw: '{' },
    { label: 'null', raw: 'null' },
    { label: 'array', raw: '[]' },
    { label: 'string', raw: '"true"' },
    { label: 'boolean', raw: 'true' },
    { label: 'number', raw: '1' },
    { label: 'empty object', raw: '{}' },
    { label: 'missing version', raw: '{"enabled":true}' },
    { label: 'future version', raw: '{"version":2,"enabled":true}' },
    { label: 'string version', raw: '{"version":"1","enabled":true}' },
    { label: 'missing enabled', raw: '{"version":1}' },
    { label: 'string enabled', raw: '{"version":1,"enabled":"true"}' },
    { label: 'numeric enabled', raw: '{"version":1,"enabled":1}' },
    { label: 'null apps', raw: '{"version":1,"enabled":true,"apps":null}' },
    { label: 'string apps', raw: '{"version":1,"enabled":true,"apps":"cli_a"}' },
    { label: 'mixed apps', raw: '{"version":1,"enabled":true,"apps":["cli_a",1]}' },
    { label: 'object apps', raw: '{"version":1,"enabled":true,"apps":[{}]}' },
    { label: 'unknown key', raw: '{"version":1,"enabled":true,"appIds":["cli_a"]}' },
    { label: 'prototype key', raw: '{"version":1,"enabled":true,"__proto__":{}}' },
  ])('rejects $label on cold read and after a cached true', ({ raw }) => {
    write(raw);
    expect(config.enabled('cli_a')).toBe(false);
    writeConfig({ version: 1, enabled: true });
    expect(config.enabled('cli_a')).toBe(true);
    write(raw);
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('clears cached true immediately on deletion and recovers on creation', () => {
    writeConfig({ version: 1, enabled: true });
    expect(config.enabled('cli_a')).toBe(true);
    fs.unlinkSync(path);
    expect(config.enabled('cli_a')).toBe(false);
    writeConfig({ version: 1, enabled: true });
    expect(config.enabled('cli_a')).toBe(true);
  });

  it('treats a non-regular path as disabled without attempting to read it', () => {
    fs.mkdirSync(path);
    const read = vi.spyOn(fs, 'readFileSync');
    expect(config.enabled('cli_a')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('caches content, but unchanged metadata cannot keep stale true at 60 seconds', () => {
    write('{"version":1,"enabled":true} ');
    const original = fs.statSync(path);
    const read = vi.spyOn(fs, 'readFileSync');
    expect(config.enabled('cli_a')).toBe(true);
    fs.writeFileSync(path, '{"version":1,"enabled":false}');
    fs.utimesSync(path, original.atime, original.mtime);
    expect(fs.statSync(path).mtimeMs).toBe(original.mtimeMs);
    expect(fs.statSync(path).size).toBe(original.size);
    now += 59_999;
    expect(config.enabled('cli_a')).toBe(true);
    expect(config.enabled('cli_b')).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    expect(config.enabled('cli_a')).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('bounds same-mtime atomic replacement staleness to 60 seconds', () => {
    write('{"version":1,"enabled":true} ');
    const original = fs.statSync(path);
    expect(config.enabled('cli_a')).toBe(true);
    const replacement = join(dir, 'replacement.json');
    fs.writeFileSync(replacement, '{"version":1,"enabled":false}');
    fs.utimesSync(replacement, original.atime, original.mtime);
    fs.renameSync(replacement, path);
    expect(fs.statSync(path).mtimeMs).toBe(original.mtimeMs);
    expect(fs.statSync(path).size).toBe(original.size);
    now += 60_000;
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('cannot revive a pre-failure snapshot if old metadata reappears', () => {
    writeConfig({ version: 1, enabled: true });
    const original = fs.statSync(path);
    expect(config.enabled('cli_a')).toBe(true);
    writeConfig({ version: 1, enabled: false });
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('controlled permission failure'), { code: 'EACCES' });
    });
    expect(config.enabled('cli_a')).toBe(false);
    read.mockRestore();
    fs.utimesSync(path, original.atime, original.mtime);
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('forces unchanged valid bytes to be reread on every 60-second boundary', () => {
    writeConfig({ version: 1, enabled: true });
    const read = vi.spyOn(fs, 'readFileSync');
    expect(config.enabled('cli_a')).toBe(true);
    now += 60_000;
    expect(config.enabled('cli_a')).toBe(true);
    now += 59_999;
    expect(config.enabled('cli_a')).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    now += 1;
    expect(config.enabled('cli_a')).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('refreshes same-mtime invalid content after repair at the TTL boundary', () => {
    write('{');
    const original = fs.statSync(path);
    expect(config.enabled('cli_a')).toBe(false);
    fs.writeFileSync(path, '{"version":1,"enabled":true}');
    fs.utimesSync(path, original.atime, original.mtime);
    now += 60_000;
    expect(config.enabled('cli_a')).toBe(true);
  });

  it.each([{ code: 'EACCES' }, { code: 'EIO' }])(
    'drops stale true after a refresh read fails with $code and retries safely',
    ({ code }) => {
      writeConfig({ version: 1, enabled: true });
      expect(config.enabled('cli_a')).toBe(true);
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
        throw Object.assign(new Error('controlled read failure'), { code });
      });
      now += 60_000;
      expect(config.enabled('cli_a')).toBe(false);
      expect(config.enabled('cli_a')).toBe(false);
      expect(read).toHaveBeenCalled();
      read.mockRestore();
      expect(config.enabled('cli_a')).toBe(true);
    },
  );

  it('fails open to ordinary handling on cold read failure', () => {
    writeConfig({ version: 1, enabled: true });
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('controlled permission failure'), { code: 'EACCES' });
    });
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('drops cached true immediately on stat failure', () => {
    writeConfig({ version: 1, enabled: true });
    expect(config.enabled('cli_a')).toBe(true);
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('controlled stat failure'), { code: 'EACCES' });
    });
    expect(config.enabled('cli_a')).toBe(false);
    stat.mockRestore();
    expect(config.enabled('cli_a')).toBe(true);
  });

  it('refreshes rather than prolonging cached true when the clock moves backwards', () => {
    writeConfig({ version: 1, enabled: true });
    const original = fs.statSync(path);
    expect(config.enabled('cli_a')).toBe(true);
    fs.writeFileSync(path, '{"version":1,"enabled":false}');
    fs.utimesSync(path, original.atime, original.mtime);
    now -= 1;
    expect(config.enabled('cli_a')).toBe(false);
  });

  it('does not share snapshots across separate config paths', () => {
    writeConfig({ version: 1, enabled: true });
    const otherPath = join(dir, 'other.json');
    fs.writeFileSync(otherPath, '{"version":1,"enabled":false}');
    const other = new TakeoverConfig(otherPath, () => now);
    expect(config.enabled('cli_a')).toBe(true);
    expect(other.enabled('cli_a')).toBe(false);
    expect(config.enabled('cli_a')).toBe(true);
  });

  it('leaves source config bytes, permissions, mtime and environment unchanged', () => {
    const raw = '{\n  "version": 1, "enabled": true, "apps": ["cli_a"]\n}\n';
    write(raw);
    fs.chmodSync(path, 0o600);
    const before = fs.statSync(path);
    const env = { ...process.env };
    const interval = vi.spyOn(globalThis, 'setInterval');
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    config = new TakeoverConfig(path, () => now);
    expect(config.enabled('cli_a')).toBe(true);
    now += 60_000;
    expect(config.enabled('cli_b')).toBe(false);
    expect(interval).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    expect(fs.readFileSync(path, 'utf8')).toBe(raw);
    const after = fs.statSync(path);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode).toBe(before.mode);
    expect(process.env).toEqual(env);
    expect(fs.readdirSync(dir)).toEqual(['takeover.json']);
  });
});

describe('unknown fault-domain signal provider', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns unknown, not a fabricated fresh or stale health observation, without I/O', () => {
    const read = vi.spyOn(fs, 'readFileSync');
    const stat = vi.spyOn(fs, 'statSync');
    const fetch = vi.spyOn(globalThis, 'fetch');
    const interval = vi.spyOn(globalThis, 'setInterval');
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const provider: FaultDomainSignalProvider = new UnknownFaultDomainSignalProvider();
    const observation: FaultDomainSignal = {
      faultDomain: 'opaque-scope-fingerprint',
      consecutiveFailures: 3,
      lastSuccessAtMs: null,
      observedAtMs: 1_000,
      freshnessMs: 60_000,
    };
    // Both known-looking and unknown identities remain unknown in Phase 1.
    expect(provider.read(observation.faultDomain)).toBeNull();
    expect(provider.read('another-opaque-scope')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
  });
});
