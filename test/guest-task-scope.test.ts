import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GuestLedger } from '../src/core/guest-governance/ledger.js';
import { GovernedTurn, type TaskOrigin, type ToolHost, type Action, type Draft } from '../src/core/guest-governance/policy.js';
import { approvalCard, GuestWorkflow, type GuestServices } from '../src/core/guest-governance/workflow.js';
import { loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { scopedGuestTools } from '../src/core/plugins/mcp/guest-tools.js';
import { bwrapExecutable } from '../src/core/system-bwrap.js';

const origin: TaskOrigin = {
  appId: 'cli_demo', chatId: 'oc_demo', chatType: 'group', senderId: 'ou_writer', rootId: 'om_root',
  messageId: 'om_request', ownerId: 'ou_owner', cliId: 'codex-app', model: 'model', revision: 'stable',
};
const action = (target: string, comment: string): Action => ({
  tool: 'update', target, parameters: { comment, repo: 'service', branch: 'main', env: 'test', status: 'fixed' },
});
const spec = { revision: 'v1', description: 'record', effect: 'write' as const, editableComment: true as const };
const check = { tool: 'check_active_grants', target: 'current' };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'guest-task-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('restores the same approved task after restart and executes every approved step once with live read-back', async () => {
  const original = 'investigate both tickets and resolve';
  const changes = [action('ticket-one', 'first finding'), action('ticket-two', 'second finding')];
  const state = new Map<string, string>();
  const deliveries: string[] = [];
  const history = [{ id: 'om_root', rootId: 'om_root', chatId: origin.chatId, visibility: 'public' as const, text: 'public context' },
    { id: 'om_other', rootId: 'om_other', chatId: origin.chatId, visibility: 'public' as const, text: 'unrelated thread' }];
  const ask = vi.fn(async () => ({ card: 'dmcard', dm: 'oc_owner' }));
  const services: GuestServices = {
    ledger: new GuestLedger(dir), current: () => true, publicHistory: async () => history,
    answer: async (_, text) => { deliveries.push(text); }, ask, uncertain: vi.fn(),
    tools: () => ({
      names: ['update', 'lookup'],
      inspect: a => a.tool === 'lookup' ? { ...spec, effect: 'read' } : spec,
      async execute(a, context) {
        if (a.tool === 'lookup') {
          expect(context.approvalId).toBeUndefined();
          return { publicSummary: state.get(a.target) ?? 'unresolved' };
        }
        expect(context.approvalId).toBe(approval.id);
        expect(state.has(a.target)).toBe(false);
        state.set(a.target, String(a.parameters.comment));
        return { publicSummary: JSON.stringify({ applied: true }) };
      },
    }),
    async agent(req) {
      if (req.lane === 'guest') {
        for (const change of changes) expect((await req.call(change)).decision).toBe('need_approval');
        return 'public diagnosis';
      }
      const payload = JSON.parse(req.prompt.split('\n').at(-1)!);
      expect(payload.originalQuestion).toBe(original);
      expect(payload.publicConclusion).toBe(deliveries[0]);
      expect(payload.publicDelta.map((m: any) => m.text)).toEqual(['public context']);
      expect(payload.approved.map((d: Draft) => d.action)).toEqual(changes);
      expect((await req.call(check)).grants).toHaveLength(2);
      for (const change of [...changes].reverse()) {
        expect((await req.call({ tool: 'lookup', target: change.target })).summary).toBe('unresolved');
        const updated = action(change.target, 'verified finding');
        expect((await req.call(updated)).decision).toBe('allow_granted');
        expect((await req.call(updated)).decision).toBe('deny');
        expect((await req.call(change)).decision).toBe('deny');
        expect(await req.call(action(change.target, 'another revision'))).toMatchObject({ decision: 'deny', reason: 'already_consumed' });
        expect((await req.call({ tool: 'lookup', target: change.target })).summary).toBe('verified finding');
      }
      expect((await req.call(check)).grants).toEqual([]);
      return 'two tickets verified';
    },
  };
  const workflow = new GuestWorkflow(services);
  const approval = await workflow.receive(origin, 'guest', original, history);
  expect(state.size).toBe(0);
  expect(approval.drafts.map(d => d.editableComment)).toEqual([true, true]);
  expect(approvalCard(approval)).toContain(original);
  services.ledger.close();
  services.ledger = new GuestLedger(dir);
  try {
    const restarted = new GuestWorkflow(services);
    await restarted.recover();
    const input = { decision: 'approve' as const, senderType: 'user', openId: origin.ownerId, appId: origin.appId,
      chatId: origin.chatId, rootId: origin.rootId };
    await restarted.decide(approval.id, input);
    expect(restarted.decide(approval.id, input)).toBeUndefined();
    expect(services.ledger.read(approval.id)?.state).toBe('completed');
    expect(services.ledger.auditLog().filter((e: any) => e.reason === 'write:comment_updated')).toHaveLength(2);
    expect(deliveries).toEqual(['public diagnosis', 'two tickets verified']);
    expect(state.size).toBe(2);
    expect(ask).toHaveBeenCalledOnce();
    expect(services.uncertain).not.toHaveBeenCalled();
  } finally { services.ledger.close(); }
});

