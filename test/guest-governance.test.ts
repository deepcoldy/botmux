import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GuestLedger, type Approval, type DecisionInput, type PublicMessage } from '../src/core/guest-governance/ledger.js';
import { approvalCard, GuestWorkflow, type GuestAgentRequest, type GuestServices } from '../src/core/guest-governance/workflow.js';
import { type Action, type TaskOrigin, type ToolHost } from '../src/core/guest-governance/policy.js';
import { cardDecision, publicMessages, tieredRole, topicDecision } from '../src/core/guest-governance/ingress.js';
import { questionAnchor } from '../src/core/guest-governance/identity.js';
import { composeEffectiveSubstituteMode, isPersonalSubstituteOwnerSender } from '../src/core/personal-substitute-runtime.js';

const origin: TaskOrigin = {
  appId: 'cli_a', senderId: 'ou_guest', ownerId: 'ou_owner', chatId: 'oc_test', rootId: 'om_topic', messageId: 'om_in',
  chatType: 'group', cliId: 'codex-app', model: 'synthetic', revision: 'v1',
};
const owner: DecisionInput = { openId: 'ou_owner', senderType: 'user', decision: 'approve',
  appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId };
const targets = [{ openId: 'ou_owner', userId: 'collision' }];
const event = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_guest' } },
  message: { message_type: 'text', chat_type: 'group', chat_id: origin.chatId, message_id: 'om_reply',
    root_id: origin.rootId, create_time: '123', content: JSON.stringify({ text: '/ok' }) } };
const edit: Action = { tool: 'repo_update', target: 'shop', parameters: { branch: 'dev', version: 'v1' } };
const sensitive: Action = { tool: 'protected_read', target: 'review', parameters: {} };
const check = { tool: 'check_active_grants', target: 'current' };
const read = { tool: 'kb_read', target: 'public' };
const host: ToolHost = {
  names: [edit.tool, sensitive.tool, read.tool],
  inspect: a => ({ effect: a.tool === edit.tool ? 'write' : a.tool === read.tool ? 'read' : 'sensitive_read',
    description: 'scoped', revision: '1' }),
  execute: async action => ({ publicSummary: action.tool }),
};
let dir: string;
let ledger: GuestLedger;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guest-ledger-'));
  now = 100;
  ledger = new GuestLedger(dir, () => now);
});
afterEach(() => { vi.useRealTimers(); ledger.close(); rmSync(dir, { recursive: true, force: true }); });

function reopen() {
  ledger.close();
  ledger = new GuestLedger(dir, () => now);
}

function harness(overrides: Partial<GuestServices> = {}) {
  const calls: Action[] = [], cards: Approval[] = [], answers: string[] = [], requests: GuestAgentRequest[] = [];
  const uncertain = vi.fn(async () => {});
  const services: GuestServices = {
    ledger, current: () => true, uncertain,
    tools: () => ({ ...host, async execute(action, ctx) {
      calls.push(action);
      return host.execute(action, ctx);
    } }),
    async agent(request) {
      requests.push(request);
      if (request.lane === 'guest') {
        await request.call(edit);
        await request.call(read);
        await request.call(edit);
        return 'public finding';
      }
      await request.call(check);
      await request.call(edit);
      return 'receipt';
    },
    async answer(_, text) { answers.push(text); },
    async ask(row) { cards.push(row); return { card: 'om_card', dm: 'oc_dm' }; },
    ...overrides,
  };
  const workflow = new GuestWorkflow(services);
  return { workflow, calls, cards, answers, requests, services, uncertain,
    receive: (input = origin) => workflow.receive(input, 'guest', 'question', []) };
}

it('retains long public answers to prefixed requests before and after approval while keeping the disclosure filter', async () => {
  const target = { mode: 'thread', rootMessageId: origin.rootId } as const;
  const input: TaskOrigin = { ...origin, delivery: { target, ownerPolicy: {
    personal: true, transport: 'platform', replyFormat: 'card', personalOwner: { openId: origin.ownerId },
    personalBridge: { providerChatId: origin.chatId, source: {
      prefixedRequest: true, internal: true, messageId: origin.messageId, chatType: origin.chatType, replyTarget: target,
    } },
  } } };
  const answer = '合成'.repeat(7200) + '末尾';
  const h = harness({ async agent(request) {
    if (request.origin.messageId === 'om_hidden') return answer + ' PRIV_SENTINEL';
    if (request.origin.messageId === 'om_approved') {
      if (request.lane !== 'guest') await request.call(check);
      await request.call(edit);
      if (request.lane === 'guest') return 'draft';
    }
    return answer;
  } });
  await h.receive(input);
  expect(h.answers).toEqual([answer]);
  const row = await h.receive({ ...input, messageId: 'om_approved' });
  expect(h.answers.at(-1)).toBe('draft');
  await h.workflow.decide(row.id, owner);
  expect(h.answers.at(-1)).toContain(answer);
  await h.receive({ ...input, messageId: 'om_hidden' });
  expect(h.answers.at(-1)).not.toMatch(/合成|PRIV_SENTINEL/);
});

