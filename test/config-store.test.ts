import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, statSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRawConfig, writeRawConfigAtomic, findEntryIndex, rmwBotEntry } from '../src/services/config-store.js';
import { registerAwaySummaryFocusRevocationHandler } from '../src/services/away-summary-focus-revocation.js';

let dir: string; let cfg: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cfgstore-'));
  cfg = join(dir, 'bots.json');
  // The atomic-write guard now also runs the same full parse the daemon loader
  // uses, so the mechanics fixture must itself be a loadable generation.
  writeFileSync(cfg, JSON.stringify([{ larkAppId: 'a1', larkAppSecret: 's', allowedUsers: ['ou_x'] }], null, 2), { mode: 0o600 });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('config-store', () => {
  it('writeRawConfigAtomic keeps file 0o600', async () => {
    const raw = await readRawConfig(cfg);
    raw[0].allowedUsers.push('ou_y');
    await writeRawConfigAtomic(cfg, raw);
    expect(statSync(cfg).mode & 0o777).toBe(0o600);
    expect((await readRawConfig(cfg))[0].allowedUsers).toEqual(['ou_x', 'ou_y']);
  });

  it('preserves an operator edit queued by the final synchronous guard', async () => {
    const raw = await readRawConfig(cfg), operator = structuredClone(raw), events: string[] = [];
    raw[0].allowedUsers = ['ou_next'];
    operator[0].allowedUsers = ['ou_operator'];
    await writeRawConfigAtomic(cfg, raw, () => {
      events.push('committed');
      expect(JSON.parse(readFileSync(cfg, 'utf8'))[0].allowedUsers).toEqual(['ou_next']);
    }, undefined, () => {
      events.push('checked');
      queueMicrotask(() => {
        writeFileSync(cfg, JSON.stringify(operator), { mode: 0o600 });
        events.push('operator-edit');
      });
    });
    expect(events).toEqual(['checked', 'committed', 'operator-edit']);
    expect((await readRawConfig(cfg))[0].allowedUsers).toEqual(['ou_operator']);
  });

  it('vetoes a guarded commit after staging without notifying committed readers', async () => {
    const before = readFileSync(cfg, 'utf8'), raw = await readRawConfig(cfg);
    raw[0].allowedUsers = ['ou_next'];
    let committed = false;
    await expect(writeRawConfigAtomic(cfg, raw, () => { committed = true; }, undefined,
      () => { throw new Error('generation_changed'); })).rejects.toThrow('generation_changed');
    expect(readFileSync(cfg, 'utf8')).toBe(before);
    expect(committed).toBe(false);
  });

  it('rejects an uncoordinated bots.json write in primary mode', async () => {
    vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
    await expect(writeRawConfigAtomic(cfg, [{ larkAppId: 'a1', allowedUsers: ['ou_y'] }]))
      .rejects.toThrow('durable_config_coordinator_required');
    expect((await readRawConfig(cfg))[0].allowedUsers).toEqual(['ou_x']);
  });

  it('rejects network policy combinations before changing durable configuration', async () => {
    const policy = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' } };
    const before = readFileSync(cfg, 'utf8');
    await expect(writeRawConfigAtomic(cfg, [{ larkAppId: 'a1', sandboxNetworkPolicy: policy, sandbox: false }])).rejects.toThrow('sandbox_network_policy_requires_local_pty_oncall');
    await expect(writeRawConfigAtomic(cfg, [{ larkAppId: 'a1', sandboxNetworkPolicy: { ...policy, proxy: 'http://example.org' }, sandbox: true }])).rejects.toThrow('invalid_sandbox_network_policy');
    expect(readFileSync(cfg, 'utf8')).toBe(before);
  });

  it('keeps live recap revocation ahead of a failing post-rename hook', async () => {
    const raw = await readRawConfig(cfg);
    raw[0].replyCardRecap = true;
    writeFileSync(cfg, JSON.stringify(raw));
    const events: string[] = [];
    const dispose = registerAwaySummaryFocusRevocationHandler(appId => { events.push(`notify:${appId}`); });
    try {
      await expect(rmwBotEntry('a1', entry => {
        // Default-ON semantics: off persists an explicit false.
        entry.replyCardRecap = false;
        return { write: true, result: null };
      }, {
        path: cfg,
        onCommitted: () => { events.push('hook'); throw new Error('fixture hook failure'); },
      })).rejects.toThrow('fixture hook failure');
      expect(events).toEqual(['notify:a1', 'hook']);
      expect((await readRawConfig(cfg))[0].replyCardRecap).toBe(false);
    } finally { dispose(); }
  });

  it('findEntryIndex matches by larkAppId', async () => {
    expect(findEntryIndex(await readRawConfig(cfg), 'a1')).toBe(0);
    expect(findEntryIndex(await readRawConfig(cfg), 'nope')).toBe(-1);
  });

  it('rejects an impending quota fallback cycle before replacing the file', async () => {
    const before = readFileSync(cfg, 'utf8');
    const cyclic = [
      { larkAppId: 'cli_a', quotaFallbackBot: { enabled: true, targetAppId: 'cli_b' } },
      { larkAppId: 'cli_b', quotaFallbackBot: { enabled: true, targetAppId: 'cli_a' } },
    ];
    await expect(writeRawConfigAtomic(cfg, cyclic)).rejects.toThrow('cli_a -> cli_b -> cli_a');
    expect(readFileSync(cfg, 'utf8')).toBe(before);
  });
});
