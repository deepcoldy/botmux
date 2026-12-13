import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { preliminaryCliAvailability } from '../src/setup/cli-availability.js';
import { remoteRunnerForLaunch, sessionWrapperCli } from '../src/adapters/tmates/selection.js';
import { readProfile, TMatesClient } from '../src/adapters/tmates/client.js';
import { TMatesProvider } from '../src/adapters/tmates/provider.js';
import type { RemoteRunnerBackendState, RemoteRunnerCommand, RemoteRunnerEvent } from '../src/adapters/backend/remote-runner-protocol.js';
import { parseRemoteRunnerEventLine } from '../src/adapters/backend/remote-runner-protocol.js';
import { CLI_SELECT_TREE, resolveCliSelection, selectionKeyForBot, buildWrappedLaunch } from '../src/setup/cli-selection.js';

const actor = { senderType: 'user' as const, requestUserOpenId: 'ou_test', requestLarkAppId: 'cli_test' };
const profile = { larkAppId: 'cli_test', userOpenId: 'ou_test', managedAgentId: '42',
  baseUrl: 'https://gateway.example.org', domain: 'example;v1', subject: 'test',
  jwt: 'fake.' + Buffer.from(JSON.stringify({ sub: 'test', type: 'person_account' })).toString('base64url') + '.signature' };
const { subject: _, ...settings } = profile;
const hello = { protocol: 'botmux.remote-runner' as const, version: 1 as const, requestId: 'hello',
  type: 'hello' as const, sessionId: 'session', requiredCapabilities: [] };
const start = { ...hello, type: 'start' as const, requestId: 'start', cwd: '/' };
const turn = { ...hello, type: 'turn' as const, requestId: 't1', turnId: 'om_one', content: 'go', trustedCaller: actor };
const follow = { ...turn, requestId: 't2', turnId: 'om_two' };
const cancel = { ...hello, type: 'cancel' as const, requestId: 'cancel' };
const stop = { ...hello, type: 'terminal_input' as const, data: '\x03', generation: 1, requestId: 'stop' };
const user = { from: ['USER'], id: 'u', content: 'go' };
const reply = { from: ['MAIN_AGENT'], id: 'm', content: 'first' };
const history = [user, reply];
function detail(displayStatus: string, messages: object[] = history, tunnels: object[] = []) {
  return { id: '123', managedAgentId: '42', displayStatus, data: { messages, tunnels } };
}
const waiting = detail('WAITING', history, [{ type: 'INPUT_TUNNEL', id: 'input' }]);

const providers: TMatesProvider[] = [];
let events: RemoteRunnerEvent[];
let requests: Array<{ path: string; body: Record<string, unknown> }>;
let answers: unknown[];
let runner: TMatesProvider;

function spawn() {
  const p = new TMatesProvider(new TMatesClient(() => profile), event => {
    const parsed = parseRemoteRunnerEventLine(JSON.stringify(event));
    if (!parsed) throw Error('invalid event');
    events.push(parsed);
  });
  providers.push(p);
  return p;
}
function snapshot(): RemoteRunnerBackendState {
  const last = [...events].reverse().find(e => 'state' in e && e.state);
  if (!last || !('state' in last) || !last.state) throw Error('no state');
  return structuredClone(last.state);
}
async function restart(mode: 'close-control' | 'reattach' | 'rebuild' = 'reattach', sessionId = 'session', ack = false) {
  const state = snapshot();
  runner.dispose();
  events = [];
  runner = spawn();
  await runner.accept(ack ? { ...hello, optionalCapabilities: ['final_ack'] } : hello);
  await runner.accept({ ...start, type: 'resume', state, resumeMode: mode, sessionId });
}
async function send(command: RemoteRunnerCommand, ...responses: unknown[]) {
  answers.push(...responses);
  await runner.accept(command);
  await vi.advanceTimersByTimeAsync(1);
}
// Bun and Vitest differ in when async fetch continuations are drained.
// Advance one close poll at a time, including the initial queued command.
async function advanceClose() {
  for (let n = 0; n <= 40; n++) {
    await vi.advanceTimersByTimeAsync(n === 0 ? 0 : 1500);
    if (events.some(event => 'requestId' in event && event.requestId === cancel.requestId)) return;
  }
  throw new Error('Close did not settle in one minute');
}
const paths = () => requests.map(r => r.path);
const finals = () => events.filter(e => e.type === 'final').map(e => e.content);

