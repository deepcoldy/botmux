import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonRegistry } from '../src/dashboard/registry.js';
import {
  isDaemonDescriptorOlder,
  isDaemonDescriptorFresh,
  removeDaemonDescriptorForBoot,
  writeDaemonDescriptorIfCurrent,
} from '../src/services/daemon-descriptor.js';
import { DAEMON_HEARTBEAT_STALE_MS } from '../src/utils/daemon-heartbeat.js';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-daemon-descriptor-'));
  path = join(dir, 'cli_owner.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function descriptor(bootInstanceId: string, overrides: Record<string, unknown> = {}) {
  return {
    larkAppId: 'cli_owner', botName: 'Owner', botIndex: 0, ipcPort: 7891,
    pid: 123, startedAt: 1_000, lastHeartbeat: 10_000,
    resolvedAllowedUsers: ['ou_current'], bootInstanceId,
    ...overrides,
  };
}

function persisted(): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

describe('daemon descriptor generation writer', () => {
  it('rejects a late older startedAt while allowing the same boot to refresh', () => {
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('old-boot'), 10_000)).toBe(true);
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('new-boot', {
      startedAt: 2_000, lastHeartbeat: 11_000,
    }), 11_000)).toBe(true);
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('old-boot', {
      lastHeartbeat: 12_000, resolvedAllowedUsers: ['ou_revoked'],
    }), 12_000)).toBe(false);
    expect(persisted()).toMatchObject({ bootInstanceId: 'new-boot', resolvedAllowedUsers: ['ou_current'] });

    expect(writeDaemonDescriptorIfCurrent(path, descriptor('new-boot', {
      startedAt: 2_000, lastHeartbeat: 13_000,
    }), 13_000)).toBe(true);
    expect(persisted().lastHeartbeat).toBe(13_000);
  });

  it('uses native process birth to order boots with equal wall-clock startedAt', () => {
    const older = descriptor('old-boot', { processStartIdentity: '100' });
    const newer = descriptor('new-boot', { processStartIdentity: '200' });
    expect(isDaemonDescriptorOlder(older, newer)).toBe(true);
    expect(isDaemonDescriptorOlder(newer, older)).toBe(false);
    expect(writeDaemonDescriptorIfCurrent(path, newer, 10_000)).toBe(true);
    expect(writeDaemonDescriptorIfCurrent(path, older, 11_000)).toBe(false);
    expect(persisted().bootInstanceId).toBe('new-boot');
  });

  it('allows an older live boot to publish after the newer descriptor expires', () => {
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('new-boot', { startedAt: 2_000 }), 10_000)).toBe(true);
    const now = 10_000 + DAEMON_HEARTBEAT_STALE_MS + 1;
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('old-boot', {
      lastHeartbeat: now, resolvedAllowedUsers: ['ou_revoked'],
    }), now)).toBe(true);
    expect(persisted().bootInstanceId).toBe('old-boot');
  });

  it('bounds future and malformed heartbeat evidence used for generation fencing', () => {
    const now = 10_000;
    expect(isDaemonDescriptorFresh({ lastHeartbeat: now + DAEMON_HEARTBEAT_STALE_MS }, now)).toBe(true);
    expect(isDaemonDescriptorFresh({ lastHeartbeat: now + DAEMON_HEARTBEAT_STALE_MS + 1 }, now)).toBe(false);
    expect(isDaemonDescriptorFresh({ lastHeartbeat: now - DAEMON_HEARTBEAT_STALE_MS }, now)).toBe(true);
    expect(isDaemonDescriptorFresh({ lastHeartbeat: now - DAEMON_HEARTBEAT_STALE_MS - 1 }, now)).toBe(false);
    expect(isDaemonDescriptorFresh({ lastHeartbeat: Number.NaN }, now)).toBe(false);
    expect(isDaemonDescriptorFresh({}, now)).toBe(false);
  });

  it('allows failover when the newer descriptor heartbeat is far in the future', () => {
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('new-boot', {
      startedAt: 2_000, lastHeartbeat: 10_000_000,
    }), 10_000)).toBe(true);
    const recoveryAt = 10_000 + DAEMON_HEARTBEAT_STALE_MS + 1;
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('old-boot', {
      lastHeartbeat: recoveryAt, resolvedAllowedUsers: ['ou_revoked'],
    }), recoveryAt)).toBe(true);
    expect(persisted().bootInstanceId).toBe('old-boot');
  });

  it('keeps removal ownership and never deletes a successor descriptor', () => {
    expect(writeDaemonDescriptorIfCurrent(path, descriptor('new-boot'), 10_000)).toBe(true);
    expect(removeDaemonDescriptorForBoot(path, 'old-boot')).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(removeDaemonDescriptorForBoot(path, 'new-boot')).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(removeDaemonDescriptorForBoot(path, 'new-boot')).toBe(false);
  });
});

describe('DaemonRegistry generation fence', () => {
  it('ignores a late older file while the new boot is fresh, then permits failover after expiry', async () => {
    let now = 20_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    writeFileSync(path, JSON.stringify(descriptor('new-boot', { startedAt: 2_000, lastHeartbeat: now })));
    const registry = new DaemonRegistry(dir, { refreshIntervalMs: 0, watchDebounceMs: 60_000 });
    await registry.start();
    try {
      expect(registry.getByAppId('cli_owner')?.bootInstanceId).toBe('new-boot');

      now += 1_000;
      writeFileSync(path, JSON.stringify(descriptor('old-boot', {
        lastHeartbeat: now, resolvedAllowedUsers: ['ou_revoked'],
      })));
      (registry as unknown as { refresh(): void }).refresh();
      expect(registry.getByAppId('cli_owner')).toMatchObject({
        bootInstanceId: 'new-boot', resolvedAllowedUsers: ['ou_current'],
      });

      now += DAEMON_HEARTBEAT_STALE_MS + 1;
      writeFileSync(path, JSON.stringify(descriptor('old-boot', {
        lastHeartbeat: now, resolvedAllowedUsers: ['ou_revoked'],
      })));
      (registry as unknown as { refresh(): void }).refresh();
      expect(registry.getByAppId('cli_owner')).toMatchObject({
        bootInstanceId: 'old-boot', resolvedAllowedUsers: ['ou_revoked'],
      });
    } finally {
      registry.stop();
    }
  });

  it('does not let a far-future heartbeat pin the previous generation', async () => {
    let now = 20_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    writeFileSync(path, JSON.stringify(descriptor('new-boot', {
      startedAt: 2_000, lastHeartbeat: 10_000_000,
    })));
    const registry = new DaemonRegistry(dir, { refreshIntervalMs: 0, watchDebounceMs: 60_000 });
    await registry.start();
    try {
      writeFileSync(path, JSON.stringify(descriptor('old-boot', {
        lastHeartbeat: now, resolvedAllowedUsers: ['ou_revoked'],
      })));
      (registry as unknown as { refresh(): void }).refresh();
      expect(registry.getByAppId('cli_owner')).toMatchObject({
        bootInstanceId: 'old-boot', resolvedAllowedUsers: ['ou_revoked'],
      });
    } finally {
      registry.stop();
    }
  });
});
