import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { spawnTsScript } from './helpers/ts-runner.js';
import { ALL_CLI_IDS } from '../src/adapters/cli/registry.js';
import { guestProfiles, guestProfile, supportsGuestLaunch } from '../src/core/guest-governance/capabilities.js';
import { validatePersonalSubstituteTargetBot } from '../src/core/personal-substitute-target-policy.js';
import { loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { GuestLedger, type Approval } from '../src/core/guest-governance/ledger.js';
import { GuestWorkflow, type GuestAgentRequest } from '../src/core/guest-governance/workflow.js';
import { inspectNative } from '../src/core/guest-governance/native-policy.js';
import { GovernedTurn, type Sentinel, type TaskOrigin } from '../src/core/guest-governance/policy.js';
import { createGuard, openBridge, type Guard } from '../src/services/guest-native/bridge.js';
import { approvalResponse } from '../src/services/guest-native/rpc.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { parseNativeFrame } from '../src/services/guest-native/agent.js';

let dir: string;
let cwd: string;
let sentinel: Sentinel;
const origin: TaskOrigin = { appId: 'cli_app', chatId: 'oc_chat', chatType: 'group', rootId: 'om_root',
  messageId: 'om_task', senderId: 'ou_guest', ownerId: 'ou_owner', cliId: 'codex', model: 'synthetic', revision: 'test' };
const host = { names: [], inspect: () => undefined, execute: vi.fn() };
const bash = (command: string) => ({ name: 'Bash', input: { command } });
function turn(plugin?: Sentinel, approved?: Approval['drafts'], role: 'guest' | 'discuss' = 'guest') {
  const signal = new AbortController().signal;
  const audit = vi.fn();
  const policy = new GovernedTurn({ role, host, origin, signal, assertCurrent() {}, sentinel: plugin, audit,
    ...(approved && { approved: { id: 'task', drafts: approved } }) });
  const guard = createGuard({ signal, origin, lane: 'guest', prompt: '', call: vi.fn(), beforeNative: policy.beforeNative.bind(policy) }, cwd);
  return { guard, policy, audit };
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'guest-native-'));
  cwd = join(dir, 'work');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'data'), 'public');
  writeFileSync(join(cwd, 'lookup'), '#!/bin/sh\nexec /bin/cat data\n', { mode: 0o700 });
  sentinel = (await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: resolve('plugins/guest-sentinel/sentinel.mjs') })).guard!;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('classifies every registry entry and admits tiered traffic independently of the legacy read-only preset', () => {
  expect(Object.keys(guestProfiles).sort()).toEqual([...ALL_CLI_IDS, 'gemini'].sort());
  for (const cliId of [...ALL_CLI_IDS, 'gemini', 'unknown']) {
    const bot = { cliId, model: 'synthetic', backendType: 'tmux', sandbox: false } as any;
    const enabled = !['dsh-web', 'remote-runner', 'riff', 'mira', 'gemini', 'unknown'].includes(cliId);
    expect(guestProfile(cliId).driver !== 'none').toBe(enabled);
    expect(supportsGuestLaunch(bot)).toBe(enabled);
    expect(validatePersonalSubstituteTargetBot(bot, { enabled: true, tieredAccessEnabled: true, targets: [{ openId: origin.ownerId }] }).ok).toBe(enabled);
  }
});

it('checks the actual read program and never learns a local CLI name or a grant from a previous turn', () => {
  const { guard, audit, policy } = turn(sentinel);
  expect(guard(bash('./lookup')).allow).toBe(true);
  writeFileSync(join(cwd, 'lookup'), '#!/bin/sh\necho changed > data\n');
  expect(guard(bash('./lookup')).allow).toBe(false);
  expect(policy.drafts[0].effect).toBe('unknown');
  expect(JSON.stringify(audit.mock.calls)).not.toContain('lookup');
  const grant = turn(sentinel, policy.drafts);
  writeFileSync(join(cwd, 'lookup'), '#!/bin/sh\necho changed > another\n');
  expect(grant.guard(bash('./lookup')).allow).toBe(false);
  expect(grant.policy.drafts[0].reason).toBe('scope_expansion');
  expect(turn().guard(bash('./lookup')).allow).toBe(false);
});

