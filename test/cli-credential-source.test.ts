import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  claudeAuthOverrideKeys,
  claudeKeychainServiceName,
  credentialSourceForcesBotHome,
  normalizeCredentialsSourceDir,
  planCredentialSource,
  planClaudeAccountStateReconciliation,
  preflightClaudeCredentialSource,
  provisionClaudeCredentialSourceForColdSpawn,
  mergePreservedClaudeCredentialKeys,
  nonAccountClaudeCredentialKeys,
  purgeClaudeKeychainCredential,
  readCredentialSource,
  writeFileAtomic0600,
} from '../src/services/cli-credential-source.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function account(cred: string | null): string {
  const d = mkdtempSync(join(tmpdir(), 'botmux-cred-src-'));
  dirs.push(d);
  if (cred !== null) {
    mkdirSync(join(d, 'claude'));
    writeFileSync(join(d, 'claude', '.credentials.json'), cred);
  }
  return d;
}
const VALID = JSON.stringify({ claudeAiOauth: { accessToken: 'at-b', refreshToken: 'rt-b', expiresAt: 1 } });

describe('normalizeCredentialsSourceDir', () => {
  it('treats missing/blank as unset', () => {
    expect(normalizeCredentialsSourceDir(undefined)).toBeUndefined();
    expect(normalizeCredentialsSourceDir('   ')).toBeUndefined();
  });
  it('expands ~/ against the given home and resolves', () => {
    expect(normalizeCredentialsSourceDir('~/accounts/b/', '/h/u')).toBe('/h/u/accounts/b');
    expect(normalizeCredentialsSourceDir('/abs/x/../y')).toBe('/abs/y');
  });
  it('rejects relative paths and non-strings', () => {
    expect(() => normalizeCredentialsSourceDir('accounts/b')).toThrow(/absolute/);
    expect(() => normalizeCredentialsSourceDir('~other/b')).toThrow(/absolute/);
    expect(() => normalizeCredentialsSourceDir(42)).toThrow(/string/);
  });
});

describe('planCredentialSource', () => {
  const base = {
    cliId: 'claude-code', sandboxRequested: true, willRedirectCliData: true, isClaudeFamily: true,
    supportsReadIsolation: true, sessionDataDirPresent: true, home: '/h/u',
  };
  const notSandboxed = { ...base, sandboxRequested: false, willRedirectCliData: false };
  it('is a no-op when unset (historical shared-login behaviour)', () => {
    expect(planCredentialSource({ ...base })).toEqual({ kind: 'default' });
    for (const v of [notSandboxed, { ...base, willRedirectCliData: false }, { ...base, wrapperCli: 'aiden x', willRedirectCliData: false }]) {
      expect(planCredentialSource(v)).toEqual({ kind: 'default' });
    }
  });
  it('copies for a redirected Claude-family bot', () => {
    expect(planCredentialSource({ ...base, sourceDir: '~/accounts/b' }))
      .toEqual({ kind: 'copy', family: 'claude', sourceDir: '/h/u/accounts/b' });
    // Forced per-bot home without a sandbox request still counts as redirected.
    expect(planCredentialSource({ ...base, sandboxRequested: false, sourceDir: '/acc/b' }))
      .toEqual({ kind: 'copy', family: 'claude', sourceDir: '/acc/b' });
  });
  it('refuses an unsandboxed claude-code bot whose data dir could not be redirected', () => {
    for (const [extra, re] of [
      [{ wrapperCli: 'aiden x' }, /wrapperCli is set/],
      [{ sessionDataDirPresent: false }, /SESSION_DATA_DIR is missing/],
    ] as const) {
      const plan = planCredentialSource({ ...notSandboxed, ...extra, sourceDir: '/acc/b' });
      expect(plan).toMatchObject({ kind: 'refuse' });
      expect((plan as { reason: string }).reason).toMatch(re);
    }
  });
  it('only warns for an unsandboxed bot on an unsupported CLI or with an unusable path — it keeps the global login', () => {
    for (const cliId of ['codex', 'seed']) {
      expect(planCredentialSource({ ...notSandboxed, cliId, sourceDir: '/acc/b' }).kind).toBe('ineffective');
    }
    expect(planCredentialSource({ ...notSandboxed, sourceDir: 'rel' }).kind).toBe('ineffective');
  });
  it.each([
    ['wrapperCli', { wrapperCli: 'aiden x' }, /wrapperCli is set/],
    ['adapter without redirection', { cliId: 'genius', supportsReadIsolation: false }, /adapter genius does not support/],
    ['missing SESSION_DATA_DIR', { sessionDataDirPresent: false }, /SESSION_DATA_DIR is missing/],
  ])('refuses when the sandbox is requested but the data dir is not redirected (%s)', (_l, extra, re) => {
    const plan = planCredentialSource({ ...base, ...extra, willRedirectCliData: false, sourceDir: '/acc/b' });
    expect(plan).toMatchObject({ kind: 'refuse' });
    const reason = (plan as { reason: string }).reason;
    expect(reason).toMatch(re);
    expect(reason).toContain("this bot's credentialsSourceDir cannot take effect");
    // A bad path under a requested sandbox is also a refusal, not a warning.
    expect(planCredentialSource({ ...base, ...extra, willRedirectCliData: false, sourceDir: 'rel' }).kind).toBe('refuse');
  });

  it('allow-lists claude-code only: other Claude-family forks are refused', () => {
    for (const cliId of ['seed', 'relay', 'some-future-claude-fork', 'constructor', '__proto__']) {
      const plan = planCredentialSource({ ...base, cliId, sourceDir: '/acc/b' });
      expect(plan).toMatchObject({ kind: 'refuse' });
      expect((plan as { reason: string }).reason).toContain(`cli ${cliId}`);
    }
  });

  it('refuses an unsupported CLI family instead of running on the shared login', () => {
    const plan = planCredentialSource({ ...base, cliId: 'codex', isClaudeFamily: false, sourceDir: '/acc/b' });
    expect(plan).toMatchObject({ kind: 'refuse' });
    expect((plan as { reason: string }).reason).toContain('codex');
  });
  it('refuses a relative path and the codexAuthSync=isolated conflict on a redirected bot', () => {
    expect(planCredentialSource({ ...base, sourceDir: 'rel/b' }).kind).toBe('refuse');
    expect(planCredentialSource({ ...base, sourceDir: '/acc/b', codexAuthSync: 'isolated' }).kind).toBe('refuse');
  });
});

