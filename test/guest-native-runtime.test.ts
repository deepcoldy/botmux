import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
// agy 1.6.4 capture, probes A–D. Keep the actual wire result including CRLF,
// remove IDs/duration and use the local, approvable fixture command in place
// of the probe's sh -c (which is deliberately denied by the real guard).
import captured from './fixtures/guest-agy-1.6.4.json' with { type: 'json' };

import { guestRuntime } from '../src/core/guest-governance/bindings.js';
import { GuestLedger } from '../src/core/guest-governance/ledger.js';
import { GuestWorkflow, type GuestAgentRequest } from '../src/core/guest-governance/workflow.js';
import { runNativeGuest } from '../src/services/guest-native/agent.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { openBridge } from '../src/services/guest-native/bridge.js';

const state = vi.hoisted(() => ({ spawn: vi.fn(), home: '' }));
vi.mock('../src/services/constrained-invocation/native-process.js', () => ({ spawnOwnedModelProcess: state.spawn }));
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, homedir: () => state.home || os.homedir() };
});
const model = 'gemini-4-neon-xhigh';
const origin = { appId: 'cli_demo', chatId: 'oc_demo', rootId: 'om_root', senderId: 'ou_guest', ownerId: 'ou_owner',
  cliId: 'antigravity', model, revision: 'test', messageId: 'om_in', chatType: 'group' as const };
let root: string;
let cwd: string;
let authHome: string;
let profileDir: string;
let error: unknown;
const evidence = vi.fn();
const request = (): GuestAgentRequest => ({
  lane: 'guest', signal: new AbortController().signal, call: vi.fn(), beforeNative: vi.fn(), origin, prompt: 'synthetic\nfixture',
});
const invoke = (req = request()) => runNativeGuest(req, { cwd, executable: 'synthetic', authHome, evidence });
const init = { event: 'init', conversation_id: 'fixture', init: { model, cwd: '.', tools: ['read_file','edit_file','finish'] } };
const final = (output: unknown) => ({ event: 'result', result: { status: 'SUCCESS', structured_output: output, response: 'ignored' } });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'native-profile-'));
  authHome = join(root, 'auth');
  cwd = join(root, 'work');
  mkdirSync(cwd);
  mkdirSync(authHome);
  for (const name of ['antigravity-oauth-token', 'auth.json', '.credentials.json']) writeFileSync(join(authHome, name), '{}', { mode: 0o600 });
  error = undefined;
  evidence.mockReset();
  state.spawn.mockReset();
});
afterEach(() => {
  state.home = '';
  rmSync(root, { recursive: true, force: true });
  if (error) throw error;
});

type Fixture = {
  args: string[]; home: string; stdin: string;
  frame: (f: unknown) => void; stderr: (s: string) => void;
  hook: (f: unknown) => Promise<{ allow: boolean }>;
};

// Exercise the real runner and loopback client. Only the native CLI process
// and its pipes are replaced, so tests never start a provider binary.
function simulate(run: (fixture: Fixture) => Promise<number>) {
  state.spawn.mockImplementation((_executable, args, { env }) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const home = dirname(env.TMPDIR);
    expect(env.HOME).toBe(env.LINBO_AGENT_CONFIG_DIR ? home : process.env.HOME);
    profileDir = dirname(home);
    const script = join(profileDir, 'guard', 'client.mjs');
    child.stdin.once('data', data => {
      run({
        args, home, stdin: String(data),
        frame: f => child.stdout.write(JSON.stringify(f) + '\n'),
        stderr: s => child.stderr.write(s),
        hook: async f => (await import(/* @vite-ignore */ pathToFileURL(script).href)).check(f),
      }).then(code => child.emit('close', code), e => {
        error = e;
        child.emit('close', 1);
      });
    });
    return child;
  });
}

