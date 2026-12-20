import { expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { applyTurnGitConfigEnv, gitIdentityConfigPairs, renderGitAskpassScript, renderGitCommitWrapper, renderIdentityWrapper, renderWebhookGitCredentialHelper } from '../src/core/cli-identity.js';
import { bindWebhookToolCredential, clearWebhookToolCredential, effectiveWebhookCredentialExpiryMs, renderWebhookToolCredential } from '../src/core/webhook-tool-credential.js';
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

test('bytedcli wrapper lets the native CLI export a near-expiry Webhook JWT via the exp-check knob', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const resolver = join(dir, 'resolver');
  const real = join(dir, 'real');
  const marker = join(dir, 'real-record');
  const wrapper = join(dir, 'bytedcli');
  // Real bytedcli 0.218 rejects an env JWT with <=60s left unless
  // BYTEDCLI_ENV_JWT_EXP_CHECK=off. Model that gate in the stand-in so the
  // test pins the wrapper's knob injection through the production clean-env
  // (per-turn HOME) branch.
  const exp = Math.floor(Date.now() / 1000) + 30;
  const payload = Buffer.from(JSON.stringify({ sub: 'caller', exp, region: 'cn' })).toString('base64url');
  const jwt = `header.${payload}.sig`;
  try {
    writeFileSync(resolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_a BOTMUX_IDENTITY_HOME=${dir}/home BYTEDCLI_USER_CLOUD_JWT=${jwt}\n`);
    writeFileSync(real, `#!/bin/sh\nprintf 'args=%s knob=%s\\n' "$*" "\${BYTEDCLI_ENV_JWT_EXP_CHECK:-unset}" >> '${marker}'\nhelp=0; invalid=0; refresh=0; json=0\nfor a in "$@"; do\n  case "$a" in\n    -h|--help) help=1 ;;\n    --definitely-invalid) invalid=1 ;;\n    --force-refresh) refresh=1 ;;\n    -j|--json) json=1 ;;\n  esac\ndone\nif [ "$help" = 1 ]; then printf 'USAGE_FOR_HELP\\n'; exit 0; fi\nif [ "$invalid" = 1 ]; then echo "error: unknown option" >&2; exit 1; fi\nif [ "$refresh" = 1 ]; then echo "Not authenticated (refresh)" >&2; exit 1; fi\nif [ "\${BYTEDCLI_ENV_JWT_EXP_CHECK:-}" != off ]; then echo 'Not authenticated' >&2; exit 1; fi\nif [ "$json" = 1 ]; then printf '{"status":"success","data":{"jwt":"%s"}}\\n' "$BYTEDCLI_USER_CLOUD_JWT"; else printf '%s\\n' "$BYTEDCLI_USER_CLOUD_JWT"; fi\n`, { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', ['/bin/sh', resolver]));

    const plain = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8' });
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout.trim()).toBe(jwt);

    const json = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token', '--json'], { encoding: 'utf8' });
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ status: 'success', data: { jwt } });

    expect(existsSync(marker)).toBe(true);
    const record = readFileSync(marker, 'utf8');
    expect(record).toContain('knob=off');

    // The wrapper must not reimplement the argv contract: help is native usage
    // with no JWT leaked, unknown options and force-refresh keep native failure.
    const helpPost = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token', '--help'], { encoding: 'utf8' });
    expect(helpPost.status).toBe(0);
    expect(helpPost.stdout).toContain('USAGE_FOR_HELP');
    expect(helpPost.stdout).not.toContain(jwt);
    const helpGlobal = spawnSync('/bin/sh', [wrapper, '-h', 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8' });
    expect(helpGlobal.stdout).toContain('USAGE_FOR_HELP');
    expect(helpGlobal.stdout).not.toContain(jwt);

    const invalid = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token', '--definitely-invalid'], { encoding: 'utf8' });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('unknown option');
    expect(invalid.stdout).not.toContain(jwt);

    const refresh = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token', '--force-refresh'], { encoding: 'utf8' });
    expect(refresh.status).toBe(1);
    expect(refresh.stdout).not.toContain(jwt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytedcli wrapper scopes the exp-check knob to the Webhook JWT export', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const wrapper = join(dir, 'bytedcli');
  const real = join(dir, 'real');
  const marker = join(dir, 'real-record');
  try {
    writeFileSync(real, `#!/bin/sh\nprintf '%s|%s\\n' "$*" "\${BYTEDCLI_ENV_JWT_EXP_CHECK:-unset}" >> '${marker}'\nexit 0\n`, { mode: 0o700 });
    const run = (turn: string, args: string[]) => {
      const resolver = join(dir, `resolver-${turn.replace(/[^a-z0-9]/gi, '')}`);
      writeFileSync(resolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=${turn} BOTMUX_IDENTITY_HOME=${dir}/home BYTEDCLI_USER_CLOUD_JWT=cloud.person.token\n`);
      writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', ['/bin/sh', resolver]));
      return spawnSync('/bin/sh', [wrapper, ...args], { encoding: 'utf8' });
    };
    expect(run('trg_runas_webhook_scope', ['auth', 'get-bytecloud-jwt-token']).status).toBe(0);
    expect(run('trg_runas_webhook_scope', ['some-service', 'list']).status).toBe(0);
    expect(run('om_current_turn', ['auth', 'get-bytecloud-jwt-token']).status).toBe(0);
    const records = readFileSync(marker, 'utf8').trim().split('\n');
    expect(records[0]).toContain('auth get-bytecloud-jwt-token|off');
    expect(records[1]).toContain('some-service list|unset');
    expect(records[2]).toContain('auth get-bytecloud-jwt-token|unset');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytedcli wrapper refuses a Webhook Cloud JWT export when no credential was resolved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-cli-test-'));
  const resolver = join(dir, 'resolver');
  const real = join(dir, 'real');
  const marker = join(dir, 'real-invoked');
  const wrapper = join(dir, 'bytedcli');
  try {
    writeFileSync(resolver, '#!/bin/sh\nprintf \'%s\\n\' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_a\n');
    writeFileSync(real, `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'proven', ['/bin/sh', resolver]));
    const result = spawnSync('/bin/sh', [wrapper, 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8' });
    expect(result.status).toBe(77);
    expect(result.stdout).toBe('');
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ambient __botmux_expcheck_keep cannot extend the Codebase or bytedcli clean-env allowlist', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-webhook-poison-'));
  const poisonName = 'PR5418_POISON_VAR';
  const poisonValue = 'ambient-secret-marker';
  const poisonedEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    [poisonName]: poisonValue,
    // An attacker-controlled exported internal variable tries to add the poison
    // name to the clean-run allowlist.
    __botmux_expcheck_keep: ` ${poisonName}`,
  };
  try {
    // Codebase companion: the shared run_clean line must not read the internal
    // variable at all, so the ambient secret is scrubbed.
    const cbResolver = join(dir, 'cb-resolver');
    const cbReal = join(dir, 'cb-real');
    const cbWrapper = join(dir, 'codebase');
    writeFileSync(cbResolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_poison BOTMUX_IDENTITY_HOME=${dir}/cb-home CODEBASE_CLI_USER_JWT=code.caller.token\n`);
    writeFileSync(cbReal, `#!/bin/sh\necho "poison=\${${poisonName}:-unset} code=\${CODEBASE_CLI_USER_JWT:-unset}"\n`, { mode: 0o700 });
    writeFileSync(cbWrapper, renderIdentityWrapper('codebase', cbReal, 'proven', ['/bin/sh', cbResolver]), { mode: 0o755 });
    const cb = spawnSync('/bin/sh', [cbWrapper, 'something'], { encoding: 'utf8', env: poisonedEnv });
    expect(cb.status, cb.stderr).toBe(0);
    expect(cb.stdout).toContain('code=code.caller.token');
    expect(cb.stdout).toContain('poison=unset');
    expect(cb.stdout).not.toContain(poisonValue);

    // bytedcli: the block resets the internal variable before use, so the same
    // ambient injection cannot widen the allowlist; the legitimate knob still
    // reaches the real binary.
    const bcResolver = join(dir, 'bc-resolver');
    const bcReal = join(dir, 'bc-real');
    const bcWrapper = join(dir, 'bytedcli');
    writeFileSync(bcResolver, `#!/bin/sh\nprintf '%s\\n' BOTMUX_IDENTITY_MODE=user BOTMUX_IDENTITY_TURN=trg_runas_webhook_poison BOTMUX_IDENTITY_HOME=${dir}/bc-home BYTEDCLI_USER_CLOUD_JWT=cloud.caller.token\n`);
    writeFileSync(bcReal, `#!/bin/sh\necho "poison=\${${poisonName}:-unset} knob=\${BYTEDCLI_ENV_JWT_EXP_CHECK:-unset} jwt=\${BYTEDCLI_USER_CLOUD_JWT:-unset}"\n`, { mode: 0o700 });
    writeFileSync(bcWrapper, renderIdentityWrapper('bytedcli', bcReal, 'proven', ['/bin/sh', bcResolver]), { mode: 0o755 });
    const bc = spawnSync('/bin/sh', [bcWrapper, 'auth', 'get-bytecloud-jwt-token'], { encoding: 'utf8', env: poisonedEnv });
    expect(bc.status, bc.stderr).toBe(0);
    expect(bc.stdout).toContain('jwt=cloud.caller.token');
    expect(bc.stdout).toContain('knob=off');
    expect(bc.stdout).toContain('poison=unset');
    expect(bc.stdout).not.toContain(poisonValue);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function signedLikeJwt(expSecondsFromNow: number): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + expSecondsFromNow;
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'caller', exp, region: 'cn' })}.sig`;
}

function jwtWithExpSeconds(exp: number): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'caller', exp, region: 'cn' })}.sig`;
}

test('effective lease clamps platform expiresAt to the JWT exp', () => {
  const now = Date.now();
  const platformFar = now + 10 * 60_000;
  expect(effectiveWebhookCredentialExpiryMs(platformFar, signedLikeJwt(30))).toBeLessThanOrEqual(now + 31_000);
  expect(effectiveWebhookCredentialExpiryMs(platformFar, signedLikeJwt(30))).toBeGreaterThan(now + 29_000);
  // A JWT without an exp claim keeps the platform lease.
  expect(effectiveWebhookCredentialExpiryMs(platformFar, 'test.noexp.token')).toBe(platformFar);
  // A JWT whose exp is sooner than the platform lease wins.
  expect(effectiveWebhookCredentialExpiryMs(platformFar, signedLikeJwt(60))).toBeLessThan(platformFar);
  // Non-positive but finite exp is a hard-expired claim, not a missing claim.
  expect(effectiveWebhookCredentialExpiryMs(platformFar, jwtWithExpSeconds(0))).toBe(0);
  expect(effectiveWebhookCredentialExpiryMs(platformFar, jwtWithExpSeconds(-1))).toBe(-1000);
});

test.each([0, -1])('bind rejects a non-positive JWT exp (%s) even with a future platform lease', async (exp) => {
  const turnId = webhookCredentialTurnId(`non-positive-exp-${exp}`);
  const badJwt = jwtWithExpSeconds(exp);
  const post: typeof import('../src/platform/platform-http.js').postJson = async () => ({
    status: 200,
    json: { jwt: badJwt, username: 'person', expiresAt: Date.now() + 10 * 60_000 },
  });
  try {
    expect(await bindWebhookToolCredential('proof', 'bot', 'ou_a', 'union_a', turnId, post, binding)).toBe(false);
  } finally {
    clearWebhookToolCredential(turnId);
  }
});

test('bind rejects an already-expired JWT even when the platform lease is future', async () => {
  const turnId = webhookCredentialTurnId('expired-jwt');
  const expiredJwt = signedLikeJwt(-3600);
  const dataDir = mkdtempSync(join(tmpdir(), 'lease-expired-'));
  const post: typeof import('../src/platform/platform-http.js').postJson = async () => ({
    status: 200,
    json: { jwt: expiredJwt, username: 'person', expiresAt: Date.now() + 10 * 60_000 },
  });
  try {
    expect(await bindWebhookToolCredential('proof', 'bot', 'ou_a', 'union_a', turnId, post, binding)).toBe(false);
    const rendered = await renderWebhookToolCredential({
      tool: 'bytedcli', turnId, sessionId: 's', dataDir,
      appId: 'bot', openId: 'ou_a', executionStillCurrent: () => true,
    });
    expect(rendered).toContain("BOTMUX_IDENTITY_MODE='denied'");
    expect(rendered).not.toContain(expiredJwt);
  } finally {
    clearWebhookToolCredential(turnId);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('bind accepts a near-expiry but still-valid JWT and publishes it', async () => {
  const turnId = webhookCredentialTurnId('near-expiry-jwt');
  const nearJwt = signedLikeJwt(30);
  const dataDir = mkdtempSync(join(tmpdir(), 'lease-near-'));
  const post: typeof import('../src/platform/platform-http.js').postJson = async () => ({
    status: 200,
    json: { jwt: nearJwt, username: 'person', expiresAt: Date.now() + 10 * 60_000 },
  });
  try {
    expect(await bindWebhookToolCredential('proof', 'bot', 'ou_a', 'union_a', turnId, post, binding)).toBe(true);
    const rendered = await renderWebhookToolCredential({
      tool: 'bytedcli', turnId, sessionId: 's', dataDir, appId: 'bot', openId: 'ou_a',
      executionStillCurrent: () => true,
    });
    expect(rendered).toContain(`BYTEDCLI_USER_CLOUD_JWT='${nearJwt}'`);
  } finally {
    clearWebhookToolCredential(turnId);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