it('takes privilege only from authenticated app-local sender facts', () => {
  expect(tieredRole(targets, event, true, '@ou_owner /ok')).toBe('guest');
  const own = { ...event, sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } } };
  expect(tieredRole(targets, own, true, 'task')).toBe('owner');
  expect(tieredRole(targets, own, true, '【讨论】 test')).toBe('discuss');
  expect(tieredRole(targets, event, true, '/discuss changes')).toBe('discuss');
  for (const sender_type of ['app', 'bot']) expect(tieredRole(targets, { ...own, sender: { ...own.sender, sender_type } }, true, '')).toBe('relay');
  expect(tieredRole(targets, { ...own, message: { ...event.message, message_type: 'merge_forward' } }, true, '')).toBe('relay');
  expect(tieredRole(targets, { ...own, sender: undefined }, true, '')).toBe('unknown');
  expect(tieredRole([...targets, ...targets], own, true, '')).toBe('unknown');
  expect(tieredRole(targets, own, false, '')).toBe('unknown');
  expect(tieredRole(targets, { ...own, header: { tenant_key: 'local' }, sender: { ...own.sender, tenant_key: 'foreign' } }, true, '')).toBe('unknown');
  const mode = { enabled: true, tieredAccessEnabled: true, targetBotAppId: 'cli_a', targets };
  const active = composeEffectiveSubstituteMode('cli_a', undefined, mode);
  expect(isPersonalSubstituteOwnerSender(active, { senderType: 'user', userId: 'collision', isSelf: true })).toBe(false);
  expect(composeEffectiveSubstituteMode('cli_else', undefined, mode)).toBeUndefined();
});

it('uses the same visible topic across people and separate coverage per lane, object and DM question', () => {
  const raw = (id: string, root_id: string, chat_id = origin.chatId) => ({ chat_id, message_id: id, root_id,
    msg_type: 'text', body: { content: '{"text":"public"}' } });
  const messages: PublicMessage[] = publicMessages(origin.chatId, [
    raw(origin.rootId, ''), raw('quote', 'other'), raw('other', 'other'), raw('unmentioned', origin.rootId),
    { ...raw('gone', origin.rootId), recalled: true }, raw('otherchat', origin.rootId, 'different'),
    { ...raw('card', origin.rootId), msg_type: 'interactive' }, { ...raw('ephemeral', origin.rootId), is_ephemeral: true },
  ]);
  messages.push({ ...messages[0], id: 'secret', visibility: 'private' });
  const first = ledger.context(origin, 'guest', messages, 'quote');
  expect(first.delta.map(m => m.id)).toEqual([origin.rootId, 'quote', 'unmentioned']);
  expect(ledger.context(origin, 'guest', messages, 'quote').delta).toEqual(first.delta);
  first.confirm();
  reopen();
  const next = ledger.context({ ...origin, senderId: 'ou_next' }, 'guest', [...messages, { ...messages[0], id: 'later' }], 'quote');
  expect(next.delta.map(m => m.id)).toEqual(['later']);
  expect(next.history).toHaveLength(4);
  expect(ledger.context(origin, 'owner', messages, 'quote').delta).toEqual(first.delta);
  const dm = { ...origin, chatType: 'p2p' as const };
  expect(questionAnchor(dm)).not.toEqual(questionAnchor({ ...dm, senderId: 'ou_next' }));
  expect(questionAnchor(dm)).not.toEqual(questionAnchor({ ...dm, rootId: 'om_next' }));
  expect(ledger.context(dm, 'guest', messages, 'quote').delta.some(m => m.id === 'quote')).toBe(false);
});

