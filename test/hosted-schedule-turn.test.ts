/**
 * Scheduled tasks of a platform-hosted Bot: the platform client, and the daemon
 * glue that registers a task from a person's own interaction.
 *
 * Run:  npx vitest run --project unit test/hosted-schedule-turn.test.ts
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';
import { HostedTurnProvenanceStore } from '../src/core/hosted-turn-provenance.js';
import {
  registerHostedSchedule,
  revokeHostedSchedule,
  type HostedScheduleClientOptions,
} from '../src/platform/hosted-schedule-client.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/hosted-turn-proof-golden.json', import.meta.url), 'utf8')) as {
  iat: number;
  payloadJson: string;
};
const PLATFORM = 'https://platform.example.test';
const BINDING = { platformUrl: `${PLATFORM}/`, machineToken: 'mt-secret' };
const APP = 'cli_example';

function fakeHttp(responses: Array<{ status: number; json: unknown } | Error>) {
  const calls: Array<{ url: string; body: any; opts: any }> = [];
  const http: NonNullable<HostedScheduleClientOptions['http']> = {
    post: async (url, body, opts) => {
      calls.push({ url, body, opts });
      const next = responses.shift();
      if (!next) throw new Error('no scripted response');
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { calls, http };
}

describe('hosted schedule client', () => {
  it('registers and revokes with the machine token', async () => {
    const { calls, http } = fakeHttp([
      { status: 200, json: { ok: true, id: 'hsg_x', subjectUnionId: 'on_alice' } },
      { status: 200, json: { ok: true } },
    ]);
    const opts = { platformUrl: PLATFORM, binding: BINDING, http };
    expect(await registerHostedSchedule({
      appId: APP, scheduleId: 'a1b2c3d4', name: '日报', unionId: 'on_alice', turnGrantId: 'card-grant-000000001',
    }, opts)).toEqual({ ok: true });
    expect(await revokeHostedSchedule({ appId: APP, scheduleId: 'a1b2c3d4' }, opts)).toEqual({ ok: true });
    expect(calls.map(c => [c.url, c.opts.headers.authorization, c.body])).toEqual([
      [`${PLATFORM}/v1/machine/hosted-schedules/register`, 'Bearer mt-secret',
        { appId: APP, scheduleId: 'a1b2c3d4', name: '日报', unionId: 'on_alice', turnGrantId: 'card-grant-000000001' }],
      [`${PLATFORM}/v1/machine/hosted-schedules/revoke`, 'Bearer mt-secret', { appId: APP, scheduleId: 'a1b2c3d4' }],
    ]);
  });

  it('orders a deletion revoke after a registration already in flight', async () => {
    const events: string[] = [];
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const http: NonNullable<HostedScheduleClientOptions['http']> = {
      post: async (url, body: any) => {
        if (url.endsWith('/register')) {
          events.push('register:begin');
          markStarted();
          await gate;
          events.push('register:commit');
          return { status: 200, json: { ok: true, subjectUnionId: body.unionId } };
        }
        if (url.endsWith('/revoke')) {
          events.push('revoke:commit');
          return { status: 200, json: { ok: true } };
        }
        throw new Error(`unexpected ${url}`);
      },
    };
    const opts = { platformUrl: PLATFORM, binding: BINDING, http };
    const registering = registerHostedSchedule({
      appId: APP, scheduleId: 'a1b2c3d4', unionId: 'on_bob', turnGrantId: 'card-grant-000000001',
    }, opts);
    await started;
    const revoking = revokeHostedSchedule({ appId: APP, scheduleId: 'a1b2c3d4' }, opts);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toEqual(['register:begin']);
    release();
    expect(await registering).toEqual({ ok: true });
    expect(await revoking).toEqual({ ok: true });
    expect(events).toEqual(['register:begin', 'register:commit', 'revoke:commit']);
  });

  it('names the outcomes the daemon acts on and never throws', async () => {
    const register = { appId: APP, scheduleId: 'a1b2c3d4', unionId: 'on_alice', turnGrantId: 'card-grant-000000001' };
    const run = async (response: { status: number; json: unknown } | Error) =>
      registerHostedSchedule(register, { platformUrl: PLATFORM, binding: BINDING, http: fakeHttp([response]).http });
    expect(await run({ status: 404, json: {} })).toEqual({ ok: false, reason: 'not_deployed' });
    expect(await run({ status: 403, json: { error: 'machine_mismatch' } }))
      .toEqual({ ok: false, reason: 'failed', detail: 'http 403 machine_mismatch' });
    expect(await run(new Error('socket hang up'))).toEqual({ ok: false, reason: 'failed', detail: 'socket hang up' });
    expect(await registerHostedSchedule(register, { platformUrl: PLATFORM, binding: null })).toEqual({ ok: false, reason: 'unbound' });
    // A registration answered for another person is not a registration.
    expect(await registerHostedSchedule({ appId: APP, scheduleId: 'a1b2c3d4', unionId: 'on_alice', turnGrantId: 'card-grant-000000001' }, {
      platformUrl: PLATFORM, binding: BINDING, http: fakeHttp([{ status: 200, json: { ok: true, subjectUnionId: 'on_bob' } }]).http,
    })).toEqual({ ok: false, reason: 'failed', detail: 'invalid register response' });
  });
});

function daemonGlue(options: { hosted?: boolean } = {}) {
  const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const code = ['registerHostedScheduleFor'].map(name => {
    const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
    if (!fn) throw new Error(`Missing production function ${name}`);
    return ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  }).join('\n');
  const now = golden.iat * 1000 + 1000;
  const provenance = new HostedTurnProvenanceStore({ now: () => now });
  const scope = {
    getBot: () => ({ config: { larkTransport: options.hosted === false ? { mode: 'direct' } : { mode: 'hosted', platformUrl: PLATFORM } } }),
    hostedTurnProvenance: provenance,
    registerHostedSchedule: vi.fn(async (): Promise<any> => ({ ok: true })),
    logger: { warn: vi.fn(), info: vi.fn() },
  };
  const fns = new Function('scope', `with (scope) { ${code}; return { registerHostedScheduleFor }; }`)(scope);
  return { scope, provenance, ...fns };
}

describe('daemon glue for a hosted scheduled task', () => {
  it('registers a task with the platform reference of the person\'s own interaction', async () => {
    const g = daemonGlue();
    const cardGrant = 'card-grant-000000001';
    const cardRef = g.provenance.capture({
      appId: APP, eventId: 'evt-card-1', eventType: 'card.action.trigger', generation: 42, turnGrantId: cardGrant,
      turnProof: issueHostedTurnProofForTest({
        eventId: 'evt-card-1', eventType: 'card.action.trigger', turnGrantId: cardGrant,
        jti: createHash('sha256').update('evt-card-1').digest().subarray(0, 16).toString('base64url'),
      }),
    });
    const task = { id: 'a1b2c3d4', name: '日报' };
    expect(await g.registerHostedScheduleFor(APP, task, 'on_alice', cardRef)).toBe('registered');
    expect(g.scope.registerHostedSchedule).toHaveBeenCalledWith({
      appId: APP, scheduleId: 'a1b2c3d4', name: '日报', unionId: 'on_alice',
      turnProof: expect.any(String), turnGrantId: cardGrant,
    }, { platformUrl: PLATFORM });

    expect(await g.registerHostedScheduleFor(APP, task, 'on_alice', undefined)).toBe('failed');
    g.scope.registerHostedSchedule.mockResolvedValueOnce({ ok: false, reason: 'not_deployed' });
    expect(await g.registerHostedScheduleFor(APP, task, 'on_alice', cardRef)).toBe('not_required');
    g.scope.registerHostedSchedule.mockResolvedValueOnce({ ok: false, reason: 'failed', detail: '连接超时（1500ms）' });
    expect(await g.registerHostedScheduleFor(APP, task, 'on_alice', cardRef, 1_500)).toBe('failed');
    expect(g.scope.registerHostedSchedule).toHaveBeenLastCalledWith(expect.anything(), { platformUrl: PLATFORM, timeoutMs: 1_500 });
    expect(g.scope.registerHostedSchedule).toHaveBeenCalledTimes(3);

    const direct = daemonGlue({ hosted: false });
    expect(await direct.registerHostedScheduleFor(APP, task, 'on_alice', undefined)).toBe('not_required');
    expect(direct.scope.registerHostedSchedule).not.toHaveBeenCalled();
  });
});
