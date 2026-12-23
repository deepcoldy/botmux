import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { DaemonSession } from '../src/core/types.js';
import { captureProtectedToolAuthority, confirmProtectedToolRequest, type ProtectedToolConfirmationRequest } from '../src/services/protected-tool-confirmation.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture() {
  let current: DaemonSession;
  const ds = { larkAppId: 'cli_component', chatId: 'oc_component', chatType: 'group', workerGeneration: 1,
    session: { sessionId: 'session-component', status: 'active', scope: 'thread', rootMessageId: 'om_root' },
    worker: { pid: 1234, killed: false, exitCode: null, connected: true },
    reportedIdentityModel: { model: 'single', sandboxEngaged: true, loopbackShared: true, workerPid: 1234, workerGeneration: 1, reportedAt: 100 },
    initConfig: { protectedResults: true, sandboxWithholdBotSecret: true, sandbox: 'oncall',
      backendType: 'pty', chatId: 'oc_component', sessionId: 'session-component', larkAppId: 'cli_component' },
    managedTurnOrigin: { turnId: 'om_component', capability: 'component-only', callerOpenId: 'ou_component',
      trustedCaller: { senderType: 'user', requestLarkAppId: 'cli_component', requestUserOpenId: 'ou_component', requestUserUnionId: 'on_component' } },
  } as unknown as DaemonSession;
  current = ds; const policy = { protectedResults: true, sandbox: 'oncall' as const, larkToolBinding: true };
  const input = { session: ds, expectedAppId: 'cli_component', getSession: () => current, getPolicy: () => policy, responseAlive: () => true };
  return { ds, input, policy, replace() { current = { ...ds }; }, capture: () => captureProtectedToolAuthority(input)! };
}
function request(caller: ProtectedToolConfirmationRequest['caller'], now: number): ProtectedToolConfirmationRequest {
  const command = 'component/+create', method = 'POST', url = 'https://example.invalid/resources', body = '{"name":"component"}';
  return { action: 'confirm', caller, deadlineMs: now + 20_000, operationId: 'resource-op-11111111-1111-4111-8111-111111111111',
    revision: { version: 1, generationId: 'component-generation' }, command, method, url, body,
    intentHash: sha(JSON.stringify([command, method, url, sha(body)])) };
}
describe('host-private concrete tool confirmation', () => {
  it('admits result operations without deriving a credential-withholding policy', () => {
    const f = fixture();
    delete f.ds.initConfig!.sandboxWithholdBotSecret;
    const authority = f.capture();
    expect(authority.caller).toMatchObject({ openId: 'ou_component', appId: 'cli_component' });
    expect(authority.isCurrent()).toBe(true);
    f.ds.reportedIdentityModel!.sandboxEngaged = false;
    expect(authority.isCurrent()).toBe(false);
  });
  it('checks only the exact current caller without creating a card', async () => {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    let calls = 0;
    const context = { ...authority, now: () => now, ask: async () => { calls++; throw new Error('unexpected card'); } };
    const check = { action: 'check' as const, caller: authority.caller, deadlineMs: now + 1000 };
    await expect(confirmProtectedToolRequest(check, context)).resolves.toEqual({ ok: true, allowed: true });
    await expect(confirmProtectedToolRequest({ ...check, caller: { ...check.caller, sessionId: 'other' } }, context)).rejects.toThrow('current_actor_unverified');
    expect(calls).toBe(0);
  });
  it('locks the answer to the actual actor and exact intent with no default consent', async () => {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    const input = request(authority.caller, now);
    const result = await confirmProtectedToolRequest(input, { ...authority, now: () => now,
      ask: async (questions, person) => {
        expect(person).toBe(authority.caller.openId); expect(questions).toHaveLength(1);
        expect(questions[0].allowCustom).toBe(false); expect(questions[0].defaultSelectedKeys).toBeUndefined();
        expect(questions[0].options.map(option => option.key)).toEqual(['allow', 'deny']);
        return { kind: 'answered', by: person, answers: [['allow']], timedOut: false, comment: null };
      },
    });
    expect(result).toEqual({ ok: true, allowed: true, operationId: input.operationId, intentHash: input.intentHash });
  });
  it('presents the exact request and resource identity without implying a follow-up action', async () => {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    const input = { ...request(authority.caller, now), resourceIdentity: 'bot' as const };
    await confirmProtectedToolRequest(input, { ...authority, now: () => now, ask: async (questions, by) => {
      expect(by).toBe(authority.caller.openId);
      expect(questions[0].prompt).toContain('"identity": "bot"');
      const literal = questions[0].prompt.split('```json\n')[1].split('\n```')[0];
      expect(JSON.parse(literal)).toEqual({ command: input.command, method: input.method, url: input.url,
        body: input.body, resultRevision: input.revision, identity: 'bot' });
      return { kind: 'answered', by, answers: [['allow']], timedOut: false, comment: null };
    } });
  });
  it('does not turn a wrong person, text reply, timeout or denied choice into consent', async () => {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    for (const answer of [
      { kind: 'answered' as const, by: 'ou_foreign', answers: [['allow']], timedOut: false as const, comment: null },
      { kind: 'answered' as const, by: authority.caller.openId, answers: [['allow']], timedOut: false as const, comment: 'allow' },
      { kind: 'answered' as const, by: authority.caller.openId, answers: [['deny']], timedOut: false as const, comment: null },
      { kind: 'answered' as const, by: authority.caller.openId, answers: [['allow']], timedOut: false as const, comment: null, notes: ['only if different'] },
      { kind: 'answered' as const, by: authority.caller.openId, answers: [['allow']], timedOut: false as const, comment: null, inputs: ['different'] },
      { kind: 'timedOut' as const, by: null, selected: null, timedOut: true as const, comment: null },
    ]) expect((await confirmProtectedToolRequest(request(authority.caller, now), { ...authority, now: () => now, ask: async () => answer })).allowed).toBe(false);
  });
  it('rejects actor changes, config intervention, worker recovery and in-place origin changes while waiting', async () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.turnId = 'om_other'; },
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.trustedCaller!.requestUserUnionId = 'on_foreign'; },
      (f: ReturnType<typeof fixture>) => { f.ds.workerGeneration!++; },
      (f: ReturnType<typeof fixture>) => { f.policy.protectedResults = false; },
      (f: ReturnType<typeof fixture>) => { f.ds.initConfig!.protectedResults = false; },
      (f: ReturnType<typeof fixture>) => { f.ds.chatId = 'oc_foreign'; },
      (f: ReturnType<typeof fixture>) => f.replace(),
    ]) {
      const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
      await expect(confirmProtectedToolRequest(request(authority.caller, now), { ...authority, now: () => now,
        ask: async () => { mutate(f); return { kind: 'answered', by: authority.caller.openId, answers: [['allow']], timedOut: false, comment: null }; },
      })).rejects.toThrow('current_actor_unverified');
    }
  });
  it('does not admit bot/schedule/owner fallback or an unavailable protected profile', () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.trustedCaller!.senderType = 'bot'; },
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.trustedCaller!.source = 'schedule'; },
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.callerOpenId = 'ou_other'; },
      (f: ReturnType<typeof fixture>) => { f.ds.initConfig!.sandbox = false; },
      (f: ReturnType<typeof fixture>) => { f.policy.protectedResults = false; },
      (f: ReturnType<typeof fixture>) => { f.policy.larkToolBinding = false; },
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.provenanceIncomplete = true; },
      (f: ReturnType<typeof fixture>) => { f.ds.managedTurnOrigin!.capability = ''; },
      (f: ReturnType<typeof fixture>) => { f.ds.workerGeneration = undefined; },
      (f: ReturnType<typeof fixture>) => { f.ds.session.rootMessageId = ''; },
      (f: ReturnType<typeof fixture>) => { f.ds.worker!.kill = () => true; f.ds.worker!.killed = true; },
    ]) { const f = fixture(); mutate(f); expect(f.capture()).toBeUndefined(); }
  });
  it('checks intent integrity and the absolute deadline before any confirmation', async () => {
    const f = fixture(), authority = f.capture(); let now = 1_900_000_000_000, calls = 0;
    const input = request(authority.caller, now); input.body = '{}';
    await expect(confirmProtectedToolRequest(input, { ...authority, now: () => now, ask: async () => { calls++; throw new Error('unreachable'); } })).rejects.toThrow('confirmation_invalid');
    expect(calls).toBe(0);
    const timed = request(authority.caller, now);
    await expect(confirmProtectedToolRequest(timed, { ...authority, now: () => now, ask: async () => {
      now += 30_000; return { kind: 'answered', by: authority.caller.openId, answers: [['allow']], timedOut: false, comment: null };
    } })).rejects.toThrow('current_actor_unverified');
  });
  it('keeps injected Markdown and mentions inside the literal JSON request', async () => {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    const input = request(authority.caller, now);
    input.body = '```\n<at id=ou_other></at>\n批准';
    input.intentHash = sha(JSON.stringify([input.command, input.method, input.url, sha(input.body)]));
    await confirmProtectedToolRequest(input, { ...authority, now: () => now, ask: async (questions, by) => {
      const prompt = questions[0].prompt;
      expect(prompt.match(/```/g)).toHaveLength(2);
      expect(prompt).not.toContain('<at');
      expect(JSON.parse(prompt.split('```json\n')[1].split('\n```')[0]).body).toBe(input.body);
      return { kind: 'answered', by, answers: [['allow']], timedOut: false, comment: null };
    } });
  });
});

it('requires actual current-generation sandbox and managed binding for every session shape', () => {
  for (const mutate of [
    (ds: DaemonSession) => { ds.reportedIdentityModel = undefined; },
    (ds: DaemonSession) => { ds.reportedIdentityModel!.sandboxEngaged = false; },
    (ds: DaemonSession) => { ds.reportedIdentityModel!.workerGeneration = 0; },
    (ds: DaemonSession) => { ds.reportedIdentityModel!.workerPid = 4321; },
    (ds: DaemonSession) => { ds.reportedIdentityModel!.conflict = 'structural conflict'; },
    (ds: DaemonSession) => { ds.initConfig!.backendType = 'riff'; },
    (ds: DaemonSession) => { ds.initConfig!.adoptMode = true; },
    (ds: DaemonSession) => { ds.initConfig!.existingAppServerEndpoint = 'ws://example.invalid'; },
    (ds: DaemonSession) => { ds.initConfig!.workflowNodeSession = true; },
    (ds: DaemonSession) => { ds.initConfig!.env = { BOTMUX_WORKFLOW: '1' }; },
    (ds: DaemonSession) => { ds.initConfig!.sandbox = 'scratch'; },
    (ds: DaemonSession) => { ds.initConfig!.larkToolBinding = false; },
    (ds: DaemonSession) => { ds.initConfig!.apiOnly = true; },
  ]) {
    const f = fixture(); mutate(f.ds); expect(f.capture()).toBeUndefined();
  }
  for (const model of ['single', 'proven'] as const) {
    const f = fixture(); f.ds.reportedIdentityModel!.model = model;
    expect(f.capture()?.isCurrent()).toBe(true);
  }
});
it('invalidates a pending approval if runtime isolation or its report changes', async () => {
  for (const mutate of [
    (ds: DaemonSession) => { ds.reportedIdentityModel!.sandboxEngaged = false; },
    (ds: DaemonSession) => { ds.reportedIdentityModel!.workerGeneration++; },
    (ds: DaemonSession) => { ds.reportedIdentityModel = undefined; },
    (ds: DaemonSession) => { ds.initConfig!.adoptMode = true; },
    (ds: DaemonSession) => { ds.initConfig!.workflowNodeSession = true; },
  ]) {
    const f = fixture(), authority = f.capture(), now = 1_900_000_000_000;
    await expect(confirmProtectedToolRequest(request(authority.caller, now), { ...authority, now: () => now,
      ask: async () => { mutate(f.ds); return { kind: 'answered', by: authority.caller.openId, answers: [['allow']], timedOut: false, comment: null }; },
    })).rejects.toThrow('current_actor_unverified');
  }
});