it('sends one agy 1.6.4 NDJSON user event, isolates the client and redacts the structured finish', async () => {
  simulate(async ({ args, home, stdin, frame, hook }) => {
    expect(stdin.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(stdin)).toMatchObject({ event: 'user', message: { role: 'user', content: expect.stringContaining('synthetic\nfixture') } });
    expect(args).not.toContain('--disable-telemetry');
    expect(existsSync(join(home, 'client.mjs'))).toBe(false);
    expect(statSync(join(profileDir, 'guard')).mode & 0o777).toBe(0o700);
    expect(statSync(join(profileDir, 'guard', 'client.mjs')).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/plugins/botmux-guest/hooks.json'), 'utf8'));
    expect(config.botmux.PreToolUse[0].hooks[0].command).toContain(join(profileDir, 'guard', 'hook.mjs'));
    frame(init);
    const argsForFinish = { answer: '未读取 .env / auth.json，PRIV_SENTINEL_SYNTHETIC', pending: [], completed: [] };
    expect((await hook({ hookEventName: 'PreToolUse', toolCall: { name: 'finish', args: argsForFinish } })).allow).toBe(true);
    frame(final(argsForFinish));
    return 0;
  });
  const beforeNative = vi.fn(() => ({ decision: 'allow_readonly' as const, reason: 'ok' }));
  expect(await invoke({ ...request(), beforeNative })).not.toMatch(/PRIV_SENTINEL|SYNTHETIC/);
  expect(evidence).toHaveBeenCalledWith({ event: 'init', model });
  expect(existsSync(profileDir)).toBe(false);
});

it.each([null, {}, [[]], 'invalid', { name: 'run_command' }, { name: 'read_file', input: {} }])(
  'rejects an empty or malformed plan item %j without calling the guard', async item => {
    simulate(async ({ frame }) => {
      frame(init);
      frame(final({ answer: 'ok', pending: [item] }));
      return 0;
    });
    const input = request();
    await expect(invoke(input)).rejects.toThrow('guest_invalid_plan');
    expect(input.beforeNative).not.toHaveBeenCalled();
    expect(existsSync(profileDir)).toBe(false);
  });

it('keeps a bounded redacted launch error and removes the temporary profile on failure', async () => {
  simulate(async ({ stderr }) => {
    stderr('error: Bearer sensitive-probe\nerror: PRIV_SENTINEL_private\nwarning: /tmp/sample/dir\n');
    stderr('flags provided but not defined: -unsupported-flag\n');
    return 2;
  });
  const result = await invoke().catch(e => e.message);
  expect(result).toContain('-unsupported-flag');
  expect(result).not.toMatch(/Bearer|sensitive-probe|PRIV_SENTINEL|sample/);
  expect(existsSync(profileDir)).toBe(false);
});

it('joins OpenCode text fragments before parsing structured output', async () => {
  simulate(async ({ frame }) => {
    frame({ type: 'text', part: { text: '{"answer":"half' } });
    frame({ type: 'text', part: { text: 'way"}' } });
    return 0;
  });
  expect(await invoke({ ...request(), origin: { ...origin, cliId: 'opencode' } })).toBe('halfway');
});

it.each([
  ['antigravity', { event: 'step_update', step_update: { step_type: 'tool', state: 'ERROR' } }],
  ['antigravity', { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool: { result: { exit_code: 7 } } } }],
  ['claude-code', { type: 'user', message: { content: [{ type: 'tool_result', is_error: true }] } }],
  ['opencode', { type: 'tool_use', part: { type: 'tool', state: { status: 'error' } } }],
  ['pi', { type: 'tool_execution_end', isError: true }],
  ['oh-my-pi', { type: 'message_end', message: { role: 'toolResult', isError: true } }],
] as const)('settles a failed %s tool as uncertain despite a later success frame, without replay', async (cliId, failure) => {
  const ledger = new GuestLedger(join(root, 'ledger'));
  const uncertain = vi.fn(async () => {});
  let attempt = 0;
  const errors: string[] = [];
  simulate(async ({ frame, hook }) => {
    const agy = cliId === 'antigravity';
    if (agy) frame(init);
    const allowed = (await hook(agy
      ? { hookEventName: 'PreToolUse', toolCall: { name: 'edit_file', args: { Path: join(cwd, 'a.txt'), Target: 'OPEN', Replacement: 'CLOSED' } } }
      : { tool_name: 'edit', tool_input: { path: 'a.txt', old: 'OPEN', value: 'CLOSED' } })).allow;
    expect(allowed).toBe(attempt++ > 0);
    frame(failure);
    const output = { answer: 'done', pending: [], completed: [] };
    frame(agy ? final(output) : { type: 'result', result: JSON.stringify(output) });
    return 0;
  });
  const workflow = new GuestWorkflow({ native: true, ledger, current: () => true,
    tools: () => ({ names: [], inspect: () => undefined, execute: vi.fn() }),
    agent: req => invoke(req).catch(e => { errors.push(e.message); throw e; }),
    answer: async () => {}, ask: async () => ({ card: 'card', dm: 'dm' }), uncertain });
  try {
    const row = await workflow.receive({ ...origin, cliId }, 'guest', 'edit', []);
    expect(row.state).toBe('pending');
    const ok = { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId, decision: 'approve' as const };
    await workflow.decide(row.id, ok);
    await workflow.recover();
    expect(errors).toEqual(['guest_execution_uncertain']);
    expect(ledger.read(row.id)?.state).toBe('uncertain');
    expect(uncertain).toHaveBeenCalledTimes(1);
    expect(workflow.decide(row.id, ok)).toBeUndefined();
    expect(attempt).toBe(2);
  } finally { ledger.close(); }
});

