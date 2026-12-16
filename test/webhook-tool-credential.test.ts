import { expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { applyTurnGitConfigEnv, gitIdentityConfigPairs, renderGitAskpassScript, renderGitCommitWrapper, renderIdentityWrapper, renderWebhookGitCredentialHelper } from '../src/core/cli-identity.js';
import { bindWebhookToolCredential, clearWebhookToolCredential, renderWebhookToolCredential } from '../src/core/webhook-tool-credential.js';
import { webhookCredentialTurnId } from '../src/core/workflow-event-turn.js';

const binding = { machineId: 'machine', machineToken: 'platform-machine-token', platformUrl: 'https://botmux.test' };

test('Webhook credentials follow the verified turn and only Codebase calls exchange them', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-webhook-tool-test-'));
  const a = webhookCredentialTurnId('a');
  const b = webhookCredentialTurnId('b');
  let exchanges = 0;
  let live = true;
  const post: typeof import('../src/platform/platform-http.js').postJson = async (url, body, options) => {
    if (url.startsWith(binding.platformUrl)) {
      expect(options?.headers?.authorization).toBe('Bearer platform-machine-token');
      const proof = (body as { assertion: string }).assertion;
      return { status: 200, json: { jwt: `test.${proof}.token`, username: proof, expiresAt: Date.now() + 60000 } };
    }
    exchanges++;
    expect(options?.headers?.['x-jwt-token']).toBe('test.b.token');
    return { status: 200, json: { code: 0, data: { code_base_token: 'code.b.token' } } };
  };
  const base = { dataDir, sessionId: 'group-session', appId: 'bot', exchangeUrl: 'https://code.example.test/exchange', executionStillCurrent: () => live };
  try {
    expect(await bindWebhookToolCredential('a', 'bot', 'ou_a', 'union_a', a, post, binding)).toBe(true);
    expect(await bindWebhookToolCredential('b', 'bot', 'ou_b', 'union_b', b, post, binding)).toBe(true);
    const [first, second] = await Promise.all([
      renderWebhookToolCredential({ ...base, tool: 'bytedcli', turnId: a, openId: 'ou_a' }, post),
      renderWebhookToolCredential({ ...base, tool: 'bitscli', turnId: b, openId: 'ou_b' }, post),
    ]);
    expect(first).toContain("BYTEDCLI_USER_CLOUD_JWT='test.a.token'");
    expect(second).toContain("CLOUD_JWT='test.b.token'");
    expect(second).not.toContain('test.a.token');
    expect(exchanges).toBe(0);
    const [codebase, bits] = await Promise.all([
      renderWebhookToolCredential({ ...base, tool: 'codebase', turnId: b, openId: 'ou_b' }, post),
      renderWebhookToolCredential({ ...base, tool: 'bitscli', turnId: b, openId: 'ou_b', needsCodebase: true }, post),
    ]);
    expect(codebase).toContain("CODEBASE_CLI_USER_JWT='code.b.token'");
    expect(bits).toContain("CODEBASE_CLI_USER_JWT='code.b.token'");
    expect(exchanges).toBe(1);
    const wrong = await renderWebhookToolCredential({ ...base, tool: 'bytedcli', turnId: a, openId: 'ou_b' }, post);
    expect(wrong).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(wrong).not.toContain('test.a.token');
    live = false;
    expect(await renderWebhookToolCredential({ ...base, tool: 'codebase', turnId: b, openId: 'ou_b' }, post)).not.toContain('code.b.token');
    live = true;
    clearWebhookToolCredential(b);
    expect(await renderWebhookToolCredential({ ...base, tool: 'bitscli', turnId: b, openId: 'ou_b' }, post)).not.toContain('test.b.token');
  } finally {
    clearWebhookToolCredential(a);
    clearWebhookToolCredential(b);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Codebase uses the current exchange configuration and rejects expired tickets', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-webhook-exchange-'));
  const id = webhookCredentialTurnId('exchange-config');
  const jwt = (exp: number) => 'test.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.token';
  const expired = jwt(1);
  const fresh = jwt(Math.floor(Date.now() / 1000) + 600);
  const calls: string[] = [];
  const post: typeof import('../src/platform/platform-http.js').postJson = async url => {
    if (url.startsWith(binding.platformUrl)) return { status: 200, json: { jwt: 'test.cloud.token', username: 'person', expiresAt: Date.now() + 60000 } };
    calls.push(url);
    return { status: 200, json: { code: 0, data: { code_base_token: calls.length === 1 ? fresh : expired } } };
  };
  const input = { tool: 'codebase' as const, sessionId: 'group', dataDir, turnId: id, appId: 'bot', openId: 'ou_person', executionStillCurrent: () => true };
  try {
    expect(await bindWebhookToolCredential('proof', 'bot', 'ou_person', 'union_person', id, post, binding)).toBe(true);
    expect(await renderWebhookToolCredential({ ...input, exchangeUrl: 'https://a.example.test/' }, post)).toContain(fresh);
    expect(await renderWebhookToolCredential(input, post)).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(await renderWebhookToolCredential({ ...input, exchangeUrl: 'https://b.example.test/' }, post)).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(calls).toEqual(['https://a.example.test/', 'https://b.example.test/']);
  } finally {
    clearWebhookToolCredential(id);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Git uses the Webhook credential only for the active turn and the configured host', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-git-test-'));
  const resolver = join(dir, 'resolver');
  const wrappedCli = join(dir, 'bytedcli');
  const configuredHost = 'code.example.test';
  const wrapper = join(dir, 'git');
  const helper = join(dir, 'helper');
  const marker = join(dir, 'active-turn');
  const scope = join(dir, 'current-git-scope');
  const globalConfig = join(dir, 'gitconfig');
  const current = (id: string) => writeFileSync(marker, `${id}\ncaller\nkey\n${id}\n`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig, GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: join(dir, 'askpass'),
  };
  const fill = (host = configuredHost) => spawnSync(wrapper, ['credential', 'fill'], {
    cwd: dir, env, encoding: 'utf8', input: `protocol=https\nhost=${host}\n\n`,
  });
  const publishIdentity = (turnId: string) => writeFileSync(resolver,
    `printf '%s\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=${turnId} BYTEDCLI_USER_CODE_JWT=code.person.token\n`);
  try {
    writeFileSync(globalConfig, '[credential]\n'
      + '\thelper = "!f() { echo username=machine; echo password=machine-token; }; f"\n');
    writeFileSync(env.GIT_ASKPASS!, "#!/bin/sh\nprintf 'ambient-askpass\\n'\n", { mode: 0o700 });
    writeFileSync(wrappedCli, renderIdentityWrapper('bytedcli', '/usr/bin/false', 'proven', ['/bin/sh', resolver]), { mode: 0o700 });
    writeFileSync(helper, renderWebhookGitCredentialHelper(wrappedCli, configuredHost), { mode: 0o700 });
    writeFileSync(wrapper, renderGitCommitWrapper(
      execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), undefined,
      { turnPath: marker, host: configuredHost, helperPath: helper, resolver: ['/bin/cat', scope] },
    ), { mode: 0o700 });
    applyTurnGitConfigEnv(env, gitIdentityConfigPairs(env.GIT_ASKPASS!, configuredHost));

    current('om_chat');
    expect(fill().stdout).toContain('password=machine-token');
    current('trg_runas_anonymous');
    expect(fill().stdout).toContain('password=machine-token');

    current('trg_runas_webhook_a');
    // A registered background job keeps its own Git credentials even
    // while the session is actively executing a signed Webhook.
    writeFileSync(scope, 'legacy');
    expect(fill().stdout).toContain('password=machine-token');

    writeFileSync(scope, 'trg_runas_webhook_a');
    publishIdentity('trg_runas_webhook_a');
    const authenticated = fill();
    expect(authenticated.status, authenticated.stderr).toBe(0);
    expect(authenticated.stdout).toContain('password=code.person.token');
    expect(fill('CODE.EXAMPLE.TEST:443').stdout).toContain('password=code.person.token');
    expect(fill('other.example.test').stdout).toContain('password=machine-token');
    writeFileSync(globalConfig, '');
    writeFileSync(env.GIT_ASKPASS!, renderGitAskpassScript(wrappedCli), { mode: 0o700 });
    const unrelated = fill('other.example.test');
    expect(unrelated.status).not.toBe(0);
    expect(unrelated.stdout).not.toContain('code.person.token');

    // A delayed Git helper cannot use the next turn or fall back to askpass.
    writeFileSync(globalConfig, '[credential]\n'
      + '\thelper = "!f() { echo username=machine; echo password=machine-token; }; f"\n');
    writeFileSync(env.GIT_ASKPASS!, "#!/bin/sh\nprintf 'ambient-askpass\\n'\n", { mode: 0o700 });
    publishIdentity('trg_runas_webhook_b');
    const denied = fill();
    expect(denied.status).not.toBe(0);
    expect(denied.stderr).toContain('told us to quit');
    expect(denied.stdout).not.toMatch(/code.person.token|machine-token|ambient-askpass/);

    current('om_next');
    expect(fill().stdout).toContain('password=machine-token');

    const loginBin = join(dir, 'login-bin');
    mkdirSync(loginBin);
    writeFileSync(join(loginBin, 'git'), '#!/bin/sh\nprintf login-selected-git\n', { mode: 0o700 });
    const selected = spawnSync(wrapper, ['--version'], {
      cwd: dir, env: { ...env, PATH: `${dir}:${loginBin}:${env.PATH}` }, encoding: 'utf8',
    });
    expect(selected.stdout).toBe('login-selected-git');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytedcli wrapper handles a Webhook Git ticket without running native login', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const resolver = join(dir, 'resolver');
  const wrapper = join(dir, 'bytedcli');
  try {
    writeFileSync(resolver, '#!/bin/sh\n[ "$2" = --codebase-jwt ] || exit 77\nprintf \'%s\\n\' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_a BYTEDCLI_USER_CODE_JWT=code.person.token\n');
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', '/usr/bin/false', 'proven', ['/bin/sh', resolver]));
    const args = [wrapper, '-j', 'auth', 'get-codebase-jwt-token'];
    expect(spawnSync('/bin/sh', args, { encoding: 'utf8', env: { ...process.env, BOTMUX_MANAGED_CODEBASE_GIT_TURN: '' } }).status).toBe(77);
    const git = spawnSync('/bin/sh', args, { encoding: 'utf8', env: { ...process.env, BOTMUX_MANAGED_CODEBASE_GIT_TURN: 'trg_runas_webhook_a' } });
    expect(git.status).toBe(0);
    expect(JSON.parse(git.stdout)).toEqual({ status: 'success', data: { jwt: 'code.person.token' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytedcli wrapper emits a Webhook turn Cloud JWT directly even when near expiry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const resolver = join(dir, 'resolver');
  const real = join(dir, 'real');
  const marker = join(dir, 'real-invoked');
  const wrapper = join(dir, 'bytedcli');
  // Real bytedcli 0.218 rejects an env JWT with <=60s left and falls back to
  // SSO ("Not authenticated"), which cannot run in an unattended webhook turn.
  const exp = Math.floor(Date.now() / 1000) + 30;
  const payload = Buffer.from(JSON.stringify({ sub: 'caller', exp, region: 'cn' })).toString('base64url');
  const jwt = `header.${payload}.sig`;
  try {
    writeFileSync(resolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_a BOTMUX_IDENTITY_HOME=${dir}/home BYTEDCLI_USER_CLOUD_JWT=${jwt}\n`);
    // Stand-in for the native selector: recording invocation and failing the
    // way real bytedcli does for a near-expiry token. The fixed wrapper must
    // emit the resolved JWT itself and never reach this binary.
    writeFileSync(real, `#!/bin/sh\ntouch '${marker}'\necho 'native selector refused near-expiry token' >&2\nexit 1\n`, { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', ['/bin/sh', resolver]));

    const plain = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8' });
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout.trim()).toBe(jwt);
    expect(existsSync(marker)).toBe(false);

    for (const flag of ['--json', '-j']) {
      const json = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token', flag], { encoding: 'utf8' });
      expect(json.status, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout)).toEqual({ status: 'success', data: { jwt } });
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytedcli wrapper refuses a Webhook Cloud JWT export when no credential was resolved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const resolver = join(dir, 'resolver');
  const real = join(dir, 'real');
  const wrapper = join(dir, 'bytedcli');
  try {
    writeFileSync(resolver, '#!/bin/sh\nprintf \'%s\\n\' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_a\n');
    writeFileSync(real, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', ['/bin/sh', resolver]));
    const result = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8' });
    expect(result.status).toBe(77);
    expect(result.stdout).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