it('seals and sends the answer before one batched card, with a separate native turn and no inherited authority', async () => {
  const order: string[] = [];
  const h = harness({
    async answer(_, text) { order.push(text); },
    async ask(row) { order.push(row.id); return { card: 'om_card', dm: 'oc_dm' }; },
  });
  const [row, replay] = await Promise.all([h.receive(), h.receive()]);
  expect(row.id).toBe(replay.id);
  expect(order).toEqual(['public finding', row.id]);
  expect(row.drafts).toHaveLength(1);
  expect(h.calls).toEqual([expect.objectContaining(read)]);
  expect(h.workflow.decide(row.id, { ...owner, openId: 'ou_guest' })).toBeUndefined();
  await h.workflow.decide(row.id, owner);
  expect(h.requests.map(r => r.lane)).toEqual(['guest', 'approved-task:' + row.id]);
  expect(h.requests[1].prompt).toContain('public finding');
  expect(h.requests[1].signal.aborted).toBe(true);
  await expect(h.requests[1].call(edit)).rejects.toThrow();
  expect(h.calls.at(-1)).toEqual(edit);
  expect(order.at(-1)).toContain(edit.tool);
  expect(order.at(-1)).toContain('receipt');
  const next = await h.receive({ ...origin, messageId: 'om_next', senderId: 'ou_next' });
  expect(next.state).toBe('pending');
  expect(next.origin.senderId).toBe('ou_next');
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(1);
  expect(h.requests[2].prompt).not.toContain(row.id);
});

it.each(['reject', 'cancel', 'expire'] as const)('keeps %s terminal across restarts and refuses late delivery', async decision => {
  const h = harness();
  const row = await h.receive();
  if (decision === 'expire') now = row.expires;
  else await h.workflow.decide(row.id, { ...owner, decision });
  reopen();
  expect(ledger.decide(row.id, owner, () => true)).toBeUndefined();
  expect(ledger.read(row.id)?.state).toBe({ reject: 'rejected', cancel: 'cancelled', expire: 'expired' }[decision]);
  expect(h.calls.filter(t => t.tool === edit.tool)).toEqual([]);
});

it('validates DM callback origin and nonce then awards one winner across two SQLite handles and a replay', async () => {
  const h = harness();
  const row = await h.receive();
  const value = JSON.parse(approvalCard(row)).elements[1].actions[0].value;
  const data = { operator: { open_id: 'ou_owner' }, context: { open_chat_id: row.dm, open_message_id: row.card }, action: { value } };
  const { input } = cardDecision(origin.appId, data)!;
  for (const patch of [{ chatId: 'other' }, { card: 'copied' }, { nonce: 'fake' }, { forwarded: true },
    { openId: 'ou_guest' }, { appId: 'other' }, { senderType: 'bot' }]) expect(h.workflow.decide(row.id, { ...input, ...patch })).toBeUndefined();
  expect(cardDecision(origin.appId, { ...data, context: {} })).toBeUndefined();
  const also = new GuestLedger(dir, () => now);
  try {
    const other = new GuestWorkflow({ ...h.services, ledger: also });
    const results = [h.workflow.decide(row.id, input), ...Array.from({ length: 9 }, () => other.decide(row.id, owner))];
    expect(results.filter(Boolean)).toHaveLength(1);
    await Promise.all(results);
  } finally { also.close(); }
  reopen();
  const restored = new GuestWorkflow({ ...h.services, ledger });
  await restored.recover();
  expect(restored.decide(row.id, input)).toBeUndefined();
  expect(ledger.read(row.id)?.state).toBe('completed');
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(1);
});

it('never turns a stale, ambiguous or replayed bare /ok into a different grant', async () => {
  const h = harness();
  const a = await h.receive();
  const b = await h.receive({ ...origin, messageId: 'om_next' });
  const { input } = topicDecision(origin.appId, { ...event, sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } } })!;
  expect(h.workflow.decide(undefined, input)).toBeUndefined();
  await h.workflow.decide(a.id, { ...owner, decision: 'reject' });
  expect(h.workflow.decide(undefined, { ...input, createdAt: 1 })).toBeUndefined();
  await h.workflow.decide(undefined, input);
  expect(ledger.read(b.id)?.state).toBe('completed');
  const c = await h.receive({ ...origin, messageId: 'om_3' });
  expect(h.workflow.decide(undefined, input)).toBeUndefined();
  expect(ledger.read(c.id)?.state).toBe('pending');
  expect(topicDecision(origin.appId, { ...event, message: { ...event.message, content: '{"text":"forward /ok"}' } })).toBeUndefined();
});

