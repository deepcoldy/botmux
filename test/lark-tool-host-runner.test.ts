import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { larkToolBindingPath, prepareLarkToolEnv } from '../src/core/lark-tool-binding.js';
import { fakeLarkHelpScript } from './helpers/lark-tool-help.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { nodeTsRunnerPrefix, spawnTsScript } from './helpers/ts-runner.js';

let root: string;
let server: Server;
let bindingPath: string;
let env: NodeJS.ProcessEnv;
let requests: Array<{ path: string; key: string | string[] | undefined; body: unknown }>;
let identityError: string | undefined;
let execution: { ok: boolean; stdout: unknown; stderr: unknown; exitCode: unknown };

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'lark-host-runner-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  symlinkSync(nodeTsRunnerPrefix().command, join(bin, 'node'));
  const binary = join(bin, 'lark-cli');
  writeFileSync(binary, '#!/usr/bin/env node\n' + fakeLarkHelpScript()
    + 'process.stdout.write(JSON.stringify({ordinary:true, token:process.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN}));\n');
  chmodSync(binary, 0o755);
  env = { PATH: bin, HOME: root };
  const binding = prepareLarkToolEnv({ env, dataDir: root, sessionId: 'session-a', appId: 'cli_current' });
  requests = [];
  identityError = 'protected_result_credential_export_denied';
  execution = { ok: true, stdout: 'safe ordinary read\n', stderr: '', exitCode: 0 };
  server = createServer(async (req, res) => {
    const body = await readRequestBodyJson(req);
    if (!body) { res.writeHead(404); res.end(); return; }
    requests.push({ path: req.url!, key: req.headers['x-botmux-lark-session'], body });
    if (req.url?.endsWith('/lark-tool-identity')) {
      res.writeHead(identityError ? 403 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(identityError ? { ok: false, error: identityError }
        : { ok: true, appId: binding.appId, mode: 'bot', credentialType: 'tenant_access_token', credential: 'ordinary-token' }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(execution));
    }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  binding.ipcPort = (server.address() as { port: number }).port;
  bindingPath = larkToolBindingPath(root, 'session-a');
  writeFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function run(argv: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawnTsScript(join(process.cwd(), 'src/lark-tool-runner.ts'), ['--binding', bindingPath, '--', ...argv],
      { env, cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.on('data', data => { stdout += data; });
    child.stderr!.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

describe('protected host proxy runner transition', () => {
  it('sends only original structured argv and the bound session header after the exact refusal', async () => {
    const argv = ['docs', '+fetch', '--doc', 'doc-token', '--as=user'];
    expect(await run(argv)).toEqual({ code: 0, stdout: 'safe ordinary read\n', stderr: '' });
    expect(requests).toEqual([
      { path: '/api/sessions/session-a/lark-tool-identity', key: expect.stringMatching(/^[a-f0-9]{64}$/), body: { mode: 'user' } },
      { path: '/api/sessions/session-a/lark-tool-execute', key: requests[0].key, body: { argv } },
    ]);
  });

  it('preserves a fixed unsupported exit instead of retrying locally', async () => {
    execution = { ok: true, stdout: '', stderr: 'protected_lark_tool_unsupported\n', exitCode: 77 };
    expect(await run(['docs', '+fetch', '--doc', 'doc-token', '--profile', 'foreign']))
      .toEqual({ code: 77, stdout: '', stderr: 'protected_lark_tool_unsupported\n' });
    expect(requests).toHaveLength(2);
    expect(requests[0].body).toEqual({ mode: 'bot', policyOnly: true });
  });

  it.each(['lark_tool_identity_unavailable', 'protected_result_credential_export_denied_extra', 'botmux_protected_loopback_forbidden'])(
    'does not broaden the fallback to other identity errors: %s', async error => {
      identityError = error;
      const result = await run(['docs', '+fetch', '--doc', 'doc-token']);
      expect(result.code).toBe(77);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(error);
      expect(requests).toHaveLength(1);
    },
  );

  it('keeps non-protected execution on the original native child path', async () => {
    identityError = undefined;
    const result = await run(['docs', '+fetch', '--doc', 'doc-token']);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ordinary: true, token: 'ordinary-token' });
    expect(requests).toHaveLength(1);
  });

  it('keeps offline help offline without the protected proxy', async () => {
    const result = await run(['docs', '+fetch', '--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Usage:');
    expect(requests).toHaveLength(0);
  });

  it('does not surface a malformed host response or its provider error text', async () => {
    execution = { ok: false, stdout: 'provider token leak', stderr: 'DB password', exitCode: 'bad' };
    expect(await run(['docs', '+fetch', '--doc', 'doc-token']))
      .toEqual({ code: 77, stdout: '', stderr: 'botmux: protected_lark_tool_failed\n' });
    expect(requests).toHaveLength(2);
  });
});