beforeEach(async () => {
  vi.useFakeTimers();
  events = [];
  requests = [];
  answers = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: JSON.parse(String(init.body)) });
    const response = await answers.shift();
    if (response instanceof Error) throw response;
    if (response instanceof Response) return response;
    return Response.json({ success: true, data: response });
  }));
  runner = spawn();
  await runner.accept(hello);
  await runner.accept(start);
});
afterEach(() => {
  for (const p of providers.splice(0)) p.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('TMates Managed Agent', () => {
  it('round trips the setup and dashboard selection without changing the generic runner', () => {
    const choice = resolveCliSelection('tmates');
    expect(CLI_SELECT_TREE.find(item => item.key === 'tmates')?.option).toMatchObject(choice);
    expect(selectionKeyForBot(choice.cliId, choice.wrapperCli)).toBe('tmates');
    expect(buildWrappedLaunch(choice.wrapperCli!, [])).toEqual({ bin: 'botmux', args: ['tmates-runner'] });
    expect(preliminaryCliAvailability(choice)).toMatchObject({ available: true, localExecutableRequired: false });
    expect(remoteRunnerForLaunch(choice.cliId, choice.wrapperCli)).toMatchObject({ expectedProvider: 'tmates', operationTimeoutMs: 120_000 });
    const old = { expectedProvider: 'old', operationTimeoutMs: 3000, delegatedSlashCommands: ['/detach' as const] };
    expect(remoteRunnerForLaunch('remote-runner', undefined, old)).toEqual(old);
    expect(remoteRunnerForLaunch(choice.cliId, choice.wrapperCli, old)).toEqual({
      expectedProvider: 'tmates', requiredCapabilities: ['turn_recovery'], handshakeTimeoutMs: 30_000, operationTimeoutMs: 120_000,
    });
    expect(remoteRunnerForLaunch(choice.cliId, choice.wrapperCli, { operationTimeoutMs: 180_000 })?.operationTimeoutMs).toBe(180_000);
    expect(resolveCliSelection('remote-runner')).toEqual({ cliId: 'remote-runner' });
  });

  it('keeps a frozen runner independent from the replica’s current bot', () => {
    const builtin = resolveCliSelection('tmates').wrapperCli;
    expect(sessionWrapperCli({ agentFrozen: true, wrapperCli: builtin }, 'other')).toBe(builtin);
    expect(sessionWrapperCli({ agentFrozen: true }, builtin)).toBeUndefined();
    expect(sessionWrapperCli(undefined, builtin)).toBe(builtin);
  });

  it('keeps the gateway and credential together in a restricted profile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmates-'));
    const path = join(dir, 'profile.json');
    try {
      writeFileSync(path, JSON.stringify(settings), { mode: 0o600 });
      const client = new TMatesClient(() => readProfile(path));
      answers.push({ id: '123' });
      expect(await client.create('a')).toBe('123');
      expect(fetch).toHaveBeenCalledWith(profile.baseUrl + '/run/create', expect.objectContaining({
        redirect: 'error', headers: expect.objectContaining({ 'x-jwt-token': profile.jwt }),
      }));
      writeFileSync(path, JSON.stringify({ ...settings, managedAgentId: '78' }));
      await expect(client.create('b')).rejects.toThrow(/changed/);
      const other = Buffer.from(JSON.stringify({ sub: 'other', type: 'person_account' })).toString('base64url');
      writeFileSync(path, JSON.stringify({ ...settings, jwt: 'fake.' + other + '.signature' }));
      await expect(client.create('c')).rejects.toThrow(/changed/);
      writeFileSync(path, JSON.stringify({ ...settings, jwt: profile.jwt + 'rotated' }));
      answers.push({ id: '124' });
      expect(await client.create('d')).toBe('124');
      expect(fetch).toHaveBeenCalledTimes(2);
      writeFileSync(path, JSON.stringify({ ...settings, baseUrl: 'http://example.org' }));
      expect(() => readProfile(path)).toThrow();
      if (process.getuid) {
        writeFileSync(path, JSON.stringify(settings));
        chmodSync(path, 0o644);
        expect(() => readProfile(path)).toThrow();
      }
    } finally { rmSync(dir, { force: true, recursive: true }); }
  });

  it.each([undefined, { ...actor, senderType: 'bot' }, { ...actor, requestLarkAppId: 'cli_else' },
    { ...actor, requestUserOpenId: 'ou_else' }, { ...actor, source: 'schedule_creator' },
    { ...actor, taskId: 'task_1' },
    { ...actor, taskContinuation: { appId: 'cli_test', openId: 'ou_test', sourceSessionId: 's1', sourceTurnId: 'om_1' } },
    { ...actor, botOwner: { appId: 'cli_test', openId: 'ou_test' } }] as const)(
    'rejects an unbound caller %j before contacting the agent', async trustedCaller => {
      await send({ ...turn, trustedCaller });
      expect(requests).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: 'failure', requestId: turn.requestId, code: 'tmates_caller' });
    });

  it('recovers from a provably unsent create network failure without wedging', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });
    await send(turn, refused);
    expect(events.at(-1)).toMatchObject({ type: 'failure', status: 'failed', code: 'tmates_network' });
    // The definite pre-send failure must clear `creating`: a later turn creates again.
    answers.push({ id: '123' }, waiting);
    await send(follow);
    expect(paths().filter(p => p === '/run/create')).toHaveLength(2);
    expect(finals()).toEqual(['first']);
    // The cleared flag is absent from the persisted lineage and survives restart.
    expect(snapshot().providerState?.creating).toBeUndefined();
    await restart();
    expect(events.at(-1)).toMatchObject({ type: 'ready' });
    expect(events).not.toContainEqual(expect.objectContaining({ code: 'tmates_create_unknown' }));
  });

  it.each([
    ['bun', Object.assign(new TypeError('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })],
    ['node', Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    })],
    ['expired', Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })],
  ])('classifies a pre-send TLS failure (%s) as failed, not an ambiguous wedge', async (_runtime, tlsError) => {
    await send(turn, tlsError);
    expect(events.at(-1)).toMatchObject({ type: 'failure', status: 'failed', code: 'tmates_network' });
    expect(snapshot().providerState?.creating).toBeUndefined();
    answers.push({ id: '123' }, waiting);
    await send(follow);
    expect(paths().filter(p => p === '/run/create')).toHaveLength(2);
    expect(finals()).toEqual(['first']);
  });

  it('closes after a provably unsent create failure instead of staying fenced', async () => {
    const tls = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('self-signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    });
    await send(turn, tls);
    expect(events.at(-1)).toMatchObject({ status: 'failed' });
    await send(cancel);
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'closed' });
    expect(paths().filter(p => p === '/run/stop' || p === '/run/exit')).toHaveLength(0);
  });

  it('keeps an unclassified create failure ambiguous (possible send) even on retry', async () => {
    await send(turn, new Error('socket hung after send'));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_create_unknown' });
  });

  it('refuses a detail snapshot that belongs to another run or agent', async () => {
    const client = new TMatesClient(() => profile);
    answers.push({ id: '999', managedAgentId: '42', displayStatus: 'WAITING', data: { messages: [] } });
    await expect(client.detail('123')).rejects.toMatchObject({ code: 'tmates_mismatch' });
    answers.push({ id: '123', managedAgentId: '77', displayStatus: 'WAITING', data: { messages: [] } });
    await expect(client.detail('123')).rejects.toMatchObject({ code: 'tmates_mismatch' });
    answers.push({ id: '123', managedAgentId: '42', managedAgentVersionId: '9', displayStatus: 'WAITING', data: { messages: [] } });
    const pinned = new TMatesClient(() => ({ ...profile, managedAgentVersionId: '8' }));
    await expect(pinned.detail('123')).rejects.toMatchObject({ code: 'tmates_mismatch' });
  });

  it.each(['sa-ext:request', 'sa-init:request', 'board:batch', 'handoff:other', 'bmx-recovery-old'])(
    'does not let an owner-derived turn %s borrow a personal agent', async turnId => {
      await send({ ...turn, turnId });
      expect(events.at(-1)).toMatchObject({ type: 'failure', requestId: turn.requestId, code: 'tmates_caller' });
      expect(requests).toEqual([]);
    });

  it('creates muted, reattaches after death, skips notices and follows up once after a stale WAITING and queue', async () => {
    await send(turn, { id: '123' }, detail('PREPARE', []));
    expect(requests[0].body).toMatchObject({ managedAgentId: '42', notificationMuted: true, prompt: 'go' });
    expect(events.at(-1)).toMatchObject({ type: 'progress' });
    expect(JSON.stringify(snapshot())).not.toContain(profile.jwt);
    await restart();
    expect(events.at(-1)).toMatchObject({ type: 'ready', recoveredTurn: { turnId: 'om_one', trustedCaller: actor } });
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(1);
    expect(finals()).toEqual(['first']);
    await send({ ...hello, type: 'detach' });
    expect(events.at(-1)).toMatchObject({ status: 'detached' });
    await send({ ...hello, type: 'reattach' });
    const updated = detail('WAITING', [...history, { ...user, id: 'u2' }, { ...reply, id: 'm2', content: 'second' },
      { ...reply, id: 'note', notice: { kind: 'warning' } }]);
    await send(follow, waiting, {}, waiting, { ...updated, queuedInputs: [{}] }, updated);
    expect(requests.find(r => r.path === '/run/input')?.body).toEqual({ runId: '123', content: 'go', tunnelId: 'input' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['first', 'second']);
    expect(paths().filter(p => p === '/run/create')).toHaveLength(1);
    await send(follow);
    expect(paths().filter(p => p === '/run/input')).toHaveLength(1);
  });

  it('does not publish another session’s answer or a partial failure', async () => {
    await send(turn, { id: '123' }, { ...waiting, data: { ...waiting.data, errors: [{ errorCategory: 'model_timeout' }] } });
    expect(events.at(-1)).toMatchObject({ type: 'failure', turnId: 'om_one' });
    await restart('reattach', 'foreign');
    expect(events.at(-1)).toMatchObject({ type: 'failure' });
    expect(finals()).toEqual([]);
  });

  it('requires a matching previous message before writing the same prompt again', async () => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, detail('WAITING', []));
    expect(paths()).not.toContain('/run/input');
    expect(events.at(-1)).toMatchObject({ code: 'tmates_history' });
  });

  it.each([[user], [...history, { ...user, id: 'manual' }]])('blocks a changed history before sending again (%#)', async (...messages) => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, detail('WAITING', messages));
    expect(paths()).not.toContain('/run/input');
    expect(events.at(-1)).toMatchObject({ code: 'tmates_history' });
  });

  it('does not attribute a repeated prompt after an offset shift to the current turn', async () => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, waiting, {}, detail('WAITING', [user, { ...reply, id: 'changed' }, ...history]));
    expect(finals()).toEqual(['first']);
    expect(snapshot().providerState?.pending).toMatchObject({ turnId: 'om_two' });
  });

  it.each([[{ ...user, content: 'someone else' }], [user, user]])('rejects conflicting user echoes (%#)', async (...users) => {
    await send(turn, { id: '123' }, detail('WAITING', [...users, reply]));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_conflict' });
    expect(finals()).toEqual([]);
  });

  it('never auto-approves a human request or sends another turn over it', async () => {
    const hil = detail('WAITING', history, [{ type: 'HIL_TUNNEL', id: 'approval' }]);
    await send(turn, { id: '123' }, hil);
    expect(finals()).toEqual([]);
    expect(events.some(e => e.type === 'progress' && e.turnId === turn.turnId)).toBe(true);
    await send(follow);
    expect(paths()).toEqual(['/run/create', '/run/detail']);
    await restart();
    answers.push(hil, waiting, detail('WAITING', [...history, { ...reply, id: 'approved', content: 'finished' }]));
    vi.setSystemTime(Date.now() + 180_000);
    await vi.advanceTimersByTimeAsync(3001);
    expect(finals()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['finished']);
    expect(paths().slice(1).every(p => p === '/run/detail')).toBe(true);
  });

  it('does not use an older snapshot after an approval boundary disappears', async () => {
    const hil = detail('WAITING', [...history, { ...reply, id: 'approval' }], [{ type: 'HIL_TUNNEL', id: 'ask' }]);
    await send(turn, { id: '123' }, hil);
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    expect(snapshot().providerState?.pending).toMatchObject({ turnId: turn.turnId });
  });

  it.each(['RUNNING', 'WAITING', 'SLEEPING'])('never rewinds an approval boundary from %s', async status => {
    const tunnels = [{ type: 'HIL_TUNNEL', id: 'ask' }];
    const partial = [...history, { ...reply, id: 'mid', content: 'interim' }];
    await send(turn, { id: '123' }, detail(status, partial, tunnels));
    expect(finals()).toEqual([]);
    await restart();
    answers.push(detail('WAITING', history, tunnels), detail('WAITING', partial),
      detail('WAITING', [...partial, { ...reply, id: 'fresh', content: 'done' }]));
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['done']);
  });

  it('does not deliver the approval prompt when the HIL tunnel precedes its message', async () => {
    const hilFirst = detail('WAITING', [user], [{ type: 'HIL_TUNNEL', id: 'ask' }]);
    await send(turn, { id: '123' }, hilFirst);
    expect(finals()).toEqual([]);
    // Tunnel clears; the approval prompt projects only now, the real answer is absent.
    answers.push(detail('WAITING', [{ ...user }, { ...reply, id: 'hil1', content: 'Approve the action?' }], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    // The genuine post-approval answer arrives on a later snapshot.
    answers.push(detail('WAITING', [
      { ...user },
      { ...reply, id: 'hil1', content: 'Approve the action?' },
      { ...reply, id: 'done', content: 'finished' },
    ], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['finished']);
  });

  it('does not pin the boundary to a notice before the approval text', async () => {
    const notice = { from: ['MAIN_AGENT'], id: 'n1', content: '', notice: { kind: 'progress' } };
    const ask = { ...reply, id: 'hil1', content: 'Approve the action?' };
    const done = { ...reply, id: 'done', content: 'finished' };
    await send(turn, { id: '123' }, detail('WAITING', [user, notice], [{ type: 'HIL_TUNNEL', id: 'ask' }]));
    expect(finals()).toEqual([]);
    answers.push(detail('WAITING', [user, notice, ask], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    answers.push(detail('WAITING', [user, notice, ask, done], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['finished']);
  });

  it('does not advance the approval boundary over an answer projected before the tunnel clears', async () => {
    const ask = { ...reply, id: 'hil1', content: 'Approve the action?' };
    const done = { ...reply, id: 'done', content: 'finished' };
    await send(turn, { id: '123' }, detail('WAITING', [user, ask], [{ type: 'HIL_TUNNEL', id: 'ask' }]));
    expect(finals()).toEqual([]);
    // A later still-active HIL snapshot already contains the answer; pin-once
    // must keep the approval frontier instead of moving to 'done'.
    answers.push(detail('WAITING', [user, ask, done], [{ type: 'HIL_TUNNEL', id: 'ask' }]));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    answers.push(detail('WAITING', [user, ask, done], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['finished']);
  });

  it('does not pin a follow-up HIL boundary to the previous turn answer', async () => {
    const u1 = { from: ['USER'], id: 'u1', content: 'go' };
    const a1 = { from: ['MAIN_AGENT'], id: 'a1', content: 'first answer' };
    const u2 = { from: ['USER'], id: 'u2', content: 'go' };
    const ask2 = { from: ['MAIN_AGENT'], id: 'ask2', content: 'Approve second?' };
    const a2 = { from: ['MAIN_AGENT'], id: 'a2', content: 'second answer' };
    await send(turn, { id: '123' }, detail('WAITING', [u1, a1], [{ type: 'INPUT_TUNNEL', id: 'in' }]));
    expect(finals()).toEqual(['first answer']);
    // Follow-up pre-write snapshot ends at the prior answer; the HIL snapshot
    // adds only the new user echo (approval message not projected yet).
    const pre = detail('WAITING', [u1, a1], [{ type: 'INPUT_TUNNEL', id: 'in' }]);
    const hilBeforeApproval = detail('WAITING', [u1, a1, u2], [{ type: 'HIL_TUNNEL', id: 'ask' }]);
    await send(follow, pre, {}, hilBeforeApproval);
    expect(finals()).toEqual(['first answer']);
    answers.push(detail('WAITING', [u1, a1, u2, ask2], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['first answer']);
    answers.push(detail('WAITING', [u1, a1, u2, ask2, a2], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['first answer', 'second answer']);
  });

  it('does not use a content-null placeholder as the HIL anchor', async () => {
    const empty = { from: ['MAIN_AGENT'], id: 'empty', content: null };
    const ask = { ...reply, id: 'ask', content: 'Approve the next action?' };
    const done = { ...reply, id: 'done', content: 'finished' };
    await send(turn, { id: '123' }, detail('WAITING', [user, empty], [{ type: 'HIL_TUNNEL', id: 'ask' }]));
    expect(finals()).toEqual([]);
    answers.push(detail('WAITING', [user, empty, ask], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual([]);
    answers.push(detail('WAITING', [user, empty, ask, done], []));
    await vi.advanceTimersByTimeAsync(3000);
    expect(finals()).toEqual(['finished']);
  });

  it('accepts the host failed_turn_recovery source only on the retry lane', async () => {
    const recoveryCaller = { ...actor, source: 'failed_turn_recovery' };
    await send({ ...turn, turnId: 'retry-abc', trustedCaller: recoveryCaller }, { id: '123' }, detail('PREPARE', []));
    expect(paths()).toContain('/run/create');
    expect(events.some(e => e.type === 'failure' && (e as any).code === 'tmates_caller')).toBe(false);
    const scheduleCaller = { ...actor, source: 'schedule_creator' };
    const requestsBeforeReject = requests.length;
    await send({ ...turn, turnId: 'retry-def', trustedCaller: scheduleCaller });
    expect(requests).toHaveLength(requestsBeforeReject); // rejected before any HTTP call
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_caller' });
  });

  it.each(['retry-abc123', 'cct_def456'])('accepts a host-attested human card turn id %s', async turnId => {
    await send({ ...turn, turnId }, { id: '123' }, detail('PREPARE', []));
    expect(paths()).toContain('/run/create');
    expect(events.some(e => e.type === 'failure' && (e as any).code === 'tmates_caller')).toBe(false);
  });

  it.each(['sa-converge:1', 'board:1', 'schedule:1'])('rejects synthetic turn id %s despite a clean caller', async turnId => {
    await send({ ...turn, turnId });
    expect(requests).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_caller' });
  });

  it('pins the first observed input ID even if the same prompt replaces it after a restart', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    await restart();
    answers.push(detail('WAITING', [{ ...user, id: 'foreign' }, reply]));
    await vi.advanceTimersByTimeAsync(1);
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_conflict' });
    expect(finals()).toEqual([]);
  });

  it('refuses an echoed copy of a previous history page', async () => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, waiting, {}, detail('WAITING', [...history, ...history]));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_conflict' });
    expect(finals()).toEqual(['first']);
  });

  it('does not stop a new external input after an error on the first turn', async () => {
    await send(turn, { id: '123' }, { ...waiting, error: 'failed' });
    await restart('close-control');
    await send(cancel, detail('RUNNING', [...history, { ...user, id: 'other' }]));
    expect(paths()).not.toContain('/run/stop');
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
  });

  it('pins an input observed only on a failed snapshot before retrying', async () => {
    await send(turn, { id: '123' }, { ...waiting, error: 'failed' });
    await restart();
    await send(follow, detail('WAITING', [{ ...user, id: 'foreign' }, reply]));
    expect(paths()).not.toContain('/run/input');
    expect(events.at(-1)).toMatchObject({ code: 'tmates_conflict' });
  });

  it('keeps a requested close fenced even when its initial read failed', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    await send(cancel, new Error('timeout'));
    await restart('close-control');
    await vi.advanceTimersByTimeAsync(1);
    expect(events.some(e => e.type === 'ready' && e.recoveredTurn)).toBe(false);
    expect(paths().filter(p => p === '/run/detail')).toHaveLength(2);
    await send(cancel, detail('SLEEPING'));
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
  });

  it('does not stop a cancelled turn again on a stale running snapshot', async () => {
    await send(turn, { id: '123' }, detail('RUNNING'));
    await send(stop, detail('RUNNING'), {});
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(3000);
    expect(events.at(-1)).toMatchObject({ status: 'cancelled' });
    await restart('close-control');
    answers.push(detail('RUNNING'), detail('SLEEPING'));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
  });

  it('pins the input first seen by a close worker before a stop whose receipt is lost', async () => {
    await send(turn, { id: '123' }, detail('PREPARE', []));
    await restart('close-control');
    await send(cancel, detail('RUNNING', [user]), new Error('timeout'));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
    await restart('close-control');
    await send(cancel, detail('WAITING', [{ ...user, id: 'foreign' }, reply]));
    expect(paths()).not.toContain('/run/exit');
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_conflict' });
  });

  it('does not resume polling a turn after a lost close receipt', async () => {
    await send(turn, { id: '123' }, detail('RUNNING'));
    await send(cancel, detail('RUNNING'), new Error('timeout'));
    await restart('close-control');
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(1);
    expect(finals()).toEqual([]);
    expect(events.some(e => e.type === 'ready' && e.recoveredTurn)).toBe(false);
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
  });

  it.each(['checking', 'stop', 'exit'])('rejects a plain reattach with a durable %s close fence', async step => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    const crashed = structuredClone(snapshot());
    (crashed.providerState as any).closingStep = step;
    runner.dispose();
    events = [];
    runner = spawn();
    await runner.accept(hello);
    await runner.accept({ ...start, type: 'resume', state: crashed, resumeMode: 'reattach', sessionId: 'session' });
    expect(events.some(e => e.type === 'ready')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_close_recovery_required' });
  });

  it('redelivers the exact unacknowledged answer on resume without persisting its text', async () => {
    await restart('reattach', 'session', true);
    await send(turn, { id: '123' }, waiting);
    expect(finals()).toEqual(['first']);
    expect(JSON.stringify(snapshot())).not.toContain(reply.content);
    answers.push(detail('SLEEPING', [...history, { ...reply, id: 'other', content: 'newer' }]));
    await restart('reattach', 'session', true);
    expect(events.at(-1)).toMatchObject({ type: 'ready', pendingFinals: [{ turnId: turn.turnId, content: 'first' }] });
    const ack = { ...hello, type: 'final_ack' as const, turnId: turn.turnId };
    await send(ack);
    expect(events.at(-2)?.type).toBe('lineage_changed');
    expect(snapshot().providerState?.receipts).toBeUndefined();
    await send(ack);
    expect(events.at(-1)?.type).toBe('status');
    await restart('reattach', 'session', true);
    expect(events.at(-1)?.type).toBe('ready');
    expect(events.at(-1)).not.toHaveProperty('pendingFinals');
    expect(paths()).toEqual(['/run/create', '/run/detail', '/run/detail']);
  });

  it('keeps unacknowledged finals and their original attempts across a control close and rebuild', async () => {
    await restart('reattach', 'session', true);
    await send({ ...turn, dispatchAttempt: 5 }, { id: '123' }, waiting);
    await restart('close-control', 'session', true);
    await send(cancel, detail('SLEEPING'));
    answers.push(detail('SLEEPING'));
    await restart('rebuild', 'session', true);
    expect(events.at(-1)).toMatchObject({ type: 'ready', pendingFinals: [{ turnId: turn.turnId, content: 'first' }] });
    expect(snapshot()).toMatchObject({ generation: 2, providerState: { receipts: [{ dispatchAttempt: 5 }] } });
    expect(snapshot().agentThreadId).toBeUndefined();
    await send({ ...hello, type: 'final_ack', turnId: turn.turnId });
    expect(snapshot().providerState?.receipts).toBeUndefined();
    expect(paths().filter(p => p === '/run/create')).toHaveLength(1);
  });

  it('bounds unacknowledged answers and never resubmits a blocked turn', async () => {
    await restart('reattach', 'session', true);
    await send(turn, { id: '123' }, waiting);
    const messages = [...history];
    for (let n = 2; n <= 4; n++) {
      const prior = detail('WAITING', [...messages]);
      messages.push({ ...user, id: 'u' + n }, { ...reply, id: 'm' + n });
      await send({ ...turn, turnId: 'om_' + n }, prior, {}, detail('WAITING', [...messages]));
    }
    await send({ ...turn, turnId: 'om_5' });
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_delivery' });
    expect(paths().filter(p => p === '/run/input')).toHaveLength(3);
    expect(finals()).toHaveLength(4);
  });

  it('refuses a substituted final on recovery and never replays in close-control mode', async () => {
    await restart('reattach', 'session', true);
    await send(turn, { id: '123' }, waiting);
    await restart('close-control', 'session', true);
    expect(events.at(-1)?.type).toBe('ready');
    expect(events.at(-1)).not.toHaveProperty('pendingFinals');
    expect(paths()).toHaveLength(2);
    answers.push(detail('WAITING', [user, { ...reply, content: 'changed' }]));
    await restart('reattach', 'session', true);
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_delivery' });
  });

  it('recovers an uncertain create without a duplicate or false close', async () => {
    await send(turn, new Error('secret server response'));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
    expect(JSON.stringify(events)).not.toContain('secret server response');
    await restart();
    await send(follow);
    await send(cancel);
    expect(paths()).toEqual(['/run/create']);
    expect(events.at(-1)).toMatchObject({ type: 'failure', status: 'ambiguous' });
  });

  it('settles a mid-create crash in the ready snapshot even if the host batches stdout', async () => {
    await send(turn, new Error('timeout'));
    const beforeReceipt = events.find(e => e.type === 'lineage_changed' && e.state.providerState?.pending)!;
    events = [beforeReceipt];
    await restart();
    const ready = events.find(e => e.type === 'ready');
    expect(ready?.recoveredTurn?.turnId).toBe('om_one');
    expect(ready?.state.providerState?.pending).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', turnId: 'om_one' });
    await restart();
    expect(events.at(-1)).toMatchObject({ type: 'ready' });
    expect(requests).toHaveLength(1);
  });

  it('keeps the input boundary across timeouts, restarts and a same-text retry', async () => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, waiting, new Error('timeout'), waiting);
    vi.setSystemTime(Date.now() + 93_000);
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(3000);
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', turnId: 'om_two' });
    await restart();
    await send({ ...turn, turnId: 'om_three' }, waiting);
    expect(events.at(-1)).toMatchObject({ code: 'tmates_input_unknown' });
    expect(paths().filter(p => p === '/run/input')).toHaveLength(1);
    const late = [...history, { ...user, id: 'u2' }, { ...reply, id: 'm2', content: 'late' }];
    await send({ ...turn, turnId: 'om_four' }, detail('WAITING', late), {},
      detail('WAITING', [...late, { ...user, id: 'u4' }, { ...reply, id: 'm4', content: 'fresh' }]));
    expect(finals()).toEqual(['fresh']);
  });

  it('permits a new turn after explicit rejection, without retrying the first one', async () => {
    await send(turn, new Response(null, { status: 403 }));
    expect(events.at(-1)).toMatchObject({ status: 'failed', code: 'tmates_http' });
    await restart();
    await send(follow, { id: '123' }, waiting);
    expect(paths()).toEqual(['/run/create', '/run/create', '/run/detail']);
    expect(finals()).toEqual(['first']);
  });

  it.each(['SLEEPING', 'WAITING'])('reconciles a lost %s write receipt after restart without resending', async status => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, detail(status), new Error('timeout'), waiting);
    if (status === 'SLEEPING') {
      expect(requests.at(-2)?.body).toMatchObject({ initialInput: { content: 'go', resetContext: false } });
    }
    expect(snapshot().providerState?.pending).toMatchObject({ confirmed: false });
    await restart();
    answers.push(detail('WAITING', [...history, { ...user, id: 'u2' }, { ...reply, id: 'm2', content: 'second' }]));
    await vi.advanceTimersByTimeAsync(1);
    expect(paths().filter(p => p === '/run/input' || p === '/run/awaken')).toEqual([
      status === 'SLEEPING' ? '/run/awaken' : '/run/input',
    ]);
    expect(finals()).toEqual(['second']);
  });

  it('allows message lag after a long running turn', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    vi.setSystemTime(Date.now() + 180_000);
    answers.push(detail('WAITING', [user]), waiting);
    await vi.advanceTimersByTimeAsync(6000);
    expect(finals()).toEqual(['first']);
  });

  it('distinguishes not ready from a lost stop receipt and never repeats the stop', async () => {
    await send(turn, { id: '123' }, detail('PREPARE', []));
    await send(stop);
    expect(events.at(-1)).toMatchObject({ code: 'terminal_input_not_ready', retryable: true });
    answers.push(detail('RUNNING', [user]));
    await vi.advanceTimersByTimeAsync(3000);
    await send(stop, detail('RUNNING', [user]), new Error('no response'));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', requestId: 'stop' });
    await restart();
    answers.push(detail('RUNNING', [user]));
    await vi.advanceTimersByTimeAsync(1);
    await send(stop);
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
  });

  it('only retries a transient read and accepts a released run with a matching final', async () => {
    await send(turn, { id: '123' }, new Response(null, { status: 503 }), detail('RELEASED'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(paths()).toEqual(['/run/create', '/run/detail', '/run/detail']);
    expect(finals()).toEqual(['first']);
  });

  it('confirms stop only once the matching input leaves the queue', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    await send(stop, detail('RUNNING', [user]), {});
    await restart();
    answers.push({ ...waiting, queuedInputs: [{}] }, detail('WAITING', [user]));
    await vi.advanceTimersByTimeAsync(1);
    expect(events.at(-1)).not.toMatchObject({ type: 'failure' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(events.at(-1)).toMatchObject({ type: 'failure', status: 'cancelled' });
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
  });

  it('will not close on stale sleeping or queued snapshots after awaken', async () => {
    await send(turn, { id: '123' }, waiting);
    await send(follow, detail('SLEEPING'), {}, detail('RUNNING'));
    const fresh = [...history, { ...user, id: 'u2' }];
    answers.push(detail('SLEEPING'), { ...detail('SLEEPING', fresh), queuedInputs: [{}] },
      detail('RUNNING', fresh), {}, detail('WAITING', fresh), {}, detail('SLEEPING', fresh));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().slice(-7)).toEqual(['/run/detail', '/run/detail', '/run/detail', '/run/stop', '/run/detail', '/run/exit', '/run/detail']);
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
  });

  it.each(['RUNNING', 'WAITING'])('persists close intent across lost %s receipts', async status => {
    await send(turn, { id: '123' }, detail('RUNNING'));
    await send(cancel, detail(status), new Error('timeout'));
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
    await restart('close-control');
    answers.push(detail(status), detail('SLEEPING'));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().filter(p => ['/run/stop', '/run/exit'].includes(p))).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
  });

  it('does not send another stop when an interrupt queues behind an uncertain close', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    answers.push(detail('RUNNING', [user]), {}, new Error('disconnected'));
    const closing = runner.accept(cancel);
    const interrupt = runner.accept(stop);
    await advanceClose();
    await Promise.all([closing, interrupt]);
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'failure', code: 'tmates_closing' });
  });

  it('rejects a stale sleep after a completed wake, even in a fresh close worker', async () => {
    await send(turn, { id: '123' }, waiting);
    const fresh = [...history, { ...user, id: 'u2' }, { ...reply, id: 'm2', content: 'second' }];
    await send(follow, detail('SLEEPING'), {}, detail('WAITING', fresh));
    expect(finals()).toEqual(['first', 'second']);
    await restart('close-control');
    answers.push(detail('SLEEPING'), detail('WAITING', fresh), {}, detail('SLEEPING', fresh));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().slice(-4)).toEqual(['/run/detail', '/run/detail', '/run/exit', '/run/detail']);
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
  });

  it.each(['RUNNING', 'WAITING'])('does not close over a manual input in %s', async status => {
    await send(turn, { id: '123' }, waiting);
    const foreign = detail(status, [...history, { ...user, id: 'other', content: 'manual' }]);
    answers.push(foreign, {}, detail('RELEASED'));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().slice(2)).toEqual(['/run/detail']);
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous' });
  });

  it('can retire a conflicted run once the sandbox has been released', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user, { ...user, id: 'other' }]));
    expect(events.at(-1)).toMatchObject({ code: 'tmates_conflict' });
    await restart('close-control');
    await send(cancel, detail('RELEASED', [user, { ...user, id: 'other' }]));
    expect(events.at(-1)).toMatchObject({ status: 'closed' });
    expect(paths().slice(2)).toEqual(['/run/detail']);
  });

  it('does not publish a partial answer after losing the stop receipt across restart', async () => {
    await send(turn, { id: '123' }, detail('RUNNING'));
    await send(stop, detail('RUNNING'), new Error('disconnected'));
    await restart();
    answers.push(waiting);
    await vi.advanceTimersByTimeAsync(1);
    expect(finals()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ status: 'ambiguous', code: 'tmates_stop_unknown', turnId: 'om_one' });
    expect(paths().filter(p => p === '/run/stop')).toHaveLength(1);
  });

  it('checks the input again before interrupting a run with a newer manual turn', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    await send(stop, detail('RUNNING', [...history, { ...user, id: 'other' }]));
    expect(paths()).not.toContain('/run/stop');
    expect(events.at(-1)).toMatchObject({ type: 'failure', requestId: 'stop' });
  });

  it('bounds an unconfirmed close without repeatedly writing exit', async () => {
    await send(turn, { id: '123' }, waiting);
    answers.push(waiting, {}, ...Array(40).fill(detail('EXITING')));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(events.at(-1)).toMatchObject({ type: 'failure', status: 'ambiguous', code: 'tmates_close_pending' });
    expect(paths().filter(p => p === '/run/exit')).toHaveLength(1);
  });

  it('closes through a control-only worker without claiming the old turn, waiting for exit', async () => {
    await send(turn, { id: '123' }, detail('RUNNING', [user]));
    await restart('close-control');
    answers.push(detail('RUNNING'), {}, waiting, {}, detail('EXITING'), detail('SLEEPING'));
    const closing = runner.accept(cancel);
    await advanceClose();
    await closing;
    expect(paths().slice(2)).toEqual(['/run/detail', '/run/stop', '/run/detail', '/run/exit', '/run/detail', '/run/detail']);
    expect(events.filter(e => e.type === 'failure')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'closed' });
    expect(snapshot().providerState?.pending).toBeUndefined();
    await restart('rebuild');
    expect(snapshot()).toMatchObject({ generation: 2 });
    expect(snapshot().agentThreadId).toBeUndefined();
  });
});