it.each(['target', 'repo', 'env', 'branch', 'status', 'tool', 'new-key', 'revision', 'legacy', 'revoked'])(
  'does not generalize approval when %s changes', async field => {
    const execute = vi.fn();
    const host: ToolHost = { names: ['update', 'deploy'], execute,
      inspect: () => ({ ...spec, revision: field === 'revision' ? 'v2' : 'v1', editableComment: field === 'revoked' ? undefined : true }) };
    const draft: Draft = { action: action('ticket', 'original'), reason: 'approval', revision: 'v1', effect: 'write',
      description: 'change', editableComment: field === 'legacy' ? undefined : true };
    const turn = new GovernedTurn({ role: 'guest', origin, host, signal: new AbortController().signal,
      approved: { id: 'test', drafts: [draft] }, assertCurrent() {}, audit() {} });
    await turn.call(check);
    const attempted = action('ticket', 'revised');
    if (field === 'tool') attempted.tool = 'deploy';
    else if (field === 'target') attempted.target = 'different';
    else if (!['legacy', 'revoked', 'revision'].includes(field)) attempted.parameters[field] = 'different';
    expect(await turn.call(attempted)).toMatchObject({ decision: 'need_approval', reason: 'scope_expansion', executed: false });
    expect((await turn.call(draft.action)).decision).toBe('need_approval');
    expect(execute).not.toHaveBeenCalled();
  });

it('exposes only explicitly published text to the selected app and conversation without a connector', async () => {
  const path = join(dir, 'publish.json');
  const manifest = { appId: origin.appId, chatIds: [origin.chatId],
    files: { 'demo/src/code.ts': 'public line\nsecond line', 'docs/info.md': 'PRIV_SENTINEL_EXCLUDED' } };
  writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
  const binding = await loadGuestBindings({ BOTMUX_GUEST_PUBLIC_WORKSPACE: path });
  const snapshot = binding.workspace!.forOrigin(origin);
  expect(binding.tools).toBeUndefined();
  expect(binding.workspace!.forOrigin({ ...origin, appId: 'cli_else' })).toBeUndefined();
  expect(binding.workspace!.forOrigin({ ...origin, chatId: 'oc_else' })).toBeUndefined();
  expect(scopedGuestTools([]).names).not.toContain('workspace_read');
  const tools = scopedGuestTools([], undefined, undefined, snapshot);
  const turn = new GovernedTurn({ role: 'guest', origin, host: tools, signal: new AbortController().signal, assertCurrent() {}, audit() {} });
  expect((await turn.call({ tool: 'workspace_list', target: 'current' })).summary).toContain('demo/src/code.ts');
  expect((await turn.call({ tool: 'workspace_read', target: 'demo/src/code.ts' })).summary).toBe(manifest.files['demo/src/code.ts']);
  expect((await turn.call({ tool: 'workspace_read', target: 'docs/info.md' })).summary).not.toContain('PRIV_SENTINEL');
  expect((await turn.call({ tool: 'workspace_search', target: 'demo', parameters: { query: 'second' } })).summary).toContain('second line');
  for (const target of ['demo/../source', '/etc/passwd', 'demo/unknown']) {
    expect((await turn.call({ tool: 'workspace_read', target })).decision).toBe('deny');
  }
  writeFileSync(path, JSON.stringify({ ...manifest, files: { 'demo/.env': 'private' } }));
  await expect(loadGuestBindings({ BOTMUX_GUEST_PUBLIC_WORKSPACE: path })).rejects.toThrow();
});

