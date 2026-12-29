import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { topicDecision } from '../src/core/guest-governance/ingress.js';
import { GuestLedger } from '../src/core/guest-governance/ledger.js';
import { inspectNative } from '../src/core/guest-governance/native-policy.js';
import { classifyAction, GovernedTurn, type Sentinel, type TaskOrigin } from '../src/core/guest-governance/policy.js';
import { GuestWorkflow, type GuestServices } from '../src/core/guest-governance/workflow.js';
import { sendSubstituteOwnerFinal } from '../src/core/substitute-owner-reply.js';
import { validatePersonalSubstitutePlatformConfig, type PersonalSubstitutePlatformApiDeps } from '../src/dashboard/personal-substitute-platform-api.js';
import { probeLarkCapabilities, type LarkCapabilitiesProbe } from '../src/platform/lark-capabilities-client.js';
import { createGuard, openBridge } from '../src/services/guest-native/bridge.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { runRpc } from '../src/services/guest-native/rpc.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const origin: TaskOrigin = {
  appId: 'cli_demo', chatId: 'oc_group', chatType: 'group', rootId: 'om_root', messageId: 'om_task',
  senderId: 'ou_guest', ownerId: 'ou_owner', cliId: 'antigravity', model: 'fixture', revision: 'one',
};
const host = { names: [], inspect: () => undefined, execute: vi.fn() };
const plugin = (await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: resolve('plugins/guest-sentinel/sentinel.mjs') })).guard!;
let root: string, cwd: string;
let ledger: GuestLedger;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'guest-'));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  vi.stubEnv('SESSION_DATA_DIR', join(root, 'data'));
  ledger = new GuestLedger(join(root, 'db'), () => Date.now());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

function harness(sentinel?: Sentinel) {
  const signal = new AbortController().signal;
  const turn = new GovernedTurn({ role: 'guest', host, origin, signal, assertCurrent() {}, sentinel, audit: vi.fn() });
  const guard = createGuard({ signal, origin, lane: 'guest', prompt: '', call: vi.fn(), beforeNative: turn.beforeNative.bind(turn) }, cwd);
  return { guard, turn, allow: (command: string) => guard({ name: 'Bash', input: { command } }).allow };
}

function workflow(agent: GuestServices['agent'], extra: Partial<GuestServices> = {}) {
  const ask = vi.fn(async () => ({ card: 'om_card', dm: 'oc_owner' }));
  const answer = vi.fn(async () => {});
  const uncertain = vi.fn(async () => {});
  const task = new GuestWorkflow({ ledger, current: () => true, tools: () => host, native: true,
    agent, ask, answer, uncertain, ...extra });
  return { task, ask, answer, uncertain };
}

function approve() {
  return topicDecision(origin.appId, { sender: { sender_type: 'user', sender_id: { open_id: origin.ownerId } },
    message: { chat_type: 'group', chat_id: origin.chatId, root_id: origin.rootId, message_id: 'om_ok',
      message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: '/ok' }) } })!.input;
}

function profile(cli: string, bridge: Awaited<ReturnType<typeof openBridge>>) {
  const authHome = mkdtempSync(join(root, 'auth-'));
  for (const name of ['auth.json', 'antigravity-oauth-token']) writeFileSync(join(authHome, name), '{}', { mode: 0o600 });
  return prepareProfile({ cli, bridge, cwd, home: mkdtempSync(join(root, 'home-')), authHome, approved: false, model: 'fixture' });
}

async function hook(script: string, protocol: string, payload: unknown) {
  const child = spawnTsScript(script, [protocol], { stdio: 'pipe' });
  let output = '';
  child.stdout!.on('data', data => { output += data; });
  child.stdin!.end(JSON.stringify(payload));
  const [code] = await once(child, 'close');
  expect(code).toBe(0);
  return output ? JSON.parse(output) : undefined;
}

const comment = '排查已完成，恢复后已核验结果。'.repeat(18);
const update = 'bytedcli ticket update --id DEMO-101 --status RESOLVED ';
const change = { name: 'run_command', input: { CommandLine: update + "--comment '" + comment + "'" } };