describe('credentialSourceForcesBotHome', () => {
  const unsandboxed = { cliId: 'claude-code', sandboxRequested: false, home: '/h/u' };
  it('forces a per-bot home for an unsandboxed claude-code bot with a source', () => {
    expect(credentialSourceForcesBotHome({ ...unsandboxed, sourceDir: '~/accounts/b' })).toBe(true);
    expect(credentialSourceForcesBotHome({ ...unsandboxed, sourceDir: '/acc/b' })).toBe(true);
    // ...and the plan then copies instead of only warning.
    expect(planCredentialSource({
      cliId: 'claude-code', sandboxRequested: false, willRedirectCliData: true, isClaudeFamily: true,
      supportsReadIsolation: true, sessionDataDirPresent: true, sourceDir: '/acc/b',
    })).toEqual({ kind: 'copy', family: 'claude', sourceDir: '/acc/b' });
  });
  it('leaves sandboxed bots to the sandbox redirect (scratch keeps its native home)', () => {
    expect(credentialSourceForcesBotHome({ ...unsandboxed, sandboxRequested: true, sourceDir: '/acc/b' })).toBe(false);
  });
  it('is off when unset, blank, or not a valid path, so those bots keep the historical behaviour', () => {
    for (const sourceDir of [undefined, null, '', '   ', 'rel/b', 42]) {
      expect(credentialSourceForcesBotHome({ ...unsandboxed, sourceDir })).toBe(false);
    }
  });
  it('is off for CLIs outside the allow-list, so they keep the warning instead of being refused', () => {
    for (const cliId of ['codex', 'seed', 'relay', 'constructor', '__proto__']) {
      expect(credentialSourceForcesBotHome({ ...unsandboxed, cliId, sourceDir: '/acc/b' })).toBe(false);
    }
  });
});

describe('readCredentialSource', () => {
  it('returns the Claude credential file verbatim (trimmed)', () => {
    const d = account(`${VALID}\n`);
    expect(readCredentialSource(d, 'claude')).toEqual({ '.credentials.json': VALID });
  });
  it.each([
    ['missing', null, /unreadable/],
    ['empty', '  \n', /empty/],
    ['not JSON', '{nope', /not valid JSON/],
    ['no access token', JSON.stringify({ claudeAiOauth: { refreshToken: 'x' } }), /accessToken/],
  ])('throws when the source is %s', (_label, cred, re) => {
    expect(() => readCredentialSource(account(cred), 'claude')).toThrow(re);
  });
  it('throws when the credential path is a directory', () => {
    const d = account(null);
    mkdirSync(join(d, 'claude', '.credentials.json'), { recursive: true });
    expect(() => readCredentialSource(d, 'claude')).toThrow(/not a regular file/);
  });
});

describe('bots.json credentialsSourceDir parsing', () => {
  const parse = (extra: Record<string, unknown>) =>
    parseBotConfigsFromText(JSON.stringify([{ larkAppId: 'cs1', larkAppSecret: 's', ...extra }]))[0];
  it('stays undefined when absent', () => {
    expect(parse({}).credentialsSourceDir).toBeUndefined();
  });
  it('normalizes ~/ to an absolute path', () => {
    expect(parse({ credentialsSourceDir: '~/accounts/b' }).credentialsSourceDir).toBe(join(homedir(), 'accounts/b'));
  });
  it('rejects a relative path and the codexAuthSync=isolated conflict at load time', () => {
    expect(() => parse({ credentialsSourceDir: 'accounts/b' })).toThrow(/Bot config \[0\]: credentialsSourceDir must be an absolute path/);
    expect(() => parse({ cliId: 'codex', credentialsSourceDir: '/acc/b', codexAuthSync: 'isolated' }))
      .toThrow(/cannot be combined with codexAuthSync/);
  });
});

