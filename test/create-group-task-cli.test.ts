import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript, spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/create-group-cli-capture.ts', import.meta.url));
const CREATOR = 'cli_task_creator';
const WORKER = 'cli_task_worker';

let tempRoot: string;
let home: string;
let dataDir: string;
let botsPath: string;
let repo: string;
let baseEnv: Record<string, string>;

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'create-group-task-cli-')));
  home = join(tempRoot, 'home');
  dataDir = join(tempRoot, 'data');
  botsPath = join(tempRoot, 'bots.json');
  repo = join(tempRoot, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(botsPath, JSON.stringify([
    { larkAppId: CREATOR, larkAppSecret: 'sec_a', cliId: 'claude-code', workingDir: tempRoot, allowedUsers: [] },
    { larkAppId: WORKER, larkAppSecret: 'sec_b', cliId: 'codex', workingDir: tempRoot, allowedUsers: [] },
  ]));
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
    { larkAppId: CREATOR, botName: 'Creator', botOpenId: 'ou_creator_self', cliId: 'claude-code' },
    { larkAppId: WORKER, botName: 'Worker', botOpenId: 'ou_worker_self', cliId: 'codex' },
  ]));
  writeFileSync(join(dataDir, `bot-openids-${CREATOR}.json`), JSON.stringify({ Worker: 'ou_worker_obs', Creator: 'ou_creator_obs' }));
  execFileSync('git', ['init', '-b', 'master', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'init']);
  baseEnv = {
    ...process.env as Record<string, string>,
    HOME: home,
    SESSION_DATA_DIR: dataDir,
    BOTS_CONFIG: botsPath,
    BOTMUX_GLOBAL_CONFIG_FILE: join(tempRoot, 'config.json'),
    BOTMUX_SESSION_ID: '', BOTMUX_CHAT_ID: '', BOTMUX_LARK_APP_ID: '',
    BOTMUX_WORKFLOW: '', BOTMUX_SEND_RELAY: '', BOTMUX_ORIGIN_CHANNEL_ID: '', BOTMUX_DAEMON_IPC_PORT: '',
    BOTMUX_TEST_SHARE_LINK_MODE: 'ok', BOTMUX_TEST_PEER_BOT_OPEN_ID: 'ou_worker_obs',
  };
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function run(args: string[], env: Record<string, string> = {}, input?: string) {
  return spawnSyncTsScript(FIXTURE, ['create-group', ...args], {
    encoding: 'utf8', env: { ...baseEnv, ...env }, timeout: 30_000, ...(input !== undefined ? { input } : {}),
  });
}