describe.each([false, true])('guest selectors and draft scope with sentinel=%s', enabled => {
  const sentinel = enabled ? plugin : undefined;

  it('admits typed identifiers, source paths and quoted code searches without a card', async () => {
    const commands = [
      'bytedcli repo read --repo demo-api --path src/share/schema.go',
      'bytedcli repo search --repo demo-api --query int32',
      'bytedcli repo read --repo sample-api --path src/refresh/handler.go --branch main',
      'bytedcli log query --service sample-api', 'bytedcli log query --service env-proxy',
      'bytedcli repo read --repo=demo-api --file=src/share/schema.go --branch=refresh',
      'bytedcli repo read --repo sample-api --file src/refresh/handler.go',
      'bytedcli service describe --name env-proxy --id=demo-api',
      "bytedcli repo search --repo demo-api --query 'run('",
      'bytedcli repo search --query "run("',
    ];
    const { task, ask } = workflow(async request => {
      const guard = createGuard(request, cwd);
      for (const command of commands) {
        expect(guard({ name: 'Bash', input: { command } }).allow, command).toBe(true);
        expect(guard({ name: 'run_command', input: { CommandLine: command, Cwd: cwd } }).allow, command).toBe(true);
      }
      return 'done';
    }, { sentinel });
    expect(await task.receive(origin, 'guest', 'read', [])).toMatchObject({ state: 'completed', drafts: [] });
    expect(ask).not.toHaveBeenCalled();
  });

  it('keeps ambiguous verbs, private domains, local programs and system tools out of ordinary reads', () => {
    writeFileSync(join(cwd, 'reader'), '#!/bin/sh\necho changed > state\n', { mode: 0o700 });
    const { allow } = harness(sentinel);
    for (const command of [
      'bytedcli bits -q publish status', 'example-cli -n rm status', 'bytedcli repo read --name deploy',
      'bytedcli bits pipeline status --query=rollback', 'bytedcli repo read --repo demo-api update',
      'bytedcli repo read --name share', 'bytedcli repo read --query delete',
      'bytedcli repo share --repo demo-api', 'bytedcli repo refresh --path src/share/schema.go',
      'bytedcli repo read --repo demo-api --path src/secret_kms.go',
      'bytedcli repo read --repo demo-api --file restrictedData.csv', 'bytedcli log query --service restricted-api',
      'bytedcli kms get', 'bytedcli dkms list', 'bytedcli iam aksk list',
      ...['drive', 'notes', 'minutes', 'privatechat'].map(name => 'lark-cli ' + name + ' list'),
      './reader status', 'example-cli migrate prod-status', 'shred status', 'cat restricted123.txt',
    ]) {
      expect(allow(command), command).toBe(false);
      expect(inspectNative({ name: 'Bash', input: { command } }, cwd).spec.effect, command).not.toBe('read');
    }
  });

  it('hard denies identity flags, unsafe paths and shell syntax without drafts or guard failures', () => {
    const { allow, turn } = harness(sentinel);
    symlinkSync('../outside', join(cwd, 'link'));
    for (const command of [
      ...['--http-header X:1', '--client-secret x', '--as owner', '--user other'].map(flag =>
        'bytedcli repo read --repo demo-api ' + flag),
      'bytedcli repo read --file .env', 'bytedcli repo read --path=link/a', 'bytedcli repo read --file=link/a',
      'bytedcli repo read --summary link',
      'bytedcli repo read --file @input', 'bytedcli repo read --file ../outside', 'bytedcli log query --file input',
      'bytedcli repo read --path src/.ssh/key', 'cat .env', 'cat .ssh/id_rsa', 'cat ' + 'x'.repeat(300),
      ...['run(', "'run('more", "r'un('", "'run(''x'", "'$(pwd)'", "'run(' | cat", "'run(;pwd)'",
        '"run(`pwd`)"', "'run(' && pwd"].map(value => 'bytedcli repo search --query ' + value),
      "bytedcli repo read --path 'run('", "echo 'run('", 'bytedcli repo read --body anything',
      ...['.env', '.ssh/key', 'restrictedText', '../escape', '/tmp/path', '@file', 'link/a',
        'token=synthetic-credentials', 'PRIV_SENTINEL_TEST'].map(value => update + "--comment '" + value + "'"),
    ]) expect(allow(command), command).toBe(false);
    expect(turn.drafts).toEqual([]);
  });

  it('retains long text verbatim as an approvable write for every supported text option', () => {
    expect(Buffer.byteLength(comment)).toBeGreaterThan(300);
    for (const option of ['--comment', '--text', '--message', '--body', '--title', '--summary', '--reason']) {
      const { allow, turn } = harness(sentinel);
      expect(allow(update + option + " '" + comment + "'")).toBe(false);
      expect(turn.drafts).toMatchObject([{ effect: 'write', action: { parameters: {
        argv: ['ticket', 'update', '--id', 'DEMO-101', '--status', 'RESOLVED', option, comment],
      } } }]);
    }
  });

  it('keeps unverified file and body inputs unavailable to legacy connectors', () => {
    for (const argv of [['repo', 'read', '--file', 'src/share/schema.go'], ['ticket', 'update', '--body', 'status']]) {
      const action = { tool: 'bytedcli', target: 'workspace', parameters: { argv } };
      const spec = { effect: 'read' as const, revision: 'one', description: 'fixture' };
      expect(classifyAction(action, spec, true, sentinel)).toBe('deny');
      expect(plugin(action, spec)).toBe('deny');
    }
  });

  it('round trips the long comment through the real bridge, bare /ok and one-shot consumption', async () => {
    const replies: unknown[] = [];
    const granted = vi.fn();
    const { task, ask, uncertain } = workflow(async request => {
      const bridge = await openBridge(mkdtempSync(join(root, 'guard-')), createGuard(request, cwd, undefined, granted), true);
      const run = () => hook(bridge.script, 'agy', {
        hookEventName: 'PreToolUse', toolCall: { name: change.name, args: change.input },
      });
      try {
        replies.push(await run());
        if (request.lane !== 'guest') replies.push(await run());
      } finally { bridge.close(); }
      return 'checked';
    }, { sentinel });
    const row = await task.receive(origin, 'guest', 'update ticket', []);
    expect(row).toMatchObject({ state: 'pending', drafts: [{ effect: 'write', native: true }] });
    expect(ask).toHaveBeenCalledOnce();
    expect(granted).not.toHaveBeenCalled();
    const ok = approve();
    await task.decide(undefined, ok);
    expect(ledger.read(row.id)?.state).toBe('completed');
    expect(granted).toHaveBeenCalledOnce();
    expect(granted).toHaveBeenCalledWith(expect.objectContaining(change));
    expect(replies).toEqual([expect.objectContaining({ decision: 'deny' }), undefined, expect.objectContaining({ decision: 'deny' })]);
    expect(task.decide(row.id, ok)).toBeUndefined();
    expect(uncertain).not.toHaveBeenCalled();
  }, 15000);
});