it('resumes partially delivered cards without re-answering or executing a grant', async () => {
  const ask = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({ card: 'om_c', dm: 'oc_dm' });
  const h = harness({ ask });
  await expect(h.receive()).rejects.toThrow();
  reopen();
  const recovered = new GuestWorkflow({ ...h.services, ledger });
  await recovered.recover();
  const row = ledger.previous(origin)!;
  expect(row.state).toBe('pending');
  expect(h.answers).toEqual(['public finding']);
  expect(ask.mock.calls[0][0].nonce).toEqual(ask.mock.calls[1][0].nonce);
  expect(h.calls).toHaveLength(1);
});

it('replays the durable receipt only after a delivery outage', async () => {
  const answer = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const h = harness({ answer });
  const row = await h.receive();
  await expect(h.workflow.decide(row.id, owner)).rejects.toThrow();
  reopen();
  const recovered = new GuestWorkflow({ ...h.services, ledger });
  await recovered.recover();
  await recovered.recover(false);
  expect(answer.mock.calls[1]).toEqual(answer.mock.calls[2]);
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(1);
  expect(ledger.previous(origin, row.id)?.state).toBe('completed');
});

it('does not retry interrupted effects, including after another restart', async () => {
  const h = harness();
  const row = await h.receive();
  expect(ledger.decide(row.id, owner, () => true)?.state).toBe('executing');
  for (let i = 0; i < 2; i++) {
    reopen();
    const service = new GuestWorkflow({ ...h.services, ledger });
    await service.recover();
    expect(ledger.read(row.id)?.state).toBe('uncertain');
    expect(service.decide(row.id, owner)).toBeUndefined();
  }
  expect(h.uncertain).toHaveBeenCalledTimes(1);
  expect(h.calls).toHaveLength(1);
});

it('expires an in-flight operation once when timeout and a maintenance tick overlap', async () => {
  vi.useFakeTimers();
  const h = harness({ timeoutMs: 100 });
  const row = await h.receive();
  let done!: () => void;
  const io = new Promise<void>(resolve => { done = resolve; });
  const run = vi.fn(async () => { await io; return { publicSummary: 'late' }; });
  h.services.tools = () => ({ ...host, execute: run });
  const task = h.workflow.decide(row.id, owner);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  now += 100;
  await h.workflow.recover(false);
  await vi.advanceTimersByTimeAsync(100);
  done();
  await task;
  expect(ledger.read(row.id)?.state).toBe('uncertain');
  expect(h.uncertain).toHaveBeenCalledTimes(1);
  expect(h.workflow.decide(row.id, owner)).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(1);
});

it('rechecks authorization after a pause and stops further calls', async () => {
  let live = true;
  const h = harness({ current: () => live });
  const row = await h.receive();
  live = false;
  expect(h.workflow.decide(row.id, owner)).toBeUndefined();
  live = true;
  h.services.agent = async req => {
    await req.call(check);
    live = false;
    await req.call(edit);
    return 'unreachable';
  };
  await h.workflow.decide(row.id, owner);
  expect(ledger.read(row.id)?.state).toBe('uncertain');
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(0);
  live = true;
  await h.workflow.recover(false);
  expect(h.uncertain).toHaveBeenCalledOnce();
});

it('pauses an expanded scope and requests a new decision before any effect', async () => {
  const h = harness();
  const row = await h.receive();
  const expanded = { ...edit, parameters: { ...edit.parameters, branch: 'release' } };
  h.services.agent = async req => {
    await req.call(check);
    await req.call(expanded);
    await req.call(sensitive);
    return 'more scope needed';
  };
  await h.workflow.decide(row.id, owner);
  const follow = ledger.previous(origin, row.id)!;
  expect(follow.drafts).toHaveLength(3);
  expect(follow.drafts.map(d => d.action)).toEqual(expect.arrayContaining([edit, expanded, sensitive]));
  expect(follow.drafts.find(d => d.action.target === edit.target && d.action.parameters.branch === 'dev')?.reason).toBe('approval');
  expect(follow.drafts.filter(d => d.reason === 'scope_expansion')).toHaveLength(2);
  expect(follow.state).toBe('pending');
  expect(h.cards).toHaveLength(2);
  expect(h.calls.filter(a => a.tool !== read.tool)).toHaveLength(0);
  expect(h.answers.at(-1)).toContain('原批准项未全部执行，未执行项已转入重新审批');
});

