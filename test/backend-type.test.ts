import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLegacyPtyBackend,
  legacyPtyMigrationSignal,
  normalizeBackendType,
  parseEditableBackendType,
  resetLegacyBackendWarningForTests,
} from '../src/core/backend-type.js';
import { resolveSpawnBackendType } from '../src/core/persistent-backend.js';
import { selectSessionBackend } from '../src/adapters/backend/session-backend-selector.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

let root: string;
let previousDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bm-backend-type-'));
  previousDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init('legacy-backend-test');
  resetLegacyBackendWarningForTests();
});

afterEach(() => {
  config.session.dataDir = previousDir;
  sessionStore.init('legacy-backend-test');
  resetLegacyBackendWarningForTests();
  rmSync(root, { recursive: true, force: true });
});

describe('removed pty configuration compatibility', () => {
  it('normalizes legacy values to hc but rejects them for new edits', () => {
    expect(normalizeBackendType('pty')).toBe('hc');
    expect(normalizeBackendType(' PTY ')).toBe('hc');
    expect(parseEditableBackendType('pty')).toBeUndefined();
    expect(parseEditableBackendType('hc')).toBe('hc');
    expect(resolveSpawnBackendType('pty' as never, undefined, 'tmux')).toBe('hc');
  });

  it('maps a legacy bots.json backend to hc during registry parsing', () => {
    const [bot] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'app_legacy', larkAppSecret: 'secret', backendType: 'pty', cliId: 'claude-code',
    }]));
    expect(bot?.backendType).toBe('hc');
    // The origin must survive normalization so the spawn path can preserve the
    // OSC-CLI → tmux migration preference.
    expect(bot?.backendTypeMigratedFrom).toBe('pty');
  });

  it('detects the legacy pty spelling and aggregates the migration origin', () => {
    expect(isLegacyPtyBackend('pty')).toBe(true);
    expect(isLegacyPtyBackend('  PTY ')).toBe(true);
    expect(isLegacyPtyBackend('hc')).toBe(false);
    expect(isLegacyPtyBackend(undefined)).toBe(false);
    expect(legacyPtyMigrationSignal({})).toBe(false);
    expect(legacyPtyMigrationSignal({ sessionMigratedFrom: 'pty' })).toBe(true);
    expect(legacyPtyMigrationSignal({ botMigratedFrom: 'pty' })).toBe(true);
    expect(legacyPtyMigrationSignal({ envBackendType: 'PTY' })).toBe(true);
    expect(legacyPtyMigrationSignal({ envBackendType: 'tmux' })).toBe(false);
  });

  it('maps a durable session row to hc on every session-store read', () => {
    const session = sessionStore.createSession('oc_legacy', 'om_legacy', 'legacy', 'group', 'thread');
    Object.assign(session, { backendType: 'pty' });
    sessionStore.updateSession(session);
    expect(sessionStore.getSessionFresh(session.sessionId)?.backendType).toBe('hc');
    expect(sessionStore.getSession(session.sessionId)?.backendType).toBe('hc');
    expect(sessionStore.getSessionFresh(session.sessionId)?.backendTypeMigratedFrom).toBe('pty');
  });

  it('maps BACKEND_TYPE=pty before any daemon startup decision', () => {
    const result = spawnSyncTsEvalWithRepoImports(
      "const {config}=await import('./src/config.ts'); console.log(config.daemon.backendType)",
      {
        cwd: process.cwd(),
        env: { ...process.env, BACKEND_TYPE: 'pty', SESSION_DATA_DIR: root },
        encoding: 'utf8', timeout: 30_000,
      },
    );
    expect(result.status, String(result.stderr)).toBe(0);
    expect(String(result.stdout).trim()).toBe('hc');
  });

  it('preserves non-legacy near-misses for the established validators to reject', () => {
    for (const value of [' TMUX ', 'TMUX', 'hc ', 'not-a-backend']) {
      expect(normalizeBackendType(value)).toBe(value);
      expect(() => selectSessionBackend({
        sessionId: '11111111-1111-4111-8111-111111111111', backendType: value as never, hasExistingSession: false,
      })).toThrow('不支持的会话后端');
    }
  });

  it('rejects an unknown backend through registry, spawn resolution and selection instead of silently using tmux', () => {
    const [bot] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'app_unknown', larkAppSecret: 'secret', backendType: 'definitely-not-a-backend', cliId: 'claude-code',
    }]));
    const backendType = resolveSpawnBackendType(undefined, bot?.backendType, 'tmux');
    expect(backendType).toBe('definitely-not-a-backend');
    expect(() => selectSessionBackend({
      sessionId: '11111111-1111-4111-8111-111111111111',
      backendType,
      hasExistingSession: false,
    })).toThrow('不支持的会话后端');
  });
});