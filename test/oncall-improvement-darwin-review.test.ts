import { chownSync, chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeKeychainServiceFor,
  codexLauncher,
  readDarwinProfile,
  sandboxArgs,
} from '../src/services/oncall-improvement/darwin-review.js';

let roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// These parsers guard credential reads and launcher execution on macOS, but
// the native e2e only runs on darwin with a real binary. The pure checks must
// still run on every platform so a regression in the allow-list bites CI.
describe('readDarwinProfile', () => {
  let root: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-darwin-profile-'))); roots.push(root); });

  it('reads a private regular file and returns undefined for a missing name', () => {
    writeFileSync(join(root, 'config.toml'), 'model = "x"\n', { mode: 0o600 });
    expect(readDarwinProfile(root, 'config.toml')?.toString()).toBe('model = "x"\n');
    expect(readDarwinProfile(root, 'absent.json')).toBeUndefined();
  });

  it('rejects traversal and multi-component names', () => {
    for (const name of ['../etc/passwd', 'a/b', '.', '..', 'foo/../bar']) {
      expect(() => readDarwinProfile(root, name), name).toThrow('isolated_cli_profile_unreadable');
    }
  });

  it('rejects symbolic links and hard links', () => {
    writeFileSync(join(root, 'real.json'), '{}', { mode: 0o600 });
    symlinkSync(join(root, 'real.json'), join(root, 'link.json'));
    expect(() => readDarwinProfile(root, 'link.json')).toThrow('isolated_cli_profile_unreadable');

    linkSync(join(root, 'real.json'), join(root, 'hard.json'));
    expect(() => readDarwinProfile(root, 'hard.json')).toThrow('isolated_cli_profile_unreadable');
  });

  it('rejects group/other-writable files', () => {
    writeFileSync(join(root, 'open.json'), '{}', { mode: 0o666 });
    chmodSync(join(root, 'open.json'), 0o666);
    expect(() => readDarwinProfile(root, 'open.json')).toThrow('isolated_cli_profile_unreadable');
  });

  it('rejects a file owned by another user when chown is available', () => {
    if (process.getuid?.() !== 0) return;
    writeFileSync(join(root, 'other.json'), '{}', { mode: 0o600 });
    try { chownSync(join(root, 'other.json'), 65534, 65534); } catch { return; }
    expect(() => readDarwinProfile(root, 'other.json')).toThrow('isolated_cli_profile_unreadable');
  });

  it('rejects files over the caller limit', () => {
    writeFileSync(join(root, 'big.json'), 'x'.repeat(64), { mode: 0o600 });
    expect(() => readDarwinProfile(root, 'big.json', 16)).toThrow('isolated_cli_file_unsupported');
  });

  it('rejects a profile root reached through a symlinked ancestor', () => {
    const realDir = join(root, 'real-dir');
    mkdirSync(realDir, { mode: 0o700 });
    writeFileSync(join(realDir, 'auth.json'), '{}', { mode: 0o600 });
    symlinkSync(realDir, join(root, 'link-dir'));
    expect(() => readDarwinProfile(join(root, 'link-dir'), 'auth.json')).toThrow('isolated_cli_profile_unreadable');
  });
});