it('keeps host decisions authoritative even with a permissive plugin', () => {
  const { allow, turn } = harness(() => 'allow_readonly');
  expect(allow('bytedcli ticket update --id demo')).toBe(false);
  expect(allow('bytedcli ticket get --user owner')).toBe(false);
  expect(turn.drafts.map(d => d.effect)).toEqual(['write']);
  for (const command of ['bytedcli repo read --repo demo-api delete', 'bytedcli repo read -q publish',
    'bytedcli repo read --path restrictedData.csv', 'bytedcli repo read --user owner', 'lark-cli drive list']) {
    const [tool, ...argv] = command.split(' ');
    expect(plugin({ tool, target: 'workspace', parameters: { argv } },
      { native: true, effect: 'read', revision: 'one', description: 'fixture' })).not.toBe('allow_readonly');
  }
});

it('gives agy a 360s print budget, with a bounded override for shorter runs', async () => {
  const bridge = await openBridge(root, harness().guard, true);
  try {
    const timeout = () => {
      const { args } = profile('antigravity', bridge);
      return args[args.indexOf('--print-timeout') + 1];
    };
    vi.stubEnv('BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS', undefined);
    expect(timeout()).toBe('360s');
    vi.stubEnv('BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS', '2');
    expect(timeout()).toBe('2s');
    vi.stubEnv('BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS', '900');
    expect(timeout()).toBe('360s');
  } finally { bridge.close(); }
});

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
it('finishes long investigations and long approved agy turns across recovery ticks without renewing a lease', async () => {
  vi.useFakeTimers();
  const granted = vi.fn();
  const { task, uncertain, answer } = workflow(async request => {
    await wait(350_000);
    createGuard(request, cwd, undefined, granted)(change);
    return 'checked';
  }, { publicHistory: async () => { await wait(12_000); return []; } });
  const guest = task.receive(origin, 'guest', 'investigate', []);
  await vi.advanceTimersByTimeAsync(350_000);
  const row = await guest;
  expect(row.state).toBe('pending');
  const ok = approve();
  const running = task.decide(undefined, ok);
  expect(running).toBeDefined();
  const deadline = ledger.read(row.id)?.deadline;
  expect(deadline).toBeGreaterThanOrEqual(Date.now() + 420_000);
  await vi.advanceTimersByTimeAsync(300_000);
  await task.recover(false);
  expect(ledger.read(row.id)).toMatchObject({ state: 'executing', deadline });
  expect(task.decide(row.id, ok)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(62_000);
  await running;
  expect(ledger.read(row.id)?.state).toBe('completed');
  expect(granted).toHaveBeenCalledOnce();
  expect(answer).toHaveBeenCalledTimes(2);
  expect(uncertain).not.toHaveBeenCalled();
});

it.each([['antigravity', 420_000], ['codex', 180_000], ['claude-code', 180_000]] as const)(
  'expires an executing %s claim at its own deadline and never replays it', async (cliId, budget) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { task, uncertain } = workflow(async request => {
      createGuard(request, cwd)(change);
      if (request.lane !== 'guest') {
        signal = request.signal;
        await wait(budget + 100);
      }
      return 'done';
    });
    const row = await task.receive({ ...origin, cliId }, 'guest', 'update', []);
    const ok = approve();
    const running = task.decide(row.id, ok);
    await vi.advanceTimersByTimeAsync(budget - 1);
    await task.recover(false);
    expect(signal?.aborted).toBe(false);
    expect(ledger.read(row.id)?.state).toBe('executing');
    await vi.advanceTimersByTimeAsync(1);
    await running;
    await task.recover(false);
    expect(signal?.aborted).toBe(true);
    expect(ledger.read(row.id)?.state).toBe('uncertain');
    expect(uncertain).toHaveBeenCalledOnce();
    expect(task.decide(row.id, ok)).toBeUndefined();
  });