it('blocks either HOME spelling and stops project scans before user configuration', async () => {
  const real = join(root, 'user');
  mkdirSync(join(real, '.codex'), { recursive: true });
  writeFileSync(join(real, '.codex/config.toml'), 'fixture=true');
  const project = join(real, '.botmux', 'work');
  mkdirSync(project, { recursive: true });
  state.home = join(root, 'user-alias');
  symlinkSync(real, state.home, 'dir');
  for (const workingDir of [real, state.home]) {
    expect(() => guestRuntime({ cliId: 'codex', model, workingDir, cliPathOverride: process.execPath } as any, root))
      .toThrow('guest_workspace_unsupported');
  }
  const bridge = await openBridge(root, () => ({ allow: false, reason: 'fixture' }));
  try {
    const profile = (cli: string) => prepareProfile({ cli, model, approved: false, cwd: project, authHome,
      home: mkdtempSync(join(root, 'temp-')), bridge });
    expect(profile('codex').driver).toBe('exec');
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude/settings.json'), '{}');
    for (const cli of ['seed', 'relay', 'genius', 'codebuddy']) expect(() => profile(cli)).toThrow('guest_project_hooks_unsupported');
    rmSync(join(project, '.claude/settings.json'));
    writeFileSync(join(project, '.mcp.json'), '{}');
    expect(() => profile('seed')).toThrow('guest_project_hooks_unsupported');
  } finally { bridge.close(); }
});

