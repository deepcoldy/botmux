import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GUEST_APPROVAL_TIMEOUT_MS, GuestApprovals, MAX_APPROVALS_PER_TURN, parseGuestApprovalRequest,
  type GuestApprovalOrigin, type GuestApprovalRequest, type PendingGuestApproval,
} from '../src/core/guest-guard/approvals.js';
import { createGuestGuardDaemon, isAuditedReadTool, type GuardedSession } from '../src/core/guest-guard/daemon.js';
import { guestApprovalCard, guestApprovalResultCard, GUEST_APPROVAL_ACTION } from '../src/im/lark/guest-approval-card.js';
import { guestToolView } from '../src/core/guest-guard/tool-view.js';

const APP = 'cli_bot';
const OWNER = 'ou_owner';
const command = (text: string, extra: Partial<GuestApprovalRequest> = {}): GuestApprovalRequest => ({
  reason: 'command', risk: 'normal', scope: 'command:npm', view: { kind: 'command', tool: 'Bash', text, omitted: 0 }, ...extra,
});
const origin = (patch: Partial<GuestApprovalOrigin> = {}): GuestApprovalOrigin => ({
  execution: 'turn-1', sessionId: 's1', larkAppId: APP, ownerOpenId: OWNER, isCurrent: () => true, ...patch,
});