async function runWithFakeStewardIpc(args: string[], authorized = true, extraEnv: Record<string, string> = {}) {
  const requests: Record<string, any>[] = [];
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, any>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // A connection torn down during test cleanup must not become an
        // unhandled exception; retain a marker so an in-scope request still
        // fails the action-sequence assertions.
        requests.push({ action: 'invalid_json' });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
        return;
      }
      requests.push(body);
      if (body.action === 'check-send-as-owner') {
        res.writeHead(authorized ? 200 : 403, { 'content-type': 'application/json' });
        res.end(JSON.stringify(authorized
          ? { ok: true, authorized: true, ownerUnionId: 'on_owner' }
          : { ok: false, error: 'owner_not_authorized', authorizeUrl: 'https://platform.example/authorize' }));
        return;
      }
      if (body.action === 'send-as-owner') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, messageId: 'om_owner_kickoff', chatId: body.chatId }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const sessionId = '11111111-2222-3333-4444-555555555555';
  const kickoffBotIndex = args.indexOf('--kickoff-bot');
  const defaultLiveBotName = kickoffBotIndex >= 0 && [WORKER, 'Worker'].includes(args[kickoffBotIndex + 1] ?? '') ? 'Worker' : 'Creator';
  const bots = JSON.parse(readFileSync(botsPath, 'utf8'));
  bots.find((bot: any) => bot.larkAppId === CREATOR).steward = { enabled: true, chatId: 'oc_steward' };
  writeFileSync(botsPath, JSON.stringify(bots));
  seedPersistedSessionRows(dataDir, CREATOR, { [sessionId]: {
    sessionId, status: 'active', cliId: 'claude-code', larkAppId: CREATOR,
    chatId: 'oc_steward', rootMessageId: 'om_steward_root', scope: 'chat', chatType: 'group',
    workingDir: tempRoot, ownerOpenId: 'ou_owner',
  } });
  const child = spawnTsScript(FIXTURE, ['create-group', ...args], {
    env: {
      ...baseEnv, BOTMUX_TEST_LIVE_BOT_NAME: defaultLiveBotName, ...extraEnv, BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: CREATOR,
      BOTMUX_DAEMON_IPC_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk; });
  child.stderr?.on('data', chunk => { stderr += chunk; });
  try {
    const [status] = await once(child, 'close');
    return { status, stdout, stderr, requests };
  } finally {
    clearTimeout(timeout);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function worktreeStore(): Record<string, { dir: string; branch: string; larkAppId?: string }> {
  const path = join(dataDir, 'botmux-worktrees.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

describe('create-group native task CLI', () => {
  it('creates a worktree, binds only the named target, reads a prompt file, and emits new JSON fields', () => {
    const promptFile = join(tempRoot, 'task.md');
    writeFileSync(promptFile, '# 长任务\n\n请在隔离 worktree 完成。\n');
    const expectedPath = join(tempRoot, 'repo-wt-native-task-dispatch');
    const result = run([
      '--bot', 'Creator', '--bot', 'Worker', '--name', 'Native Task Dispatch',
      '--worktree', repo, '--worktree-base', 'HEAD', '--kickoff-bot', 'Worker',
      '--kickoff-prompt-file', promptFile, '--json-status',
    ], { BOTMUX_TEST_CAPTURE_SEND: '1' });
    expect(result.status, String(result.stderr)).toBe(0);
    const lines = String(result.stdout).trim().split('\n');
    expect(lines).toHaveLength(2);
    const status = JSON.parse(lines[1]!);
    expect(status).toMatchObject({
      success: true, chatId: 'oc_cli_created', kickoffAccepted: true,
      worktreePath: expectedPath, worktreeBranch: 'wt/native-task-dispatch',
    });
    expect(existsSync(join(expectedPath, '.git'))).toBe(true);
    expect(worktreeStore()[expectedPath]).toMatchObject({
      dir: expectedPath, branch: 'wt/native-task-dispatch', larkAppId: WORKER,
    });
    const bots = JSON.parse(readFileSync(botsPath, 'utf8'));
    expect(bots.find((bot: any) => bot.larkAppId === CREATOR).oncallChats).toBeUndefined();
    expect(bots.find((bot: any) => bot.larkAppId === WORKER).oncallChats)
      .toEqual([{ chatId: 'oc_cli_created', workingDir: expectedPath }]);
    expect(String(result.stderr)).toContain('CAPTURE_SEND=');
    expect(String(result.stderr)).toContain('请在隔离 worktree 完成。');
  }, 40_000);

  it('reads a long kickoff from stdin in the real CLI process', () => {
    const result = run([
      '--bot', CREATOR, '--bot', WORKER, '--worktree', repo,
      '--kickoff-bot', WORKER, '--kickoff-prompt-file', '-', '--json-status',
    ], {}, 'stdin 第一行\nstdin 第二行\n');
    expect(result.status, String(result.stderr)).toBe(0);
    expect(JSON.parse(String(result.stdout).trim().split('\n')[1]!)).toMatchObject({
      kickoffAccepted: true, worktreeBranch: 'wt/stdin-stdin',
    });
  }, 40_000);

  it('does not kick off or report success when the required worktree binding fails', () => {
    const result = run([
      '--bot', 'Creator', '--bot', 'Worker', '--name', 'Binding Failure', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'must stay isolated', '--json-status',
    ], { BOTMUX_TEST_TAMPER_BOTS_AFTER_CREATE: '1', BOTMUX_TEST_CAPTURE_SEND: '1' });
    expect(result.status).toBe(1);
    expect(String(result.stderr)).not.toContain('CAPTURE_SEND=');
    expect(JSON.parse(String(result.stdout).trim().split('\n')[1]!)).toMatchObject({
      success: false, chatCreated: true, worktreeBound: false,
      kickoffAccepted: false, kickoffError: expect.stringContaining('worktree_binding_failed'),
    });
    expect(existsSync(join(tempRoot, 'repo-wt-binding-failure'))).toBe(true);
  }, 40_000);

  it('gates owner kickoff on the required worktree binding too', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Owner Binding Failure', '--worktree', repo,
      '--kickoff-prompt', 'must stay isolated', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_TAMPER_BOTS_AFTER_CREATE: '1' });
    expect(result.status).toBe(1);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(JSON.parse(result.stdout.trim().split('\n')[1]!)).toMatchObject({
      success: false, worktreeBound: false, kickoffAccepted: false,
      kickoffError: expect.stringContaining('worktree_binding_failed'),
    });
  }, 40_000);

  it('rechecks a successful binding at the provider write fence after a human unbind', () => {
    const result = run([
      '--bot', 'Creator', '--bot', 'Worker', '--name', 'Unbind Race', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'must stay isolated', '--json-status',
    ], { BOTMUX_TEST_UNBIND_BEFORE_KICKOFF: '1', BOTMUX_TEST_CAPTURE_SEND: '1' });
    expect(result.status).toBe(1);
    expect(String(result.stderr)).not.toContain('CAPTURE_SEND=');
    expect(JSON.parse(String(result.stdout).trim().split('\n')[1]!)).toMatchObject({
      success: false, worktreeBound: false, kickoffAccepted: false,
      kickoffError: expect.stringContaining('binding_missing'),
    });
  }, 40_000);

  it('rechecks the owner binding after the final live-profile wait', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--bot', 'Worker', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'must stay isolated', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_UNBIND_ON_SECOND_PROFILE: '1' });
    expect(result.status).toBe(1);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(JSON.parse(result.stdout.trim().split('\n')[1]!)).toMatchObject({
      success: false, worktreeBound: false, kickoffAccepted: false,
      kickoffError: expect.stringContaining('binding_missing'),
    });
  }, 40_000);

  it('rolls back the new worktree and store record when chat.create fails before a chatId', () => {
    const expectedPath = join(tempRoot, 'repo-wt-rollback-task');
    const result = run([
      '--bot', CREATOR, '--name', 'Rollback Task', '--worktree', repo, '--json-status',
    ], { BOTMUX_TEST_CREATE_CHAT_MODE: 'throw' });
    expect(result.status).toBe(1);
    expect(String(result.stdout)).toBe('');
    expect(String(result.stderr)).toContain('已清理新建 worktree');
    expect(existsSync(expectedPath)).toBe(false);
    expect(worktreeStore()[expectedPath]).toBeUndefined();
  }, 40_000);

  it('rolls back when chat.create returns no chatId despite a successful HTTP response', () => {
    const expectedPath = join(tempRoot, 'repo-wt-missing-chat-id');
    const result = run([
      '--bot', CREATOR, '--name', 'Missing Chat Id', '--worktree', repo, '--json-status',
    ], { BOTMUX_TEST_CREATE_CHAT_MODE: 'missing-id' });
    expect(result.status).toBe(1);
    expect(String(result.stdout)).toBe('');
    expect(String(result.stderr)).toContain('chat.create 未返回有效 chatId');
    expect(String(result.stderr)).toContain('已清理新建 worktree');
    expect(existsSync(expectedPath)).toBe(false);
    expect(worktreeStore()[expectedPath]).toBeUndefined();
  }, 40_000);

  it('retains and reports the registered worktree once chatId exists', () => {
    const expectedPath = join(tempRoot, 'repo-wt-preserved-task');
    const result = run([
      '--bot', CREATOR, '--bot', WORKER, '--name', 'Preserved Task', '--worktree', repo,
      '--kickoff-bot', WORKER, '--kickoff-prompt', 'start', '--json-status',
    ], { BOTMUX_TEST_PEER_BOT_OPEN_ID: 'ou_no_matching_configured_bot' });
    expect(result.status).toBe(1);
    const lines = String(result.stdout).trim().split('\n');
    expect(lines[0]).toBe('oc_cli_created');
    expect(JSON.parse(lines[1]!)).toMatchObject({
      success: false, chatCreated: true, chatId: 'oc_cli_created',
      worktreePath: expectedPath, worktreeBranch: 'wt/preserved-task',
    });
    expect(existsSync(expectedPath)).toBe(true);
    expect(worktreeStore()[expectedPath]).toMatchObject({ dir: expectedPath, branch: 'wt/preserved-task' });
    expect(String(result.stderr)).toContain('kickoff 消息发送失败');
  }, 40_000);

  it('fails owner preflight before creating either a chat or worktree', () => {
    const expectedPath = join(tempRoot, 'repo-wt-owner-preflight');
    const result = run([
      '--bot', CREATOR, '--name', 'Owner Preflight', '--worktree', repo,
      '--kickoff-prompt', 'wake the only bot', '--kickoff-as-owner', '--json-status',
    ]);
    expect(result.status).toBe(1);
    expect(String(result.stdout)).toBe('');
    expect(String(result.stderr)).toContain('未创建群或 worktree');
    expect(existsSync(expectedPath)).toBe(false);
    expect(worktreeStore()[expectedPath]).toBeUndefined();
  }, 40_000);

  it('requires a resolvable target display name for owner kickoff before any side effect', () => {
    const infoPath = join(dataDir, 'bots-info.json');
    const info = JSON.parse(readFileSync(infoPath, 'utf8'));
    for (const entry of info) {
      if (entry.larkAppId === WORKER) entry.botName = '';
    }
    writeFileSync(infoPath, JSON.stringify(info));
    const expectedPath = join(tempRoot, 'repo-wt-owner-nameless');
    const result = run([
      '--bot', CREATOR, '--bot', WORKER, '--name', 'Owner Nameless', '--worktree', repo,
      '--kickoff-bot', WORKER, '--kickoff-prompt', 'body', '--kickoff-as-owner',
    ]);
    expect(result.status).toBe(1);
    expect(String(result.stdout)).toBe('');
    expect(String(result.stderr)).toContain('准确显示名');
    expect(existsSync(expectedPath)).toBe(false);
    expect(Object.keys(worktreeStore())).toHaveLength(0);
  }, 40_000);

  it('rejects mutually exclusive directories before any side effect', () => {
    const result = run(['--bot', CREATOR, '--worktree', repo, '--working-dir', tempRoot]);
    expect(result.status).toBe(1);
    expect(String(result.stdout)).toBe('');
    expect(String(result.stderr)).toContain('互斥');
    expect(Object.keys(worktreeStore())).toHaveLength(0);
  });

  it('runs single-Bot owner kickoff without @ and with an inferred target', async () => {
    const configured = JSON.parse(readFileSync(botsPath, 'utf8'));
    configured.find((bot: any) => bot.larkAppId === CREATOR).allowedUsers = ['ou_different_allowed_user'];
    writeFileSync(botsPath, JSON.stringify(configured));
    const flowPath = join(tempRoot, 'owner-flow.jsonl');
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Owner Single', '--worktree', repo,
      '--kickoff-prompt', 'owner task body', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_BOT_COUNT: '1', BOTMUX_TEST_GROUP_FLOW_FILE: flowPath });
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner', 'send-as-owner']);
    // Preflight includes the known mention to validate the maximum final size;
    // the actual single-Bot send below deliberately omits it.
    expect(result.requests[0]).toMatchObject({
      text: 'owner task body', mentions: [{ botName: 'Creator', name: 'Creator' }],
    });
    expect(result.requests[1]).toMatchObject({
      chatId: 'oc_cli_created', text: 'owner task body', mentions: [],
      clientRequestId: 'create-group:oc_cli_created:kickoff-v1',
      expectedBinding: { larkAppId: CREATOR, workingDir: join(tempRoot, 'repo-wt-owner-single') },
    });
    expect(JSON.parse(result.stdout.trim().split('\n')[1]!)).toMatchObject({
      success: true, kickoffAccepted: true, kickoffMessageId: 'om_owner_kickoff',
      worktreePath: join(tempRoot, 'repo-wt-owner-single'), worktreeBranch: 'wt/owner-single',
      worktreeBound: true, worktreeBindingError: null,
    });
    const flow = readFileSync(flowPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const create = flow.find(row => row.method === 'POST' && row.path.endsWith('/im/v1/chats'));
    expect(create.body.user_id_list).toEqual(['ou_owner']);
    expect(create.body.user_id_list).not.toContain('ou_different_allowed_user');
    const transfer = flow.find(row => row.method === 'PUT' && /\/im\/v1\/chats\/[^/]+$/.test(row.path));
    expect(transfer.body).toMatchObject({ owner_id: 'ou_owner' });
  }, 40_000);

  it('uses a structured @ when the post-invite bot count is unknown', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Unknown Roster', '--worktree', repo,
      '--kickoff-prompt', 'uncertain roster body', '--kickoff-as-owner', '--json-status',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('Bot 数量回读不确定');
    expect(result.requests[1]).toMatchObject({
      action: 'send-as-owner', chatId: 'oc_cli_created',
      mentions: [{ botName: 'Creator', name: 'Creator' }],
    });
  }, 40_000);

  it('runs multi-Bot owner kickoff with bot:<display-name> instead of a creator self-send', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--bot', 'Worker', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'multi owner body', '--kickoff-as-owner', '--json-status',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner', 'send-as-owner']);
    expect(result.requests[1]).toMatchObject({
      chatId: 'oc_cli_created', text: 'multi owner body',
      mentions: [{ botName: 'Worker', name: 'Worker' }],
      clientRequestId: 'create-group:oc_cli_created:kickoff-v1',
      expectedBinding: { larkAppId: WORKER, workingDir: expect.any(String) },
    });
    // No creator @-kickoff went through Feishu's bot message endpoint.
    expect(result.stderr).not.toContain('CAPTURE_SEND=');
  }, 40_000);

  it('uses the target app live name when the cached bots-info name is stale', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--bot', 'Worker', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'live name body', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_LIVE_BOT_NAME: 'WorkerRenamed' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests[0]).toMatchObject({
      mentions: [{ botName: 'WorkerRenamed', name: 'WorkerRenamed' }],
    });
    expect(result.requests[1]).toMatchObject({
      action: 'send-as-owner', mentions: [{ botName: 'WorkerRenamed', name: 'WorkerRenamed' }],
    });
  }, 40_000);

  it('does not send when the target live name changes during creation', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--bot', 'Worker', '--worktree', repo,
      '--kickoff-bot', 'Worker', '--kickoff-prompt', 'rename race body', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_LIVE_BOT_NAME: 'Worker|WorkerChangedAgain' });
    expect(result.status).toBe(1);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(JSON.parse(result.stdout.trim().split('\n')[1]!)).toMatchObject({
      success: false, chatCreated: true, worktreeBound: true,
      kickoffError: 'kickoff_bot_display_name_changed_during_create',
    });
  }, 40_000);

  it('does not owner-send when owner transfer and readback both fail', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Owner Transfer Failure', '--worktree', repo,
      '--kickoff-prompt', 'body', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_TRANSFER_OWNER_MODE: 'fail' });
    expect(result.status).toBe(1);
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(JSON.parse(result.stdout.trim().split('\n')[1]!)).toMatchObject({
      success: false, chatCreated: true, worktreeBound: true,
      kickoffAccepted: false, kickoffError: expect.stringContaining('owner_membership_unconfirmed'),
    });
  }, 40_000);

  it('fails before chat/worktree when the creator cannot resolve the session owner union', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Owner Unresolved', '--worktree', repo,
      '--kickoff-prompt', 'body', '--kickoff-as-owner', '--json-status',
    ], true, { BOTMUX_TEST_OWNER_UNRESOLVED: '1' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(existsSync(join(tempRoot, 'repo-wt-owner-unresolved'))).toBe(false);
  }, 40_000);

  it('does not create a chat/worktree when the daemon denies owner authorization', async () => {
    const result = await runWithFakeStewardIpc([
      '--bot', 'Creator', '--name', 'Owner Denied', '--worktree', repo,
      '--kickoff-prompt', 'body', '--kickoff-as-owner', '--json-status',
    ], false);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('owner_not_authorized');
    expect(result.requests.map(request => request.action)).toEqual(['check-send-as-owner']);
    expect(existsSync(join(tempRoot, 'repo-wt-owner-denied'))).toBe(false);
  }, 40_000);
});