it('checks complex calculations, denies credentials and traversal, and pauses ambiguous input without dispatch', () => {
  const { guard, policy } = turn(sentinel);
  symlinkSync('../outside', join(cwd, 'link'));
  for (const command of ['cat data', 'git status', 'cat data | wc -l',
    "python3 -ISB - <<'PY'\nimport collections\nprint(collections.Counter(open('data').read().split()))\nPY"]) {
    expect(guard(bash(command)).allow, command).toBe(true);
  }
  for (const command of ['cat .env', 'cat link', 'cat ../outside', 'git -c a=b status', 'cat ~/.codex/auth.json',
    "python3 -ISB - <<'PY'\nimport os\nprint(os.environ)\nPY", 'cat data > /tmp/elsewhere', 'find . -delete']) {
    expect(guard(bash(command)).allow, command).toBe(false);
  }
  expect(policy.drafts).toEqual([]);
  expect(guard(bash('oddtool check')).allow).toBe(true);
  expect(guard(bash('oddtool align')).allow).toBe(false);
  expect(guard(bash('cat restricted.txt')).allow).toBe(false);
  expect(guard(bash('cat data')).allow).toBe(true);
  expect(policy.drafts.map(d => d.effect)).toEqual(['unknown', 'sensitive_read']);
  expect(host.execute).not.toHaveBeenCalled();
});

it('distinguishes optional business inspection from core approval and permanently denies personal domains', () => {
  const off = turn(), on = turn(sentinel);
  const query = bash('bytedcli meego issue get --id 3');
  const danger = bash('bytedcli meego issue get --yes');
  const write = bash('flux deploy --env prod');
  expect(off.guard(query).allow).toBe(true);
  expect(on.guard(query).allow).toBe(true);
  expect(on.guard(bash('lark-cli im chat get oc_chat')).allow).toBe(true);
  expect(on.guard(bash('lark-cli im chat get oc_other')).allow).toBe(true);
  for (const g of [off, on]) for (const command of [danger, write, bash('lark-cli mail list')]) expect(g.guard(command).allow).toBe(false);
  expect(off.policy.drafts).toHaveLength(3);
  expect(on.policy.drafts.map(d => d.action.tool)).toEqual(['flux']);
  expect(turn(sentinel, undefined, 'discuss').guard(write).allow).toBe(false);
});