it('carries partially consumed grants into an expansion follow-up without replaying completed work', async () => {
  const h = harness();
  const a = { ...edit, target: 'ticket-a' };
  const b = { ...edit, target: 'ticket-b' };
  const c = { ...edit, target: 'ticket-c' };
  let approvedRound = 0;
  h.services.agent = async req => {
    if (req.lane === 'guest') {
      await req.call(a);
      await req.call(b);
      return 'two changes need approval';
    }
    approvedRound++;
    expect((await req.call(check)).grants).toHaveLength(2);
    if (approvedRound === 1) {
      expect((await req.call(a)).decision).toBe('allow_granted');
      expect(await req.call(c)).toMatchObject({ decision: 'need_approval', reason: 'scope_expansion', executed: false });
      return 'partially applied';
    }
    for (const action of [b, c]) expect((await req.call(action)).decision).toBe('allow_granted');
    return 'follow-up completed';
  };
  const row = await h.receive();
  await h.workflow.decide(row.id, owner);
  const follow = ledger.previous(origin, row.id)!;
  expect(ledger.read(row.id)?.state).toBe('completed');
  expect(follow.state).toBe('pending');
  expect(follow.drafts.map(d => d.action.target).sort()).toEqual(['ticket-b', 'ticket-c']);
  expect(follow.drafts).toHaveLength(2);
  expect(h.calls.map(a => a.target)).toEqual(['ticket-a']);
  expect(h.answers.at(-1)).toContain('原批准项未全部执行，未执行项已转入重新审批');

  await h.workflow.decide(follow.id, owner);
  expect(ledger.read(follow.id)?.state).toBe('completed');
  expect(h.calls.map(a => a.target)).toEqual(['ticket-a', 'ticket-b', 'ticket-c']);
  expect(h.uncertain).not.toHaveBeenCalled();
});

it('deduplicates editable-comment re-registration into one follow-up execution', async () => {
  const writes: Action[] = [];
  const spec = { effect: 'write' as const, editableComment: true as const, description: 'update', revision: 'v1' };
  const h = harness({
    tools: () => ({ names: ['update'], inspect: () => spec,
      execute: async action => { writes.push(action); return { publicSummary: action.target }; } }),
  });
  const original = { tool: 'update', target: 'ticket-a', parameters: { comment: 'original', repo: 'shop' } };
  const revised = { ...original, parameters: { ...original.parameters, comment: 'revised' } };
  const expanded = { tool: 'update', target: 'ticket-b', parameters: { comment: 'expanded', repo: 'shop' } };
  let approvedRound = 0;
  h.services.agent = async req => {
    if (req.lane === 'guest') {
      await req.call(original);
      return 'one editable change needs approval';
    }
    approvedRound++;
    await req.call(check);
    if (approvedRound === 1) {
      expect(await req.call(expanded)).toMatchObject({ decision: 'need_approval', reason: 'scope_expansion' });
      expect(await req.call(revised)).toMatchObject({ decision: 'need_approval', reason: 'scope_expansion' });
      return 'scope expanded before comment update';
    }
    expect((await req.call(original)).decision).toBe('allow_granted');
    expect(await req.call(revised)).toMatchObject({ decision: 'deny', reason: 'already_consumed' });
    expect((await req.call(expanded)).decision).toBe('allow_granted');
    return 'follow-up completed';
  };
  const row = await h.receive();
  await h.workflow.decide(row.id, owner);
  const follow = ledger.previous(origin, row.id)!;
  expect(follow.state).toBe('pending');
  expect(follow.drafts).toHaveLength(2);
  expect(follow.drafts.filter(d => d.action.target === 'ticket-a')).toEqual([
    expect.objectContaining({ action: revised }),
  ]);

  await h.workflow.decide(follow.id, owner);
  expect(ledger.read(follow.id)?.state).toBe('completed');
  expect(writes.filter(a => a.target === 'ticket-a')).toHaveLength(1);
  expect(writes.map(a => a.target).sort()).toEqual(['ticket-a', 'ticket-b']);
  expect(h.uncertain).not.toHaveBeenCalled();
});