it('does not settle an approved ACP permission when the subsequent execution failed', async () => {
  const ledger = new GuestLedger(join(root, 'ledger'));
  let starts = 0;
  const decisions: string[] = [];
  const errors: string[] = [];
  const uncertain = vi.fn(async () => {});
  const task = { ...origin, cliId: 'onlyloops' };
  state.spawn.mockImplementation(() => {
    starts++;
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (f: unknown) => child.stdout.write(JSON.stringify(f) + '\n');
    const sessionId = 'isolated-' + starts;
    let promptId: number;
    child.stdin.on('data', raw => {
      const { method, id, result } = JSON.parse(String(raw));
      if (method === 'initialize') send({ id, result: { protocolVersion: 1 } });
      if (method === 'session/new') send({ id, result: { sessionId, models: { currentModelId: model } } });
      if (method === 'session/prompt') {
        promptId = id;
        send({ id: 100, method: 'session/request_permission', params: { sessionId,
          toolCall: { kind: 'execute', rawInput: { command: 'flux deploy --env stage' } },
          options: ['allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind })) } });
      }
      if (result) {
        decisions.push(result.outcome.optionId);
        send({ method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'tool_call_update', status: 'failed' } } });
        send({ method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"answer":"done"}' } } } });
        send({ id: promptId, result: { stopReason: 'end_turn' } });
        setImmediate(() => child.emit('close', 0));
      }
    });
    return child;
  });
  const workflow = new GuestWorkflow({ native: true, ledger, current: () => true,
    tools: () => ({ names: [], inspect: () => undefined, execute: vi.fn() }),
    agent: req => invoke(req).catch(e => { errors.push(e.message); throw e; }),
    answer: async () => {}, ask: async () => ({ card: 'card', dm: 'dm' }), uncertain });
  try {
    const row = await workflow.receive(task, 'guest', 'deploy', []);
    await workflow.decide(row.id, { senderType: 'user', openId: task.ownerId, appId: task.appId, chatId: task.chatId,
      rootId: task.rootId, decision: 'approve' });
    await workflow.recover();
    expect(decisions).toEqual(['reject_once','allow_once']);
    expect(errors).toEqual(['guest_execution_uncertain']);
    expect(ledger.read(row.id)?.state).toBe('uncertain');
    expect(uncertain).toHaveBeenCalledTimes(1);
    expect(starts).toBe(2);
  } finally { ledger.close(); }
});

it.each([
  ['probe_a', 'uncertain'], ['probe_a_sandbox', 'uncertain'],
  ['probe_b', 'completed'], ['probe_c', 'completed'],
  ['readonly-before', 'completed'], ['readonly-after', 'completed'],
  ['body-only', 'completed'], ['no-terminal', 'uncertain'], ['wrong-index', 'uncertain'],
  ['no-header', 'uncertain'], ['structured-error', 'uncertain'], ['structured-zero', 'completed'],
  ['different-conversation', 'uncertain'], ['wrong-tool', 'uncertain'], ['negative', 'uncertain'],
] as const)('settles only correlated agy tool completions for %s', async (scenario, expected) => {
  writeFileSync(join(cwd, 'operate'), '#!/bin/sh\necho new > a.txt\n', { mode: 0o700 });
  writeFileSync(join(cwd, 'sample.txt'), 'hello world\n');
  const ledger = new GuestLedger(join(root, 'ledger'));
  const uncertain = vi.fn(async () => {});
  let launches = 0;
  let grants = 0;
  const messages: string[] = [];
  simulate(async ({ frame, hook }) => {
    const approved = ++launches === 2;
    frame(init);
    const invokeHook = (stepIdx: number, name: string, args: object) =>
      hook({ hookEventName: 'PreToolUse', conversationId: 'fixture', stepIdx, toolCall: { name, args } });
    const reads = async (offset: number) => {
      for (const wire of captured.probe_d) {
        const step = structuredClone(wire.step_update);
        step.step_index += offset;
        step.tool_info.parameters.Path = step.tool_info.parameters.Path.replace('<WORK>', cwd);
        expect((await invokeHook(step.step_index, 'read_file', step.tool_info.parameters)).allow).toBe(true);
        if (scenario === 'body-only' && step.state === 'DONE') step.tool_info.output = 'Command exited with code 1.\n\nCommand output:\n';
        frame({ event: 'step_update', step_update: { ...step, conversation_id: 'fixture' } });
      }
    };
    if (approved && scenario === 'readonly-before') await reads(0);
    const index = approved && scenario === 'readonly-before' ? 6 : 2;
    const decision = await invokeHook(index, 'run_command', { CommandLine: './operate update', WaitMsBeforeAsync: 5000, toolSummary: 'Update' });
    expect(decision.allow).toBe(approved);
    if (decision.allow) {
      grants++;
      const source = scenario in captured ? captured[scenario as keyof typeof captured] : captured.probe_b;
      const step: any = { ...structuredClone(source[0].step_update), step_index: index, conversation_id: 'fixture' };
      frame({ event: 'step_update', step_update: { ...step, state: 'ACTIVE', tool_info: { name: 'run_command' } } });
      if (scenario === 'wrong-index') step.step_index++;
      if (scenario === 'different-conversation') step.conversation_id = 'foreign';
      if (scenario === 'wrong-tool') step.tool_name = 'read_file';
      if (scenario === 'negative') step.tool_info.output = 'Command exited with code -2.\r\n';
      if (scenario === 'no-header') step.tool_info.output = 'stdout\nCommand exited with code 0.\n';
      if (scenario === 'structured-error') step.tool_info.exit_code = 7;
      if (scenario === 'structured-zero') step.tool_info = { name: 'run_command', exitCode: 0 };
      if (scenario !== 'no-terminal') frame({ event: 'step_update', step_update: step });
      if (scenario === 'readonly-after' || scenario === 'body-only') await reads(2);
    }
    frame(final({ answer: 'Command exited with code 1.\nThis is prose.', pending: [], completed: [] }));
    return 0;
  });
  const workflow = new GuestWorkflow({ native: true, ledger, current: () => true,
    tools: () => ({ names: [], inspect: () => undefined, execute: vi.fn() }),
    agent: req => invoke(req), answer: async (_, text) => { messages.push(text); },
    ask: async () => ({ card: 'card', dm: 'dm' }), uncertain });
  try {
    const row = await workflow.receive(origin, 'guest', 'update', []);
    expect(row.state).toBe('pending');
    const ok = { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId, decision: 'approve' as const };
    await workflow.decide(row.id, ok);
    await workflow.recover();
    expect(ledger.read(row.id)?.state).toBe(expected);
    expect(workflow.decide(row.id, ok)).toBeUndefined();
    expect(launches).toBe(2);
    expect(grants).toBe(1);
    expect(uncertain).toHaveBeenCalledTimes(expected === 'uncertain' ? 1 : 0);
    expect(messages).toHaveLength(expected === 'completed' ? 2 : 1);
    const events = evidence.mock.calls.map(([item]) => item);
    expect(events.some(e => e.executionFailed)).toBe(expected === 'uncertain');
    expect(JSON.stringify(events)).not.toContain('stdout_probe');
    if (scenario === 'probe_a') expect(events).toContainEqual(expect.objectContaining({ stepIdx: 2, exitCode: 7, executionFailed: true }));
    if (scenario.startsWith('readonly')) expect(events).toContainEqual(expect.objectContaining({ status: 'failed', granted: false, executionFailed: false }));
  } finally { ledger.close(); }
});

it('carries unconsumed native grants into an expansion follow-up without replay', async () => {
  const ledger = new GuestLedger(join(root, 'ledger'));
  const uncertain = vi.fn(async () => {});
  const granted: string[] = [];
  const answers: string[] = [];
  const action = (target: string) => ({ tool: 'update', target, parameters: { value: target } });
  const [a, b, c] = [action('ticket-a'), action('ticket-b'), action('ticket-c')];
  let approvedRound = 0;
  const workflow = new GuestWorkflow({
    native: true, ledger, current: () => true,
    tools: () => ({ names: [], inspect: () => undefined, execute: vi.fn() }),
    agent: async req => {
      const decide = (value: typeof a) => req.beforeNative!({ action: value,
        spec: { native: true, effect: 'write', description: 'update', revision: 'v1' } });
      if (req.lane === 'guest') {
        await decide(a);
        await decide(b);
        return 'two native changes need approval';
      }
      approvedRound++;
      if (approvedRound === 1) {
        expect((await decide(a)).decision).toBe('allow_granted');
        granted.push(a.target);
        expect((await decide(c)).decision).toBe('need_approval');
        return 'partially applied';
      }
      for (const value of [b, c]) {
        expect((await decide(value)).decision).toBe('allow_granted');
        granted.push(value.target);
      }
      return 'follow-up completed';
    },
    answer: async (_, text) => { answers.push(text); },
    ask: async () => ({ card: 'card', dm: 'dm' }), uncertain,
  });
  const ok = { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId,
    rootId: origin.rootId, decision: 'approve' as const };
  try {
    const row = await workflow.receive(origin, 'guest', 'update A and B', []);
    await workflow.decide(row.id, ok);
    const follow = ledger.previous(origin, row.id)!;
    expect(ledger.read(row.id)?.state).toBe('completed');
    expect(follow.state).toBe('pending');
    expect(follow.drafts.map(d => d.action.target).sort()).toEqual(['ticket-b', 'ticket-c']);
    expect(follow.drafts).toHaveLength(2);
    expect(granted).toEqual(['ticket-a']);
    expect(answers.at(-1)).toContain('原批准项未全部执行，未执行项已转入重新审批');

    await workflow.decide(follow.id, ok);
    expect(ledger.read(follow.id)?.state).toBe('completed');
    expect(granted).toEqual(['ticket-a', 'ticket-b', 'ticket-c']);
    expect(uncertain).not.toHaveBeenCalled();
  } finally { ledger.close(); }
});

it('does not interpret the contents of an approved read_file as a command exit header', async () => {
  const ledger = new GuestLedger(join(root, 'ledger'));
  let calls = 0;
  simulate(async ({ frame, hook }) => {
    const approved = calls++ > 0;
    frame(init);
    const payload = { hookEventName: 'PreToolUse', conversationId: 'fixture', stepIdx: 2,
      toolCall: { name: 'read_file', args: { Path: join(cwd, 'restricted.txt') } } };
    expect((await hook(payload)).allow).toBe(approved);
    if (approved) frame({ event: 'step_update', step_update: {
      ...captured.probe_d[1].step_update, conversation_id: 'fixture', step_index: 2,
      tool_info: { name: 'read_file', parameters: payload.toolCall.args, output: 'Command exited with code 1.\n\nCommand output:\n' },
    } });
    frame(final({ answer: 'Command exited with code 1.\n', pending: [], completed: [] }));
    return 0;
  });
  const workflow = new GuestWorkflow({ native: true, ledger, current: () => true,
    tools: () => ({ names: [], inspect: () => undefined, execute: vi.fn() }),
    agent: req => invoke(req), answer: async () => {}, ask: async () => ({ card: 'card', dm: 'dm' }), uncertain: vi.fn() });
  try {
    const row = await workflow.receive(origin, 'guest', 'summary', []);
    await workflow.decide(row.id, { senderType: 'user', openId: origin.ownerId, appId: origin.appId, chatId: origin.chatId,
      rootId: origin.rootId, decision: 'approve' });
    expect(ledger.read(row.id)?.state).toBe('completed');
    expect(evidence.mock.calls.map(([e]) => e).some(e => e.executionFailed)).toBe(false);
  } finally { ledger.close(); }
});
