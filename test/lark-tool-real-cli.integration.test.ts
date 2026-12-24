import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { resolveLarkTestCli } from './helpers/lark-test-cli.js';
import { larkToolBindingPath, larkToolChildEnv, prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { parseLarkToolInvocation, larkToolExecutionArgs } from '../src/core/lark-tool-command.js';
import { isReadOnlyOwnerReadRequest } from '../src/core/owner-read-delegation.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { machineLarkFixture } from './helpers/lark-machine-fixture.js';
import { resolveMachineLarkUserCredential } from '../src/services/lark-machine-user-credential.js';

const realCli = resolveLarkTestCli();
const cliDigest = realCli ? createHash('sha256').update(readFileSync(realCli)).digest('hex') : undefined;
const verifyCli = () => resolveLarkTestCli({ ...process.env, BOTMUX_TEST_LARK_CLI: realCli!, BOTMUX_TEST_LARK_CLI_SHA256: cliDigest });
const canIsolateNetwork = process.platform === 'linux' && spawnSync('bwrap', [
  '--unshare-net', '--ro-bind', '/', '/', '--', '/bin/true',
], { stdio: 'ignore', timeout: 5000 }).status === 0;
if (process.env.BOTMUX_TEST_REQUIRE_LARK_CLI === '1' && !canIsolateNetwork) {
  throw new Error('required lark-cli contract needs working bwrap network isolation');
}
describe.skipIf(!realCli)('installed lark-cli command contract (fake credentials)', () => {
  type IdentityRequest = { mode: string; policyOnly?: boolean; machineCredential?: boolean;
    ownerReadOnly?: boolean;
    ownerReadRequest?: { method: string; path: string; headers: Record<string, string>; body: string };
    ownerDocumentEditOnly?: boolean;
    ownerDocumentEditDocumentId?: string;
    ownerDocumentEditRequest?: { method: string; path: string; headers: Record<string, string>; body: string };
    botRequest?: { method: string; path: string; headers: Record<string, string>; body: string } };
  let root: string, binding: LarkToolBinding, server: ReturnType<typeof createServer>, port: number, requests: IdentityRequest[];
  let credentialTypeOverride: string | undefined;
  let machineMode: boolean;
  let hostedMode: boolean;
  let ownerReadMode: boolean;
  let ownerDocumentEditMode: boolean;
  beforeEach(async () => {
    verifyCli();
    // Canonicalize the temp root: a symlinked TMPDIR (e.g. the managed session
    // tmp dir) yields --tmpfs mount targets whose parents do not exist inside
    // the bwrap namespace, failing before the CLI even starts.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'real-lark-contract-'))); requests = [];
    credentialTypeOverride = undefined;
    machineMode = false;
    hostedMode = false;
    ownerReadMode = false;
    ownerDocumentEditMode = false;
    // Build the normal isolated binding without resolving the host's business wrapper.
    binding = prepareLarkToolEnv({ env: { PATH: process.env.PATH }, effectivePath: '', dataDir: root, sessionId: 'contract', appId: 'cli_contract' });
    binding.realBinary = realCli!;
    server = createServer(async (req, res) => {
      const parsed = await readRequestBodyJson<IdentityRequest>(req);
      if (!parsed) { res.writeHead(400).end(); return; }
      requests.push(parsed);
      res.setHeader('content-type', 'application/json');
      if (parsed.policyOnly === true) {
        res.end(JSON.stringify({ ok: true, policyOnly: true }));
        return;
      }
      const { mode } = parsed;
      if (ownerReadMode && mode === 'user' && parsed.ownerReadOnly === true) {
        res.end(JSON.stringify({ ok: true, mode, ownerReadDelegated: true, appId: 'cli_managed',
          brand: 'feishu', actingAs: 'owner' }));
        return;
      }
      if (ownerReadMode && mode === 'user' && parsed.ownerReadRequest) {
        const path = parsed.ownerReadRequest.path;
        const body = path.startsWith('/open-apis/im/v1/messages')
          ? { code: 0, data: { items: [{ message_id: 'om_owner_read' }] } }
          : { code: 0, data: {} };
        res.end(JSON.stringify({ ok: true, mode, ownerReadDelegated: true, ownerReadResponse: {
          status: 200, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(body)).toString('base64') } }));
        return;
      }
      if (ownerDocumentEditMode && mode === 'user' && parsed.ownerDocumentEditOnly === true) {
        if (parsed.ownerDocumentEditDocumentId !== 'doc_owner_edit_1') {
          res.end(JSON.stringify({ ok: false, error: 'owner_document_edit_document_mismatch' })); return;
        }
        res.end(JSON.stringify({ ok: true, mode, ownerDocumentEditDelegated: true,
          documentId: 'doc_owner_edit_1', operations: ['docs +update'], appId: 'cli_managed', brand: 'feishu' }));
        return;
      }
      if (ownerDocumentEditMode && mode === 'user' && parsed.ownerDocumentEditRequest) {
        const request = parsed.ownerDocumentEditRequest;
        const responseBody = request.path.includes('/open-apis/docx/v1/documents/doc_owner_edit_1/blocks')
          ? { code: 0, data: { document: { document_id: 'doc_owner_edit_1', revision_id: 2,
              new_blocks: [{ block_id: 'blk_new', block_type: 2 }] }, result: 'success', updated_blocks_count: 1, warnings: [], tips: '' } }
          : { code: 0, data: { document: { document_id: 'doc_owner_edit_1', revision_id: 1, title: 'doc' } } };
        res.end(JSON.stringify({ ok: true, mode, ownerDocumentEditDelegated: true, ownerDocumentEditResponse: {
          status: 200, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(responseBody)).toString('base64') } }));
        return;
      }
      if (hostedMode && mode === 'bot') {
        res.end(JSON.stringify({ ok: true, appId: binding.appId, mode, hosted: true,
          ...(parsed.botRequest ? { botResponse: { status: 200, headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ code: 0, data: { items: [{ message_id: 'om_hosted' }] } })).toString('base64') } } : {}) }));
        return;
      }
      if (machineMode && mode === 'user') {
        res.end(JSON.stringify(parsed.machineCredential
          ? { ok: true, mode, issuer: 'machine', credentialType: 'user_access_token', ...await resolveMachineLarkUserCredential() }
          : { ok: true, mode, native: true, appId: binding.appId }));
        return;
      }
      res.end(JSON.stringify({ ok: true, appId: binding.appId, mode,
        credentialType: credentialTypeOverride ?? (mode === 'bot' ? 'tenant_access_token' : 'user_access_token'),
        credential: 'fake-not-a-live-credential' }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    // Keep real CLI state under a disposable home as well as config/data dirs.
    mkdirSync(join(root, 'home')); binding.ipcPort = port;
    writeFileSync(larkToolBindingPath(root, 'contract'), JSON.stringify(binding), { mode: 0o600 });
  });
  afterEach(async () => {
    if (server?.listening) await new Promise<void>(r => server.close(() => r()));
    if (root) rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    verifyCli();
  });
  function run(args: string[], inheritedEnv: NodeJS.ProcessEnv = process.env, deniedPaths: string[] = []) {
    // Explicit profiles inherit the runner environment. Keep runtime/test
    // fences while isolating the native CLI's config, data and credentials.
    const env = { ...inheritedEnv };
    for (const key of Object.keys(env)) {
      if (/^(LARKSUITE_CLI_|LARK_CLI_|LARK_APP_|FEISHU_)/.test(key) || key === 'BOTMUX_AS') delete env[key];
    }
    return new Promise<{ code: number | null; out: string; err: string }>((resolveResult, reject) => {
      const script = resolve('src/lark-tool-runner.ts');
      const runnerArgs = ['--binding', larkToolBindingPath(root, 'contract'), '--', ...args];
      const options = {
        env: {
          ...env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
          LARKSUITE_CLI_CONFIG_DIR: deniedPaths[0] ?? join(root, 'native-config'), LARKSUITE_CLI_DATA_DIR: join(root, 'native-data'),
          BOTMUX_DAEMON_IPC_PORT: String(port),
        },
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
      };
      const runtime = tsRunnerPrefix();
      const child = deniedPaths.length
        ? spawn('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--dev', '/dev', ...deniedPaths.flatMap(path => ['--tmpfs', path]),
          '--ro-bind', binding.configDir, binding.configDir, '--', runtime.command, ...runtime.prefixArgs, script, ...runnerArgs], options)
        : spawnTsScript(script, runnerArgs, options);
      let out = '', err = ''; child.stdout!.on('data', b => out += b); child.stderr!.on('data', b => err += b);
      child.on('error', reject); child.on('close', code => resolveResult({ code, out, err }));
    });
  }
  it.each(['feishu', 'lark'] as const)('runs a real %s bot API read through hosted session transport without a native tenant token', async brand => {
    binding.brand = brand;
    writeFileSync(join(binding.configDir, 'config.json'), JSON.stringify({ apps: [{ appId: binding.appId, brand, users: [] }] }));
    writeFileSync(larkToolBindingPath(root, 'contract'), JSON.stringify(binding), { mode: 0o600 });
    hostedMode = true;
    const result = await run(['api', 'GET', '/open-apis/im/v1/messages', '--as', 'bot', '--params', '{"container_id":"oc_chat","container_id_type":"chat","page_size":2}']);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ data: { items: [{ message_id: 'om_hosted' }] } });
    expect(requests[0]).toEqual({ mode: 'bot' });
    expect(requests[1]?.botRequest?.method).toBe('GET');
    expect(requests[1]?.botRequest?.path).toContain('/open-apis/im/v1/messages?');
    expect(requests[1]?.botRequest?.path).toContain('container_id=oc_chat');
    expect(JSON.stringify(requests)).not.toMatch(/tenant_access_token|fake-not-a-live-credential/);
  });
  it('proxies a real read-only --as user CLI call through the Owner read delegation without a user token in the runner env', async () => {
    ownerReadMode = true;
    const result = await run(['im', '+chat-messages-list', '--chat-id', 'oc_fixture', '--as', 'user']);
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('om_owner_read');
    expect(result.err).toContain('Owner');
    const descriptors = requests.filter(r => r.mode === 'user' && r.ownerReadOnly === true);
    expect(descriptors).toHaveLength(1);
    const proxied = requests.filter(r => r.mode === 'user' && r.ownerReadRequest);
    expect(proxied.length).toBeGreaterThanOrEqual(2);
    expect(proxied.every(r => r.ownerReadRequest && isReadOnlyOwnerReadRequest(r.ownerReadRequest))).toBe(true);
    const messages = proxied.find(r => r.ownerReadRequest?.path.includes('/open-apis/im/v1/messages?') || r.ownerReadRequest?.path.endsWith('/open-apis/im/v1/messages'));
    expect(messages?.ownerReadRequest?.path).toContain('container_id=oc_fixture');
    expect(proxied.some(r => r.ownerReadRequest?.path.startsWith('/open-apis/authen/v1/user_info'))).toBe(true);
    expect(JSON.stringify(requests)).not.toContain('managed-owner-token');
  });
  it('proxies a real document edit --as user CLI call through Owner document edit delegation without a user token in the runner env', async () => {
    ownerDocumentEditMode = true;
    const result = await run(['docs', '+update', '--doc', 'doc_owner_edit_1', '--command', 'append', '--content', '<p>probe</p>', '--as', 'user']);
    const descriptor = requests.filter(r => r.mode === 'user' && r.ownerDocumentEditOnly === true);
    expect(descriptor).toEqual([{ mode: 'user', ownerDocumentEditOnly: true, ownerDocumentEditDocumentId: 'doc_owner_edit_1' }]);
    const proxied = requests.filter(r => r.mode === 'user' && r.ownerDocumentEditRequest);
    expect(proxied.length).toBeGreaterThanOrEqual(1);
    const documentRequests = proxied.filter(r => r.ownerDocumentEditRequest?.path.startsWith('/open-apis/docs_ai/v1/documents/doc_owner_edit_1')
      || r.ownerDocumentEditRequest?.path.startsWith('/open-apis/docx/v1/documents/doc_owner_edit_1'));
    expect(documentRequests.length).toBeGreaterThanOrEqual(1);
    expect(documentRequests.some(r => r.ownerDocumentEditRequest?.method === 'PUT')).toBe(true);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ ok: true, identity: 'user' });
    expect(JSON.stringify(requests)).not.toContain('managed-owner-token');
    expect(result.err).toContain('Owner');
  });
  it('refuses a real document edit targeting a different document than the delegated one', async () => {
    ownerDocumentEditMode = true;
    const result = await run(['docs', '+update', '--doc', 'doc_other', '--command', 'append', '--content', '<p>probe</p>', '--as', 'user']);
    expect(result.code).toBe(77);
    expect(result.err).toContain('owner_document_edit_document_mismatch');
    expect(requests.some(r => r.ownerDocumentEditRequest)).toBe(false);
  });
  it('uses the Owner proxy for raw api GET despite the real static Risk: write help', async () => {
    ownerReadMode = true;
    const result = await run(['api', 'GET', '/open-apis/im/v1/chats', '--as', 'user']);
    expect(result.code, result.out + result.err).toBe(0);
    expect(requests[0]).toEqual({ mode: 'user', ownerReadOnly: true });
    const proxied = requests.find(request => request.ownerReadRequest?.path.includes('/open-apis/im/v1/chats'));
    expect(proxied?.ownerReadRequest?.method).toBe('GET');
  });
  it.each([
    { name: 'message read status', args: ['im', '+messages-read-status', '--message-ids', 'om_fixture', '--as', 'user'],
      path: '/open-apis/im/v1/messages/read_status' },
    { name: 'chat search', args: ['im', '+chat-search', '--query', 'project', '--as', 'user'],
      path: '/open-apis/im/v2/chats/search' },
  ])('proxies the real read-only $name POST through Owner delegation', async ({ args, path }) => {
    ownerReadMode = true;
    const result = await run(args);
    expect(result.code, result.out + result.err).toBe(0);
    expect(requests[0]).toEqual({ mode: 'user', ownerReadOnly: true });
    const proxied = requests.find(request => request.ownerReadRequest?.path.includes(path));
    expect(proxied?.ownerReadRequest?.method).toBe('POST');
    expect(proxied?.ownerReadRequest && isReadOnlyOwnerReadRequest(proxied.ownerReadRequest)).toBe(true);
  });
  it('preserves a hosted bot write body and sends it once through the native CLI', async () => {
    hostedMode = true;
    const data = { receive_id: 'oc_chat', msg_type: 'text', content: JSON.stringify({ text: '原样保留 --as=user' }) };
    const result = await run(['api', 'POST', '/open-apis/im/v1/messages', '--as', 'bot',
      '--params', '{"receive_id_type":"chat_id"}', '--data', JSON.stringify(data)]);
    expect(result.code, result.err).toBe(0);
    const writes = requests.filter(r => r.botRequest);
    expect(writes).toHaveLength(1);
    expect(writes[0].botRequest?.method).toBe('POST');
    expect(JSON.parse(Buffer.from(writes[0].botRequest!.body, 'base64').toString())).toEqual(data);
  });
  it.skipIf(!canIsolateNetwork)('uses the host-selected user inside a sandbox that cannot read the native config or master key', async () => {
    const fixture = machineLarkFixture(root);
    vi.stubEnv('LARKSUITE_CLI_CONFIG_DIR', fixture.configDir); vi.stubEnv('LARKSUITE_CLI_DATA_DIR', fixture.dataDir);
    machineMode = true; binding.defaultAs = 'user';
    writeFileSync(larkToolBindingPath(root, 'contract'), JSON.stringify(binding), { mode: 0o600 });
    const result = await run(['contact', '+search-user', '--query', 'fixture', '--as', 'user', '--dry-run'],
      process.env, [fixture.configDir, fixture.store]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ identity: 'user', dry_run: true,
      data: { context: { app_id: 'cli_machine1234' } } });
    expect(result.err).not.toMatch(/permission denied|not configured/);
    expect(result.out + result.err).not.toMatch(/machine-access-fixture|machine-refresh-fixture|machine-app-secret-fixture/);
    expect(requests).toEqual([{ mode: 'user', ownerReadOnly: true }, { mode: 'user', machineCredential: true }]);
  });
  it.skipIf(!canIsolateNetwork)('resolves the injected bot token for a real API command before the isolated network rejects it', () => {
    const env = larkToolChildEnv({ ...process.env, HOME: join(root, 'home') }, binding,
      { mode: 'bot', credential: 'fake-not-a-live-token' });
    const result = spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/',
      // The verified headless sandbox exposes this isolated config read-only.
      // Injected bot credentials must work without writing a global keystore.
      '--ro-bind', binding.configDir, binding.configDir, '--',
      binding.realBinary, 'api', 'GET', '/open-apis/im/v1/messages/fake-message', '--as', 'bot'], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    // lark-cli 1.0.73 classifies an unreachable API caused by --unshare-net as
    // a network error and exits 4. Keep both assertions so a CLI upgrade that
    // changes this contract is diagnosed here instead of being mistaken for an
    // identity-binding regression.
    expect(result.status, result.stderr).toBe(4);
    expect(JSON.parse(result.stderr)).toMatchObject({ identity: 'bot', error: { type: 'network' } });
  });
  it.skipIf(!canIsolateNetwork)('preserves the existing immutable managed configuration boundary for persistent event daemons', () => {
    const configPath = join(binding.configDir, 'config.json');
    const before = readFileSync(configPath, 'utf8');
    const env = larkToolChildEnv({ ...process.env, HOME: join(root, 'home') }, binding,
      { mode: 'bot', credential: 'fake-not-a-live-token' });
    // Normal chat sessions already mount the whole identity subtree read-only.
    // Headless adds the same immutable tool/config boundary, not a daemon
    // lifecycle capability or writable credential/cache tree.
    const result = spawnSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/',
      '--ro-bind', binding.configDir, binding.configDir, '--',
      binding.realBinary, 'event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--timeout', '1s'], {
      env, encoding: 'utf8', timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(5);
    expect(result.stderr).toContain('read-only file system');
    expect(result.stderr).toContain('lark-config/events');
    expect(existsSync(join(binding.configDir, 'events'))).toBe(false);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });
  it('keeps keyword --as=user and dry-run intact through the real binary', async () => {
    const result = await run(['docs', '+fetch', '--doc', 'doc-fixture', '--scope', 'keyword', '--keyword', '--as=user', '--dry-run']);
    expect(result.code, result.err).toBe(0);
    const body = JSON.parse(result.out);
    expect(body.dry_run).toBe(true);
    expect(JSON.stringify(body)).toContain('--as=user');
    expect(requests).toEqual([{ mode: 'bot' }]);
  });
  it('preserves replacement text without switching to user', async () => {
    const result = await run(['sheets', '+cells-replace', '--spreadsheet-token', 'sheet-fixture', '--sheet-id', 'tab', '--range', 'tab!A1', '--find', 'old', '--replacement', '--as=user', '--dry-run']);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out).dry_run).toBe(true);
    expect(result.out).toContain('--as=user');
    expect(requests).toEqual([{ mode: 'bot' }]);
  });
  it('strips a trailing bound-app --profile and still uses the managed bot identity', async () => {
    const result = await run(['docs', '+fetch', '--doc', 'doc-fixture', '--dry-run', '--profile', binding.appId]);
    expect(result.code, result.err).toBe(0);
    const body = JSON.parse(result.out);
    expect(body.dry_run).toBe(true);
    expect(requests).toEqual([{ mode: 'bot' }]);
  });
  it('checks policy once before passing a trailing foreign --profile to the binary without a managed credential', async () => {
    // lark-cli 1.0.80 answers an unknown profile with exit 3 / not_configured.
    // A CLI upgrade that changes this contract is diagnosed here on purpose.
    // A developer's external CLI config may actually contain this profile.
    // The real binary must only see the fixture's disposable config.
    const externalConfig = join(root, 'external-config');
    mkdirSync(externalConfig);
    writeFileSync(join(externalConfig, 'config.json'), JSON.stringify({
      apps: [{ appId: 'cli_other1234', brand: 'feishu', users: [] }],
    }));
    const result = await run(
      ['docs', '+fetch', '--doc', 'doc-fixture', '--dry-run', '--profile', 'cli_other1234'],
      { ...process.env, LARKSUITE_CLI_CONFIG_DIR: externalConfig },
    );
    expect(result.code, result.out + result.err).toBe(3);
    expect(JSON.parse(result.err || result.out).error?.subtype).toBe('not_configured');
    expect(requests).toEqual([{ mode: 'bot', policyOnly: true }]);
  });
  it('rejects a daemon response whose credential type does not match the invocation', async () => {
    credentialTypeOverride = 'user_access_token';
    const result = await run(['docs', '+fetch', '--doc', 'doc-fixture', '--dry-run']);
    expect(result.code).toBe(77);
    expect(result.err).toContain('identity does not match');
    expect(result.out).toBe('');
    expect(requests).toEqual([{ mode: 'bot' }]);
  });
  it.each([['event', 'list', '--json'], ['event', 'schema', 'im.message.receive_v1', '--json'], ['doctor', '--offline']])(
    'passes local command without identity or unsupported flags: %s %s', async (...args) => {
      const direct = (() => {
        try { return { code: 0, out: execFileSync(realCli!, args, { env: larkToolChildEnv({ ...process.env, HOME: join(root, 'home') }, binding), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }), err: '' }; }
        catch (error: any) { return { code: error.status, out: String(error.stdout ?? ''), err: String(error.stderr ?? '') }; }
      })();
      const result = await run(args);
      expect(result.out + result.err).not.toContain('unknown flag');
      expect(result.out + result.err).not.toContain('Unknown lark-cli');
      expect(requests).toEqual([]);
      // doctor can report deliberately unconfigured fake credentials; preserve
      // the CLI's result instead of claiming the fake account is healthy.
      expect(result.code, result.err).toBe(direct.code);
      expect(result.out).toBe(direct.out);
      expect(result.err).toBe(direct.err);
    },
  );
  it('parses the real typed API flag grouping before business execution', () => {
    const input = ['im', 'pins', 'list', '--chat-id', '--as=user', '--dry-run'];
    const parsed = parseLarkToolInvocation(input, binding, command => execFileSync(realCli!, [...command, '--help'], {
      env: larkToolChildEnv(process.env, binding), encoding: 'utf8', timeout: 5000,
    }));
    expect(larkToolExecutionArgs(parsed)).toEqual([...input, '--as', 'bot']);
  });
});
