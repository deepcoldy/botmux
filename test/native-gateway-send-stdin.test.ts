import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { nativeGatewayCliSendPath } from '../src/core/native-gateway-contract.js';
import { syncNativeGatewayDataDirMark } from '../src/core/native-gateway-session.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { spawnTsScript } from './helpers/ts-runner.js';

// Exercise both the shared preflight and the native send in one process.
// A mock stdin reader would miss a second wait for an already-consumed EOF.
it.each([
  ['pipe', []],
  ['pipe with explicit dash', ['-']],
  ['redirected file', []],
] as const)('native send forwards the final reply from %s exactly once', async (source, args) => {
  const text = '  完整答复\n第二行\n';
  const root = mkdtempSync(join(tmpdir(), 'botmux-native-send-'));
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== nativeGatewayCliSendPath('sid')) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    requests.push(await readRequestBodyJson(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, id: 'send_1', outcome: { status: 'delivered', via: 'card' } }));
  });
  let fd: number | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    syncNativeGatewayDataDirMark(root, true);
    mkdirSync(join(root, 'dashboard-daemons'));
    writeFileSync(join(root, 'dashboard-daemons', 'cli_test.json'), JSON.stringify({
      larkAppId: 'cli_test', ipcPort: (server.address() as AddressInfo).port, lastHeartbeat: Date.now(),
    }));
    if (source === 'redirected file') {
      const file = join(root, 'reply.txt');
      writeFileSync(file, text);
      fd = openSync(file, 'r');
    }
    const child = spawnTsScript(join(__dirname, '..', 'src', 'cli.ts'), ['send', '--response-kind', 'final', ...args], {
      env: {
        PATH: process.env.PATH, HOME: root, BOTS_CONFIG: join(root, 'bots.json'),
        SESSION_DATA_DIR: root, BOTMUX_CORE_ONLY_DATA_DIR: root,
        BOTMUX_SESSION_ID: 'sid', BOTMUX_LARK_APP_ID: 'cli_test',
      },
      stdio: [fd ?? 'pipe', 'ignore', 'pipe'],
      timeout: 15_000,
    });
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin?.end(text);
    const [status, signal] = await once(child, 'close');
    expect({ status, signal }, stderr).toEqual({ status: 0, signal: null });
    expect(requests).toEqual([expect.objectContaining({ sessionId: 'sid', responseKind: 'final', text })]);
  } finally {
    if (fd !== undefined) closeSync(fd);
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