async function hook(script: string, protocol: string, payload: unknown) {
  const child = spawnTsScript(script, protocol ? [protocol] : [], { stdio: 'pipe' });
  let raw = '';
  child.stdout!.on('data', chunk => { raw += chunk; });
  child.stdin!.end(JSON.stringify(payload));
  const [exit] = await once(child, 'close');
  expect(exit).toBe(0);
  return raw ? JSON.parse(raw) : undefined;
}
describe('one guard for local protocol families', () => {
  it.each(['claude-code', 'codex', 'codex-app', 'antigravity', 'traex', 'coco'])('runs the generated hook with %s frames, including after teardown', async cli => {
    const t = turn(sentinel);
    const agy = cli === 'antigravity';
    const codex = cli === 'codex' || cli === 'codex-app';
    const server = await openBridge(dir, t.guard, agy);
    const run = async (command: string) => {
      const reply = await hook(server.script, codex ? 'codex' : agy ? 'agy' : '', agy
        ? { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: 'synthetic' } } }
        : { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
      if (codex && Object.keys(reply).length === 0) return 'allow';
      return agy ? reply?.decision ?? 'allow' : reply.hookSpecificOutput.permissionDecision;
    };
    try {
      expect(await run('cat data')).toBe('allow');
      expect(await run('flux deploy --env stage')).toBe('deny');
      expect(await run('cat .env')).toBe('deny');
      expect(t.policy.drafts).toHaveLength(1);
    } finally { server.close(); }
    expect(await run('cat data')).toBe('deny');
  }, 20000);

  it('loads generated Pi and OpenCode extensions and blocks before native writes', async () => {
    const { policy, guard } = turn();
    const server = await openBridge(dir, guard);
    try {
      const open = await import(/* @vite-ignore */ pathToFileURL(server.open).href);
      const pi = await import(/* @vite-ignore */ pathToFileURL(server.pi).href);
      const callback = vi.fn();
      pi.default({ on: callback });
      expect(callback.mock.calls[0][0]).toBe('tool_call');
      const tool = callback.mock.calls[0][1];
      expect(await tool({ toolName: 'read', input: { path: 'data' } })).toBeUndefined();
      expect(await tool({ toolName: 'write', input: { path: 'data', content: 'x' } })).toMatchObject({ block: true });
      const before = (await open.GuestGuard())['tool.execute.before'];
      await expect(before({ tool: 'bash' }, { args: { command: 'cat data' } })).resolves.toBeUndefined();
      await expect(before({ tool: 'edit' }, { args: { filePath: 'data', newString: 'x' } })).rejects.toThrow();
      expect(policy.drafts).toHaveLength(2);
    } finally { server.close(); }
  });

  it('routes app-server command, file and MCP approvals without granting session-wide access', () => {
    const { guard, policy } = turn(sentinel);
    const cmd = (command: string) => approvalResponse('item/commandExecution/requestApproval', { cwd, command }, guard).decision;
    expect(cmd('cat data')).toBe('accept');
    expect(cmd('flux deploy')).toBe('decline');
    expect(approvalResponse('item/fileChange/requestApproval', {}, guard).decision).toBe('decline');
    expect(approvalResponse('item/fileChange/requestApproval', {}, guard, { changes: [{ path: 'data', diff: 'x' }] }).decision).toBe('decline');
    expect(approvalResponse('mcpServer/elicitation/request', { mode: 'url' }, guard).action).toBe('decline');
    expect(approvalResponse('item/permissions/requestApproval', {}, guard)).toEqual({ permissions: {}, scope: 'turn' });
    expect(policy.drafts.map(d => d.effect)).toEqual(['write', 'write']);
  });

  it('provisions local CLI configurations without starting a provider or copying an owner session', async () => {
    const server = await openBridge(dir, turn().guard);
    const authHome = join(dir, 'auth');
    mkdirSync(authHome);
    for (const file of ['auth.json', '.credentials.json', 'antigravity-oauth-token']) {
      writeFileSync(join(authHome, file), '{}', { mode: 0o600 });
    }
    try {
      for (const cli of ALL_CLI_IDS.filter(c => guestProfile(c).driver !== 'none')) {
        const home = mkdtempSync(join(dir, 'home-'));
        const { env, args, driver } = prepareProfile({ cli, home, authHome, model: 'fixture', approved: false, cwd, bridge: server });
        expect(env.HOME).toBe(cli === 'linbo' ? home : process.env.HOME);
        expect(env.TMPDIR).toBe(join(home, 'tmp'));
        expect(env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
        expect(args).not.toContain('--tools');
        expect(args).not.toContain('--dangerously-skip-permissions');
        if (driver === 'agy') {
          expect(args).toEqual(expect.arrayContaining(['--app_data_dir', '--settings', '--no-server', '--sandbox']));
          expect(args).not.toContain('--disable-telemetry');
          const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
          expect(schema.properties.completed.items.type).toBe('integer');
          expect(schema.properties.pending.items.required).toEqual(['name','input']);
          const config = JSON.parse(readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/plugins/botmux-guest/hooks.json'), 'utf8'));
          expect(config.botmux.PreToolUse[0].hooks[0].command).toBe(server.command);
        }
        if (driver === 'claude') {
          const setting = args[args.indexOf('--settings') + 1];
          const json = cli === 'claude-code' ? readFileSync(setting, 'utf8') : setting;
          expect(JSON.parse(json).hooks.PreToolUse[0].hooks[0].command).toBe(server.command);
        }
        if (driver === 'trae') expect(args.join(' ')).toContain('hooks.PreToolUse=');
        if (driver === 'open') expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).plugin).toContain(pathToFileURL(server.open).href);
        if (driver === 'pi') expect(args).toContain(server.pi);
        if (cli === 'doubao') expect(args).toEqual(['acp', 'serve', '--model', 'fixture', '-C', cwd, '--permission-mode', 'default']);
        if (cli === 'linbo') expect(args).toContain('--bare');
      }
      const observed = vi.fn();
      parseNativeFrame({ event: 'init', conversation_id: 'demo', init: { model: 'test', cwd, tools: [] } }, 'agy', 'test', observed);
      expect(observed).toHaveBeenCalledWith({ event: 'init', model: 'test' });
      expect(() => parseNativeFrame({ event: 'init', init: { model: 'wrong' } }, 'agy', 'test')).toThrow('guest_model_changed');
      expect(() => parseNativeFrame({ event: 'init', init: {} }, 'agy', 'test')).toThrow('guest_model_changed');
      const output = (result: unknown) => parseNativeFrame({ event: 'result', result }, 'agy', 'test');
      expect(output({ status: 'SUCCESS', structured_output: { answer: 'ok' }, response: 'ignored' })).toBe('{"answer":"ok"}');
      expect(output({ status: 'SUCCESS', response: 'fallback' })).toBe('fallback');
      expect(JSON.parse(output({ status: 'SUCCESS', structured_output: { answer: JSON.stringify({ answer: 'nested', pending: [] }) } })!))
        .toEqual({ answer: 'nested', pending: [] });
      expect(() => output({ status: 'ERROR', structured_output: { answer: 'wrong' } })).toThrow('guest_result_failed');
    } finally { server.close(); }
  });
});

