#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseNpmPackJson } from './parse-npm-pack-json.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(repoRoot, 'packages', 'native-gateway-sdk');
const packageRequire = createRequire(join(packageDir, 'package.json'));
const scratch = await mkdtemp(join(tmpdir(), 'botmux-native-gateway-sdk-'));
const npmEnv = { ...process.env, npm_config_dry_run: 'false' };

try {
  run(process.execPath, [join(repoRoot, 'scripts', 'build-native-gateway-sdk.mjs')], repoRoot, false, npmEnv);
  const pack = run('npm', [
    'pack', packageDir, '--pack-destination', scratch, '--ignore-scripts', '--json',
  ], repoRoot, true, npmEnv);
  const packed = parseNpmPackJson(pack.stdout)[0];
  if (!packed?.filename) throw new Error('npm pack returned no native-gateway-sdk filename');
  const packedFiles = new Set((packed.files ?? []).map(file => file.path));
  for (const entry of ['index', 'protocol', 'client', 'managed-core']) {
    for (const file of [
      `dist/esm/${entry}.js`,
      `dist/cjs/${entry}.cjs`,
      `dist/types/packages/native-gateway-sdk/src/${entry}.d.ts`,
    ]) {
      if (!packedFiles.has(file)) throw new Error(`native-gateway-sdk tarball is missing ${file}`);
    }
  }
  const tarball = join(scratch, packed.filename);
  await writeFile(join(scratch, 'package.json'), JSON.stringify({
    name: 'native-gateway-sdk-smoke', private: true, type: 'module',
  }));
  run('npm', [
    'install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--package-lock=false', tarball,
  ], scratch, false, npmEnv);
  const installedPackage = JSON.parse(await readFile(join(
    scratch, 'node_modules', '@botmux-ai', 'native-gateway-sdk', 'package.json',
  ), 'utf8'));
  if (installedPackage.name !== '@botmux-ai/native-gateway-sdk') throw new Error('unexpected installed package name');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies']) {
    const value = installedPackage[field];
    if (Array.isArray(value) ? value.length : Object.keys(value ?? {}).length) {
      throw new Error(`native-gateway-sdk published package must not contain ${field}`);
    }
  }

  await writeFile(join(scratch, 'smoke.mjs'), `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import * as root from '@botmux-ai/native-gateway-sdk';
import * as protocol from '@botmux-ai/native-gateway-sdk/protocol';
import { NativeGatewayCoreClient } from '@botmux-ai/native-gateway-sdk/client';
import {
  generateNativeGatewayCoreCredential,
  nativeGatewayManagedCoreEnvironment,
  startNativeGatewayManagedCore,
} from '@botmux-ai/native-gateway-sdk/managed-core';

assert.equal(root.NATIVE_GATEWAY_PROTOCOL_VERSION, 1);
assert.equal(protocol.NATIVE_GATEWAY_CORE_LAUNCH_ENV, 'BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH');
assert.equal(protocol.nativeGatewaySourceIdentityPath('session/one'), '/api/core/source-identity?sessionId=session%2Fone');
const parsedLaunch = protocol.parseNativeGatewayCoreLaunch({ schemaVersion: 1, command: process.execPath, args: ['__core-only'] });
assert.equal(protocol.serializeNativeGatewayCoreLaunch(parsedLaunch), JSON.stringify(parsedLaunch));
assert.equal(generateNativeGatewayCoreCredential().length, 43);
assert.throws(() => protocol.parseNativeGatewayCoreLaunch({ schemaVersion: 1, command: 'relative', args: ['__core-only'] }));
await assert.rejects(import('@botmux-ai/native-gateway-sdk/internal/loopback'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });

const calls = [];
const identity = {
  ok: true, coreOnly: true, coreBotId: 'local_package_smoke', bootInstanceId: 'package-boot',
  pid: 4242, processStart: 'package-birth', protocolVersion: 1,
  capabilities: [...protocol.NATIVE_GATEWAY_CAPABILITIES],
};
const clientCredential = generateNativeGatewayCoreCredential();
const server = createServer((req, res) => {
  calls.push({ path: req.url, boot: req.headers['x-botmux-expected-core-boot'] });
  req.resume();
  const raw = JSON.stringify(req.url === '/api/core/source-identity'
    ? identity : { ok: true, state: 'completed' });
  res.setHeader('content-type', 'application/json');
  if (req.headers['x-botmux-cli-ts'] && req.headers['x-botmux-cli-nonce']) {
    res.setHeader(protocol.NATIVE_GATEWAY_CORE_PROOF_HEADER, protocol.signNativeGatewayCoreProof(clientCredential, {
      ts: req.headers['x-botmux-cli-ts'], nonce: req.headers['x-botmux-cli-nonce'],
      method: req.method, path: new URL(req.url, 'http://127.0.0.1').pathname,
      port: req.socket.localPort, body: Buffer.from(raw),
    }));
  }
  res.end(raw);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address();
const url = 'http://127.0.0.1:' + address.port;
try {
  process.env.HTTP_PROXY = 'http://192.0.2.1:9';
  process.env.NO_PROXY = '';
  const client = new NativeGatewayCoreClient({
    url, credential: clientCredential, expectedPid: 4242,
    expectedBotId: 'local_package_smoke', timeoutMs: 2000,
  });
  await client.prove();
  assert.equal((await client.result('session/one', 'turn/one')).state, 'completed');
  assert.equal(calls[0].boot, undefined);
  assert.equal(calls[1].boot, 'package-boot');
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

const generationFile = new URL('./generation.json', import.meta.url).pathname;
const expectedReady = '[core-only] listening on 127.0.0.1:19399 (bot local_package_smoke, cli codex)';
const childSource = "process.on('SIGTERM',()=>process.exit(0));process.stdout.write(" + JSON.stringify(expectedReady + '\\n') + ");setInterval(()=>{},1000)";
let proved = false;
const handle = await startNativeGatewayManagedCore({
  botId: 'local_package_smoke', cli: 'codex', backend: 'pty', workingDirectory: process.cwd(),
  stateDir: new URL('./state', import.meta.url).pathname, port: 19399, webProxyBasePort: 19800,
}, { schemaVersion: 1, command: process.execPath, args: ['-e', childSource] }, {
  generation: { file: generationFile, configId: 'package-smoke' },
  env: { PATH: process.env.PATH, HOME: process.env.HOME, BOTMUX_SESSION_ID: 'must-not-leak' },
  startupTimeoutMs: 3000, shutdownTimeoutMs: 1000, killWaitMs: 1000, proofTimeoutMs: 1000,
  portProbe: async () => {},
  prove: async input => {
    assert.equal(input.credential.length, 43);
    assert.equal(input.botId, 'local_package_smoke');
    assert.equal(input.url, 'http://127.0.0.1:19399');
    assert.equal(Number.isSafeInteger(input.pid), true);
    proved = true;
  },
});
assert.equal(proved, true);
await handle.stop();
assert.equal(existsSync(generationFile), false);
console.log('[native-gateway-sdk] installed ESM smoke passed');
`);

  run(process.execPath, ['smoke.mjs'], scratch, false, npmEnv);

  await writeFile(join(scratch, 'smoke.cjs'), `
const assert = require('node:assert/strict');
const root = require('@botmux-ai/native-gateway-sdk');
const protocol = require('@botmux-ai/native-gateway-sdk/protocol');
const client = require('@botmux-ai/native-gateway-sdk/client');
const managed = require('@botmux-ai/native-gateway-sdk/managed-core');
assert.equal(root.NATIVE_GATEWAY_PROTOCOL_VERSION, 1);
assert.equal(protocol.NATIVE_GATEWAY_CORE_CREDENTIAL_ENV, 'BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL');
assert.equal(typeof client.NativeGatewayCoreClient, 'function');
assert.equal(managed.generateNativeGatewayCoreCredential().length, 43);
const legacyEnv = managed.nativeGatewayManagedCoreEnvironment({
  botId: 'local_cjs', cli: 'codex', backend: 'pty', workingDirectory: process.cwd(),
  stateDir: process.cwd(), port: 19400, webProxyBasePort: 19800,
}, { BOTMUX_SESSION_ID: 'no', PATH: '/bin' });
assert.equal(legacyEnv.BOTMUX_SESSION_ID, undefined);
assert.equal(legacyEnv.BOTMUX_CORE_BACKEND, 'hc');
assert.throws(() => require('@botmux-ai/native-gateway-sdk/internal/loopback'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
console.log('[native-gateway-sdk] installed CJS smoke passed');
`);
  run(process.execPath, ['smoke.cjs'], scratch, false, npmEnv);

  await writeFile(join(scratch, 'consumer.ts'), `
import {
  NativeGatewayCoreClient,
  parseNativeGatewayCoreLaunch,
  startNativeGatewayManagedCore,
  type NativeGatewayCoreClientOptions,
  type NativeGatewayCoreLaunch,
  type NativeGatewayManagedCoreSettings,
  type NativeGatewaySourceIdentity,
  type NativeGatewayCoreGeneration,
  type TriggerRequest,
} from '@botmux-ai/native-gateway-sdk';
import { NATIVE_GATEWAY_PROTOCOL_VERSION } from '@botmux-ai/native-gateway-sdk/protocol';
import { NativeGatewayCoreUnavailableError } from '@botmux-ai/native-gateway-sdk/client';
import { generateNativeGatewayCoreCredential } from '@botmux-ai/native-gateway-sdk/managed-core';
const launch: NativeGatewayCoreLaunch = parseNativeGatewayCoreLaunch({ schemaVersion: 1, command: '/bin/botmux', args: ['__core-only'] });
const options: NativeGatewayCoreClientOptions = {
  url: 'http://127.0.0.1:19222', credential: generateNativeGatewayCoreCredential(),
  expectedPid: 42, expectedBotId: 'local_types',
};
const client = new NativeGatewayCoreClient(options);
const settings: NativeGatewayManagedCoreSettings = {
  botId: 'local_types', cli: 'codex', backend: 'hc', workingDirectory: '/tmp', stateDir: '/tmp/state',
  port: 19222, webProxyBasePort: 19800,
};
const request: TriggerRequest = {
  source: { type: 'webhook' }, target: { kind: 'turn' },
  envelope: { format: 'json', sourceName: 'types', trusted: false },
};
const identity: NativeGatewaySourceIdentity | null = null;
const generation: NativeGatewayCoreGeneration | null = null;
const unavailable: Error = new NativeGatewayCoreUnavailableError();
void [launch, client, settings, request, identity, generation, unavailable, startNativeGatewayManagedCore, NATIVE_GATEWAY_PROTOCOL_VERSION];
`);
  const tscPath = packageRequire.resolve('typescript/bin/tsc');
  run(process.execPath, [
    tscPath, '--noEmit', '--strict', '--target', 'ES2022', '--module', 'Node16',
    '--moduleResolution', 'Node16', '--typeRoots', join(repoRoot, 'node_modules', '@types'),
    '--types', 'node', 'consumer.ts',
  ], scratch, false, npmEnv);
  console.log('[native-gateway-sdk] npm tarball ESM/CJS/managed-core/types smoke passed');
} finally {
  await rm(scratch, { recursive: true, force: true });
}

function run(command, args, cwd, capture = false, env = process.env) {
  const result = spawnSync(command, args, {
    cwd, encoding: 'utf-8', env, stdio: capture ? 'pipe' : 'inherit',
  });
  if (result.status !== 0) {
    if (capture) {
      process.stderr.write(result.stdout);
      process.stderr.write(result.stderr);
    }
    throw new Error(`${command} exited ${result.status}`);
  }
  return result;
}