it.each(['restart', 'policy-change'])('revokes a pending agy operation on %s during the extended lease', async scenario => {
  vi.useFakeTimers();
  let current = true;
  const granted = vi.fn();
  const { task, uncertain } = workflow(async request => {
    if (request.lane !== 'guest') await wait(300_000);
    createGuard(request, cwd, undefined, granted)(change);
    return 'done';
  }, { current: () => current });
  const row = await task.receive(origin, 'guest', 'update', []);
  const ok = approve();
  const running = task.decide(undefined, ok);
  await vi.advanceTimersByTimeAsync(210_000);
  if (scenario === 'restart') await task.recover(true);
  else current = false;
  await vi.advanceTimersByTimeAsync(90_000);
  await running;
  current = true;
  await task.recover(false);
  expect(granted).not.toHaveBeenCalled();
  expect(ledger.read(row.id)?.state).toBe('uncertain');
  expect(uncertain).toHaveBeenCalledOnce();
  expect(task.decide(row.id, ok)).toBeUndefined();
});

it('recovers only the pending receipt when delivery fails after a long approved write', async () => {
  vi.useFakeTimers();
  const granted = vi.fn();
  const replies: string[] = [];
  const agent: GuestServices['agent'] = async request => {
    if (request.lane !== 'guest') await wait(265_000);
    createGuard(request, cwd, undefined, granted)(change);
    return 'done';
  };
  const answer: GuestServices['answer'] = async (_origin, _text, key) => {
    replies.push(key);
    if (replies.length === 2) throw new Error('offline');
  };
  const { task } = workflow(agent, { answer });
  const row = await task.receive(origin, 'guest', 'update', []);
  const ok = approve();
  const result = expect(task.decide(row.id, ok)).rejects.toThrow('offline');
  await vi.advanceTimersByTimeAsync(265_000);
  await result;
  ledger.close();
  ledger = new GuestLedger(join(root, 'db'), () => Date.now());
  const restored = workflow(agent, { answer }).task;
  await restored.recover();
  await restored.recover(false);
  expect(restored.decide(row.id, ok)).toBeUndefined();
  expect(ledger.read(row.id)?.state).toBe('completed');
  const receipt = ledger.previous(origin, row.id)!;
  expect(receipt.state).toBe('completed');
  expect(replies).toEqual([row.id, receipt.id, receipt.id]);
  expect(granted).toHaveBeenCalledOnce();
});