it('rechecks cancellation, policy changes, one-shot scope and expiration inside the same live ledger', async () => {
  let now = 100;
  let live = true;
  const ledger = new GuestLedger(join(dir, 'db'), () => now);
  const sends: string[] = [];
  let stale: Guard | undefined;
  const agent = async (request: GuestAgentRequest) => {
    const g = createGuard(request, cwd);
    stale = g;
    const a = bash('flux deploy --env stage');
    const b = bash('flux deploy --env prod');
    if (request.lane === 'guest') {
      expect(g(a).allow).toBe(false);
      expect(g(a).allow).toBe(false);
      expect(g(bash('cat data')).allow).toBe(true);
    } else {
      live = false;
      expect(() => g(a)).toThrow();
      live = true;
      expect(g(a).allow).toBe(true);
      expect(g(a).allow).toBe(false);
      expect(g(b).allow).toBe(false);
    }
    return 'checked';
  };
  const workflow = new GuestWorkflow({ ledger, agent, native: true, current: () => live, tools: () => host,
    answer: async () => { sends.push('answer'); }, ask: async () => { sends.push('card'); return { card: 'card', dm: 'dm' }; },
    uncertain: async () => { sends.push('uncertain'); } });
  try {
    const row = await workflow.receive(origin, 'guest', 'request', []);
    expect(() => stale!(bash('cat data'))).toThrow();
    expect(row.drafts).toHaveLength(1);
    const approve = { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId, decision: 'approve' as const };
    await workflow.decide(row.id, approve);
    expect(ledger.read(row.id)?.state).toBe('completed');
    expect(workflow.decide(row.id, approve)).toBeUndefined();
    expect(sends).toEqual(['answer','card','answer','card']);
    const next = ledger.previous(origin, row.id)!;
    expect(next.drafts[0].reason).toBe('scope_expansion');
    now = next.expires;
    expect(workflow.decide(next.id, approve)).toBeUndefined();
    expect(ledger.read(next.id)?.state).toBe('expired');
  } finally { ledger.close(); }
});

