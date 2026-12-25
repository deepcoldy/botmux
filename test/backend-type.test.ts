import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLegacyPtyBackend,
  normalizeBackendType,
  parseEditableBackendType,
  resetLegacyBackendWarningForTests,
} from '../src/core/backend-type.js';
import { logger } from '../src/utils/logger.js';
import { resolveSpawnBackendType, resolveSpawnBackendWithOrigin, resolvePairedSpawnWithOrigin } from '../src/core/persistent-backend.js';
import { selectSessionBackend } from '../src/adapters/backend/session-backend-selector.js';
import { parseBotConfigsFromText, synthesizeCoreOnlyBotConfig } from '../src/bot-registry.js';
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

  it('tags the core-only synthesized bot when BOTMUX_CORE_BACKEND is the legacy pty', () => {
    // P1: serve --api-only --backend pty must preserve the origin through the
    // core-only synthesis (the parent must pass the raw spelling, not pre-normalize).
    const bot = synthesizeCoreOnlyBotConfig({
      BOTMUX_CORE_ONLY: '1',
      BOTMUX_API_ONLY_BOT: 'local_probe',
      BOTMUX_CORE_CLI: 'linbo',
      BOTMUX_CORE_BACKEND: 'pty',
      HOME: root,
    });
    expect(bot.backendType).toBe('hc');
    expect((bot as any).backendTypeMigratedFrom).toBe('pty');
    // The origin-aware resolver then flags this winning bot source.
    const resolved = resolveSpawnBackendWithOrigin([
      { value: undefined },
      { value: bot.backendType, legacyPty: (bot as any).backendTypeMigratedFrom === 'pty' },
      { value: 'tmux' },
    ]);
    expect(resolved).toEqual({ backendType: 'hc', legacyPty: true });
  });

  it('does not throw when the logger is a partial double without introspection getters', () => {
    // Hundreds of suites substitute a logger with only info/warn/error/debug.
    // The deprecation notice must never throw and break backend normalization.
    const silent = (logger as any).isSilent;
    const debug = (logger as any).isDebug;
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    resetLegacyBackendWarningForTests();
    try {
      delete (logger as any).isSilent;
      delete (logger as any).isDebug;
      expect(() => normalizeBackendType('pty')).not.toThrow();
      expect(normalizeBackendType(' PTY ')).toBe('hc');
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      if (silent !== undefined) (logger as any).isSilent = silent;
      if (debug !== undefined) (logger as any).isDebug = debug;
      warnSpy.mockRestore();
      resetLegacyBackendWarningForTests();
    }
  });

  it('detects the legacy pty spelling', () => {
    expect(isLegacyPtyBackend('pty')).toBe(true);
    expect(isLegacyPtyBackend('  PTY ')).toBe(true);
    expect(isLegacyPtyBackend('hc')).toBe(false);
    expect(isLegacyPtyBackend(undefined)).toBe(false);
  });

  it('ties the legacy origin to the WINNING precedence source, not an OR', () => {
    // Session stamp wins and is explicit hc: stale bot pty + env pty must not redirect.
    expect(resolveSpawnBackendWithOrigin([
      { value: 'hc', legacyPty: false },
      { value: 'hc', legacyPty: true },
      { value: 'hc', legacyPty: isLegacyPtyBackend('pty') },
    ])).toEqual({ backendType: 'hc', legacyPty: false });

    // Bot wins over daemon default: explicit bot hc clears the env pty origin.
    expect(resolveSpawnBackendWithOrigin([
      { value: undefined },
      { value: 'hc', legacyPty: false },
      { value: 'hc', legacyPty: true },
    ])).toEqual({ backendType: 'hc', legacyPty: false });

    // A migrated bot pty (marker) is the winner and carries the origin.
    expect(resolveSpawnBackendWithOrigin([
      { value: undefined },
      { value: 'hc', legacyPty: true },
      { value: 'tmux', legacyPty: false },
    ])).toEqual({ backendType: 'hc', legacyPty: true });

    // Only the daemon default exists and its raw env was pty.
    expect(resolveSpawnBackendWithOrigin([
      { value: undefined },
      { value: undefined },
      { value: 'hc', legacyPty: true },
    ])).toEqual({ backendType: 'hc', legacyPty: true });

    // Nothing resolves → tmux, no origin.
    expect(resolveSpawnBackendWithOrigin([])).toEqual({ backendType: 'tmux', legacyPty: false });
    expect(resolveSpawnBackendType('pty' as never, undefined, 'tmux')).toBe('hc');
  });

  it('rebinds legacy origin when remote pairing falls back to the daemon default', () => {
    // P2: local OSC CLI (linbo) + remote Bot backend (riff) + legacy pty default.
    // Pairing rejects riff for a local CLI and falls back to the default hc; the
    // origin must follow that default source, not stay false from the riff choice.
    const sources = [
      { value: undefined },                 // session
      { value: 'riff', legacyPty: false }, // bot: remote
      { value: 'hc', legacyPty: true },    // daemon default from BACKEND_TYPE=pty
    ];
    expect(resolvePairedSpawnWithOrigin('linbo', sources, 'hc'))
      .toEqual({ backendType: 'hc', legacyPty: true });

    // Same shape but the default is an explicit non-pty hc → no origin.
    expect(resolvePairedSpawnWithOrigin('linbo', [
      { value: undefined },
      { value: 'riff', legacyPty: false },
      { value: 'hc', legacyPty: false },
    ], 'hc')).toEqual({ backendType: 'hc', legacyPty: false });

    // A real remote CLI keeps its paired remote backend and no local legacy flag.
    expect(resolvePairedSpawnWithOrigin('riff', [
      { value: undefined },
      { value: 'riff', legacyPty: true },
      { value: 'hc', legacyPty: true },
    ], 'hc')).toEqual({ backendType: 'riff', legacyPty: false });
  });

  it('keeps the pty marker in the provisional session stamp across a crash/reload', () => {
    // P1 crash window: the provisional write stores backendType=hc AND the marker
    // in one updateSession; a fresh read after "crash" must still resolve legacy.
    const session = sessionStore.createSession('oc_crash', 'om_crash', 'crash', 'group', 'thread');
    Object.assign(session, { backendType: 'hc', backendTypeMigratedFrom: 'pty' });
    sessionStore.updateSession(session);
    const reloaded = sessionStore.getSessionFresh(session.sessionId);
    expect(reloaded?.backendType).toBe('hc');
    expect(reloaded?.backendTypeMigratedFrom).toBe('pty');
    const resolved = resolveSpawnBackendWithOrigin([
      { value: reloaded?.backendType, legacyPty: reloaded?.backendTypeMigratedFrom === 'pty' },
      { value: 'hc', legacyPty: true }, // still-legacy Bot would otherwise win if marker lost
      { value: 'tmux' },
    ]);
    expect(resolved.legacyPty).toBe(true);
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