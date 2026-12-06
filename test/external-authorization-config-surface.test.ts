import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findConfigField, coerceConfigValue } from '../src/services/bot-config-store.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function executable(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-auth-config-surface-'));
  dirs.push(dir);
  const path = join(dir, 'authorizer.sh');
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

describe('externalActorAuthorization config surface', () => {
  it('registers the field as a clearable JSON config entry like remoteRunner/triggerUserAuth', () => {
    const spec = findConfigField('externalActorAuthorization');
    expect(spec).toBeTruthy();
    expect(spec?.configKey).toBe('externalActorAuthorization');
    expect(spec?.kind).toBe('json');
    expect(spec?.clearable).toBe(true);
    expect(findConfigField('EXTERNALACTORAUTHORIZATION')?.key).toBe('externalActorAuthorization');
  });

  it('coerces a valid block through the same fail-closed parser as the bots.json loader', () => {
    const command = executable();
    const spec = findConfigField('externalActorAuthorization')!;
    const result = coerceConfigValue(spec, JSON.stringify({
      enabled: true,
      command,
      pollIntervalMs: 1234,
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      enabled: true,
      command,
      pollIntervalMs: 1234,
      beginTimeoutMs: 15_000,
      checkTimeoutMs: 5_000,
      waitTimeoutMs: 86_400_000,
    });
  });

  it('rejects an enabled block whose command is missing or not executable instead of accepting it', () => {
    const spec = findConfigField('externalActorAuthorization')!;
    const missing = coerceConfigValue(spec, JSON.stringify({
      enabled: true,
      command: '/definitely/not/here/authorizer',
    }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason.startsWith('invalid_external_actor_authorization:')).toBe(true);

    const relative = coerceConfigValue(spec, JSON.stringify({ enabled: true, command: './authorizer.sh' }));
    expect(relative.ok).toBe(false);
  });

  it('normalizes an explicit disabled block to null so the write deletes the key', () => {
    const spec = findConfigField('externalActorAuthorization')!;
    const result = coerceConfigValue(spec, JSON.stringify({ enabled: false }));
    expect(result).toEqual({ ok: true, value: null });
  });

  it('round-trips the block through parseBotConfigsFromText (the daemon loader door)', () => {
    const command = executable();
    const [cfg] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_external_auth_surface_probe',
      larkAppSecret: 'secret',
      externalActorAuthorization: { enabled: true, command },
    }]));
    expect(cfg.externalActorAuthorization).toMatchObject({ enabled: true, command });
  });
});