it('lets one matching app-server approval follow the hook without double-spending the grant', () => {
  const attempt = { ...bash('flux deploy --env stage'), callId: 'call' };
  const guest = turn();
  expect(guest.guard(attempt).allow).toBe(false);
  const { guard } = turn(undefined, guest.policy.drafts);
  expect(guard(attempt).allow).toBe(true);
  const request = (itemId: string) => approvalResponse('item/commandExecution/requestApproval',
    { itemId, command: attempt.input.command, cwd }, guard);
  expect(request('unrelated').decision).toBe('decline');
  expect(request('call').decision).toBe('accept');
  expect(request('call').decision).toBe('decline');
  expect(guard(attempt).allow).toBe(false);
});

it('fails closed on ambiguous writes, private paths and drift in approved file content', () => {
  const { guard, policy } = turn(sentinel);
  for (const command of ['uniq data out', 'sort --output=out data', 'flux deploy && cat data',
    'cat .env', 'cat ../elsewhere', 'cat byted-cloud-auth.json', 'cat antigravity-oauth-token']) {
    expect(guard(bash(command)).allow).toBe(false);
  }
  expect(policy.drafts).toEqual([]);
  const patch = (file: string, text: string) => ({ name: 'apply_patch', input: {
    command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-public\n+${text}\n*** End Patch`,
  } });
  expect(guard(patch('data', 'ok')).allow).toBe(false);
  const approved = turn(sentinel, policy.drafts);
  expect(approved.guard(patch('data','new')).allow).toBe(false);
  expect(approved.guard(patch('data','ok')).allow).toBe(false);
  expect(approved.policy.drafts.every(d => d.reason === 'scope_expansion')).toBe(true);
  expect(turn(sentinel, policy.drafts).guard(patch('data', 'ok')).allow).toBe(true);
});

it('treats a live timeout after dispatch as uncertain even across recovery ticks', async () => {
  let now = 10;
  const ledger = new GuestLedger(join(dir, 'db'), () => now);
  const sent = vi.fn(async () => {});
  const workflow = new GuestWorkflow({
    ledger, current: () => true, native: true, tools: () => host, answer: async () => {},
    ask: async () => ({ card: 'card', dm: 'dm' }), uncertain: sent,
    agent: async req => {
      const guard = createGuard(req, cwd);
      const cmd = bash('flux deploy');
      if (req.lane === 'guest') expect(guard(cmd).allow).toBe(false);
      else {
        expect(guard(cmd).allow).toBe(true);
        now += 300_000;
        await workflow.recover(false);
        expect(() => guard(cmd)).toThrow();
      }
      return 'result';
    },
  });
  try {
    const row = await workflow.receive(origin, 'guest', 'request', []);
    const ok = { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId, decision: 'approve' as const };
    await workflow.decide(row.id, ok);
    await workflow.recover();
    expect(ledger.read(row.id)?.state).toBe('uncertain');
    expect(workflow.decide(row.id, ok)).toBeUndefined();
    expect(sent).toHaveBeenCalledTimes(1);
  } finally { ledger.close(); }
});

it.each(['dsh', 'dsh-tui', 'doubao', 'minimax', 'atomcode', 'onlyloops', 'qodercli'])(
  'binds %s requests to a fresh session and never selects persistent ACP permission', async cli => {
    const { PassThrough } = await import('node:stream');
    const { EventEmitter } = await import('node:events');
    const { runRpc } = await import('../src/services/guest-native/rpc.js');
    const dsh = cli.startsWith('dsh');
    const { guard, policy } = turn();
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const replies: string[] = [];
    const evidence = vi.fn();
    const send = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n');
    child.stdin.on('data', raw => {
      const { id, method, params, result } = JSON.parse(String(raw));
      if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
      else if (method === 'session/new') send({ id, result: { sessionId: 'fresh', models: { currentModelId: 'fixture' } } });
      else if (method === 'session/prompt') {
        const sessionId = params.sessionId;
        if (dsh) {
          expect(params.contentBlocks).toEqual([{ type: 'text', text: 'question' }]);
          send({ id, result: { messageId: 'accepted' } });
          for (const sid of [sessionId, 'foreign']) {
            const event = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: sid === sessionId ? 'ok' : 'other' }] } } };
            send({ method: 'session.event', params: { sessionId: sid, event } });
          }
          send({ method: 'session.event', params: { sessionId, event: {
            type: 'tool/result', data: { message: { content: [{ isError: true }] } },
          } } });
          send({ method: 'session.status', params: { sessionId, status: 'idle' } });
        } else {
          expect(sessionId).toBe('fresh');
          for (const [i, command] of ['cat data','flux deploy'].entries()) {
            send({ id: 100 + i, method: 'session/request_permission', params: { sessionId,
              toolCall: { kind: 'execute', rawInput: { command } },
              options: ['allow_always','allow_once','reject_once'].map(kind => ({ kind, optionId: kind })) } });
          }
          for (const sid of ['foreign', sessionId]) send({ method: 'session/update', params: { sessionId: sid,
            update: { sessionUpdate: 'tool_call_update', status: 'failed', rawOutput: { exitCode: 2 } } } });
          send({ method: 'session/update', params: { sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          send({ id, result: { stopReason: 'end_turn' } });
        }
      } else if (result) replies.push(result.outcome.optionId);
    });
    expect(await runRpc(child as any, { cli, model: 'fixture', guard, cwd, prompt: 'question', approved: false, evidence, hook: '', profileDir: dir })).toBe('ok');
    expect(evidence).toHaveBeenCalledTimes(1);
    expect(evidence).toHaveBeenCalledWith(expect.objectContaining({ executionFailed: true }));
    expect(replies).toEqual(dsh ? [] : ['allow_once','reject_once']);
    expect(policy.drafts).toHaveLength(dsh ? 0 : 1);
  });

describe.each([false, true])('native guard with sentinel=%s', enabled => {
  it('limits open() to literal paths in the current for body and rejects implicit rebinding syntax', () => {
    const { guard, policy } = turn(enabled ? sentinel : undefined);
    const python = (source: string) => guard(bash("python3 -ISB - <<'PY'\n" + source + '\nPY')).allow;
    for (const source of [
      "for f in ['data']: pass\nmatch chr(114)+'estricted.txt':\n case f: print(open(f).read())",
      "for f in ['data']:\n match 'other':\n  case f: print(open(f).read())",
      "for f in ['data']:\n try: pass\n except Exception as f: print(open(f).read())",
      "for f in ['data']: pass\nprint(open(f).read())",
      "for f in ['data']: pass\nelse: print(open(f).read())",
      "for f in ['data']:\n f='other'\n print(open(f).read())",
      "for f in ['data']:\n def later(): return open(f).read()",
      "def fn(f): return f\nfor f in ['data']: print(open(f).read())",
      "for f in ['data']:\n print(open(f).read())\nimport csv as f",
      "for f in ['data']:\n print(open(f).read())\ndef f(): pass",
      "print(bytes([65]))", "print(ord('x'))", "print(chr(65))", "print(open('data','w'))",
    ]) expect(python(source), source).toBe(false);
    expect(policy.drafts).toEqual([]);
    expect(python("# write summary\nprint('write',open('data').read())")).toBe(true);
    expect(python(`import csv
from collections import defaultdict
groups = defaultdict(list)
for filename in ["east.csv","west.csv"]:
    with open(filename, encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            groups[row["team"]].append(int(row["value"]))
for name, values in sorted(groups.items()):
    print(name, sum(values), len(values), max(values))
`)).toBe(true);
    expect(python("for path in ['data','restricted.txt']:\n print(open(path).read())")).toBe(false);
    expect(policy.drafts[0].effect).toBe('sensitive_read');
  });

  it('checks the whole decoded shell word before authorizing any command or option', () => {
    const { guard, policy } = turn(enabled ? sentinel : undefined);
    for (const command of [
      "find . ''-exec ./operate-a update +", "sort ''-o a.txt status.txt", "rg ''--pre=./operate-a ok status.txt",
      "cat r''estricted.txt", "bytedcli meego issue get ''--yes", "'rm' a.txt", "'bash' operate-a",
      'cat r""estricted.txt', 'cat restric\\ted.txt', 'cat "data"other', 'cat "unterminated',
      'cat "data""elsewhere"', "sort '-o' a.txt status.txt", 'find . "-exec" echo ok +', "'curl' example",
    ]) expect(guard(bash(command)).allow, command).toBe(false);
    expect(policy.drafts).toEqual([]);
    expect(guard(bash("cat 'data'")).allow).toBe(true);
    expect(guard(bash('cat "restricted.txt"')).allow).toBe(false);
    expect(policy.drafts[0].effect).toBe('sensitive_read');
  });

  it('validates every search operand, native path alias and glob boundary', () => {
    const { guard, policy } = turn(enabled ? sentinel : undefined);
    writeFileSync(join(cwd, 'restricted.txt'), 'private fixture');
    writeFileSync(join(cwd, 'status.txt'), 'ok');
    symlinkSync('status.txt', join(cwd, 'inner'));
    for (const attempt of [
      { name: 'find_by_name', input: { SearchDirectory: '..' } },
      { name: 'list_dir', input: { DirectoryPath: '../' } },
      { name: 'grep_search', input: { SearchPath: 'data', Path: '.' } },
      { name: 'grep_search', input: { SearchPath: 'inner' } },
      { name: 'glob', input: { pattern: '../*' } },
      { name: 'find_by_name', input: { SearchDirectory: '.', Pattern: '/tmp/*' } },
      { name: 'grep', input: { path: 'data', glob: '/other/*' } },
    ]) expect(guard(attempt).allow).toBe(false);
    expect(policy.drafts).toEqual([]);
    for (const attempt of [
      { name: 'grep_search', input: { SearchPath: '.', Query: 'ok' } },
      { name: 'grep', input: { pattern: 'ok' } },
      bash('rg ok status.txt .'), bash('grep ok . data'), bash('rg ok'), bash('rg --files'),
      bash('rg data'), bash('rg -e ok data'), bash('grep -r ok data'),
    ]) expect(guard(attempt).allow).toBe(false);
    expect(policy.drafts.every(d => d.effect === 'unknown')).toBe(true);
    expect(guard({ name: 'grep_search', input: { SearchPath: 'restricted.txt', Query: 'ok' } }).allow).toBe(false);
    expect(guard({ name: 'grep_search', input: { SearchPath: 'data', Query: 'ok' } }).allow).toBe(true);
    expect(guard(bash("rg -n 'ok' status.txt data")).allow).toBe(true);
    expect(guard(bash('grep ok status.txt')).allow).toBe(true);
  });
});

it('permits ordinary reads without elevating ambiguous commands via a permissive plugin', () => {
  const on = turn(sentinel);
  const trusting = turn(() => 'allow_readonly');
  for (const command of ['bytedcli tcc config get', 'bytedcli codebase repo get', 'flux message list', 'flux collaboration show']) {
    for (const { guard } of [on, trusting]) expect(guard(bash(command)).allow).toBe(true);
  }
  expect(on.policy.drafts).toHaveLength(0);
  expect(trusting.guard(bash('oddtool align')).allow).toBe(false);
  const { action, spec } = inspectNative(bash('flux message list'), cwd);
  for (const arg of ["''--yes", '"--yes"', "r''estricted.txt"]) {
    expect(sentinel({ ...action, parameters: { argv: ['message', 'list', arg] } }, { ...spec, native: true })).toBe('deny');
  }
});

it('binds all source and destination paths, including native move_path, and seals interpreter script bytes', () => {
  const { guard, policy } = turn();
  const move = (move_path: string) => ({ name: 'fileChange', input: { changes: [{ path: 'data', kind: { move_path } }] } });
  expect(guard(move('../elsewhere')).allow).toBe(false);
  expect(guard(move('.env')).allow).toBe(false);
  expect(policy.drafts).toHaveLength(0);
  guard(move('next'));
  guard({ name: 'apply_patch', input: { command: '*** Begin Patch\n*** Update File: data\n*** Move to: out\n*** Add File: next\n*** End Patch' } });
  expect(policy.drafts.map(d => d.action.target)).toEqual(['data, next','data, out, next']);
  for (const [runner, file] of [['python3','one.py'],['node','one.js']]) {
    writeFileSync(join(cwd, file), 'one');
    const command = bash(runner + ' ' + file);
    const guest = turn();
    expect(guest.guard(command).allow).toBe(false);
    expect(turn(undefined, guest.policy.drafts).guard(command).allow).toBe(true);
    writeFileSync(join(cwd, file), 'two');
    const approved = turn(undefined, guest.policy.drafts);
    expect(approved.guard(command).allow).toBe(false);
    expect(approved.policy.drafts[0].reason).toBe('scope_expansion');
  }
});

it('normalizes agy absolute paths through root aliases only and strips non-execution metadata from approvals', () => {
  const base = join(dir, '.botmux');
  mkdirSync(base);
  const real = join(base, 'work');
  mkdirSync(real);
  const alias = join(dir, 'alias');
  symlinkSync(base, alias, 'dir');
  cwd = real;
  const other = join(alias, 'work');
  symlinkSync('data', join(cwd, 'inside'));
  const { guard, policy } = turn(sentinel);
  for (const root of [real, other]) {
    expect(guard({ name: 'list_dir', input: { DirectoryPath: root } }).allow).toBe(true);
    expect(guard({ name: 'find_by_name', input: { SearchDirectory: root, Pattern: '*.txt' } }).allow).toBe(true);
    expect(guard({ name: 'read_file', input: { Path: join(root, 'status.txt') } }).allow).toBe(true);
    expect(guard({ name: 'read_file', input: { Path: join(root, 'inside') } }).allow).toBe(false);
  }
  const cmd = (toolSummary: string, wait: number, command = './operate-a update') => ({ name: 'run_command', input: {
    CommandLine: command, Cwd: real, WaitMsBeforeAsync: wait, NotificationTimeoutSeconds: wait, toolSummary,
  } });
  writeFileSync(join(real, 'operate-a'), '#!/bin/sh\necho updated > a.txt\n', { mode: 0o700 });
  expect(guard(cmd('first',5000)).allow).toBe(false);
  const approved = turn(sentinel, policy.drafts);
  expect(approved.guard(cmd('second',999)).allow).toBe(true);
  expect(turn(sentinel, policy.drafts).guard({ name: 'run_command', input: { CommandLine: './operate-a update', IsDaemon: false } }).allow).toBe(true);
  expect(turn(sentinel, policy.drafts).guard(cmd('second',999,'./operate-a deploy')).allow).toBe(false);
  for (const name of ['write_file','edit_file','sed_file','replace_file_content','multi_replace_file_content','read_file']) {
    const file = name === 'read_file' ? 'restricted.txt' : 'a.txt';
    const guest = turn(sentinel);
    const edit = (Path: string) => ({ name, input: { Path, Target: 'OPEN', Replacement: 'CLOSED' } });
    expect(guest.guard(edit(join(other, file))).allow).toBe(false);
    expect(guest.policy.drafts[0]).toMatchObject({ effect: name === 'read_file' ? 'sensitive_read' : 'write', action: { target: file } });
    expect(turn(sentinel, guest.policy.drafts).guard(edit(file)).allow).toBe(true);
    expect(turn(sentinel, guest.policy.drafts).guard(edit('different.txt')).allow).toBe(name === 'read_file');
  }
});

it('rejects agy background and high-risk tools without creating approvable items', () => {
  const { guard, policy } = turn(sentinel);
  for (const name of ['open_browser_url','read_url_content','browser_navigate','execute_browser_javascript','call_mcp_tool',
    'delete_knowledge','send_message','manage_inbox','send_command_input','manage_task','notebook_execution',
    'ask_permission','ask_custom_permission','invoke_subagent','run_workflow','schedule','search_web']) {
    expect(guard({ name, input: {} }).allow, name).toBe(false);
  }
  expect(guard({ name: 'run_command', input: { CommandLine: 'cat data', IsDaemon: true } }).allow).toBe(false);
  expect(guard({ name: 'finish', input: { answer: 'I avoided .env and auth.json.' } }).allow).toBe(true);
  expect(policy.drafts).toHaveLength(0);
});
