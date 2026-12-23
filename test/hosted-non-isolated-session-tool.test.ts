import './helpers/require-fenced-data-dir.js';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  PLATFORM_TAT,
  machineTrafficText,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const CLI_PATH = join(__dirname, '..', 'src', 'cli.ts');
const SID = 'sess_hosted_non_isolated';
const CHAT_ID = 'oc_hosted_non_isolated';
const ROOT_MESSAGE_ID = 'om_hosted_root';
const MESSAGE_ID = 'om_hosted_quoted';
const TEXT = 'HOSTED_NON_ISOLATED_READ_OK';

let root: string;
let stack: MockStack;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hosted-non-isolated-session-tool-'));
  stack = await startMockStack();
});

afterEach(async () => {
  await stack.stop();
  rmSync(root, { recursive: true, force: true });
});

function seedLiveHostedSession(): string {
  const dataDir = join(root, 'data');
  const credentialRef = join(root, 'hosted-credential.json');
  writeFileSync(credentialRef, JSON.stringify({
    hbt: HOSTED_HBT,
    hostedBotId: HOSTED_BOT_ID,
    generation: HOSTED_GENERATION,
    incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  chmodSync(credentialRef, 0o600);
  const botsConfig = join(root, 'bots.json');
  writeFileSync(botsConfig, JSON.stringify([{
    larkAppId: HOSTED_APP_ID,
    larkAppSecret: MACHINE_SECRET_CANARY,
    cliId: 'claude-code',
    larkTransport: {
      mode: 'hosted',
      platformUrl: stack.edgeBase,
      credentialRef,
      hostedBotId: HOSTED_BOT_ID,
    },
  }]));
  seedPersistedSessionRows(dataDir, HOSTED_APP_ID, {
    [SID]: {
      sessionId: SID,
      larkAppId: HOSTED_APP_ID,
      chatId: CHAT_ID,
      rootMessageId: ROOT_MESSAGE_ID,
      title: 'hosted non-isolated read',
      chatType: 'group',
      scope: 'chat',
      status: 'active',
      createdAt: '2026-12-14T00:00:00.000Z',
    },
  });
  stack.controls.messageItems = [{
    message_id: MESSAGE_ID,
    root_id: ROOT_MESSAGE_ID,
    parent_id: ROOT_MESSAGE_ID,
    chat_id: CHAT_ID,
    msg_type: 'text',
    create_time: '1767225600000',
    sender: { id: 'ou_hosted_sender', id_type: 'open_id', sender_type: 'user' },
    body: { content: JSON.stringify({ text: TEXT }) },
  }];
  return dataDir;
}

function runCli(dataDir: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: join(root, 'bots.json'),
      BOTMUX_LARK_APP_ID: HOSTED_APP_ID,
      BOTMUX_LARK_HOSTED: '1',
      BOTMUX_SESSION_ID: SID,
      BOTMUX_CHAT_ID: CHAT_ID,
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_ROOT_MESSAGE_ID: ROOT_MESSAGE_ID,
      NODE_ENV: 'test',
      BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP: '1',
    };
    for (const key of [
      'BOTMUX_SEND_RELAY', 'BOTMUX_HOST_RELAY_AUTHORIZED', 'BOTMUX_READ_ISOLATION',
      'BOTMUX_READ_ISOLATED', 'BOTMUX_ORIGIN_CHANNEL_ID', 'BOTMUX_DAEMON_IPC_PORT',
      'BOTMUX_API_ONLY', 'BOTMUX_CORE_ONLY', 'BOTMUX_TEST_MANAGED_ORIGIN',
    ]) delete env[key];
    const child = spawnTsScript(CLI_PATH, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill(), 30_000);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe('non-isolated hosted session tools', () => {
  it.each([
    ['history', ['history', '--limit', '1']],
    ['quoted', ['quoted', MESSAGE_ID, '--no-download']],
  ])('%s reads through the live hosted proxy without a sandbox relay', async (_tool, args) => {
    const dataDir = seedLiveHostedSession();
    const result = await runCli(dataDir, args);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(TEXT);
    expect(result.stdout).not.toContain(MACHINE_SECRET_CANARY);
    expect(result.stderr).not.toContain('托管凭据不可用');

    const reads = stack.requests.filter(request => request.role === 'machine->edge'
      && request.path.includes('/lark-proxy/open-apis/im/v1/messages'));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.headers.authorization).toBe(`Bearer ${HOSTED_HBT}`);
    expect(reads[0]?.headers['x-botmux-hosted-bot-id']).toBe(HOSTED_BOT_ID);
    expect(machineTrafficText(stack)).not.toContain(MACHINE_SECRET_CANARY);
    expect(machineTrafficText(stack)).not.toContain(PLATFORM_TAT);
  }, 60_000);
});
