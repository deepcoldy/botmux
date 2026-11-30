import {beforeAll, afterAll, expect, it} from 'vitest';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BytedcliBroker} from '../src/core/bytedcli-broker.js';
import {startIpcServer, setLarkAppId, type IpcServerHandle} from '../src/core/dashboard-ipc-server.js';
import {__testOnly_resetBotRegistry, loadBotConfigs, registerBot} from '../src/bot-registry.js';
import {parseTriggerUserAuthConfig} from '../src/services/trigger-user-auth.js';
import {parseBytedcliCommandHelp} from '../src/core/bytedcli-command-discovery.js';
const root = mkdtempSync(join(tmpdir(), 'discovery-http-')), botsFile = join(root, 'bots.json');
let ipc: IpcServerHandle, discoveries = 0, executions = 0;
const previousBots = process.env.BOTS_CONFIG;
const policy = parseTriggerUserAuthConfig({enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor'});
const broker = new BytedcliBroker({
  discoverCommand: async (path: readonly string[]) => {discoveries++; return parseBytedcliCommandHelp(path, {status: 'success', data: {help: {
    path: 'bytedcli new-service inspect', options: [], arguments: [], subcommands: [], global_options: [],
  }}}, '0.199.0');},
  authority: async () => {throw Error('no authority for metadata');},
  executor: {execute: async () => {executions++; throw Error('no business execution for metadata');}, retireSession: async () => {}, close: async () => {}},
} as any);
beforeAll(async () => {
  process.env.BOTS_CONFIG = botsFile;
  writeFileSync(botsFile, JSON.stringify([{larkAppId: 'cli_discovery', larkAppSecret: 'fake', cliId: 'codex', triggerUserAuth: policy}]));
  __testOnly_resetBotRegistry(); loadBotConfigs().forEach(registerBot); setLarkAppId('cli_discovery');
  ipc = await startIpcServer({port: 0, host: '127.0.0.1', bytedcliBroker: broker});
});
afterAll(async () => {
  await ipc?.close(); setLarkAppId(''); __testOnly_resetBotRegistry();
  rmSync(root, {recursive: true, force: true});
  if (previousBots === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previousBots;
});
const post = (body: unknown) => fetch(`http://127.0.0.1:${ipc.port}/api/bot-bytedcli-command-discovery`, {method: 'POST', body: JSON.stringify(body)});
it('validates and imports native metadata without writing Bot policy or dispatching business calls', async () => {
  const before = readFileSync(botsFile, 'utf8');
  const response = await post({path: ['new-service', 'inspect']});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok: true, command: {path: ['new-service', 'inspect'], parameters: {flags: [], positionals: []}}});
  expect(readFileSync(botsFile, 'utf8')).toBe(before);
  expect(executions).toBe(0);
});
it.each([['codebase', 'mr', 'list'], ['new-service', 'login'], ['new-service', '--help'], ['new-service;touch'], []].map(path => ({path})))('rejects inadmissible discovery path $path before invoking native help', async ({path}) => {
  const before = discoveries;
  const response = await post({path});
  expect(response.status).toBe(400);
  expect(discoveries).toBe(before);
});
it('rejects a successful ancestor help response instead of importing a nonexistent command', async () => {
  const response = await post({path: ['new-service', 'missing']});
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ok: false, error: 'command_not_found'});
});
it('caps public input and refuses extra fields rather than accepting caller executables or parameters', async () => {
  const before = discoveries;
  const response = await post({path: ['new-service', 'inspect'], executable: '/workspace/bytedcli'});
  expect(response.status).toBe(400);
  const oversized = await post({path: ['a'.repeat(3000)]});
  expect(oversized.status).toBe(413);
  expect(discoveries).toBe(before);
});