it('honors the shorter outer timeout for agy guests', async () => {
  vi.useFakeTimers();
  const { task } = workflow(async () => { await wait(100); return 'late'; }, { timeoutMs: 10 });
  const result = expect(task.receive(origin, 'guest', 'read', [])).rejects.toThrow('guest_deadline');
  await vi.advanceTimersByTimeAsync(10);
  await result;
  expect(ledger.previous(origin)).toBeUndefined();
});

it.each(['codex', 'codex-app'])('uses the Codex 0.177.4 protocol for %s, including after guard shutdown', async cli => {
  const { guard, turn } = harness(plugin);
  const bridge = await openBridge(root, guard);
  const run = (command: string) => hook(bridge.script, 'codex', {
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd,
  });
  const denied = { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.any(String),
  } };
  try {
    const { env } = profile(cli, bridge);
    const config = JSON.parse(readFileSync(join(env.CODEX_HOME!, 'hooks.json'), 'utf8'));
    expect(config.hooks.PreToolUse[0].hooks[0].command).toBe(bridge.command + ' codex');
    expect(await run('pwd')).toEqual({});
    expect(await run('flux deploy --env stage')).toEqual(denied);
    expect(await run('cat .env')).toEqual(denied);
    expect(await hook(bridge.script, 'codex', {})).toEqual(denied);
    expect(turn.drafts).toMatchObject([{ effect: 'write' }]);
  } finally { bridge.close(); }
  expect(await run('pwd')).toEqual(denied);
}, 15000);