describe('fail-closed hardening: symlinks, file modes, auth overrides, stamps', () => {
  it('refuses a leaf symlink as the source credential', async () => {
    const { symlinkSync } = await import('node:fs');
    const real = account(VALID);
    const d = account(null);
    mkdirSync(join(d, 'claude'));
    symlinkSync(join(real, 'claude', '.credentials.json'), join(d, 'claude', '.credentials.json'));
    expect(() => readCredentialSource(d, 'claude')).toThrow(/unreadable/);
  });

  it('writeFileAtomic0600 replaces a planted symlink instead of writing through it, and forces 0600', async () => {
    const { symlinkSync, readFileSync: rf, lstatSync, chmodSync } = await import('node:fs');
    const { writeFileAtomic0600 } = await import('../src/services/cli-credential-source.js');
    const d = account(null);
    const victim = join(d, 'victim');
    writeFileSync(victim, 'untouched');
    const dst = join(d, 'dst');
    symlinkSync(victim, dst);
    writeFileAtomic0600(dst, 'secret');
    expect(rf(victim, 'utf-8')).toBe('untouched');
    expect(lstatSync(dst).isSymbolicLink()).toBe(false);
    expect(rf(dst, 'utf-8')).toBe('secret');
    const loose = join(d, 'loose');
    writeFileSync(loose, 'secret');
    chmodSync(loose, 0o644);
    writeFileAtomic0600(loose, 'secret');
    expect(lstatSync(loose).mode & 0o777).toBe(0o600);
  });

  it('refuses per-bot env auth overrides alongside a source dir', () => {
    const plan = planCredentialSource({
      cliId: 'claude-code', sandboxRequested: true, willRedirectCliData: true, isClaudeFamily: true, supportsReadIsolation: true, sessionDataDirPresent: true, sourceDir: '/acc/b',
      perBotEnv: { ANTHROPIC_API_KEY: 'k', HTTPS_PROXY: 'p' },
    });
    expect(plan).toMatchObject({ kind: 'refuse' });
    expect((plan as { reason: string }).reason).toContain('ANTHROPIC_API_KEY');
    expect(planCredentialSource({
      cliId: 'claude-code', sandboxRequested: true, willRedirectCliData: true, isClaudeFamily: true, supportsReadIsolation: true, sessionDataDirPresent: true, sourceDir: '/acc/b',
      perBotEnv: { HTTPS_PROXY: 'p', ANTHROPIC_AUTH_TOKEN: '' },
    }).kind).toBe('copy');
  });

  it('detects settings-level auth overrides (env keys and apiKeyHelper)', async () => {
    const { claudeSettingsAuthOverrides } = await import('../src/services/cli-credential-source.js');
    const d = account(null);
    const p = join(d, 'settings.json');
    expect(claudeSettingsAuthOverrides(p)).toEqual([]);
    writeFileSync(p, JSON.stringify({ apiKeyHelper: '/bin/key', env: { CLAUDE_CODE_USE_BEDROCK: '1', HTTPS_PROXY: 'x' } }));
    expect(claudeSettingsAuthOverrides(p)).toEqual(['apiKeyHelper', 'CLAUDE_CODE_USE_BEDROCK']);
  });

  it('stamps round-trip; absent ≡ shared login; garbage never matches any config', async () => {
    const { readCredentialSourceStamp, writeCredentialSourceStamp, credentialSourceStampPath } =
      await import('../src/services/cli-credential-source.js');
    const d = account(null);
    expect(readCredentialSourceStamp(d, 's1')).toBeNull();
    writeCredentialSourceStamp(d, 's1', '/acc/b');
    expect(readCredentialSourceStamp(d, 's1')).toBe('/acc/b');
    writeCredentialSourceStamp(d, 's1', undefined);
    expect(readCredentialSourceStamp(d, 's1')).toBeNull();
    mkdirSync(join(d, 'credentials-source'), { recursive: true });
    writeFileSync(credentialSourceStampPath(d, 's2'), 'garbage');
    writeFileSync(credentialSourceStampPath(d, 's3'), '{}');
    mkdirSync(credentialSourceStampPath(d, 's4'));
    for (const id of ['s2', 's3', 's4']) {
      const g = readCredentialSourceStamp(d, id);
      expect(g).not.toBeNull();
      expect(g).not.toBe('/acc/b');
      expect(g).not.toBe('garbage');
    }
  });
});