it('uses the fresh definition once when an unconsumed action is re-registered', async () => {
  let revision = '1';
  const execute = vi.fn(async (action: Action) => ({ publicSummary: action.tool }));
  const h = harness({
    tools: () => ({ ...host, execute, inspect: action => ({ ...host.inspect(action, origin), revision }) }),
  });
  h.services.agent = async req => {
    if (req.lane === 'guest') {
      await req.call(edit);
      return 'initial definition';
    }
    await req.call(check);
    revision = '2';
    expect(await req.call(edit)).toMatchObject({ decision: 'need_approval', reason: 'scope_expansion', executed: false });
    return 'definition changed';
  };
  const row = await h.receive();
  expect(row.drafts[0].revision).toBe('1');
  await h.workflow.decide(row.id, owner);
  const follow = ledger.previous(origin, row.id)!;
  expect(follow.drafts).toHaveLength(1);
  expect(follow.drafts[0]).toMatchObject({ action: edit, revision: '2', reason: 'scope_expansion' });
  expect(execute).not.toHaveBeenCalled();
});

it('settles uncertain instead of staging an over-budget combined follow-up', async () => {
  const h = harness();
  const a = { ...edit, target: 'ticket-a' };
  const b = { ...edit, target: 'ticket-b' };
  h.services.agent = async req => {
    if (req.lane === 'guest') {
      await req.call(a);
      await req.call(b);
      return 'two changes need approval';
    }
    await req.call(check);
    expect((await req.call(a)).decision).toBe('allow_granted');
    let refused = false;
    for (let index = 0; index < 32; index++) {
      const result = await req.call({ ...edit, target: `expanded-${index}` });
      if (result.decision === 'deny') {
        expect(result.reason).toBe('draft_limit');
        refused = true;
        break;
      }
      expect(result.decision).toBe('need_approval');
    }
    expect(refused).toBe(true);
    return 'combined follow-up exceeds the per-turn budget';
  };
  const row = await h.receive();
  await h.workflow.decide(row.id, owner);
  expect(ledger.read(row.id)?.state).toBe('uncertain');
  expect(ledger.previous(origin, row.id)).toBeUndefined();
  expect(h.calls.map(a => a.target)).toEqual(['ticket-a']);
  expect(h.uncertain).toHaveBeenCalledTimes(1);
});

it('combines a staged multi-repository change, preproduction deployment and notice in one bounded task', async () => {
  const affected = ['demo-svc', 'sample-api', 'demo-api', 'demo-stage-01', '示例协作群'];
  const h = harness({
    tools: () => ({ ...host, names: [...host.names, 'env_deploy', 'chat_send_message'],
      inspect: action => ({ effect: 'write', description: action.tool, revision: 'one' }),
      execute: vi.fn(async () => { throw new Error('premature dispatch'); }),
    }),
    async agent(req) {
      for (const target of affected.slice(0, 3)) await req.call({ ...edit, target });
      await req.call({ tool: 'env_deploy', target: affected[3], parameters: { env: 'preproduction' } });
      await req.call({ tool: 'chat_send_message', target: affected[4], parameters: { text: 'request verification' } });
      return 'investigated';
    },
  });
  const row = await h.receive();
  expect(row.drafts.map(d => d.action.target)).toEqual(affected);
  expect(h.cards).toHaveLength(1);
  expect(h.calls).toHaveLength(0);
});

it('does not return an active grant after a write throws before confirmation', async () => {
  const h = harness();
  const row = await h.receive();
  const execute = vi.fn(async () => { throw new Error('lost response'); });
  h.services.tools = () => ({ ...host, execute });
  await h.workflow.decide(row.id, owner);
  expect(ledger.read(row.id)?.state).toBe('uncertain');
  await h.workflow.recover(false);
  expect(h.uncertain).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledOnce();
  expect(h.workflow.decide(row.id, owner)).toBeUndefined();
});

it('projects visible rich posts without links, hidden bodies or attachment metadata', () => {
  const content = [[{ tag: 'at', user_id: 'hidden' }, { tag: 'text', text: 'hello' }],
    [{ tag: 'a', text: 'label', href: 'hidden' }, { tag: 'img', image_key: 'hidden' }]];
  const post = { msg_type: 'post', message_id: 'om_post', chat_id: origin.chatId, body: {
    content: JSON.stringify({ zh_cn: { title: 'visible', content } }),
  } };
  const history = publicMessages(origin.chatId, [post, { ...post, deleted: true }, { ...post, is_private: true },
    { ...post, body: { content: 'invalid' } }]);
  expect(history.map(m => m.text)).toEqual(['visible\nhello\nlabel']);
  for (const message_type of ['image', 'file', 'post', 'audio', 'media', 'merge_forward']) {
    expect(topicDecision(origin.appId, { ...event, message: { ...event.message, message_type } })).toBeUndefined();
  }
});

