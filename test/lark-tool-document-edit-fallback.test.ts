/**
 * Behavioral regression for PR #6091 runner fallback.
 *
 * The `docs +update` path probes the daemon for an Owner document-edit grant
 * before spawning lark-cli. When that grant is unavailable for a reason that
 * does NOT contradict the invocation (default-off, or a native-lark worker
 * that cannot use the managed Owner token), the runner must fall back to the
 * ordinary `--as user` identity path so pre-existing native/machine logins keep
 * working. A hard document-scope mismatch is a security denial and must NOT fall
 * back. This test spawns the real runner with a fake native CLI and fake IPC
 * daemon; it does not depend on an installed lark-cli.
 */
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

interface RecordedRequest { editOnly?: boolean; machine?: boolean; plain?: boolean; mismatch?: boolean }

describe('lark-tool-runner Owner document-edit probe fallback', () => {
  let root: string;
  let server: Server;
  let port: number;
  let requests: RecordedRequest[];
  let callsFile: string;
  let bindingPath: string;
  let daemonMode: 'native-unsupported' | 'mismatch';

  async function setup(mode: 'native-unsupported' | 'mismatch'): Promise<void> {
    daemonMode = mode;
    root = mkdtempSync(join(tmpdir(), 'botmux-edit-fallback-'));
    const configDir = join(root, 'config');
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    mkdirSync(configDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    const fakeCli = join(root, 'fake-lark');
    callsFile = join(root, 'calls.log');
    writeFileSync(fakeCli, FAKE_CLI, { mode: 0o755 });
    chmodSync(fakeCli, 0o755);
    bindingPath = join(root, 'binding.json');
    writeFileSync(bindingPath, JSON.stringify({
      version: 2, sessionId: 'edit-fallback-sess', appId: 'cli_probe', brand: 'feishu', defaultAs: 'user',
      accessKey: 'a'.repeat(64), realBinary: fakeCli, configDir, dataDir,
    }), { mode: 0o600 });
    chmodSync(bindingPath, 0o600);

    requests = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let parsed: any = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
        if (parsed.ownerDocumentEditOnly === true) {
          requests.push({ editOnly: true });
          res.setHeader('content-type', 'application/json');
          if (daemonMode === 'native-unsupported') {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: 'owner_document_edit_native_unsupported' }));
          } else {
            res.statusCode = 403;
            res.end(JSON.stringify({ ok: false, error: 'owner_document_edit_document_mismatch' }));
          }
          return;
        }
        if (parsed.machineCredential === true) {
          requests.push({ machine: true });
          res.end(JSON.stringify({ ok: true, mode: 'user', issuer: 'machine', brand: 'feishu', userName: 'Probe',
            credentialType: 'user_access_token', credential: 'fake-token', appId: 'cli_probe' }));
          return;
        }
        requests.push({ plain: true });
        res.end(JSON.stringify({ ok: true, mode: 'user', native: true, appId: 'cli_probe' }));
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  }

  function runRunner(): Promise<{ code: number | null; stderr: string }> {
    const child = spawnTsScript(RUNNER, [
      '--binding', bindingPath, '--',
      'docs', '+update', '--doc', 'doc_target_1', '--command', 'append', '--content', '<p>x</p>', '--as', 'user',
    ], {
      env: {
        ...process.env,
        HOME: join(root, 'home'),
        BOTMUX_DAEMON_IPC_PORT: String(port),
        FAKE_LARK_CALLS: callsFile,
        PATH: process.env.PATH,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', d => { stderr += d; });
    return new Promise(resolve => child.on('close', code => resolve({ code, stderr })));
  }

  afterEach(async () => {
    await new Promise<void>(r => server?.close(() => r()));
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('falls back to the native machine-login path when the edit probe says native unsupported', async () => {
    await setup('native-unsupported');
    const result = await runRunner();
    expect(result.code, result.stderr).toBe(0);
    expect(requests.map(r => Object.keys(r)[0])).toEqual(['editOnly', 'plain', 'machine']);
    const calls = readFileSync(callsFile, 'utf8');
    expect(calls).toContain('docs +update --doc doc_target_1');
  });

  it('does not fall back when the probe reports a document-scope mismatch', async () => {
    await setup('mismatch');
    const result = await runRunner();
    expect(result.code).toBe(77);
    expect(result.stderr).toContain('owner_document_edit_document_mismatch');
    expect(requests.map(r => Object.keys(r)[0])).toEqual(['editOnly']);
    const calls = readFileSync(callsFile, 'utf8');
    expect(calls).not.toContain('docs +update --doc doc_target_1 --command');
  });
});