it.skipIf(process.platform !== 'linux' || !bwrapExecutable())('describes the fixed recipes without authorizing unlisted source keys', async () => {
  const host = scopedGuestTools([], undefined, undefined, new Map([['repo/code.ts', 'visible']]));
  const turn = new GovernedTurn({ origin, host, role: 'guest', signal: new AbortController().signal, assertCurrent() {}, audit() {} });
  for (const tool of ['python', 'shell']) {
    expect((await turn.call({ tool: 'inspect_tool_spec', target: tool })).effect).toBe('read');
    expect((await turn.call({ tool, target: 'scratch', parameters: { source: 'other', recipe: 'join' } })).decision).toBe('deny');
    expect((await turn.call({ tool, target: 'scratch', parameters: { source: 'repo/code.ts', recipe: 'join' } })).summary).toContain('visible');
  }
});

it('removes the 0600 isolated login even if verification aborts before native launch', async () => {
  const { runCodexInvocation } = await import('../src/services/constrained-invocation/codex-runtime.js');
  const { schema } = await import('../src/services/constrained-invocation/guest-protocol.js');
  const { existsSync, readdirSync, statSync } = await import('node:fs');
  const auth = join(dir, 'auth.json');
  const catalog = join(dir, 'catalog.json');
  writeFileSync(auth, '{}', { mode: 0o600 });
  writeFileSync(catalog, JSON.stringify({ models: [{ slug: 'synthetic' }] }));
  vi.stubEnv('TMPDIR', dir);
  let copy = '';
  try {
    const events: string[] = [];
    await expect(runCodexInvocation({
      requestId: 'fixture', prompt: 'synthetic', model: 'synthetic', deadlineMs: 5000, outputSchema: schema,
    }, {
      executable: 'must-not-start', authHome: dir, catalogPath: catalog,
      onEvidence(event) {
        events.push(String(event.event));
        if (event.event === 'profile/prepared') {
          const stage = readdirSync(dir).find(name => name.startsWith('botmux-invocation-'));
          copy = join(dir, stage!, 'codex', 'auth.json');
          expect(statSync(copy).mode & 0o777).toBe(0o600);
          expect(statSync(copy).ino).not.toBe(statSync(auth).ino);
          throw new Error('test_interrupt');
        }
      },
    }, new AbortController().signal)).rejects.toThrow('test_interrupt');
    expect(events).toEqual(['profile/prepared', 'profile/removed']);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(auth)).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it('keeps the execution timeout separate from long public investigations', async () => {
  vi.useFakeTimers();
  const ledger = new GuestLedger(dir);
  try {
    let approvedStarted = false;
    const onUncertain = vi.fn(async () => {});
    const task = new GuestWorkflow({
      ledger, current: () => true,
      tools: () => ({ names: ['update'], inspect: () => spec, execute: vi.fn() }),
      agent: async req => {
        if (req.lane === 'guest') await req.call(action('one', 'initial comment'));
        else approvedStarted = true;
        await new Promise(resolve => setTimeout(resolve, 240_000));
        return 'investigation complete';
      },
      answer: async () => {}, ask: async () => ({ card: 'one', dm: 'owner' }), uncertain: onUncertain,
    });
    const first = task.receive(origin, 'guest', 'investigate', []);
    await vi.advanceTimersByTimeAsync(240_001);
    const pending = await first;
    const running = task.decide(pending.id, {
      appId: origin.appId, chatId: origin.chatId, rootId: origin.rootId, senderType: 'user', openId: origin.ownerId, decision: 'approve',
    });
    expect(approvedStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(ledger.read(pending.id)?.state).toBe('uncertain');
    await running;
    expect(onUncertain).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); ledger.close(); }
});
