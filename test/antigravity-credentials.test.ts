import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_SHARED_OAUTH_BASENAMES,
  ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME,
  ANTIGRAVITY_UNIFIED_SESSION_BASENAME,
  isNonEmptyFile,
  resolveAntigravityCredentialLayout,
  selectAntigravityTokenPath,
  shouldForceAntigravityFileTokenStorage,
} from '../src/services/antigravity-credentials.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function home(): { home: string; cli: string } {
  const h = mkdtempSync(join(tmpdir(), 'agy-cred-layout-'));
  roots.push(h);
  const cli = join(h, '.gemini', 'antigravity-cli');
  mkdirSync(cli, { recursive: true });
  return { home: h, cli };
}

describe('antigravity credential layout (agy 1.5.30 unified)', () => {
  it('exposes the legacy and unified basenames and all three shared files', () => {
    expect(ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME).toBe('antigravity-oauth-token');
    expect(ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME).toBe('antigravity-oauth-token-unified');
    expect(ANTIGRAVITY_UNIFIED_SESSION_BASENAME).toBe('antigravity-oauth-token-unified-session');
    expect(ANTIGRAVITY_SHARED_OAUTH_BASENAMES).toEqual([
      'antigravity-oauth-token',
      'antigravity-oauth-token-unified',
      'antigravity-oauth-token-unified-session',
    ]);
  });

  it('selects the legacy token when only the old file exists', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '{}');
    const layout = resolveAntigravityCredentialLayout(h);
    expect(layout.fileUnifiedSelected).toBe(false);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.legacyTokenPath);
  });

  it('selects unified when the file-backed session flag exists', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{}');
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_SESSION_BASENAME), '');
    const layout = resolveAntigravityCredentialLayout(h);
    expect(layout.fileUnifiedSelected).toBe(true);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.unifiedTokenPath);
  });

  it('does not let the desktop keyring marker alone select the file write slot', () => {
    const { home: h } = home();
    mkdirSync(join(h, '.gemini'), { recursive: true });
    writeFileSync(join(h, '.gemini', 'antigravity-unified-session'), '');
    const layout = resolveAntigravityCredentialLayout(h);
    expect(layout.fileUnifiedSelected).toBe(false);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.legacyTokenPath);
  });

  it('adopts a non-empty unified token over an empty legacy leftover without a flag', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '');
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{"token":{}}');
    const layout = resolveAntigravityCredentialLayout(h);
    expect(layout.fileUnifiedSelected).toBe(false);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.unifiedTokenPath);
    expect(isNonEmptyFile(layout.legacyTokenPath)).toBe(false);
    expect(isNonEmptyFile(layout.unifiedTokenPath)).toBe(true);
  });

  it('keeps legacy when both tokens are non-empty and no flag selects unified', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '{"token":{}}');
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{"token":{}}');
    const layout = resolveAntigravityCredentialLayout(h);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.legacyTokenPath);
  });

  it('defaults to the legacy path when nothing exists yet', () => {
    const { home: h } = home();
    const layout = resolveAntigravityCredentialLayout(h);
    expect(selectAntigravityTokenPath(layout)).toBe(layout.legacyTokenPath);
    expect(existsSync(layout.unifiedTokenPath)).toBe(false);
  });

  it('treats a symlink marker as present for selection', () => {
    const { home: h, cli } = home();
    const target = join(cli, 'flag-target');
    writeFileSync(target, '');
    symlinkSync(target, join(cli, ANTIGRAVITY_UNIFIED_SESSION_BASENAME));
    expect(resolveAntigravityCredentialLayout(h).fileUnifiedSelected).toBe(true);
  });
});

describe('shouldForceAntigravityFileTokenStorage', () => {
  it('does not force for a pure legacy layout (the linked legacy name already works)', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '{}');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(false);
  });

  it('forces on linux when only the unified token exists', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{}');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(true);
  });

  it('does not force for a 0-byte legacy leftover with no unified token', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(false);
  });

  it('forces when only the file-backed unified selector flag remains (token pending restore)', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_SESSION_BASENAME), '');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(true);
  });

  it('does not force for the desktop keyring marker alone', () => {
    const { home: h } = home();
    mkdirSync(join(h, '.gemini'), { recursive: true });
    writeFileSync(join(h, '.gemini', 'antigravity-unified-session'), '');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(false);
  });

  it('does not force when both tokens are non-empty but no file-backed unified flag exists', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_LEGACY_OAUTH_TOKEN_BASENAME), '{"token":{}}');
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{"token":{}}');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(false);
  });

  it('does not force when no credential file exists (keyring-only host)', () => {
    const { home: h } = home();
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'linux', home: h })).toBe(false);
  });

  it('never forces on darwin or win32 even with a file token (preserve keychain)', () => {
    const { home: h, cli } = home();
    writeFileSync(join(cli, ANTIGRAVITY_UNIFIED_OAUTH_TOKEN_BASENAME), '{}');
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'darwin', home: h })).toBe(false);
    expect(shouldForceAntigravityFileTokenStorage({ platform: 'win32', home: h })).toBe(false);
  });
});
