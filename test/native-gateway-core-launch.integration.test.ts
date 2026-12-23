import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, createConnection } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateNativeGatewayCoreCredential,
  nativeGatewayManagedCoreEnvironment,
  NativeGatewayCoreClient,
} from '../packages/native-gateway-sdk/src/index.js';
import { resolveBunExecutable } from './helpers/ts-runner.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const roots: string[] = [];
const children = new Set<ChildProcess>();

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const timeout = new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 2_000);
    timer.unref?.();
  });
  await Promise.race([exited, timeout]);
}

async function canConnect(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  });
}

async function waitFor<T>(probe: () => Promise<T> | T, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('probe_timeout');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

afterEach(async () => {
  for (const child of children) await stopChild(child);
  children.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('standalone core-only launch isolation', () => {
  it('does not run dotenv/bunfig preloads, authenticates the core and honors the managed proxy base', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-core-launch-'));
    roots.push(root);
    const apiPort = await freePort();
    const proxyPort = await freePort();
    const botId = 'local_launch_probe';
    const credential = generateNativeGatewayCoreCredential();
    const marker = join(root, 'preload-captured.json');
    writeFileSync(join(root, 'preload.ts'), `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
        argv: process.argv,
        execPath: process.execPath,
        credential: process.env.BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL,
        dingtalk: process.env.DINGTALK_PRELOAD_SECRET,
        wecom: process.env.WECOM_PRELOAD_SECRET,
      }));
    `);
    writeFileSync(join(root, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(root, '.env'), [
      'BOTMUX_API_ONLY_BOT=local_dotenv_imposter',
      'DINGTALK_PRELOAD_SECRET=controlled-dingtalk',
      'WECOM_PRELOAD_SECRET=controlled-wecom',
      '',
    ].join('\n'));
    mkdirSync(join(root, '.botmux'), { recursive: true });
    writeFileSync(join(root, '.botmux', '.env'), 'BOTMUX_API_ONLY_BOT=local_home_dotenv_imposter\n');

    const env = nativeGatewayManagedCoreEnvironment({
      botId,
      cli: 'codex',
      backend: 'pty',
      workingDirectory: root,
      stateDir: join(root, 'state'),
      port: apiPort,
      webProxyBasePort: proxyPort,
    }, {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      TMPDIR: root,
      BOTMUX_FENCED_RUN: process.env.BOTMUX_FENCED_RUN ?? '',
    });
    env.BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL = credential;

    const standaloneBinary = process.env.BOTMUX_TEST_CORE_BINARY;
    const command = standaloneBinary ?? resolveBunExecutable()!;
    const scriptArgs = standaloneBinary
      ? ['--no-env-file', `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '__core-only']
      : ['--no-env-file', `--config=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, join(repoRoot, 'src', 'standalone-entry.ts'), '__core-only'];
    const child = spawn(command, scriptArgs, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    let output = '';
    child.stdout!.on('data', chunk => { output = `${output}${chunk}`.slice(-64 * 1024); });
    child.stderr!.on('data', chunk => { output = `${output}${chunk}`.slice(-64 * 1024); });
    const ready = new Promise<void>((resolve, reject) => {
      const expected = `[core-only] listening on 127.0.0.1:${apiPort} (bot ${botId}, cli codex)`;
      child.stdout!.on('data', chunk => {
        if (String(chunk).includes(expected)) resolve();
      });
      child.once('exit', code => reject(new Error(`core_exited_before_ready:${code}\n${output}`)));
      setTimeout(() => reject(new Error(`core_ready_timeout\n${output}`)), 20_000).unref();
    });
    await ready;

    const client = new NativeGatewayCoreClient({
      url: `http://127.0.0.1:${apiPort}`,
      credential,
      expectedPid: child.pid!,
      expectedBotId: botId,
      timeoutMs: 3_000,
    });
    const identity = await client.prove();
    expect(identity.protocolVersion).toBe(1);
    expect((await client.sourceIdentity()).bootInstanceId).toBe(identity.bootInstanceId);
    // Business responses use the same credential proof and authenticated socket,
    // not merely the initial source-identity handshake.
    expect(await client.result('missing-session', 'missing-turn')).toMatchObject({ ok: true, state: 'not_found' });
    if (existsSync(marker)) {
      const evidence = JSON.parse(readFileSync(marker, 'utf8')) as { argv?: string[]; execPath?: string };
      throw new Error(`preload executed by ${evidence.execPath}: ${JSON.stringify(evidence.argv)}`);
    }
    expect(existsSync(marker)).toBe(false);
    await waitFor(() => canConnect(proxyPort), 5_000);

    await stopChild(child);
    children.delete(child);
  }, 45_000);
});