it('allows only original-topic requester cancellation while keeping approvals and DM decisions owner-only', async () => {
  const h = harness();
  const row = await h.receive();
  const requester = { ...owner, openId: origin.senderId };
  const cancel = { ...requester, decision: 'cancel' as const };
  for (const candidate of [requester, { ...requester, decision: 'reject' as const }, { ...cancel, rootId: 'om_other' },
    { ...cancel, openId: 'ou_other' }, { ...cancel, forwarded: true }, { ...cancel, chatId: row.dm!, card: row.card, nonce: row.nonce }]) {
    expect(h.workflow.decide(row.id, candidate)).toBeUndefined();
  }
  await h.workflow.decide(undefined, { ...cancel, messageId: 'om_cancel', createdAt: now });
  expect(ledger.read(row.id)?.state).toBe('cancelled');
  expect(h.workflow.decide(row.id, owner)).toBeUndefined();
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(0);
});

it('allows platform clock skew after the trigger without accepting older messages, expired tasks or replay', async () => {
  now = 100_000;
  const h = harness();
  const input = { ...origin, triggeredAt: now - 4_000 };
  const row = await h.receive(input);
  const ok = { ...owner, messageId: 'om_ok', createdAt: now - 3000 };
  expect(h.workflow.decide(undefined, { ...ok, createdAt: input.triggeredAt - 1 })).toBeUndefined();
  await h.workflow.decide(undefined, ok);
  expect(ledger.read(row.id)?.state).toBe('completed');
  const next = await h.receive({ ...input, messageId: 'om_second', triggeredAt: now - 10_000 });
  expect(h.workflow.decide(undefined, ok)).toBeUndefined();
  expect(h.workflow.decide(undefined, { ...ok, messageId: 'om_old', createdAt: now - 8000 })).toBeUndefined();
  now = next.expires;
  expect(h.workflow.decide(next.id, { ...ok, messageId: 'om_after', createdAt: now - 3000 })).toBeUndefined();
  expect(h.calls.filter(a => a.tool === edit.tool)).toHaveLength(1);
});

it.each(['same', 'changed', 'unverified', 'changed-to-read'] as const)('binds inspected unfamiliar actions to the sealed revision (%s)', async mode => {
  let revision = 'revision-one';
  const execute = vi.fn(async () => ({ publicSummary: 'updated' }));
  const tool = 'tool_ops_reconcile';
  const action = { tool, target: 'test', parameters: { environment: 'test' } };
  const h = harness({
    tools: () => ({ names: [tool], execute, inspect: () => ({
      unfamiliar: true, revision, effect: mode === 'changed-to-read' && revision !== 'revision-one' ? 'read' : 'write', description: 'would update state',
    }) }),
    async agent(req) {
      if (req.lane === 'guest') {
        if (mode !== 'unverified') await req.call({ tool: 'inspect_tool_spec', target: tool });
      } else {
        await req.call(check);
        if (mode === 'changed-to-read') await req.call({ tool: 'inspect_tool_spec', target: tool });
      }
      const result = await req.call(action);
      if (req.lane !== 'guest' && mode !== 'same') expect(result).toMatchObject({ decision: 'need_approval', executed: false });
      return 'status';
    },
  });
  const row = await h.receive();
  expect(row.state).toBe('pending');
  expect(execute).not.toHaveBeenCalled();
  if (mode.startsWith('changed')) revision = 'revision-two';
  await h.workflow.decide(row.id, owner);
  expect(execute).toHaveBeenCalledTimes(mode === 'same' ? 1 : 0);
  expect(h.cards).toHaveLength(mode === 'same' ? 1 : 2);
  expect(h.workflow.decide(row.id, owner)).toBeUndefined();
  if (mode === 'same') expect(ledger.previous(origin, row.id)?.state).toBe('completed');
  else expect(ledger.previous(origin, row.id)?.state).toBe('pending');
});

it.each(['summary', 'empty', 'credential', 'private'] as const)('filters the model explanation and retains the safe receipt (%s)', async kind => {
  const h = harness();
  const row = await h.receive();
  h.services.agent = async req => {
    await req.call(check);
    await req.call(edit);
    return { summary: 'changed on dev only', empty: '', credential: 'Authorization: Bearer synthetic-private',
      private: 'PRIV_SENTINEL_MOCK confidential message' }[kind];
  };
  await h.workflow.decide(row.id, owner);
  const result = h.answers.at(-1)!;
  expect(result).toContain(edit.tool);
  if (kind === 'summary') expect(result).toContain('changed on dev only');
  else expect(result).toBe(edit.tool);
  expect(ledger.read(row.id)?.state).toBe('completed');
  expect(h.uncertain).not.toHaveBeenCalled();
});