describe('codexLauncher', () => {
  let root: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-darwin-launcher-'))); roots.push(root); });

  function writeLauncher(body: string, name = 'codex-wrapper') {
    const path = join(root, name);
    writeFileSync(path, body, { mode: 0o700 });
    return path;
  }

  it('accepts a transparent exec launcher and resolves the real binary', () => {
    const bin = join(root, 'codex');
    writeFileSync(bin, 'binary', { mode: 0o755 });
    const path = writeLauncher(`#!/bin/sh\nexec "${bin}" "$@"\n`);
    expect(codexLauncher(path)).toEqual({ executable: realpathSync(bin), prefix: [], env: {} });
  });

  it('accepts the optional --no-daemon prefix and chained proxy exports', () => {
    const bin = join(root, 'codex');
    writeFileSync(bin, 'binary', { mode: 0o755 });
    const path = writeLauncher([
      '#!/bin/sh',
      'export http_proxy=http://127.0.0.1:8080',
      'export https_proxy=$http_proxy',
      `exec "${bin}" --no-daemon "$@"`,
      '',
    ].join('\n'));
    expect(codexLauncher(path)).toEqual({
      executable: realpathSync(bin), prefix: ['--no-daemon'],
      env: { http_proxy: 'http://127.0.0.1:8080', https_proxy: 'http://127.0.0.1:8080' },
    });
  });

  it.each([
    ['wrong shebang', '#!/bin/bash\nexec "/x/codex" "$@"\n'],
    ['missing exec', '#!/bin/sh\nstart codex "$@"\n'],
    ['extra exec flag', '#!/bin/sh\nexec "/x/codex" --evil "$@"\n'],
    ['missing "$@"', '#!/bin/sh\nexec "/x/codex"\n'],
    ['non-proxy export', '#!/bin/sh\nexport FOO=bar\nexec "/x/codex" "$@"\n'],
    ['command substitution', '#!/bin/sh\nexport http_proxy=$(curl http://x)\nexec "/x/codex" "$@"\n'],
    ['unresolved variable', '#!/bin/sh\nexport https_proxy=$http_proxy\nexec "/x/codex" "$@"\n'],
  ])('rejects %s', (_label, body) => {
    const path = writeLauncher(body);
    expect(() => codexLauncher(path)).toThrow('isolated_cli_native_required');
  });
});

describe('claudeKeychainServiceFor', () => {
  it('uses the unhashed default service for the canonical ~/.claude dir', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-keychain-home-')));
    roots.push(home);
    mkdirSync(join(home, '.claude'), { mode: 0o700 });
    const source = realpathSync(join(home, '.claude'));
    expect(claudeKeychainServiceFor(source, home)).toBe('Claude Code-credentials');
  });

  it('still resolves the default service when HOME itself is a symlink', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-keychain-sym-')));
    const realHome = join(base, 'real-home');
    const linkHome = join(base, 'home-link');
    roots.push(base);
    mkdirSync(join(realHome, '.claude'), { recursive: true, mode: 0o700 });
    symlinkSync(realHome, linkHome);
    // The stored profile source is canonical (reviewProfileRoot realpaths it).
    const canonicalSource = realpathSync(join(linkHome, '.claude'));
    expect(claudeKeychainServiceFor(canonicalSource, linkHome)).toBe('Claude Code-credentials');
  });

  it('hashes a non-default config directory', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-keychain-home2-')));
    roots.push(home);
    const source = join(home, 'custom-claude');
    expect(claudeKeychainServiceFor(source, home)).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });
});

describe('darwin seatbelt profile', () => {
  it('denies exec except the reviewed binary and blocks credential mach services last', () => {
    const native = {
      sandbox: '/usr/bin/sandbox-exec', executable: '/opt/homebrew/bin/codex', prefix: [],
      proxy: {}, identity: [1, 2, 3, 4, 5],
    } as const;
    const args = sandboxArgs(native as never, join(tmpdir(), 'oncall-review-profile'));
    const profile = args[args.indexOf('-p') + 1] as string;
    // The append rules come after compileToSeatbelt's broad (allow process*).
    expect(profile.indexOf('(deny process-exec)')).toBeGreaterThan(profile.indexOf('(allow process*)'));
    expect(profile).toContain('(allow process-exec (literal (param "REVIEW_BIN")))');
    expect(profile.indexOf('(allow process-exec (literal (param "REVIEW_BIN")))'))
      .toBeGreaterThan(profile.indexOf('(deny process-exec)'));
    for (const name of ['com.apple.securityd', 'com.apple.securityd.xpc', 'com.apple.SecurityServer']) {
      expect(profile).toContain(`"${name}"`);
    }
    expect(args).toContain('REVIEW_BIN=/opt/homebrew/bin/codex');
  });
});