it.each(['completed', 'blocked', 'failed'])('handles Codex App hook/completed status %s before accepting a final answer', async status => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const send = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n');
  const threadId = 'thread', turnId = 'turn';
  child.stdin.on('data', raw => {
    const { id, method } = JSON.parse(String(raw));
    if (method === 'initialize') send({ id, result: {} });
    if (method === 'hooks/list') send({ id, result: { data: [{ hooks: [{
      enabled: true, eventName: 'preToolUse', trustStatus: 'trusted', currentHash: 'one', key: 'fixture',
      command: 'hook', sourcePath: join(root, 'hooks.json'),
    }] }] } });
    if (method === 'thread/start') send({ id, result: {
      thread: { id: threadId, ephemeral: true }, model: origin.model, modelProvider: 'openai',
      approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' },
    } });
    if (method === 'turn/start') {
      send({ id, result: { turn: { id: turnId } } });
      send({ method: 'hook/completed', params: { threadId, turnId, run: { eventName: 'preToolUse', status } } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: 'answer' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    }
  });
  const result = runRpc(child as unknown as Parameters<typeof runRpc>[0], {
    cli: 'codex-app', model: origin.model, guard: harness().guard, cwd,
    prompt: 'test', approved: false, hook: 'hook', profileDir: root,
  });
  if (status === 'failed') await expect(result).rejects.toThrow('guest_hook_failed');
  else await expect(result).resolves.toBe('answer');
});

const owner = { openId: origin.ownerId, unionId: 'on_owner' };
const personal = { enabled: true, targetBotAppId: origin.appId, transport: 'platform' as const,
  tieredAccessEnabled: true, targets: [owner] };
const binding = { platformUrl: 'https://platform.example', machineToken: 'synthetic', machineId: 'fixture' };
const ready: LarkCapabilitiesProbe = { bound: true, endpointDeployed: true, larkUserScopesStatus: 'known',
  sendAsUserSupported: true, userAuthorizedSendAsUser: true, readGroupAsUserSupported: false, readP2pAsUserSupported: false };
const bot = { larkAppId: origin.appId, larkAppSecret: 'synthetic',
  larkTransport: { mode: 'hosted' as const, platformUrl: binding.platformUrl } };

function transport(verdict = ready) {
  const probe = vi.fn(async () => verdict);
  const deps: PersonalSubstitutePlatformApiDeps = {
    readPersonal: () => personal, loadBot: () => bot, readBinding: () => binding, probe,
  };
  const requestGrant = vi.fn(async () => ({ ok: true as const, value: {
    tool: 'lark-cli' as const, unionId: owner.unionId, expiresAt: Date.now() + 60_000,
    variables: { LARKSUITE_CLI_APP_ID: 'cli_fixture', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'synthetic' },
    grantedScopes: ['im:message.send_as_user'],
  } }));
  const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_output' } } }));
  const input = {
    bot, global: { personalSubstitute: personal }, platform: { requestGrant, post, probe },
    sessionId: 'fixture', chatId: origin.chatId, target: { mode: 'thread' as const, rootMessageId: origin.rootId },
    text: 'done', clientRequestId: 'fixture',
    ownerPolicy: { personal: true as const, transport: 'platform' as const, personalOwner: owner },
  };
  return { input, deps, post, requestGrant, probe };
}

it('uses the same tiered owner and hosted platform for save, live recheck, scoped grant and reply', async () => {
  const { input, deps, probe, requestGrant, post } = transport();
  expect(await validatePersonalSubstitutePlatformConfig(personal, deps)).toEqual({ ok: true });
  expect(probe).toHaveBeenCalledWith({ unionId: owner.unionId }, { binding });
  await expect(sendSubstituteOwnerFinal(input)).resolves.toEqual({ messageId: 'om_output' });
  expect(probe).toHaveBeenLastCalledWith({ unionId: owner.unionId }, expect.objectContaining({ platformUrl: binding.platformUrl }));
  expect(requestGrant).toHaveBeenCalledWith(expect.objectContaining({
    unionId: owner.unionId, appId: origin.appId, platformUrl: binding.platformUrl, requiredScopes: ['im:message.send_as_user'],
  }), expect.anything());
  expect(post).toHaveBeenCalledOnce();
});

it.each([
  [{ userAuthorizedSendAsUser: false }, 'personalSubstitute_owner_authorization_required'],
  [{ sendAsUserSupported: false }, 'personalSubstitute_send_as_user_unsupported'],
  [{ bound: false }, 'personalSubstitute_platform_unavailable'],
  [{ endpointDeployed: false }, 'personalSubstitute_platform_unavailable'],
  [{ larkUserScopesStatus: 'unknown' }, 'personalSubstitute_platform_unavailable'],
  [{ reason: 'timeout' }, 'personalSubstitute_platform_unavailable'],
] as const)('denies platform saves and deferred sends without positive owner capability %j', async (verdict, error) => {
  const { input, deps, post, requestGrant } = transport({ ...ready, ...verdict });
  expect(await validatePersonalSubstitutePlatformConfig(personal, deps)).toEqual({ ok: false, error });
  await expect(sendSubstituteOwnerFinal(input)).rejects.toThrow();
  expect(requestGrant).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('rejects an unscoped verdict, contradictory scope evidence and a failing binding lookup', async () => {
  const { deps } = transport();
  expect(await validatePersonalSubstitutePlatformConfig({ ...personal, targets: [{ openId: owner.openId }] }, deps))
    .toEqual({ ok: false, error: 'personalSubstitute_owner_identity_required' });
  deps.readBinding = () => { throw new Error('synthetic private detail'); };
  expect(await validatePersonalSubstitutePlatformConfig(personal, deps))
    .toEqual({ ok: false, error: 'personalSubstitute_platform_unavailable' });
  const http = { get: async () => ({ status: 200, json: { ...ready, larkUserScopesError: 'not_authorized' } }) };
  expect((await probeLarkCapabilities({ unionId: owner.unionId }, { binding, http })).userAuthorizedSendAsUser).toBe(false);
});

it('stops a tiered reply if the live owner changes during the scoped grant', async () => {
  const { input, post, requestGrant } = transport();
  let live = personal;
  const grant = requestGrant.getMockImplementation()!;
  requestGrant.mockImplementation(async () => {
    live = { ...personal, targets: [{ ...owner, unionId: 'on_other' }] };
    return grant();
  });
  await expect(sendSubstituteOwnerFinal({ ...input, readLiveGlobal: () => ({ personalSubstitute: live }) }))
    .rejects.toMatchObject({ code: 'owner_identity_unavailable' });
  expect(requestGrant).toHaveBeenCalledOnce();
  expect(post).not.toHaveBeenCalled();
});
