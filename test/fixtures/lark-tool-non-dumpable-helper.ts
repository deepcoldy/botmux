import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { attestCurrentExecutionLoopbackPeer } from '../../src/core/current-actor-attestation.js';
import { readProcStart, resolveLoopbackPeerProcesses } from '../../src/core/loopback-peer-process.js';
import {
  createLarkToolLoopbackTransport,
  spawnLarkToolLoopbackHelper,
  type LarkToolLoopbackResponse,
} from '../../src/core/lark-tool-loopback-transport.js';
import { loopbackFetch } from '../../src/core/loopback-fetch.js';
import type { DaemonSession } from '../../src/core/types.js';

if (process.platform !== 'linux') throw new Error('Linux-only fixture');

async function runDaemon(): Promise<void> {
  const server = createServer((req, res) => {
    void (async () => {
      const details: string[] = [];
      const peer = await resolveLoopbackPeerProcesses({
        remoteAddress: req.socket.remoteAddress,
        remotePort: req.socket.remotePort,
        localPort: req.socket.localPort,
        onRefusal: detail => details.push(detail),
      });
      let turnId: string | undefined;
      let proofRefusal: string | undefined;
      if (peer.ok) {
        const rootPid = req.url === '/cross' ? Number(process.env.FIXTURE_FOREIGN_PID) : process.pid;
        const rootStart = readProcStart(rootPid, '/proc');
        const ds = rootStart ? {
          session: { sessionId: 'helper-session', status: 'active', chatId: 'oc_fixture' },
          larkAppId: 'cli_fixture', chatId: 'oc_fixture', chatType: 'p2p',
          worker: { pid: process.pid, killed: false, connected: true }, workerGeneration: 1,
          localProcessAttestation: { workerGeneration: 1, cliPid: rootPid, cliProcStart: rootStart },
          managedTurnOrigin: { turnId: 'om_helper_turn', capability: 'fixture-capability', callerOpenId: 'ou_fixture',
            preexistingProcessIdentities: [`${rootPid}:${rootStart}`] },
        } as DaemonSession : undefined;
        turnId = ds ? attestCurrentExecutionLoopbackPeer({
          sessionId: 'helper-session', peer: peer.peer, findSession: () => ds,
          onRefusal: reason => { proofRefusal = reason; },
        })?.turnId : undefined;
      }
      const body = JSON.stringify({ peer, details, turnId, proofRefusal });
      res.writeHead(turnId ? 200 : 403, { 'content-type': 'application/json', connection: 'close' });
      res.end(body);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing fixture address');
  const sleeper = spawn('/bin/sh', ['-c', 'sleep 60'], { stdio: 'ignore' });
  if (!sleeper.pid) throw new Error('sleeper did not start');
  process.env.FIXTURE_FOREIGN_PID = String(sleeper.pid);
  const runner = spawn(process.execPath, [fileURLToPath(import.meta.url), '--runner', String(address.port)], {
    env: process.env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  runner.stdout!.on('data', chunk => { output += chunk; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      runner.once('error', reject);
      runner.once('exit', resolve);
    });
    if (code !== 0) throw new Error(`runner exited ${code}`);
    process.stdout.write(output);
  } finally {
    runner.kill('SIGKILL');
    sleeper.kill('SIGKILL');
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function makeNonDumpable(): { dumpable(): number } {
  const require = createRequire(import.meta.url);
  const { dlopen } = require('bun:ffi') as {
    dlopen(path: string, definitions: Record<string, { args: string[]; returns: string }>): {
      symbols: { prctl(option: number, value: number, a: number, b: number, c: number): number };
    };
  };
  const abi = process.arch === 'arm64' ? 'aarch64-linux-gnu' : 'x86_64-linux-gnu';
  const paths = [`/lib/${abi}/libc.so.6`, `/usr/lib/${abi}/libc.so.6`, '/lib64/libc.so.6', '/lib/libc.so.6'];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      const libc = dlopen(path, { prctl: { args: ['i32', 'i32', 'i32', 'i32', 'i32'], returns: 'i32' } });
      if (libc.symbols.prctl(4, 0, 0, 0, 0) === 0 && libc.symbols.prctl(3, 0, 0, 0, 0) === 0) {
        return { dumpable: () => libc.symbols.prctl(3, 0, 0, 0, 0) };
      }
    } catch { /* next libc spelling */ }
  }
  throw new Error('could not make fixture non-dumpable');
}

async function runNonDumpableRunner(port: number): Promise<void> {
  const libc = makeNonDumpable();
  const origin = `http://127.0.0.1:${port}`;
  const directResponse = await loopbackFetch(`${origin}/direct`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20_000),
  });
  const direct = { status: directResponse.status, ...await directResponse.json() as Record<string, unknown> };
  const protocol: Array<{ id?: unknown; type?: unknown }> = [];
  const transport = createLarkToolLoopbackTransport({
    useHelper: true,
    spawnHelper: () => {
      const child = spawnLarkToolLoopbackHelper();
      child.on('message', value => {
        if (value && typeof value === 'object') {
          const message = value as { id?: unknown; type?: unknown };
          protocol.push({ id: message.id, type: message.type });
        }
      });
      return child;
    },
  });
  try {
    const request = (path: string): Promise<LarkToolLoopbackResponse> => transport.request({
      url: `${origin}${path}`, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 20_000,
    });
    const helperResponse = await request('/helper');
    const helper = { status: helperResponse.status, ...JSON.parse(helperResponse.body) as Record<string, unknown> };
    const crossResponse = await request('/cross');
    const cross = { status: crossResponse.status, ...JSON.parse(crossResponse.body) as Record<string, unknown> };
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => request('/helper')));
    console.log(JSON.stringify({
      dumpable: libc.dumpable(), runnerPid: process.pid, direct, helper, cross, protocol,
      concurrent: concurrent.map(response => ({ status: response.status, ...JSON.parse(response.body) as Record<string, unknown> })),
    }));
  } finally {
    await transport.close();
  }
}

if (process.argv[2] === '--runner') {
  await runNonDumpableRunner(Number(process.argv[3]));
} else {
  await runDaemon();
}