function setup(send: (approval: PendingGuestApproval) => Promise<string> = async a => `om_${a.id}`) {
  const sent: PendingGuestApproval[] = [];
  const settled: Array<{ messageId: string; outcome: string; forTurn: boolean }> = [];
  const waiting = vi.fn();
  const approvals = new GuestApprovals({
    sendCard: approval => { sent.push(approval); return send(approval); },
    settleCard: (_approval, messageId, outcome, forTurn) => { settled.push({ messageId, outcome, forTurn }); },
    onWaiting: waiting,
  });
  const click = (choice: 'once' | 'turn' | 'deny', at = sent.length - 1, operatorOpenId: string | undefined = OWNER) =>
    approvals.click({ id: sent[at]!.id, larkAppId: APP, operatorOpenId, choice });
  return { approvals, sent, settled, waiting, click };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('guest approvals', () => {
  it('runs a call only after the owner allowed exactly that one', async () => {
    const { approvals, sent, settled, click } = setup();
    const first = approvals.request(origin(), command('npm test'));
    await flush();
    expect(click('once')).toMatchObject({ ok: true, outcome: 'approved', forTurn: false });
    await expect(first).resolves.toBe('approved');
    expect(settled).toEqual([{ messageId: `om_${sent[0]!.id}`, outcome: 'approved', forTurn: false }]);
    // The same command again is a new decision.
    void approvals.request(origin(), command('npm test'));
    await flush();
    expect(sent).toHaveLength(2);
    // The used card cannot approve anything any more.
    expect(click('once', 0)).toEqual({ ok: false, reason: 'unknown' });
  });

  it('ignores everyone but the owner, and another app\'s callback', async () => {
    const { approvals, sent, click } = setup();
    const outcome = vi.fn();
    void approvals.request(origin(), command('npm test')).then(outcome);
    await flush();
    expect(click('once', 0, 'ou_guest')).toEqual({ ok: false, reason: 'not_owner' });
    expect(approvals.click({ id: sent[0]!.id, larkAppId: APP, operatorOpenId: undefined, choice: 'once' })).toEqual({ ok: false, reason: 'not_owner' });
    expect(approvals.click({ id: sent[0]!.id, larkAppId: 'cli_other', operatorOpenId: OWNER, choice: 'once' })).toEqual({ ok: false, reason: 'unknown' });
    await flush();
    expect(outcome).not.toHaveBeenCalled();
  });

  it('keeps a turn-wide permission inside its scope, its turn and its owner', async () => {
    const { approvals, sent, click } = setup();
    const first = approvals.request(origin(), command('npm test'));
    await flush();
    expect(click('turn')).toMatchObject({ ok: true, forTurn: true });
    await first;
    await expect(approvals.request(origin(), command('npm run lint'))).resolves.toBe('approved');
    expect(sent).toHaveLength(1);

    const asks: Array<[GuestApprovalOrigin, GuestApprovalRequest]> = [
      [origin(), command('cargo build', { scope: 'command:cargo' })],
      [origin(), command('npm publish', { risk: 'high' })],
      [origin({ sessionId: 's2' }), command('npm test')],
      [origin({ execution: 'turn-2' }), command('npm test')],
      // Returning to an earlier turn id does not bring its permissions back.
      [origin(), command('npm test')],
      [origin({ ownerOpenId: 'ou_new_owner' }), command('npm test')],
    ];
    for (const [from, request] of asks) {
      const before = sent.length;
      void approvals.request(from, request);
      await flush();
      expect(sent.length, `${from.sessionId}/${from.execution}/${request.view.text}`).toBe(before + 1);
    }
  });

  it('never turns a high-risk approval into a turn-wide one, whatever the card says', async () => {
    const { approvals, sent, click } = setup();
    const first = approvals.request(origin(), command('rm -rf build', { risk: 'high' }));
    await flush();
    expect(click('turn')).toMatchObject({ ok: true, forTurn: false });
    await first;
    void approvals.request(origin(), command('rm -rf build', { risk: 'high' }));
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('does not ask twice in a turn for what the owner declined', async () => {
    const { approvals, sent, click } = setup();
    const first = approvals.request(origin(), command('npm publish'));
    await flush();
    click('deny');
    await expect(first).resolves.toBe('denied');
    await expect(approvals.request(origin(), command('npm publish'))).resolves.toBe('denied');
    expect(sent).toHaveLength(1);
    void approvals.request(origin({ execution: 'turn-2' }), command('npm publish'));
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('expires unanswered requests, and a late click does nothing', async () => {
    const { approvals, settled, click } = setup();
    const pending = approvals.request(origin(), command('npm test'));
    await flush();
    await vi.advanceTimersByTimeAsync(GUEST_APPROVAL_TIMEOUT_MS);
    await expect(pending).resolves.toBe('timed_out');
    expect(click('once')).toEqual({ ok: false, reason: 'unknown' });
    expect(settled).toMatchObject([{ outcome: 'timed_out' }]);
  });

  it('does not make a turn wait again and again for an owner who is away', async () => {
    const { approvals, sent, click } = setup();
    const first = approvals.request(origin(), command('npm test'));
    const second = approvals.request(origin(), command('npm run lint'));
    await flush();
    await vi.advanceTimersByTimeAsync(GUEST_APPROVAL_TIMEOUT_MS / 2);
    void approvals.request(origin(), command('npm run build'));
    await flush();
    await vi.advanceTimersByTimeAsync(GUEST_APPROVAL_TIMEOUT_MS / 2);
    await expect(Promise.all([first, second])).resolves.toEqual(['timed_out', 'timed_out']);
    await expect(approvals.request(origin(), command('npm audit'))).resolves.toBe('timed_out');
    expect(sent).toHaveLength(3);
    // An answer to the request still open shows that the owner is back.
    click('once');
    void approvals.request(origin(), command('npm audit'));
    await flush();
    expect(sent).toHaveLength(4);
  });

  it('settles every waiting call that a turn-wide permission covers, and no other', async () => {
    const { approvals, click, settled } = setup();
    const outcomes: string[] = [];
    const wait = (name: string, request: GuestApprovalRequest, from = origin()) => { void approvals.request(from, request).then(outcome => outcomes.push(`${name}:${outcome}`)); };
    wait('other family', command('make', { scope: 'command:make' }));
    wait('high risk', command('npm publish', { risk: 'high' }));
    wait('other session', command('npm test'), origin({ sessionId: 's2' }));
    wait('sub-agent', command('npm test -- d', { agent: 's/helper' }));
    wait('waiting', command('npm test -- a', { agent: 's' }));
    wait('clicked', command('npm test -- b', { agent: 's' }));
    await flush();
    expect(click('turn')).toMatchObject({ ok: true, forTurn: true });
    await flush();
    expect(outcomes.sort()).toEqual(['clicked:approved', 'waiting:approved']);
    expect(settled).toHaveLength(2);
  });

  it('does not let an agent left over from an earlier turn use the permission of this one', async () => {
    const { approvals, sent, click } = setup();
    void approvals.request(origin({ execution: 'turn-2' }), command('npm test', { agent: 's' }));
    await flush();
    click('turn');
    await expect(approvals.request(origin({ execution: 'turn-2' }), command('npm run x', { agent: 's' }))).resolves.toBe('approved');
    void approvals.request(origin({ execution: 'turn-2' }), command('npm run x', { agent: 's/background' }));
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('refuses an approval that arrives after the turn moved on', async () => {
    const { approvals, settled, click } = setup();
    let current = true;
    const pending = approvals.request(origin({ isCurrent: () => current }), command('npm test'));
    await flush();
    current = false;
    expect(click('once')).toEqual({ ok: false, reason: 'stale' });
    await expect(pending).resolves.toBe('stale');
    expect(settled).toMatchObject([{ outcome: 'stale' }]);
  });

  it('withdraws what a session still waits for when it ends, moves on or hangs up', async () => {
    const { approvals, settled } = setup();
    const ended = approvals.request(origin(), command('a'));
    const other = vi.fn();
    void approvals.request(origin({ sessionId: 's2' }), command('b')).then(other);
    await flush();
    approvals.endSession('s1');
    await expect(ended).resolves.toBe('stale');

    const superseded = approvals.request(origin(), command('c'));
    await flush();
    void approvals.request(origin({ execution: 'turn-2' }), command('d'));
    await expect(superseded).resolves.toBe('stale');

    const connection = new AbortController();
    const dropped = approvals.request(origin({ execution: 'turn-2' }), command('e'), {}, connection.signal);
    await flush();
    connection.abort();
    await expect(dropped).resolves.toBe('stale');
    expect(settled.map(item => item.outcome)).toEqual(['stale', 'stale', 'stale']);
    expect(other).not.toHaveBeenCalled();
  });

  it('still closes a card that is delivered after its request ended', async () => {
    let deliver!: (messageId: string) => void;
    const { approvals, settled, waiting } = setup(() => new Promise(resolve => { deliver = resolve; }));
    const connection = new AbortController();
    const pending = approvals.request(origin(), command('npm test'), {}, connection.signal);
    connection.abort();
    await expect(pending).resolves.toBe('stale');
    expect(settled).toEqual([]);
    deliver('om_late');
    await flush();
    expect(settled).toEqual([{ messageId: 'om_late', outcome: 'stale', forTurn: false }]);
    expect(waiting).not.toHaveBeenCalled();
  });

  it('refuses without a card when nobody can decide or judge the call', async () => {
    const { approvals, sent } = setup();
    await expect(approvals.request(origin({ ownerOpenId: undefined }), command('x'))).resolves.toBe('no_owner');
    await expect(approvals.request(origin({ isCurrent: () => false }), command('x'))).resolves.toBe('stale');
    const cut = (kind: 'command' | 'content', risk: 'normal' | 'high') =>
      approvals.request(origin(), { reason: 'write_file', risk, view: { kind, tool: 'Write', text: 'x', omitted: 5 } });
    await expect(cut('command', 'normal')).resolves.toBe('too_long');
    await expect(cut('content', 'high')).resolves.toBe('too_long');
    let contentOutcome: string | undefined;
    const contentView = guestToolView({ name: 'Write', input: { file_path: 'a.txt', content: 'x'.repeat(8_000) } });
    expect(contentView.omitted).toBeGreaterThan(0);
    void approvals.request(origin(), { reason: 'write_file', risk: 'normal', view: contentView }).then(outcome => { contentOutcome = outcome; });
    await flush();
    approvals.endSession('s1');
    await flush();
    expect(contentOutcome).toBe('too_long');
    expect(sent).toHaveLength(0);
  });

  it('refuses when the card cannot be delivered, and may ask again', async () => {
    let fail = true;
    const { approvals, sent } = setup(async () => { if (fail) throw new Error('no DM'); return 'om_ok'; });
    await expect(approvals.request(origin(), command('npm test'))).resolves.toBe('undeliverable');
    fail = false;
    void approvals.request(origin(), command('npm test'));
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('tells the guest once per turn, and stops asking a flooded owner', async () => {
    const { approvals, sent, waiting } = setup();
    for (let i = 0; i < MAX_APPROVALS_PER_TURN; i++) void approvals.request(origin(), command(`cmd ${i}`));
    await flush();
    expect(waiting).toHaveBeenCalledTimes(1);
    await expect(approvals.request(origin(), command('one more'))).resolves.toBe('too_many');
    expect(sent).toHaveLength(MAX_APPROVALS_PER_TURN);
  });
});

describe('approval requests from the hook', () => {
  it('accepts only the shape the hook sends', () => {
    const valid = command('ls', { agent: 's/1', view: { kind: 'command', tool: 'Bash', text: 'ls', omitted: 0, cwd: '/repo/src' } });
    expect(parseGuestApprovalRequest({ ...valid, originCapability: 'x' })).toEqual(valid);
    for (const broken of [
      undefined, 'x', { ...valid, reason: 'constructor' }, { ...valid, risk: 'low' }, { ...valid, view: undefined },
      { ...valid, view: { ...valid.view, kind: 'html' } }, { ...valid, view: { ...valid.view, tool: '' } },
      { ...valid, view: { ...valid.view, omitted: -1 } }, { ...valid, view: { ...valid.view, text: 1 } },
    ]) expect(parseGuestApprovalRequest(broken)).toBeUndefined();
  });

  it('counts text cut on the way as text the owner did not see', () => {
    const parsed = parseGuestApprovalRequest(command('x'.repeat(20_000)))!;
    expect(parsed.view.text.length + parsed.view.omitted).toBe(20_000);
    expect(parsed.view.omitted).toBeGreaterThan(0);
  });
});

describe('guest guard daemon', () => {
  function daemon(session: Partial<GuardedSession> = {}, failures = 0) {
    const cards: string[] = [];
    const keys: string[] = [];
    const updates: string[] = [];
    const service = createGuestGuardDaemon({
      sendToOwner: async (_app, _owner, card, _isCurrent, key) => {
        keys.push(key);
        if (failures-- > 0) throw new Error('connection reset');
        cards.push(card);
        return `om_${cards.length}`;
      },
      updateCard: async (_app, _message, card) => { updates.push(card); },
      announceWaiting: () => {},
      readOnlyMcpTools: external => external ? {} : { docs: ['search', 'read'] },
      localeFor: () => 'en',
      log: () => {},
    });
    const from: GuardedSession = { origin: origin(), external: false, context: {}, ...session };
    const buttons = (card: string) => (JSON.parse(card).elements as any[]).flatMap(item => item.actions ?? []);
    return { service, cards, keys, updates, from, buttons };
  }

  it('runs the whole round trip from the card the owner received', async () => {
    const { service, cards, updates, from, buttons } = daemon();
    const answer = service.decide(from, command('npm test'));
    await flush();
    const once = buttons(cards[0]!).find(item => item.value.choice === 'once');
    expect(once.value.action).toBe(GUEST_APPROVAL_ACTION);
    expect(service.click({ larkAppId: APP, operatorOpenId: 'ou_guest', value: once.value })).toMatchObject({ toast: { type: 'error' } });
    const replacement = service.click({ larkAppId: APP, operatorOpenId: OWNER, value: once.value });
    await expect(answer).resolves.toEqual({ status: 200, outcome: 'approved' });
    expect(replacement).toEqual(JSON.parse(updates[0]!));
    expect(buttons(updates[0]!)).toEqual([]);
    expect(service.click({ larkAppId: APP, operatorOpenId: OWNER, value: once.value })).toMatchObject({ toast: { type: 'warning' } });
    expect(service.click({ larkAppId: APP, operatorOpenId: OWNER, value: {} })).toMatchObject({ toast: { type: 'warning' } });
  });

  it('sends a card again under the same key when it is unclear whether it arrived', async () => {
    const once = daemon({}, 1);
    void once.service.decide(once.from, command('npm test'));
    await flush();
    expect(once.cards).toHaveLength(1);
    expect(once.keys).toHaveLength(2);
    expect(new Set(once.keys).size).toBe(1);
    const gone = daemon({}, 5);
    await expect(gone.service.decide(gone.from, command('npm test'))).resolves.toEqual({ status: 200, outcome: 'undeliverable' });
  });

  it('lets audited read tools of the administrator through, except in external chats', async () => {
    const ask = (tool: string): GuestApprovalRequest => ({ reason: 'external_tool', risk: 'normal', view: { kind: 'content', tool, text: '', omitted: 0 } });
    const internal = daemon();
    await expect(internal.service.decide(internal.from, ask('mcp__botmux__search'))).resolves.toEqual({ status: 200, outcome: 'approved' });
    expect(internal.cards).toHaveLength(0);
    const external = daemon({ external: true });
    void external.service.decide(external.from, ask('mcp__botmux__search'));
    await flush();
    expect(external.cards).toHaveLength(1);
    await expect(internal.service.decide(internal.from, { reason: 'external_tool' })).resolves.toMatchObject({ status: 400 });
  });

  it('matches audited tools by their exact name in each CLI', () => {
    const audited = { docs: ['search'] };
    expect(['mcp__botmux__search', 'botmux_search', 'mcp__docs__search'].map(name => isAuditedReadTool(name, audited))).toEqual([true, true, true]);
    expect(['mcp__botmux__search_all', 'mcp__other__search', 'mcp__constructor__search', 'search', 'mcp__docs__write'].some(name => isAuditedReadTool(name, audited))).toBe(false);
  });
});

describe('approval card', () => {
  const approval = (patch: Partial<PendingGuestApproval> = {}): PendingGuestApproval => ({
    ...command('npm test'), id: 'id-1', origin: origin(), context: {}, expiresAt: 0, ...patch,
  });
  const texts = (card: string): Array<{ tag: string; content: string }> => {
    const found: Array<{ tag: string; content: string }> = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const { tag, content } = node as Record<string, unknown>;
      if (typeof tag === 'string' && typeof content === 'string') found.push({ tag, content });
      Object.values(node).forEach(walk);
    };
    walk(JSON.parse(card));
    return found;
  };

  it('shows what guests control only as plain text', () => {
    const hostile = '**ok** <at id=all></at> [x](https://evil.example)\n---';
    const card = approval({
      view: { kind: 'command', tool: hostile, text: hostile, omitted: 0 }, subject: hostile,
      context: { guestOpenId: 'ou_1"></at><at id=all>', source: hostile, workingDir: hostile, guestMessage: hostile },
    });
    for (const rendered of [guestApprovalCard(card, 'en'), guestApprovalResultCard(card, 'denied', false, 'en')]) {
      const markdown = texts(rendered).filter(item => item.tag !== 'plain_text');
      expect(markdown).toEqual([]);
      expect(texts(rendered).some(item => item.content.includes(hostile))).toBe(true);
    }
  });

  it('makes characters visible that would reorder or hide part of a command', () => {
    const card = guestApprovalCard(approval({ context: { source: 'a\u202Eb', guestMessage: 'c\u200Bd' }, subject: 'e\u2066f' }), 'en');
    expect(card).not.toMatch(/[\u200B\u202E\u2066]|\\u(?:200b|202e|2066)/i);
  });

  it('keeps every fact on its own line, and says where the call really runs', () => {
    const lines = (patch: Partial<PendingGuestApproval>) => texts(guestApprovalCard(approval(patch), 'en')).flatMap(item => item.content.split('\n'));
    const forged = 'Team\nWorking directory: /safe\r\u2028Reason: harmless';
    const view = { kind: 'command' as const, tool: 'Bash', text: 'npm test', omitted: 0, cwd: '/repo/elsewhere' };
    const honest = lines({ context: { source: 'Team', guestMessage: 'hi', workingDir: '/repo' }, subject: 'npm', view });
    const attacked = lines({ context: { source: forged, guestMessage: forged, workingDir: forged }, subject: forged, view });
    expect(attacked).toHaveLength(honest.length);
    expect(honest.some(line => line.includes('/repo/elsewhere'))).toBe(true);
    expect(honest.some(line => line.endsWith('/repo'))).toBe(false);
  });

  it('offers a turn-wide choice only where the service would honour it', () => {
    const choices = (patch: Partial<PendingGuestApproval>) => (JSON.parse(guestApprovalCard(approval(patch), 'en')).elements as any[])
      .flatMap(item => item.actions ?? []).map(item => item.value.choice);
    expect(choices({})).toEqual(['once', 'turn', 'deny']);
    expect(choices({ scope: undefined })).toEqual(['once', 'deny']);
    expect(choices({ risk: 'high' })).toEqual(['once', 'deny']);
  });
});