describe('fail-closed hardening: settings layers, parent directory, temp cleanup', () => {
  it('checks project shared/local and managed settings layers, failing closed on unparseable files', async () => {
    const { claudeAuthOverridesInSettingsLayers } = await import('../src/services/cli-credential-source.js');
    const d = account(null);
    const work = join(d, 'work');
    mkdirSync(join(work, '.claude'), { recursive: true });
    const user = join(d, 'user-settings.json');
    const managed = join(d, 'managed.json');
    const layers = () => claudeAuthOverridesInSettingsLayers({ userSettingsPath: user, workingDir: work, managedPaths: [managed] });
    expect(layers()).toEqual([]);
    writeFileSync(join(work, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'k' } }));
    writeFileSync(join(work, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/k' }));
    writeFileSync(managed, '{not json');
    expect(layers()).toEqual([
      `${join(work, '.claude', 'settings.json')}:apiKeyHelper`,
      `${join(work, '.claude', 'settings.local.json')}:ANTHROPIC_API_KEY`,
      `${managed}:<unreadable>`,
    ]);
    writeFileSync(managed, '[]');
    expect(layers()).toContain(`${managed}:<unreadable>`);
    rmSync(managed);
    mkdirSync(managed); // present but not a readable file (EISDIR)
    expect(layers()).toContain(`${managed}:<unreadable>`);
  });

  it('writeFileAtomic0600 refuses a symlinked parent directory', async () => {
    const { symlinkSync, existsSync } = await import('node:fs');
    const { writeFileAtomic0600 } = await import('../src/services/cli-credential-source.js');
    const d = account(null);
    const elsewhere = join(d, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(d, 'claude'));
    expect(() => writeFileAtomic0600(join(d, 'claude', '.credentials.json'), 'secret')).toThrow(/not a real directory/);
    expect(existsSync(join(elsewhere, '.credentials.json'))).toBe(false);
    // Refused BEFORE anything is created through the symlink: with the target
    // unwritable, a late check would surface EACCES from the temp-file open.
    const { chmodSync } = await import('node:fs');
    chmodSync(elsewhere, 0o500);
    try {
      expect(() => writeFileAtomic0600(join(d, 'claude', '.credentials.json'), 'secret')).toThrow(/not a real directory/);
    } finally {
      chmodSync(elsewhere, 0o700);
    }
  });

  it('writeFileAtomic0600 removes its temp file when publishing fails', async () => {
    const { readdirSync } = await import('node:fs');
    const { writeFileAtomic0600 } = await import('../src/services/cli-credential-source.js');
    const d = account(null);
    const dst = join(d, 'target');
    mkdirSync(join(dst, 'occupied'), { recursive: true }); // rename(file → non-empty dir) fails
    expect(() => writeFileAtomic0600(dst, 'secret')).toThrow();
    expect(readdirSync(d).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});

describe('planClaudeAccountStateReconciliation', () => {
  const setup = async (perBot: unknown, source: string | null) => {
    const src = account(null);
    mkdirSync(join(src, 'claude'), { recursive: true });
    if (source !== null) writeFileSync(join(src, 'claude', '.claude.json'), source);
    const botDir = account(null);
    const state = join(botDir, '.claude.json');
    if (perBot !== undefined) writeFileSync(state, typeof perBot === 'string' ? perBot : JSON.stringify(perBot));
    return {
      run: () => planClaudeAccountStateReconciliation(state, src).commit(),
      plan: () => planClaudeAccountStateReconciliation(state, src),
      state,
      src,
    };
  };
  const read = async (p: string) => JSON.parse((await import('node:fs')).readFileSync(p, 'utf-8'));
  const seeded = {
    oauthAccount: { emailAddress: 'shared@a' }, primaryApiKey: 'sk-shared',
    projects: { '/w': { hasTrustDialogAccepted: true } }, mcpServers: { g: {} }, hasCompletedOnboarding: true,
  };

  it('takes oauthAccount from the source state, drops primaryApiKey, keeps everything else', async () => {
    const t = await setup(seeded, JSON.stringify({ oauthAccount: { emailAddress: 'b@b' }, projects: { '/src': {} } }));
    t.run();
    expect(await read(t.state)).toEqual({
      oauthAccount: { emailAddress: 'b@b' },
      projects: { '/w': { hasTrustDialogAccepted: true } }, mcpServers: { g: {} }, hasCompletedOnboarding: true,
    });
    const { lstatSync } = await import('node:fs');
    expect(lstatSync(t.state).mode & 0o777).toBe(0o600);
  });

  it('removes the shared oauthAccount when the source has no state file or no account', async () => {
    const a = await setup(seeded, null);
    a.run();
    expect(await read(a.state)).not.toHaveProperty('oauthAccount');
    expect(await read(a.state)).not.toHaveProperty('primaryApiKey');
    const b = await setup(seeded, JSON.stringify({ projects: {} }));
    b.run();
    expect(await read(b.state)).not.toHaveProperty('oauthAccount');
  });

  it('fails closed on an unusable source state file or per-bot state file', async () => {
    await expect((await setup(seeded, '{bad')).run).toThrow(/not a JSON object/);
    await expect((await setup(seeded, '[1]')).run).toThrow(/not a JSON object/);
    const t = await setup(undefined, null);
    mkdirSync(t.state); // present but not a regular file
    expect(t.run).toThrow(/unreadable/);
    const m = await setup('{broken', null);
    expect(m.run).toThrow(/per-bot Claude state .* not a JSON object/);
    const s1 = await setup(seeded, null);
    mkdirSync(join(s1.src, 'claude', '.claude.json')); // source present but not a file
    expect(s1.run).toThrow(/credential source .* is unreadable/);
    const s2 = await setup(seeded, null);
    const { symlinkSync } = await import('node:fs');
    const other = join(s2.src, 'other.json');
    writeFileSync(other, JSON.stringify({ oauthAccount: { emailAddress: 'x@x' } }));
    symlinkSync(other, join(s2.src, 'claude', '.claude.json')); // leaf symlink refused
    expect(s2.run).toThrow(/credential source .* is unreadable/);
  });

  it('creates the state when absent', async () => {
    const t = await setup(undefined, JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));
    t.run();
    expect(await read(t.state)).toEqual({ oauthAccount: { emailAddress: 'b@b' } });
  });

  it('keeps the existing state byte-for-byte unchanged until commit', async () => {
    const t = await setup(seeded, JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));
    const before = readFileSync(t.state, 'utf-8');
    const planned = t.plan();
    expect(readFileSync(t.state, 'utf-8')).toBe(before);
    planned.commit();
    expect((await read(t.state)).oauthAccount).toEqual({ emailAddress: 'b@b' });
  });
});

describe('Claude credential-source preflight + cold publication', () => {
  function fixture() {
    const sourceDir = account(VALID);
    writeFileSync(join(sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'b@b' } }));
    const botDir = account(JSON.stringify({
      claudeAiOauth: { accessToken: 'live-at', refreshToken: 'live-rt' },
      mcpOAuth: { fromFile: true },
    }));
    const claudeDataDir = join(botDir, 'claude');
    const credentialPath = join(claudeDataDir, '.credentials.json');
    const statePath = join(claudeDataDir, '.claude.json');
    writeFileSync(statePath, JSON.stringify({ oauthAccount: { emailAddress: 'old@a' }, projects: { '/w': {} } }));
    const workingDir = join(botDir, 'work');
    mkdirSync(workingDir);
    let keychain: string | null = JSON.stringify({
      claudeAiOauth: { accessToken: 'new-live-at', refreshToken: 'new-live-rt' },
      mcpOAuth: { fromKeychain: true },
    });
    let onFirstDelete: (() => void) | undefined;
    let failFirstDelete = false;
    const calls: string[][] = [];
    const options: Parameters<typeof provisionClaudeCredentialSourceForColdSpawn>[0] = {
      willReattachPersistent: false,
      sourceDir,
      sourceFiles: readCredentialSource(sourceDir, 'claude'),
      state: { sourceIdentity: 'null', hasPrimaryApiKey: false, verifyStateDir: () => {}, commit: () => { throw new Error('preflight not run'); } },
      claudeDataDir,
      provisionLock: join(botDir, 'locks', 'cli_test.provision'),
      sandboxRequested: false,
      larkAppId: 'cli_test',
      perBotEnv: { USER: 'u' },
      log: () => {},
      keychain: {
        platform: 'darwin',
        run: (args) => {
          calls.push(args);
          if (args[0] === 'find-generic-password') {
            return keychain === null ? { status: 44 } : { status: 0, stdout: keychain };
          }
          if (keychain === null) return { status: 44 };
          if (failFirstDelete) return { status: 1, stderr: 'injected delete failure' };
          keychain = null;
          onFirstDelete?.();
          onFirstDelete = undefined;
          return { status: 0 };
        },
      },
    };
    const preflightOptions: Parameters<typeof preflightClaudeCredentialSource>[0] = {
      sourceDir,
      claudeDataDir,
      workingDir,
      larkAppId: 'cli_test',
      workerEnv: { USER: 'u' },
      managedSettingsPaths: [],
    };
    return {
      options, preflightOptions, calls, sourceDir, credentialPath, statePath, workingDir,
      keychain: () => keychain,
      setReattach: (value: boolean) => { options.willReattachPersistent = value; },
      onFirstDelete: (fn: () => void) => { onFirstDelete = fn; },
      failFirstDelete: () => { failFirstDelete = true; },
      run: () => {
        const prepared = preflightClaudeCredentialSource(preflightOptions);
        options.sourceFiles = prepared.sourceFiles;
        options.state = prepared.state;
        if (prepared.requiresColdStart) options.willReattachPersistent = false;
        provisionClaudeCredentialSourceForColdSpawn(options);
      },
      readCredential: () => readFileSync(credentialPath, 'utf-8'),
      readState: () => readFileSync(statePath, 'utf-8'),
      writeState: (value: unknown) => writeFileSync(statePath, typeof value === 'string' ? value : JSON.stringify(value)),
    };
  }

  it('a verified warm reattach does not call security or change credential/state files', () => {
    const f = fixture();
    f.setReattach(true);
    const before = { credential: f.readCredential(), state: f.readState(), keychain: f.keychain() };
    f.run();
    expect(f.calls).toEqual([]);
    expect({ credential: f.readCredential(), state: f.readState(), keychain: f.keychain() }).toEqual(before);
  });

  it('a final cold decision (including the stamp-mismatch path) still purges and publishes', () => {
    const f = fixture();
    f.writeState({ oauthAccount: { emailAddress: 'old@a' }, primaryApiKey: 'old-key', projects: { '/w': {} } });
    f.run();
    expect(f.keychain()).toBeNull();
    expect(f.calls.filter(a => a[0] === 'delete-generic-password')).toHaveLength(2);
    expect(JSON.parse(f.readCredential())).toEqual({
      ...JSON.parse(VALID),
      mcpOAuth: { fromKeychain: true },
    });
    expect(JSON.parse(f.readState())).toEqual({ oauthAccount: { emailAddress: 'b@b' }, projects: { '/w': {} } });
  });

  it('an actual primaryApiKey turns an early warm prediction into cold reconciliation', () => {
    const f = fixture();
    f.setReattach(true);
    f.writeState({ oauthAccount: { emailAddress: 'other@a' }, primaryApiKey: 'sk-other', projects: { '/w': {} } });
    f.run();
    expect(f.options.willReattachPersistent).toBe(false);
    expect(f.calls.filter(a => a[0] === 'delete-generic-password')).toHaveLength(2);
    expect(JSON.parse(f.readState())).toEqual({ oauthAccount: { emailAddress: 'b@b' }, projects: { '/w': {} } });
    expect(JSON.parse(f.readCredential()).claudeAiOauth.accessToken).toBe('at-b');
  });

  it('a primaryApiKey arriving at the verification read also forces cold reconciliation', () => {
    const f = fixture();
    f.setReattach(true);
    f.preflightOptions.onSourceRead = (stage) => {
      if (stage !== 'verify') return;
      f.preflightOptions.onSourceRead = undefined;
      f.writeState({ oauthAccount: { emailAddress: 'other@a' }, primaryApiKey: 'sk-late', projects: { '/w': {} } });
    };
    f.run();
    expect(f.options.willReattachPersistent).toBe(false);
    expect(JSON.parse(f.readState())).toEqual({ oauthAccount: { emailAddress: 'b@b' }, projects: { '/w': {} } });
    expect(JSON.parse(f.readCredential()).claudeAiOauth.accessToken).toBe('at-b');
  });

  it.each([['cold', false], ['warm', true]])('an auth-override %s refusal happens before any security call or file mutation', (_kind, reattach) => {
    const f = fixture();
    f.setReattach(reattach);
    mkdirSync(join(f.workingDir, '.claude'));
    writeFileSync(join(f.workingDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'project-key' } }));
    const before = { credential: f.readCredential(), state: f.readState(), keychain: f.keychain() };
    expect(f.run).toThrow(/auth overrides would bypass/);
    expect(f.calls).toEqual([]);
    expect({ credential: f.readCredential(), state: f.readState(), keychain: f.keychain() }).toEqual(before);
  });

  it('a purge refusal writes the source credential but does not publish source account state', () => {
    const f = fixture();
    f.failFirstDelete();
    const before = { state: f.readState(), keychain: f.keychain() };
    expect(f.run).toThrow(/could not remove keychain login/);
    expect(f.keychain()).toBe(before.keychain);
    expect(f.readState()).toBe(before.state);
    expect(JSON.parse(f.readCredential()).claudeAiOauth.accessToken).toBe('at-b');
  });

  it.each([['cold', false], ['warm', true]])('a malformed source .claude.json %s refusal happens before any security call or file mutation', (_kind, reattach) => {
    const f = fixture();
    f.setReattach(reattach);
    writeFileSync(join(f.sourceDir, 'claude', '.claude.json'), '{broken');
    const before = { credential: f.readCredential(), state: f.readState(), keychain: f.keychain() };
    expect(f.run).toThrow(/not a JSON object/);
    expect(f.calls).toEqual([]);
    expect({ credential: f.readCredential(), state: f.readState(), keychain: f.keychain() }).toEqual(before);
  });

  it('retries onto one consistent account when the source changes between credential/state reads', () => {
    const f = fixture();
    let changed = false;
    f.preflightOptions.onSourceRead = (stage) => {
      if (stage !== 'snapshot' || changed) return;
      changed = true;
      writeFileSync(join(f.sourceDir, 'claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'at-c', refreshToken: 'rt-c' } }));
      writeFileSync(join(f.sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'c@c' } }));
    };
    f.run();
    expect(JSON.parse(f.readCredential()).claudeAiOauth.accessToken).toBe('at-c');
    expect(JSON.parse(f.readState()).oauthAccount).toEqual({ emailAddress: 'c@c' });
  });

  it('refuses repeatedly changing source snapshots before any security call or file mutation', () => {
    const f = fixture();
    let generation = 0;
    f.preflightOptions.onSourceRead = () => {
      generation++;
      writeFileSync(join(f.sourceDir, 'claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: `at-${generation}` } }));
      writeFileSync(join(f.sourceDir, 'claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `${generation}@x` } }));
    };
    const before = { credential: f.readCredential(), state: f.readState(), keychain: f.keychain() };
    expect(f.run).toThrow(/changed repeatedly during preflight/);
    expect(f.calls).toEqual([]);
    expect({ credential: f.readCredential(), state: f.readState(), keychain: f.keychain() }).toEqual(before);
  });

  it.each([
    ['changes account', JSON.stringify({ oauthAccount: { emailAddress: 'c@c' } })],
    ['becomes malformed', '{late-broken'],
  ])('keeps one immutable source snapshot when source state %s during purge', (_kind, contents) => {
    const f = fixture();
    f.onFirstDelete(() => writeFileSync(join(f.sourceDir, 'claude', '.claude.json'), contents));
    f.run();
    expect(JSON.parse(f.readCredential()).claudeAiOauth.accessToken).toBe('at-b');
    expect(JSON.parse(f.readState()).oauthAccount).toEqual({ emailAddress: 'b@b' });
  });

  it('does not overwrite a live sibling state update that lands during the keychain purge', () => {
    const f = fixture();
    f.onFirstDelete(() => {
      const current = JSON.parse(f.readState());
      writeFileAtomic0600(f.statePath, `${JSON.stringify({
        ...current,
        generation: 'written-during-purge',
        liveSiblingMarker: true,
        projects: { ...current.projects, '/live-sibling': { hasTrustDialogAccepted: true } },
      }, null, 2)}\n`);
    });
    f.run();
    expect(JSON.parse(f.readState())).toMatchObject({
      generation: 'written-during-purge',
      liveSiblingMarker: true,
      projects: { '/live-sibling': { hasTrustDialogAccepted: true } },
    });
  });

  it('keeps sandboxed cold publication off security while applying assistant RT stripping', () => {
    const f = fixture();
    f.options.sandboxRequested = true;
    f.options.stripRefreshTokenInCopy = true;
    const keychain = f.keychain();
    f.run();
    expect(f.calls).toEqual([]);
    expect(f.keychain()).toBe(keychain);
    const credential = JSON.parse(f.readCredential());
    expect(credential.claudeAiOauth.accessToken).toBe('at-b');
    expect(credential.claudeAiOauth.refreshToken).not.toBe('rt-b');
  });
});

describe('purgeClaudeKeychainCredential', () => {
  const DIR = '/Users/u/.botmux/bots/cli_x/claude';
  const SERVICE = claudeKeychainServiceName(DIR);
  const ITEM = JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'rotated' }, mcpOAuth: { srv: { t: 1 } } });
  /** Scripted `security`: first call is the read, the rest are deletions. */
  /** Scripted `security`; reads are answered by `read` (the account-specific
   *  lookup misses unless `byAccount` is given), the rest are deletions. */
  function security(read: { status: number; stdout?: string; stderr?: string }, deletes: number[], byAccount?: typeof read) {
    const calls: string[][] = [];
    const run = (a: string[]) => {
      calls.push(a);
      if (a[0] === 'find-generic-password') return a.includes('-a') ? (byAccount ?? { status: 44 }) : read;
      return { status: deletes.shift() ?? 0 };
    };
    return { calls, run };
  }
  const opts = (run: (a: string[]) => { status: number }) => ({ platform: 'darwin' as const, run, account: 'u' });

  it('derives the service name Claude Code uses for a custom CLAUDE_CONFIG_DIR', () => {
    // Observed on a real host: CLAUDE_CONFIG_DIR=/Users/ksher/.botmux/bots/cli_aaa13c2a5422dcc9/claude
    // → keychain item "Claude Code-credentials-e955e7f6".
    expect(claudeKeychainServiceName('/Users/ksher/.botmux/bots/cli_aaa13c2a5422dcc9/claude'))
      .toBe('Claude Code-credentials-e955e7f6');
  });

  it('does nothing off macOS', () => {
    const s = security({ status: 0, stdout: ITEM }, [0]);
    expect(purgeClaudeKeychainCredential(DIR, { platform: 'linux', run: s.run })).toEqual({ kind: 'skipped' });
    expect(s.calls).toEqual([]);
  });

  it('deletes every copy and hands back the non-account keys', () => {
    const s = security({ status: 0, stdout: `${ITEM}\n` }, [0, 0, 44]);
    expect(purgeClaudeKeychainCredential(DIR, opts(s.run)))
      .toEqual({ kind: 'deleted', service: SERVICE, count: 2, preserved: { mcpOAuth: { srv: { t: 1 } } } });
    expect(s.calls).toEqual([
      ['find-generic-password', '-a', 'u', '-s', SERVICE, '-w'],
      ['find-generic-password', '-s', SERVICE, '-w'],
      ...Array(3).fill(['delete-generic-password', '-s', SERVICE]),
    ]);
  });

  it('reports absent without deleting when there is no keychain copy', () => {
    const s = security({ status: 44 }, []);
    expect(purgeClaudeKeychainCredential(DIR, opts(s.run))).toEqual({ kind: 'absent', service: SERVICE });
    expect(s.calls).toHaveLength(2);
  });

  it('marks a keychain that cannot be read as unreachable (never throws)', () => {
    const s = security({ status: 36, stderr: 'User interaction is not allowed.\n' }, []);
    expect(purgeClaudeKeychainCredential(DIR, opts(s.run))).toEqual({
      kind: 'failed', service: SERVICE, detail: 'exit 36: User interaction is not allowed.', unreachable: true, preserved: {},
    });
  });

  it('preserves the item Claude itself uses (filed under the OS user) when duplicates exist', () => {
    const mine = JSON.stringify({ claudeAiOauth: {}, mcpOAuth: { mine: 1 } });
    const s = security({ status: 0, stdout: ITEM }, [0, 0, 44], { status: 0, stdout: mine });
    expect(purgeClaudeKeychainCredential(DIR, opts(s.run))).toMatchObject({ kind: 'deleted', count: 2, preserved: { mcpOAuth: { mine: 1 } } });
    expect(s.calls.filter(c => c[0] === 'find-generic-password')).toHaveLength(1);
  });

  it("an explicitly empty child USER means the OS user name, not the worker's USER", () => {
    const prev = process.env.USER;
    process.env.USER = 'worker-user-not-the-os-user';
    try {
      const s = security({ status: 44 }, []);
      purgeClaudeKeychainCredential(DIR, { platform: 'darwin', run: s.run, account: '' });
      expect(s.calls[0]).toEqual(['find-generic-password', '-a', userInfo().username, '-s', SERVICE, '-w']);
    } finally {
      if (prev === undefined) delete process.env.USER; else process.env.USER = prev;
    }
  });

  it('a failed deletion of an item it could read is never unreachable, and keeps what it read', () => {
    for (const code of [36, 51]) {
      const s = security({ status: 0, stdout: ITEM }, [0, code]);
      expect(purgeClaudeKeychainCredential(DIR, opts(s.run))).toMatchObject({
        kind: 'failed', unreachable: false, preserved: { mcpOAuth: { srv: { t: 1 } } },
      });
    }
  });

  it('gives up within its time budget instead of outlasting the provisioning lock', () => {
    let t = 0;
    const s = security({ status: 0, stdout: ITEM }, []);
    const r = purgeClaudeKeychainCredential(DIR, {
      platform: 'darwin',
      account: 'u',
      now: () => t,
      run: (a, timeout) => { expect(timeout).toBeLessThanOrEqual(3_000); t += 1_000; return s.run(a); },
    });
    expect(r).toMatchObject({ kind: 'failed', unreachable: false, preserved: { mcpOAuth: { srv: { t: 1 } } } });
    expect(t).toBeLessThanOrEqual(4_000);
  });
});

