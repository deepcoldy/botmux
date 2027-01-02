import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { prepareLarkToolEnv, larkToolBindingPath, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { isValidLarkToolIdentityRequestBody } from '../src/core/lark-tool-identity-request.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { LARK_TOOL_HELP } from './helpers/lark-tool-help.js';
let dir: string, server: Server, binding: LarkToolBinding, bodies: any[], enabled: boolean, status: string, requiredUnverified: boolean;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'document-runner-')); bodies = []; enabled = true; status = 'verified'; requiredUnverified = false;
  const cli = join(dir, 'lark-cli');
  const metadata = { ...LARK_TOOL_HELP,
    'docs +fetch': `${LARK_TOOL_HELP['docs +fetch']}\nRisk: read\n`,
    'auth check': `${LARK_TOOL_HELP['auth check']}\nRisk: read\n`,
    docs: LARK_TOOL_HELP.docs.replace('+fetch      command', '+fetch      command\n  +create      command\n  +update      command'),
    'docs +create': 'Risk: write\nUsage:\n  lark-cli docs +create [flags]\nFlags:\n      --as string   identity\n      --content string   content\n      --title string   title\n      --doc-format string   format\n      --dry-run   preview\n  -h, --help   help\n',
    'docs create': 'Usage:\n  lark-cli docs +create [flags]\nFlags:\n      --as string   identity\n      --title string   title\n  -h, --help   help\n',
    'docs +update': 'Usage:\n  lark-cli docs +update [flags]\nFlags:\n      --as string   identity\n      --doc string   document\n      --command string   edit\n      --content string   content\n  -h, --help   help\n' };
  writeFileSync(cli, `#!${process.execPath}\nconst help=${JSON.stringify(metadata)}; if(process.argv.includes('--help')){process.stdout.write(help[process.argv.slice(2).filter(a=>a!=='--help').join(' ')]||help['']);process.exit(0)} process.stdout.write(JSON.stringify({native:true,args:process.argv.slice(2)}));`); chmodSync(cli, 0o700);
  server = createServer((req, res) => {
    // This dev host probes every freshly bound loopback port with GET /; only
    // the managed runner's POST identity requests belong to this scenario.
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body: any;
      try { body = JSON.parse(raw.toString() || '{}'); }
      catch { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'invalid_json' })); return; }
      // Enforce the daemon route's exact envelope rules so a runner payload the
      // real IPC server would 400 fails this fixture too.
      if (!isValidLarkToolIdentityRequestBody(body, raw)) {
        res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'invalid_lark_tool_request' })); return;
      }
      bodies.push(body); res.setHeader('content-type', 'application/json');
      const deliveryActive = requiredUnverified ? false : enabled;
      const result = body.policyOnly ? { ok: true, policyOnly: true, documentDelivery: deliveryActive, documentDeliveryTurn: 'om_turn', ...(body.documentId ? { documentIdentity: requiredUnverified ? 'user' : body.documentId === 'doc_tracked' ? 'bot' : 'user' } : {}) }
        : body.documentRequest ? { ok: true, result: { ok: true, identity: 'bot', data: { document: { document_id: 'doc_tracked' } }, document_delivery: { status, document_id: 'doc_tracked' } } }
        : { ok: true, appId: binding.appId, mode: body.mode, credentialType: body.mode === 'bot' ? 'tenant_access_token' : 'user_access_token', credential: 'test-token', documentDelivery: deliveryActive, ...(requiredUnverified ? { documentDeliveryRequired: true } : {}) };
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  binding = prepareLarkToolEnv({ env: { PATH: `${dir}:/usr/bin:/bin` }, dataDir: dir, sessionId: 'doc-runner', appId: 'cli_bound', ipcPort: (server.address() as any).port });
});
afterEach(async () => { await new Promise<void>(r => server.close(() => r())); rmSync(dir, { recursive: true, force: true }); });
async function run(args: string[], stdin = '', env: NodeJS.ProcessEnv = {}) {
  const child = spawnTsScript(resolve('src/lark-tool-runner.ts'), ['--binding', larkToolBindingPath(dir, 'doc-runner'), '--', ...args], { cwd: resolve('.'), env: { ...process.env, ...env, BOTMUX_DAEMON_IPC_PORT: String((server.address() as any).port) }, stdio: ['pipe', 'pipe', 'pipe'] });
  // The public path helper keeps this fixture aligned with identity layout.
  let stdout = '', stderr = ''; child.stdout!.on('data', c => stdout += c); child.stderr!.on('data', c => stderr += c); child.stdin!.end(stdin);
  const code = await new Promise<number | null>(r => child.on('close', r)); return { code, stdout, stderr };
}
describe('managed document runner routing', () => {
  const unverified = 'The current requesting user could not be verified';
  const read = ['docs', '+fetch', '--doc', 'doc_fixture', '--as', 'user'];
  it.each([
    { name: 'initial user read', hint: true },
    { name: 'user write', args: ['docs', '+create', '--as', 'user'] },
    { name: 'unclassified risk', args: ['im', '+send', '--as', 'user'] },
    { name: 'bot read', args: ['docs', '+fetch', '--doc', 'doc_fixture', '--as', 'bot'] },
    { name: 'foreign profile', args: [...read, '--profile', 'other'] },
    { name: 'user-only auth check', args: ['auth', 'check', '--scope', 'fixture:read'] },
    { name: 'explicit actor', actor: 'ou_fixture' },
    { name: 'different status', httpStatus: 401 },
    { name: 'security refusal', error: 'Request Blocked by Security Policy' },
    { name: 'known reason', reason: 'as_not_speaker' },
    { name: 'unknown reason', reason: 'future_reason' },
    { name: 'subsequent document policy check', policy: true },
  ])('scopes the read-only identity hint: $name', async ({ args = read, actor, httpStatus = 403, error = unverified, reason, policy, hint }) => {
    let requests = 0;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      req.resume();
      // This dev host probes every freshly bound loopback port with GET /; only
      // the managed runner's POST identity requests belong to this scenario.
      if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
      if (++requests === 1 && policy) return res.end(JSON.stringify({ ok: true, documentDelivery: true }));
      res.writeHead(httpStatus); res.end(JSON.stringify({ ok: false, error, reason }));
    });
    const result = await run(args, '', { BOTMUX_AS: actor });
    expect(result.code).toBe(77);
    expect(result.stdout).toBe(''); // The native fixture would have printed JSON.
    expect(requests).toBe(policy ? 2 : 1);
    expect(result.stderr).toContain(error);
    if (hint) {
      expect(result.stderr).toContain('--as bot');
    } else if (reason === 'as_not_speaker') {
      expect(result.stderr).toContain('[reason=as_not_speaker]');
      expect(result.stderr).not.toContain('--as bot');
    } else {
      expect(result.stderr.trimEnd()).toBe(`botmux: ${error}`);
    }
  });
  it('sends an explicit BOTMUX_AS read through the ordinary user-credential envelope', async () => {
    const result = await run(read, '', { BOTMUX_AS: 'ou_fixture_actor' });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ native: true });
    expect(bodies[0]).toEqual({ mode: 'user', as: 'ou_fixture_actor' });
    expect(bodies.some(b => b.ownerReadOnly === true)).toBe(false);
  });
  it('keeps the Owner read-only marker on the default requester path', async () => {
    const result = await run(read);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ native: true });
    expect(bodies[0]).toEqual({ mode: 'user', ownerReadOnly: true });
    expect(bodies.some(b => b.as !== undefined)).toBe(false);
  });
  it('normalizes stdin and delegates create to host without running a local native write', async () => {
    const result = await run(['docs', '+create', '--content', '-', '--doc-format', 'markdown', '--as', 'user'], '# Content');
    expect(result.code, result.stderr).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ data: { document: { document_id: 'doc_tracked' } } });
    expect(bodies.find(b => b.documentRequest)?.documentRequest).toMatchObject({ command: 'docs +create', options: { content: '# Content', 'doc-format': 'markdown' } });
    expect(bodies.some(b => b.machineCredential)).toBe(false);
  });
  it('keeps a partial transfer document id visible and exits nonzero', async () => {
    status = 'transfer_pending'; const result = await run(['docs', '+create', '--title', 'Report']);
    expect(result.code, result.stderr).toBe(77); expect(JSON.parse(result.stdout)).toMatchObject({ document_delivery: { status: 'transfer_pending', document_id: 'doc_tracked' } });
  });
  it('leaves create behavior unchanged when effective policy is disabled', async () => {
    enabled = false; const result = await run(['docs', '+create', '--title', 'Report']);
    expect(result.code, result.stderr).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ native: true }); expect(bodies.some(b => b.documentRequest)).toBe(false);
  });
  it('uses host Bot update only for tracked documents and leaves untracked calls native', async () => {
    const tracked = await run(['docs', '+update', '--doc', 'doc_tracked', '--command', 'append', '--content', '<p>More</p>', '--as', 'user']);
    expect(tracked.code, tracked.stderr).toBe(0); expect(bodies.some(b => b.documentRequest?.command === 'docs +update')).toBe(true);
    bodies = []; const ordinary = await run(['docs', '+update', '--doc', 'doc_other', '--command', 'append', '--content', '<p>More</p>', '--as', 'user']);
    expect(ordinary.code, ordinary.stderr).toBe(0); expect(JSON.parse(ordinary.stdout)).toMatchObject({ native: true }); expect(bodies.some(b => b.documentRequest)).toBe(false);
  });  it('refuses foreign profiles and unclassified create aliases only while delivery is active', async () => {
    const foreign = await run(['docs', '+create', '--title', 'R', '--profile', 'other']);
    expect(foreign.code, foreign.stderr).toBe(77); expect(foreign.stderr).toContain('foreign_profile');
    const alias = await run(['docs', 'create', '--title', 'R']);
    expect(alias.code, alias.stderr).toBe(77); expect(alias.stderr).toContain('unsupported');
    enabled = false; const old = await run(['docs', '+create', '--title', 'R', '--profile', 'other']);
    expect(old.code, old.stderr).toBe(0); expect(JSON.parse(old.stdout)).toMatchObject({ native: true });
  });
  it('keeps unregistered documents on the ordinary path when delivery is required but the execution is unverified', async () => {
    // Policy is eligible (documentDeliveryRequired) but this host/execution
    // cannot attest the turn (e.g. macOS): an unregistered read must not 77.
    requiredUnverified = true;
    const result = await run(['docs', '+fetch', '--doc', 'doc_other']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ native: true });
    expect(bodies.some(b => b.documentRequest)).toBe(false);
    expect(bodies.some(b => b.policyOnly && b.documentId === 'doc_other')).toBe(true);
  });
  it('does not let BOTMUX_AS block an unregistered read before classification', async () => {
    requiredUnverified = true;
    process.env.BOTMUX_AS = 'ou_override';
    try {
      const result = await run(['docs', '+fetch', '--doc', 'doc_other']);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ native: true });
      expect(bodies.some(b => b.documentRequest)).toBe(false);
    } finally { delete process.env.BOTMUX_AS; }
  });
  it('falls back to native create when delivery cannot attest this execution', async () => {
    requiredUnverified = true;
    const result = await run(['docs', '+create', '--title', 'Report']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ native: true });
    expect(bodies.some(b => b.documentRequest)).toBe(false);
  });
  it('still takes the managed path for a tracked document when attestation is valid', async () => {
    const tracked = await run(['docs', '+fetch', '--doc', 'doc_tracked']);
    expect(tracked.code, tracked.stderr).toBe(0);
    expect(bodies.some(b => b.documentRequest?.command === 'docs +fetch')).toBe(true);
  });

});
