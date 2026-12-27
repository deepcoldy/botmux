/**
 * Behavioral security hardening tests for src/core/cli-identity.ts:
 *   1. Symlink no-follow & 0700 private directory permissions across all disk writes.
 *   2. Unconditional credential env unset in lark-cli wrapper & user-home hygiene.
 *   3. Unconsented Meego shared-store symlink isolation & stale link eviction.
 *   4. codebaseCompanionOf preserving per-person HOME and openId on refusal.
 *   5. Companion rollback in single model & shared immutable revocation fence in proven model.
 *   6. Zero plaintext JWT on curl argv in renderGitAskpassScript via `--config -` + validation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bitscliCompanionOf,
  bytedcliTurnHome,
  captureProvenRevocationFence,
  codebaseCompanionOf,
  dropPublishedIdentitiesForOpenId,
  ensureSessionIdentityStorage,
  forgetProvenIdentityContent,
  installGitAskpass,
  installIdentityWrapper,
  installLoginShellPathShim,
  installMissingToolIdentityWrapper,
  prepareTriggerUserCliEnv,
  publishActiveTurn,
  recallProvenIdentityContent,
  recallProvenIdentitySnapshot,
  rememberProvenIdentityContent,
  renderGitAskpassScript,
  renderIdentityWrapper,
  requireMeegoConsentForPublishedIdentities,
  sessionActiveTurnIdentityPath,
  sessionActiveTurnPath,
  sessionIdentityBinDir,
  sessionIdentityDataDir,
  sessionIdentityPath,
  writeSessionIdentity,
} from '../src/core/cli-identity.js';
import { ensureSessionTempDir } from '../src/core/session-temp.js';
import { bumpCliAuthEpoch, readCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { ensureMeegoFileStoreStandIn } from '../src/services/meego-file-store.js';
import { recordPerson } from '../src/services/person-directory.js';

let dir: string;
let previousHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-cli-id-sec-'));
  previousHome = process.env.HOME;
  process.env.HOME = join(dir, 'machine-home');
  mkdirSync(process.env.HOME, { recursive: true });
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(dir, { recursive: true, force: true });
});

const dataDir = () => join(dir, 'data');

describe('1. symlink hardening & private directory permissions', () => {
  const SESSION = 'sess-sym';

  it('writeSessionIdentity replaces symlinked env files without writing through to targets', () => {
    const outDir = join(dir, 'outside');
    mkdirSync(outDir, { recursive: true });
    const targetPrimary = join(outDir, 'victim-primary.txt');
    const targetCodebase = join(outDir, 'victim-codebase.txt');
    const targetBitscli = join(outDir, 'victim-bitscli.txt');
    writeFileSync(targetPrimary, 'SAFE_PRIMARY');
    writeFileSync(targetCodebase, 'SAFE_CODEBASE');
    writeFileSync(targetBitscli, 'SAFE_BITSCLI');

    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    symlinkSync(targetPrimary, sessionIdentityPath(dataDir(), SESSION, 'bytedcli'));
    symlinkSync(targetCodebase, sessionIdentityPath(dataDir(), SESSION, 'codebase'));
    symlinkSync(targetBitscli, sessionIdentityPath(dataDir(), SESSION, 'bitscli'));

    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'bytedcli',
      cloudJwt: 'cloud-secret',
      codeJwt: 'code-secret',
      openId: 'ou_sym_user',
      turnId: 'turn-sym-1',
    }, 'single');

    // Targets outside the session tree remain untouched.
    expect(readFileSync(targetPrimary, 'utf8')).toBe('SAFE_PRIMARY');
    expect(readFileSync(targetCodebase, 'utf8')).toBe('SAFE_CODEBASE');
    expect(readFileSync(targetBitscli, 'utf8')).toBe('SAFE_BITSCLI');

    // Session identity files are now private regular files, not symlinks.
    for (const tool of ['bytedcli', 'codebase', 'bitscli'] as const) {
      const p = sessionIdentityPath(dataDir(), SESSION, tool);
      const st = lstatSync(p);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
    }
  });

  it('publishActiveTurn replaces symlinked turn and turn.json without following targets', () => {
    const victimTurn = join(dir, 'victim-turn');
    const victimJson = join(dir, 'victim-turn.json');
    writeFileSync(victimTurn, 'KEEP_TURN');
    writeFileSync(victimJson, 'KEEP_JSON');

    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    symlinkSync(victimTurn, sessionActiveTurnPath(dataDir(), SESSION));
    symlinkSync(victimJson, sessionActiveTurnIdentityPath(dataDir(), SESSION));

    publishActiveTurn(dataDir(), SESSION, 'om_turn_1', 2, 'ou_caller');

    expect(readFileSync(victimTurn, 'utf8')).toBe('KEEP_TURN');
    expect(readFileSync(victimJson, 'utf8')).toBe('KEEP_JSON');
    expect(lstatSync(sessionActiveTurnPath(dataDir(), SESSION)).isSymbolicLink()).toBe(false);
    expect(lstatSync(sessionActiveTurnIdentityPath(dataDir(), SESSION)).isSymbolicLink()).toBe(false);
    expect(readFileSync(sessionActiveTurnPath(dataDir(), SESSION), 'utf8')).toContain('om_turn_1');
  });

  it('ensureSessionIdentityStorage replaces symlinks with empty 0600 regular files and preserves real files', () => {
    const victimTarget = join(dir, 'victim-storage');
    writeFileSync(victimTarget, 'DO_NOT_TRUNCATE');

    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(idDir, 'identity-layout'), 'single-v1\n', { mode: 0o600 });

    const existingRegular = sessionIdentityPath(dataDir(), SESSION, 'lark-cli');
    writeFileSync(existingRegular, "BOTMUX_IDENTITY_MODE='user'\n", { mode: 0o600 });

    const symlinkToExisting = sessionIdentityPath(dataDir(), SESSION, 'bytedcli');
    symlinkSync(victimTarget, symlinkToExisting);

    const danglingSymlink = sessionActiveTurnPath(dataDir(), SESSION);
    symlinkSync(join(dir, 'nonexistent-target'), danglingSymlink);

    ensureSessionIdentityStorage(dataDir(), SESSION, ['lark-cli', 'bytedcli'], 'single');

    // Victim target untouched.
    expect(readFileSync(victimTarget, 'utf8')).toBe('DO_NOT_TRUNCATE');
    // Symlinks replaced by empty 0600 regular files.
    for (const p of [symlinkToExisting, danglingSymlink]) {
      const st = lstatSync(p);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
      expect(readFileSync(p, 'utf8')).toBe('');
    }
    // Existing regular file preserved.
    expect(readFileSync(existingRegular, 'utf8')).toBe("BOTMUX_IDENTITY_MODE='user'\n");
  });

  it('dropPublishedIdentitiesForOpenId unlinks symlinked companion files without modifying targets', () => {
    const victimCompanion = join(dir, 'victim-companion');
    writeFileSync(victimCompanion, "BOTMUX_IDENTITY_OPEN_ID='ou_other'\nSECRET=1\n");

    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'bytedcli',
      cloudJwt: 'c',
      codeJwt: 'k',
      openId: 'ou_alice',
      turnId: 'turn-drop',
    }, 'single');

    const cbPath = sessionIdentityPath(dataDir(), SESSION, 'codebase');
    rmSync(cbPath, { force: true });
    symlinkSync(victimCompanion, cbPath);

    const dropped = dropPublishedIdentitiesForOpenId(dataDir(), 'ou_alice');
    expect(dropped).toBeGreaterThanOrEqual(2);
    expect(existsSync(cbPath)).toBe(false);
    // Symlink target must never be modified or deleted.
    expect(readFileSync(victimCompanion, 'utf8')).toContain('SECRET=1');
  });

  it('prepareTriggerUserCliEnv strips ByteCloud credentials without following symlinked bytedcli.env or turns dir', () => {
    const victimFile = join(dir, 'victim-strip');
    writeFileSync(victimFile, "BYTEDCLI_USER_CLOUD_JWT='keep-victim-secret'\n");
    const victimTurnDir = join(dir, 'victim-turn-dir');
    mkdirSync(victimTurnDir, { recursive: true });
    const victimTurnFile = join(victimTurnDir, 'bytedcli.env');
    writeFileSync(victimTurnFile, "BYTEDCLI_USER_CLOUD_JWT='keep-turn-secret'\n");

    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(join(idDir, 'turns'), { recursive: true, mode: 0o700 });
    writeFileSync(join(idDir, 'identity-layout'), 'single-v1\n', { mode: 0o600 });
    symlinkSync(victimFile, join(idDir, 'bytedcli.env'));
    symlinkSync(victimTurnDir, join(idDir, 'turns', 'linked-turn'));

    const fakeBin = join(dir, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'bytedcli'), '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const env: NodeJS.ProcessEnv = { PATH: `${fakeBin}:/usr/bin:/bin` };
    // ByteCloud capability off (Meego only) triggers stripByteCloudCredentials.
    prepareTriggerUserCliEnv(
      env,
      dataDir(),
      SESSION,
      { enabled: true, tools: ['bytedcli'], capabilities: ['meego'] },
      () => {},
      'single',
    );

    // Neither victim file was modified.
    expect(readFileSync(victimFile, 'utf8')).toBe("BYTEDCLI_USER_CLOUD_JWT='keep-victim-secret'\n");
    expect(readFileSync(victimTurnFile, 'utf8')).toBe("BYTEDCLI_USER_CLOUD_JWT='keep-turn-secret'\n");
    // Symlink at bytedcli.env was unlinked and replaced with a regular empty file.
    const st = lstatSync(join(idDir, 'bytedcli.env'));
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isFile()).toBe(true);
  });

  it('requireMeegoConsentForPublishedIdentities skips symlinked env files without dereferencing', () => {
    const victim = join(dir, 'victim-meego');
    writeFileSync(victim, "BOTMUX_IDENTITY_OPEN_ID='ou_alice'\nBOTMUX_MEEGO_HOME='/tmp/x'\n");
    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(idDir, 'bytedcli.env'));

    const changed = requireMeegoConsentForPublishedIdentities(dataDir(), 'ou_alice');
    expect(changed).toBe(0);
    expect(readFileSync(victim, 'utf8')).not.toContain('BOTMUX_MEEGO_CONSENT');
  });

  it('wrapper, missing-tool placeholder, askpass, and shell shims use 0700 dirs and never follow leaf symlinks', () => {
    const victim = join(dir, 'victim-wrapper');
    writeFileSync(victim, 'ORIGINAL_CONTENT');

    const binDir = join(dir, 'priv-bin');
    const missingPath = installMissingToolIdentityWrapper(binDir, 'lark-cli');
    expect(statSync(binDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(missingPath).isFile()).toBe(true);

    // Plant symlinks at wrapper, askpass, and shell shim paths.
    const binDir2 = join(dir, 'priv-bin-2');
    mkdirSync(binDir2, { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(binDir2, 'lark-cli'));
    symlinkSync(victim, join(binDir2, 'botmux-git-askpass'));
    mkdirSync(join(binDir2, 'shell'), { recursive: true, mode: 0o700 });
    symlinkSync(victim, join(binDir2, 'shell', '.zshrc'));

    const realTool = join(dir, 'real-tool');
    writeFileSync(realTool, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    installIdentityWrapper(binDir2, 'lark-cli', realTool, 'single');
    installGitAskpass(binDir2, true);
    installLoginShellPathShim(binDir2, { realBash: null });

    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL_CONTENT');
    expect(lstatSync(join(binDir2, 'lark-cli')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(binDir2, 'botmux-git-askpass')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(binDir2, 'shell', '.zshrc')).isSymbolicLink()).toBe(false);

    const askpassDir = join(dir, 'askpass-only-bin');
    installGitAskpass(askpassDir, true);
    expect(statSync(askpassDir).mode & 0o777).toBe(0o700);
  });
});

describe('2. lark-cli wrapper environment credential cleanup', () => {
  const SESSION = 'sess-lark-env';

  function installProbeLark(): { real: string; wrapper: string } {
    const real = join(dir, 'real-lark.sh');
    writeFileSync(
      real,
      '#!/bin/sh\nprintf "HOME=%s|APP=%s|SEC=%s|TOK=%s|IDHOME=%s" "$HOME" "${LARKSUITE_CLI_APP_ID:-<unset>}" "${LARKSUITE_CLI_APP_SECRET:-<unset>}" "${LARKSUITE_CLI_USER_ACCESS_TOKEN:-<unset>}" "${BOTMUX_IDENTITY_HOME:-<unset>}"\n',
      { mode: 0o755 },
    );
    const wrapper = join(dir, 'lark-cli-wrapper');
    writeFileSync(wrapper, renderIdentityWrapper('lark-cli', real, 'single'), { mode: 0o755 });
    return { real, wrapper };
  }

  it('bot mode unsets inherited LARKSUITE_CLI_USER_ACCESS_TOKEN', () => {
    const { wrapper } = installProbeLark();
    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'lark-cli',
      mode: 'bot',
      appId: 'cli_bot_app',
      appSecret: 'bot_secret',
    }, 'single');

    const out = execFileSync('/bin/sh', [wrapper, 'im', 'send'], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME!,
        SESSION_DATA_DIR: dataDir(),
        BOTMUX_SESSION_ID: SESSION,
        LARKSUITE_CLI_USER_ACCESS_TOKEN: 'leaked-user-token',
      },
    });
    expect(out).toContain('APP=cli_bot_app');
    expect(out).toContain('SEC=bot_secret');
    expect(out).toContain('TOK=<unset>');
  });

  it('user mode unsets inherited LARKSUITE_CLI_APP_SECRET', () => {
    const { wrapper } = installProbeLark();
    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'lark-cli',
      appId: 'cli_user_app',
      userAccessToken: 'u-fresh-token',
    }, 'single');

    const out = execFileSync('/bin/sh', [wrapper, 'im', 'send'], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME!,
        SESSION_DATA_DIR: dataDir(),
        BOTMUX_SESSION_ID: SESSION,
        LARKSUITE_CLI_APP_SECRET: 'leaked-bot-secret',
      },
    });
    expect(out).toContain('APP=cli_user_app');
    expect(out).toContain('SEC=<unset>');
    expect(out).toContain('TOK=u-fresh-token');
  });

  it('user-home mode unsets all LARKSUITE_CLI_* vars and BOTMUX_IDENTITY_HOME while scoping HOME', () => {
    const { wrapper } = installProbeLark();
    const personHome = join(dir, 'alice-lark-home');
    mkdirSync(personHome, { recursive: true, mode: 0o700 });
    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'lark-cli',
      mode: 'user-home',
      home: personHome,
      openId: 'ou_alice_home',
    }, 'single');

    const out = execFileSync('/bin/sh', [wrapper, 'docs', 'get'], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME!,
        SESSION_DATA_DIR: dataDir(),
        BOTMUX_SESSION_ID: SESSION,
        LARKSUITE_CLI_APP_ID: 'stale-app',
        LARKSUITE_CLI_APP_SECRET: 'stale-secret',
        LARKSUITE_CLI_USER_ACCESS_TOKEN: 'stale-token',
        BOTMUX_IDENTITY_HOME: '/forged/home',
      },
    });
    expect(out).toBe(`HOME=${personHome}|APP=<unset>|SEC=<unset>|TOK=<unset>|IDHOME=<unset>`);
  });

  it('proven model lark-cli wrapper also clears ambient LARKSUITE_CLI_* in user-home mode', () => {
    const real = join(dir, 'real-lark-proven.sh');
    writeFileSync(
      real,
      '#!/bin/sh\nprintf "HOME=%s|TOK=%s|IDHOME=%s" "$HOME" "${LARKSUITE_CLI_USER_ACCESS_TOKEN:-<unset>}" "${BOTMUX_IDENTITY_HOME:-<unset>}"\n',
      { mode: 0o755 },
    );
    const personHome = join(dir, 'bob-lark-home');
    mkdirSync(personHome, { recursive: true, mode: 0o700 });
    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'lark-cli',
      mode: 'user-home',
      home: personHome,
      turnId: 'turn-p-home',
      openId: 'ou_bob_home',
    }, 'proven');
    const body = recallProvenIdentityContent(dataDir(), SESSION, 'turn-p-home', 'lark-cli')!;
    const resolver = join(dir, 'lark-resolver.sh');
    writeFileSync(resolver, `#!/bin/sh\ncat <<'EOF'\n${body}\nEOF\n`, { mode: 0o755 });
    const wrapper = join(dir, 'lark-proven-wrapper');
    writeFileSync(wrapper, renderIdentityWrapper('lark-cli', real, 'proven', [resolver]), { mode: 0o755 });

    const out = execFileSync('/bin/sh', [wrapper, 'docs', 'get'], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME!,
        LARKSUITE_CLI_USER_ACCESS_TOKEN: 'hijack-token',
      },
    });
    expect(out).toBe(`HOME=${personHome}|TOK=<unset>|IDHOME=<unset>`);
  });
});

describe('3. unconsented Meego shared-store symlink isolation', () => {
  const SESSION = 'sess-meego-consent';
  const ALICE = 'ou_meego_alice';

  function setupMeegoHarness() {
    ensureSessionTempDir(dataDir(), SESSION);
    const meegoHome = join(dir, 'shared-meego-home', ALICE);
    const sharedStore = join(meegoHome, '.meegle');
    mkdirSync(sharedStore, { recursive: true, mode: 0o700 });
    writeFileSync(join(sharedStore, 'credentials-bytedcli.enc'), 'shared-secret-token', { mode: 0o600 });

    const binDir = join(dir, 'meego-wrapper-bin');
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    if (process.platform === 'darwin') {
      ensureMeegoFileStoreStandIn(binDir);
    }

    const stubBin = join(dir, 'stub-bin');
    mkdirSync(stubBin, { recursive: true });
    const botmuxLog = join(dir, 'botmux.log');
    writeFileSync(join(stubBin, 'botmux'), [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$BOTMUX_STUB_LOG"',
      'printf "%s" "${BOTMUX_STUB_MSG:-consent required}"',
      'exit "${BOTMUX_STUB_EXIT:-3}"',
      '',
    ].join('\n'), { mode: 0o755 });

    const realCli = join(dir, 'real-bytedcli.sh');
    writeFileSync(realCli, [
      '#!/bin/sh',
      'if [ -L "$HOME/.meegle" ]; then link=$(readlink "$HOME/.meegle"); else link=none; fi',
      'printf "LINK=%s|ARGS=%s" "$link" "$*"',
      '',
    ].join('\n'), { mode: 0o755 });

    const wrapper = join(binDir, 'bytedcli');
    writeFileSync(
      wrapper,
      renderIdentityWrapper('bytedcli', realCli, 'single', undefined, {}, process.platform === 'darwin' ? binDir : undefined),
      { mode: 0o755 },
    );

    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'bytedcli',
      cloudJwt: 'cloud-jwt',
      openId: ALICE,
      meegoHome,
      meegoConsentRequired: true,
    }, 'single');

    const turnHome = bytedcliTurnHome(dataDir(), SESSION, { openId: ALICE });
    const run = (args: string[], opts: { botmuxExit?: number; env?: Record<string, string> } = {}) =>
      spawnSync('/bin/sh', [wrapper, ...args], {
        encoding: 'utf8',
        env: {
          PATH: `${stubBin}:/usr/bin:/bin`,
          HOME: process.env.HOME!,
          SESSION_DATA_DIR: dataDir(),
          BOTMUX_SESSION_ID: SESSION,
          BOTMUX_STUB_LOG: botmuxLog,
          BOTMUX_STUB_EXIT: String(opts.botmuxExit ?? 3),
          ...opts.env,
        },
      });

    return { meegoHome, sharedStore, turnHome, run, botmuxLog };
  }

  it('non-meego, `meego help`, and bare `meego` never link the shared store and evict stale links', () => {
    const { sharedStore, turnHome, run } = setupMeegoHarness();
    const linkPath = join(turnHome, '.meegle');

    for (const args of [['auth', 'userinfo'], ['meego', 'help'], ['meego']]) {
      // Fresh invocation: must not create the symlink.
      rmSync(linkPath, { recursive: true, force: true });
      const fresh = run(args);
      expect(fresh.status).toBe(0);
      expect(fresh.stdout).toContain('LINK=none|');
      expect(existsSync(linkPath)).toBe(false);

      // Pre-existing stale symlink pointing to shared store: must be removed immediately.
      mkdirSync(turnHome, { recursive: true, mode: 0o700 });
      symlinkSync(sharedStore, linkPath);
      const stale = run(args);
      expect(stale.status).toBe(0);
      expect(stale.stdout).toContain('LINK=none|');
      expect(() => lstatSync(linkPath)).toThrow();
    }
  });

  it('unconsented `meego login` authenticates first, never links on refusal, and links only on exit 0', () => {
    const { sharedStore, turnHome, run } = setupMeegoHarness();
    const linkPath = join(turnHome, '.meegle');

    // Plant a stale symlink to shared store before invoking `meego login` with refusal.
    mkdirSync(turnHome, { recursive: true, mode: 0o700 });
    symlinkSync(sharedStore, linkPath);

    const refused = run(['meego', 'login'], { botmuxExit: 3 });
    expect(refused.status).toBe(77);
    expect(() => lstatSync(linkPath)).toThrow();

    // Even invalid tenant refuses without linking.
    const badTenant = run(['meego', 'login', '--tenant', 'invalid'], { botmuxExit: 0 });
    expect(badTenant.status).toBe(2);
    expect(() => lstatSync(linkPath)).toThrow();

    // Once botmux approves (exit 0), symlink is created.
    const approved = run(['meego', 'login'], { botmuxExit: 0 });
    expect(approved.status).toBe(0);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(sharedStore);
  });

  it('unconsented `meego user me` evicts stale shared-store symlink when denied and links only after approval', () => {
    const { sharedStore, turnHome, run } = setupMeegoHarness();
    const linkPath = join(turnHome, '.meegle');

    mkdirSync(turnHome, { recursive: true, mode: 0o700 });
    symlinkSync(sharedStore, linkPath);

    const denied = run(['meego', 'user', 'me'], { botmuxExit: 3 });
    expect(denied.status).toBe(77);
    expect(() => lstatSync(linkPath)).toThrow();

    const approved = run(['meego', 'user', 'me'], { botmuxExit: 0 });
    expect(approved.status).toBe(0);
    expect(approved.stdout).toContain(`LINK=${sharedStore}|`);
    expect(readlinkSync(linkPath)).toBe(sharedStore);
  });
});

describe('4. codebaseCompanionOf preserves home and openId', () => {
  const SESSION = 'sess-cb-home';

  it('propagates home (matching bitscliCompanionOf) and preserves openId on missing-codeJwt refusal', () => {
    const granted = {
      tool: 'bytedcli' as const,
      cloudJwt: 'cloud-1',
      codeJwt: 'code-1',
      home: '/tmp/person-home-alice',
      openId: 'ou_alice',
      turnId: 'turn-1',
    };
    const cb = codebaseCompanionOf(granted);
    const bits = bitscliCompanionOf(granted);
    expect(cb).toEqual({
      tool: 'codebase',
      codeJwt: 'code-1',
      home: '/tmp/person-home-alice',
      openId: 'ou_alice',
      turnId: 'turn-1',
    });
    expect('home' in bits && bits.home).toBe('/tmp/person-home-alice');

    const noCode = codebaseCompanionOf({
      tool: 'bytedcli',
      cloudJwt: 'cloud-1',
      home: '/tmp/person-home-alice',
      openId: 'ou_alice',
      turnId: 'turn-2',
    });
    expect(noCode.mode).toBe('denied');
    expect(noCode.openId).toBe('ou_alice');
    expect('home' in noCode).toBe(false);
  });

  it('codebase wrapper executes with the per-person scratch HOME instead of machine HOME', () => {
    ensureSessionTempDir(dataDir(), SESSION);
    const realCb = join(dir, 'real-codebase.sh');
    writeFileSync(realCb, '#!/bin/sh\nprintf "%s|%s" "$HOME" "$CODEBASE_CLI_USER_JWT"\n', { mode: 0o755 });
    const wrapper = join(dir, 'codebase-wrapper');
    writeFileSync(wrapper, renderIdentityWrapper('codebase', realCb, 'single'), { mode: 0o755 });

    writeSessionIdentity(dataDir(), SESSION, {
      tool: 'bytedcli',
      cloudJwt: 'cloud-jwt',
      codeJwt: 'code-jwt',
      openId: 'ou_cb_alice',
      turnId: 'turn-cb-home',
    }, 'single');

    const expectedHome = bytedcliTurnHome(dataDir(), SESSION, { openId: 'ou_cb_alice', turnId: 'turn-cb-home' });
    const out = execFileSync('/bin/sh', [wrapper, 'mr', 'list'], {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME!,
        SESSION_DATA_DIR: dataDir(),
        BOTMUX_SESSION_ID: SESSION,
      },
    });
    expect(out).toBe(`${expectedHome}|code-jwt`);
    expect(expectedHome).not.toBe(process.env.HOME);
  });
});

describe('5. companion rollback & proven shared revocation fence', () => {
  const SESSION = 'sess-atomic';

  it('single model rolls back both bytedcli and codebase when writing bitscli companion fails', () => {
    const idDir = sessionIdentityDataDir(dataDir(), SESSION);
    mkdirSync(idDir, { recursive: true, mode: 0o700 });
    // Block bitscli.env with a directory so atomic rename over bitscli.env fails with EISDIR.
    const bitsBlocker = sessionIdentityPath(dataDir(), SESSION, 'bitscli');
    mkdirSync(bitsBlocker, { recursive: true });

    expect(() =>
      writeSessionIdentity(dataDir(), SESSION, {
        tool: 'bytedcli',
        cloudJwt: 'cloud-secret',
        codeJwt: 'code-secret',
        openId: 'ou_rollback',
        turnId: 'turn-rb',
      }, 'single'),
    ).toThrow();

    // Neither primary nor already-written codebase companion may remain on disk.
    expect(existsSync(sessionIdentityPath(dataDir(), SESSION, 'bytedcli'))).toBe(false);
    expect(existsSync(sessionIdentityPath(dataDir(), SESSION, 'codebase'))).toBe(false);
  });

  it('proven model shares one immutable revocation fence across primary and all companions', () => {
    const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const openId = `ou_fence_${suffix}`;
    const unionId = `on_fence_${suffix}`;
    recordPerson('cli_fence_app', openId, unionId);

    try {
      writeSessionIdentity(dataDir(), SESSION, {
        tool: 'bytedcli',
        cloudJwt: 'cloud-p',
        codeJwt: 'code-p',
        openId,
        turnId: 'turn-fence-1',
      }, 'proven');

      const bdSnap = recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'bytedcli')!;
      const cbSnap = recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'codebase')!;
      const bitsSnap = recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'bitscli')!;
      expect(bdSnap).toBeDefined();
      expect(cbSnap).toBeDefined();
      expect(bitsSnap).toBeDefined();

      // Primary and companions hold the exact same revocation fence values.
      for (const snap of [cbSnap, bitsSnap]) {
        expect(snap.openId).toBe(bdSnap.openId);
        expect(snap.authEpoch).toBe(bdSnap.authEpoch);
        expect(snap.personKey).toBe(bdSnap.personKey);
        expect(snap.personEpoch).toBe(bdSnap.personEpoch);
      }

      // Person-wide revocation (/logout all) retires primary + both companions together.
      bumpCliAuthEpoch(unionId);
      expect(recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'bytedcli')).toBeUndefined();
      expect(recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'codebase')).toBeUndefined();
      expect(recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-fence-1', 'bitscli')).toBeUndefined();
    } finally {
      forgetProvenIdentityContent(dataDir(), SESSION);
    }
  });

  it('rememberProvenIdentityContent honors a pre-captured fence so a concurrent bump retires primary and companion together', () => {
    const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const openId = `ou_shared_${suffix}`;
    const unionId = `on_shared_${suffix}`;
    recordPerson('cli_fence_app', openId, unionId);

    try {
      const fence = captureProvenRevocationFence(openId);
      expect(Object.isFrozen(fence)).toBe(true);
      expect(fence.authEpoch).toBe(readCliAuthEpoch(openId));
      expect(fence.personKey).toBe(unionId);

      rememberProvenIdentityContent(
        dataDir(),
        SESSION,
        'turn-race',
        'bytedcli',
        `BOTMUX_IDENTITY_MODE='user'\nBOTMUX_IDENTITY_OPEN_ID='${openId}'\n`,
        fence,
      );
      // Concurrent /logout all lands between primary and companion publication.
      bumpCliAuthEpoch(unionId);
      rememberProvenIdentityContent(
        dataDir(),
        SESSION,
        'turn-race',
        'codebase',
        `BOTMUX_IDENTITY_MODE='user'\nBOTMUX_IDENTITY_OPEN_ID='${openId}'\n`,
        fence,
      );

      // Because both share the pre-bump immutable fence, neither survives revocation.
      expect(recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-race', 'bytedcli')).toBeUndefined();
      expect(recallProvenIdentitySnapshot(dataDir(), SESSION, 'turn-race', 'codebase')).toBeUndefined();
    } finally {
      forgetProvenIdentityContent(dataDir(), SESSION);
    }
  });

  it('captureProvenRevocationFence throws cli_authorization_changed when openId or person epoch changes mid-capture', () => {
    let openCalls = 0;
    expect(() =>
      captureProvenRevocationFence('ou_race_1', {
        lookupPerson: () => ({ unionId: 'on_race_1' }),
        readEpoch: (key) => {
          if (key === 'ou_race_1') return openCalls++ === 0 ? 1 : 2;
          return 5;
        },
      }),
    ).toThrow('cli_authorization_changed');

    let personCalls = 0;
    expect(() =>
      captureProvenRevocationFence('ou_race_2', {
        lookupPerson: () => ({ unionId: 'on_race_2' }),
        readEpoch: (key) => {
          if (key === 'on_race_2') return personCalls++ === 0 ? 3 : 4;
          return 1;
        },
      }),
    ).toThrow('cli_authorization_changed');

    let lookupCalls = 0;
    expect(() =>
      captureProvenRevocationFence('ou_race_3', {
        lookupPerson: () => ({ unionId: lookupCalls++ === 0 ? 'on_old' : 'on_new' }),
        readEpoch: () => 0,
      }),
    ).toThrow('cli_authorization_changed');
  });
});

describe('6. renderGitAskpassScript hides JWT from curl argv and validates characters', () => {
  it('passes headers and JSON payload via stdin `--config -` with zero JWT bytes in curl argv', () => {
    const failingBytedcli = join(dir, 'no-token.sh');
    writeFileSync(failingBytedcli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const stubBin = join(dir, 'curl-stub-bin');
    mkdirSync(stubBin, { recursive: true });
    const argvLog = join(dir, 'curl-argv.log');
    const stdinLog = join(dir, 'curl-stdin.log');
    writeFileSync(join(stubBin, 'curl'), [
      '#!/bin/sh',
      'printf "%s\\n" "$@" > "$CURL_ARGV_LOG"',
      'cat > "$CURL_STDIN_LOG"',
      'printf \'%s\' \'{"code":0,"data":{"code_base_token":"cb-from-config"}}\'',
      '',
    ].join('\n'), { mode: 0o755 });

    const askpass = join(dir, 'askpass');
    writeFileSync(askpass, renderGitAskpassScript(failingBytedcli, 'https://exchange.example.com/token'), { mode: 0o755 });

    const jwt = 'eyJhbGciOiJIUzI1NiJ9.payload_1-2.sig+3/4=';
    const out = execFileSync('/bin/sh', [askpass, 'Password: '], {
      encoding: 'utf8',
      env: {
        PATH: `${stubBin}:/usr/bin:/bin`,
        BYTEDCLI_USER_CLOUD_JWT: jwt,
        CURL_ARGV_LOG: argvLog,
        CURL_STDIN_LOG: stdinLog,
      },
    });
    expect(out).toBe('cb-from-config');

    const argvText = readFileSync(argvLog, 'utf8');
    expect(argvText).toContain('--config\n-\n');
    expect(argvText).not.toContain('-H');
    expect(argvText).not.toContain('--data-binary');
    expect(argvText).not.toContain(jwt);
    expect(argvText).not.toContain('payload_1-2');

    const stdinText = readFileSync(stdinLog, 'utf8');
    expect(stdinText).toContain('header = "Content-Type: application/json"');
    expect(stdinText).toContain('header = "domain: tenant;v1"');
    expect(stdinText).toContain(`header = "x-jwt-token: ${jwt}"`);
    expect(stdinText).toContain(`data-binary = "{\\"jwt_token\\":\\"${jwt}\\"}"`);
  });

  it('exchanges a valid JWT end-to-end using real curl over loopback', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let seenBody = '';
    const server = createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { code_base_token: 'cb-real-curl' } }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const failingBytedcli = join(dir, 'no-token-real.sh');
      writeFileSync(failingBytedcli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const askpass = join(dir, 'askpass-real');
      writeFileSync(askpass, renderGitAskpassScript(failingBytedcli, `http://127.0.0.1:${port}/exchange`), { mode: 0o755 });

      const jwt = 'eyJreal.payload-ok_1.sig+2/3=';
      const { stdout: out } = await promisify(execFile)('/bin/sh', [askpass, 'Password: '], {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
          BYTEDCLI_USER_CLOUD_JWT: jwt,
        },
      });
      expect(out).toBe('cb-real-curl');
      expect(seenHeaders['x-jwt-token']).toBe(jwt);
      expect(seenHeaders.domain).toBe('tenant;v1');
      expect(seenHeaders['content-type']).toBe('application/json');
      expect(JSON.parse(seenBody)).toEqual({ jwt_token: jwt });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([
    ['double quote', 'bad"jwt'],
    ['backslash', 'bad\\jwt'],
    ['newline', 'bad\njwt'],
    ['carriage return', 'bad\rjwt'],
    ['tab', 'bad\tjwt'],
    ['space', 'bad jwt'],
    ['control char', 'bad\x01jwt'],
  ])('rejects BYTEDCLI_USER_CLOUD_JWT containing %s without invoking curl', (_label, badJwt) => {
    const failingBytedcli = join(dir, 'no-token-bad.sh');
    writeFileSync(failingBytedcli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const stubBin = join(dir, 'curl-reject-bin');
    mkdirSync(stubBin, { recursive: true });
    const calledMarker = join(dir, 'curl-called');
    writeFileSync(join(stubBin, 'curl'), '#!/bin/sh\n: > "$CURL_CALLED"\necho \'{"data":{"code_base_token":"SHOULD_NOT_RUN"}}\'\n', { mode: 0o755 });

    const askpass = join(dir, 'askpass-bad');
    writeFileSync(askpass, renderGitAskpassScript(failingBytedcli, 'https://exchange.example.com/token'), { mode: 0o755 });

    const out = execFileSync('/bin/sh', [askpass, 'Password: '], {
      encoding: 'utf8',
      env: {
        PATH: `${stubBin}:/usr/bin:/bin`,
        BYTEDCLI_USER_CLOUD_JWT: badJwt,
        CURL_CALLED: calledMarker,
      },
    });
    expect(out).toBe('');
    expect(existsSync(calledMarker)).toBe(false);
  });
});