describe('nonAccountClaudeCredentialKeys', () => {
  it('drops only the account login', () => {
    expect(nonAccountClaudeCredentialKeys(JSON.stringify({ claudeAiOauth: {}, mcpOAuth: { a: 1 }, x: 2 })))
      .toEqual({ mcpOAuth: { a: 1 }, x: 2 });
    expect(nonAccountClaudeCredentialKeys('not json')).toEqual({});
    expect(nonAccountClaudeCredentialKeys('')).toEqual({});
  });
});

describe('mergePreservedClaudeCredentialKeys', () => {
  it('keeps the source account and adds keychain-only keys', () => {
    const merged = JSON.parse(mergePreservedClaudeCredentialKeys(VALID, {
      mcpOAuth: { srv: 1 }, claudeAiOauth: { accessToken: 'stale' },
    }));
    expect(merged).toEqual({ ...JSON.parse(VALID), mcpOAuth: { srv: 1 } });
  });
  it('returns the source untouched when nothing is preserved', () => {
    expect(mergePreservedClaudeCredentialKeys(VALID, {})).toBe(VALID);
  });
});

describe('CLAUDE_SECURESTORAGE_CONFIG_DIR', () => {
  it('counts as an auth override even when empty (it selects the global keychain login)', () => {
    expect(claudeAuthOverrideKeys({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '' })).toEqual(['CLAUDE_SECURESTORAGE_CONFIG_DIR']);
    expect(claudeAuthOverrideKeys({ ANTHROPIC_API_KEY: '' })).toEqual([]);
  });
});