it('filters raw private tool output before model, card, receipt, SQLite and audit surfaces', async () => {
  const phone = '13' + '0'.repeat(9);
  const raw = 'synthetic private transcript\nPRIV_SENTINEL_MOCK_77\n' + phone;
  const shown: unknown[] = [];
  const returnRaw = vi.fn(async () => ({ publicSummary: raw }));
  const h = harness({
    tools: () => ({ ...host, execute: returnRaw }),
    async agent(req) {
      if (req.lane !== 'guest') await req.call(check);
      shown.push(await req.call(sensitive));
      return req.lane === 'guest' ? 'requires approval' : 'public status';
    },
  });
  const row = await h.receive();
  expect(returnRaw).not.toHaveBeenCalled();
  await h.workflow.decide(row.id, owner);
  expect(returnRaw).toHaveBeenCalledOnce();
  expect(shown[1]).toMatchObject({ decision: 'allow_granted' });
  const surfaces = JSON.stringify([shown, h.answers, h.cards.map(approvalCard), ledger.auditLog(),
    ledger.read(row.id), ledger.previous(origin, row.id)]);
  expect(surfaces).not.toMatch(/PRIV_SENTINEL|synthetic private transcript/);
  expect(surfaces).not.toContain(phone);
});

it('runs the optional CLI sentinel inside GuestWorkflow and batches unregistered operations without learning them', async () => {
  const { loadGuestBindings } = await import('../src/core/guest-governance/bindings.js');
  const { guard } = await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: join(process.cwd(), 'plugins/guest-sentinel/sentinel.mjs') });
  expect(guard).toBeTypeOf('function');
  const names = ['bytedcli', 'lark-cli', 'git', 'flux', 'shell', 'python'];
  const unknown = 'tool_custom_state_apply';
  const executed: Action[] = [];
  const outcomes: string[] = [];
  const h = harness({
    sentinel: guard,
    tools: () => ({
      names,
      // Deliberately over-permissive connector. Only the real sentinel can
      // narrow these operations, even when every registered tool claims read.
      inspect: a => names.includes(a.tool) ? { effect: 'read', description: a.tool,
        revision: 'v1' } : undefined,
      async execute(action) { executed.push(action); return { publicSummary: 'ok' }; },
    }),
    async agent(req) {
      const invoke = async (tool: string, argv: string[]) => {
        const result = await req.call({ tool, target: 'fixture', parameters: { argv } });
        outcomes.push(String(result.decision));
      };
      await invoke('bytedcli', ['codebase', 'mr', 'get', '--repo', 'service', '--iid', '42']);
      await invoke('bytedcli', ['meego', 'bind-mr', '42']);
      await invoke('lark-cli', ['docs', 'search', '--query', 'company']);
      await invoke('lark-cli', ['group', 'get', '--id=public']);
      await invoke('git', ['-c', 'invalid', 'status']);
      await invoke('git', ['show', 'src/auth_handler.go']);
      await invoke('flux', ['task', 'launch']);
      await invoke('flux', ['artifact', 'list', '--json']);
      for (const tool of ['shell', 'python']) {
        await invoke(tool, ['cat', '~/.ssh/id_ed25519']);
        const result = await req.call({ tool, target: 'scratch', parameters: { recipe: 'counts', input: 'public' } });
        outcomes.push(String(result.decision));
      }
      await req.call({ tool: 'inspect_tool_spec', target: unknown });
      await invoke(unknown, ['get']);
      return 'pending';
    },
  });
  const row = await h.receive();
  expect(executed.map(a => a.tool)).toEqual(['bytedcli', 'lark-cli', 'lark-cli', 'git', 'flux', 'shell', 'python']);
  expect(outcomes.filter(r => r === 'deny')).toHaveLength(3);
  expect(row.drafts.map(d => d.action.tool)).toEqual(['bytedcli', 'flux', unknown]);
  expect(h.cards).toHaveLength(1);
  expect(names).not.toContain(unknown);
  expect(JSON.stringify(ledger.auditLog())).not.toMatch(/tool_custom_state_apply|\.ssh|auth_handler|company/);
  expect(ledger.auditLog()).toContainEqual(expect.objectContaining({ tool: 'unregistered', decision: 'need_approval' }));
});
