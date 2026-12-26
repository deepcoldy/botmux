/**
 * Behavioral regression for PR #6091 runner probe handling.
 *
 * The `docs +update` path probes the daemon for an Owner document-edit grant
 * before spawning lark-cli. A generic `owner_document_edit_unavailable` refusal
 * (feature off / no grant) lets the runner reuse the ordinary identity path.
 * By contrast, `owner_document_edit_native_unsupported` is an explicit
 * Owner-delegation boundary on a native-lark worker: the daemon rejects before
 * comparing the grant document, so retrying with the plain machine-login path
 * would substitute a different, unbound identity. That must stay a hard exit 77
 * with no plain/machine retry and no spawned write. A document-scope mismatch is
 * likewise a security denial. These tests spawn the real runner with a fake
 * native CLI and fake IPC daemon; they do not depend on an installed lark-cli.
 *
 * Each case owns its own temp dir/server/port so the file is safe under runners
 * that execute cases concurrently.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

const RUNNER = resolve('src/lark-tool-runner.ts');

const FAKE_CLI = `#!/bin/sh
echo "fake-lark $*" >> "$FAKE_LARK_CALLS"
case "$*" in
  *+update*--help*)
    cat <<'HELP'
Usage:
  lark-cli docs +update [flags]

Flags:
      --as string   identity mode
      --command string   update command
      --content string   content
      --doc string   document token
  -h, --help   help for update

Risk: write
HELP
    ;;
  *docs*--help*)
    cat <<'HELP'
Usage:
  lark-cli docs [command]

Available Commands:
  +update   Update a document

Flags:
  -h, --help   help for docs
HELP
    ;;
  *--help*)
    cat <<'HELP'
Usage:
  lark-cli [command]

Available Commands:
  docs   Document commands

Flags:
  -h, --help   help for lark-cli
HELP
    ;;
  *)
    echo '{"ok":true,"identity":"user"}'
    ;;
esac
exit 0
`;

type DaemonMode = 'native-unsupported' | 'mismatch';
interface Harness {
  root: string;
  server: Server;
  port: number;
  requests: string[];
  callsFile: string;
  bindingPath: string;
}

const harnesses: Harness[] = [];

async function setup(mode: DaemonMode): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'botmux-edit-fallback-'));
  const configDir = join(root, 'config');
  const dataDir = join(root, 'data');
  const home = join(root, 'home');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const fakeCli = join(root, 'fake-lark');
  const callsFile = join(root, 'calls.log');
  writeFileSync(fakeCli, FAKE_CLI, { mode: 0o755 });
  chmodSync(fakeCli, 0o755);
  const bindingPath = join(root, 'binding.json');
  const accessKey = randomBytes(32).toString('hex');
  writeFileSync(bindingPath, JSON.stringify({
    version: 2, sessionId: 'edit-fallback-sess', appId: 'cli_probe', brand: 'feishu', defaultAs: 'user',
    accessKey, realBinary: fakeCli, configDir, dataDir,
  }), { mode: 0o600 });
  chmodSync(bindingPath, 0o600);

  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let parsed: any = {};
      try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
      if (req.headers['x-botmux-lark-session'] !== accessKey) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'foreign_fixture_request' }));
        return;
      }
      if (parsed.ownerDocumentEditOnly === true) {
        requests.push('editOnly');
        res.setHeader('content-type', 'application/json');
        res.statusCode = 403;
        const error = mode === 'native-unsupported'
          ? 'owner_document_edit_native_unsupported'
          : 'owner_document_edit_document_mismatch';
        res.end(JSON.stringify({ ok: false, error }));
        return;
      }
      if (parsed.machineCredential === true) {
        requests.push('machine');
        res.end(JSON.stringify({ ok: true, mode: 'user', issuer: 'machine', brand: 'feishu', userName: 'Probe',
          credentialType: 'user_access_token', credential: 'fake-token', appId: 'cli_probe' }));
        return;
      }
      requests.push('plain');
      res.end(JSON.stringify({ ok: true, mode: 'user', native: true, appId: 'cli_probe' }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const h: Harness = { root, server, port, requests, callsFile, bindingPath };
  harnesses.push(h);
  return h;
}

function runRunner(h: Harness): Promise<{ code: number | null; stderr: string }> {
  const child = spawnTsScript(RUNNER, [
    '--binding', h.bindingPath, '--',
    'docs', '+update', '--doc', 'doc_target_1', '--command', 'append', '--content', '<p>x</p>', '--as', 'user',
  ], {
    env: {
      ...process.env,
      HOME: join(h.root, 'home'),
      BOTMUX_DAEMON_IPC_PORT: String(h.port),
      FAKE_LARK_CALLS: h.callsFile,
      PATH: process.env.PATH,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', d => { stderr += d; });
  return new Promise(resolve => child.on('close', code => resolve({ code, stderr })));
}

afterEach(async () => {
  while (harnesses.length) {
    const h = harnesses.pop()!;
    await new Promise<void>(r => h.server.close(() => r()));
    rmSync(h.root, { recursive: true, force: true });
  }
});

describe('lark-tool-runner Owner document-edit probe handling', () => {
  it('hard-refuses a native-lark edit probe without falling back to the machine identity', async () => {
    const h = await setup('native-unsupported');
    const result = await runRunner(h);
    // The native refusal is an Owner-delegation boundary, not a missing grant:
    // the runner must not retry the plain/machine path with an unbound identity.
    expect(result.code).toBe(77);
    expect(result.stderr).toContain('owner_document_edit_native_unsupported');
    expect(h.requests).toEqual(['editOnly']);
    expect(readFileSync(h.callsFile, 'utf8')).not.toContain('docs +update --doc doc_target_1 --command');
  }, 30_000);

  it('does not fall back when the probe reports a document-scope mismatch', async () => {
    const h = await setup('mismatch');
    const result = await runRunner(h);
    expect(result.code).toBe(77);
    expect(result.stderr).toContain('owner_document_edit_document_mismatch');
    expect(h.requests).toEqual(['editOnly']);
    expect(readFileSync(h.callsFile, 'utf8')).not.toContain('docs +update --doc doc_target_1 --command');
  }, 30_000);
});
