import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as botMemory from '../src/services/bot-memory.js';
import type { BotMemoryProposal } from '../src/services/bot-memory.js';
import * as botRegistry from '../src/bot-registry.js';
import * as larkClient from '../src/im/lark/client.js';
import { BOT_MEMORY_PROPOSAL_ACTION } from '../src/im/lark/bot-memory-card.js';
import { handleBotMemoryProxy } from '../src/dashboard/bot-memory-proxy.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import type { DashboardRequestIdentity } from '../src/dashboard/request-identity.js';

const mockGetStrictOwnerOpenId = vi.fn<() => string | undefined>(() => 'ou_owner');
const mockGetBotMemoryProposal = vi.fn<(...args: any[]) => BotMemoryProposal | null>();
const mockApproveBotMemoryProposal = vi.fn<(...args: any[]) => Promise<unknown>>();
const mockRejectBotMemoryProposal = vi.fn<(...args: any[]) => Promise<unknown>>();
const mockUpdateMessage = vi.fn<(...args: any[]) => Promise<void>>(async () => {});

vi.spyOn(botRegistry, 'getStrictOwnerOpenId').mockImplementation(() => mockGetStrictOwnerOpenId());
vi.spyOn(botRegistry, 'getBot').mockImplementation(() => ({
  config: { larkAppId: 'cli_bot', displayName: 'TestBot' },
  botName: 'TestBot',
} as never));
vi.spyOn(botMemory, 'getBotMemoryProposal').mockImplementation((...args) => mockGetBotMemoryProposal(...args));
vi.spyOn(botMemory, 'approveBotMemoryProposal').mockImplementation((...args) =>
  mockApproveBotMemoryProposal(...args) as never,
);
vi.spyOn(botMemory, 'rejectBotMemoryProposal').mockImplementation((...args) =>
  mockRejectBotMemoryProposal(...args) as never,
);
vi.spyOn(larkClient, 'updateMessage').mockImplementation((...args) => mockUpdateMessage(...args) as never);

const { BOT_MEMORY_APP_HEADER, BotMemoryError } = botMemory;
// Evaluate the handler only after its service dependencies have been instrumented.
const { handleCardAction } = await import('../src/im/lark/card-handler.js');

class TestBodyTooLargeError extends Error {}

async function readTestJsonBody(req: AsyncIterable<Buffer | string>, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new TestBodyTooLargeError();
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

describe('handleBotMemoryProxy proposal routes', () => {
  let server: Server;
  let baseUrl = '';
  let csrfTokens: ControlCsrfTokens;
  let identity: Pick<DashboardRequestIdentity, 'canManageHost' | 'authSessionId' | 'kind' | 'principalUnionId'> | null;
  let proxySpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    csrfTokens = new ControlCsrfTokens();
    identity = { canManageHost: true, authSessionId: 'sess-1', kind: 'legacy-dashboard' };
    proxySpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', baseUrl);
      const handled = await handleBotMemoryProxy(
        req,
        res,
        url,
        {
          proxyToDaemon: proxySpy,
          readJsonBody: readTestJsonBody,
          isBodyTooLarge: (err) => err instanceof TestBodyTooLargeError,
        },
        identity,
        csrfTokens,
      );
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function validHeaders(): Record<string, string> {
    return {
      origin: baseUrl,
      host: new URL(baseUrl).host,
      'content-type': 'application/json',
      'x-botmux-csrf': csrfTokens.mint('sess-1'),
    };
  }

  it('forwards approve/reject POSTs with trusted app header and passes through 409 conflicts', async () => {
    proxySpy.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: false,
      error: 'proposal_conflict',
      conflictPaths: ['topics/Alpha.md'],
    }), { status: 409 }));

    const approveRes = await fetch(`${baseUrl}/api/bots/cli_app%3A1/memory/proposals/prop-1/approve`, {
      method: 'POST',
      headers: validHeaders(),
      body: '{}',
    });
    expect(approveRes.status).toBe(409);
    expect(approveRes.headers.get('cache-control')).toBe('no-store');
    expect(await approveRes.json()).toEqual({
      ok: false,
      error: 'proposal_conflict',
      conflictPaths: ['topics/Alpha.md'],
    });
    expect(proxySpy).toHaveBeenCalledWith(
      'cli_app:1',
      '/api/bot-memory/proposals/prop-1/approve',
      expect.objectContaining({
        method: 'POST',
        body: '{}',
        headers: expect.objectContaining({
          [BOT_MEMORY_APP_HEADER]: 'cli_app:1',
        }),
      }),
    );

    proxySpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const rejectRes = await fetch(`${baseUrl}/api/bots/cli_app/memory/proposals/prop-2/reject`, {
      method: 'POST',
      headers: validHeaders(),
      body: '{}',
    });
    expect(rejectRes.status).toBe(200);
    expect(proxySpy).toHaveBeenLastCalledWith(
      'cli_app',
      '/api/bot-memory/proposals/prop-2/reject',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('rejects non-POST, non-manager, bad CSRF, and traversal proposal IDs without forwarding', async () => {
    const getRes = await fetch(`${baseUrl}/api/bots/cli_app/memory/proposals/prop-1/approve`);
    expect(getRes.status).toBe(405);

    const traversalRes = await fetch(`${baseUrl}/api/bots/cli_app/memory/proposals/..%2Fevil/approve`, {
      method: 'POST',
      headers: validHeaders(),
      body: '{}',
    });
    expect(traversalRes.status).toBe(400);
    expect(await traversalRes.json()).toEqual({ ok: false, error: 'invalid_proposal_id' });

    const staleCsrfRes = await fetch(`${baseUrl}/api/bots/cli_app/memory/proposals/prop-1/approve`, {
      method: 'POST',
      headers: { ...validHeaders(), 'x-botmux-csrf': 'stale-token' },
      body: '{}',
    });
    expect(staleCsrfRes.status).toBe(403);
    const staleBody = await staleCsrfRes.json() as { error: string; renewedCsrf?: string };
    expect(staleBody.error).toBe('control_csrf_invalid');
    expect(typeof staleBody.renewedCsrf).toBe('string');

    identity = { canManageHost: false, authSessionId: 'sess-2' };
    const nonManagerRes = await fetch(`${baseUrl}/api/bots/cli_app/memory/proposals/prop-1/approve`, {
      method: 'POST',
      headers: validHeaders(),
      body: '{}',
    });
    expect(nonManagerRes.status).toBe(403);
    expect(await nonManagerRes.json()).toEqual({ ok: false, error: 'owner_required' });
    expect(proxySpy).not.toHaveBeenCalled();
  });
});

describe('handleCardAction BOT_MEMORY_PROPOSAL_ACTION', () => {
  const baseProposal: BotMemoryProposal = {
    id: 'prop-card-1',
    nonce: 'nonce-valid-1234',
    wikiRoot: '/tmp/wiki',
    createdAt: '2026-12-19T12:00:00.000Z',
    trigger: 'scheduled',
    status: 'pending',
    cardMessageId: 'om_card_1',
    ownerOpenId: 'ou_owner',
    processedInboxPaths: [],
    processedTraceSessionIds: ['s1'],
    skippedTraceSessionIds: [],
    changes: [],
  };

  const deps = { activeSessions: new Map(), lastRepoScan: new Map() } as any;

  function makeEvent(overrides: {
    operatorOpenId?: string;
    messageId?: string;
    decision?: 'approve' | 'reject' | 'submit' | 'never_all';
    formValue?: Record<string, string>;
    proposalId?: string;
    nonce?: string;
  } = {}) {
    return {
      operator: { open_id: overrides.operatorOpenId ?? 'ou_owner' },
      context: { open_message_id: overrides.messageId ?? 'om_card_1' },
      action: {
        form_value: overrides.formValue,
        value: {
          action: BOT_MEMORY_PROPOSAL_ACTION,
          decision: overrides.decision ?? 'approve',
          proposalId: overrides.proposalId ?? baseProposal.id,
          nonce: overrides.nonce ?? baseProposal.nonce,
        },
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStrictOwnerOpenId.mockReturnValue('ou_owner');
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal });
    mockApproveBotMemoryProposal.mockResolvedValue({ ok: true, proposal: { ...baseProposal, status: 'applied' } });
    mockRejectBotMemoryProposal.mockResolvedValue({ ok: true, proposal: { ...baseProposal, status: 'rejected' } });
  });

  it('refuses non-owner, wrong nonce, and wrong cardMessageId', async () => {
    const nonOwner = await handleCardAction(makeEvent({ operatorOpenId: 'ou_stranger' }), deps, 'cli_bot');
    expect(nonOwner.toast.type).toBe('warning');
    expect(mockGetBotMemoryProposal).not.toHaveBeenCalled();

    const wrongNonce = await handleCardAction(makeEvent({ nonce: 'bad-nonce' }), deps, 'cli_bot');
    expect(wrongNonce.toast.type).toBe('warning');
    expect(wrongNonce.afterAck).toBeUndefined();

    const wrongMsg = await handleCardAction(makeEvent({ messageId: 'om_other_card' }), deps, 'cli_bot');
    expect(wrongMsg.toast.type).toBe('warning');
    expect(wrongMsg.afterAck).toBeUndefined();

    expect(mockApproveBotMemoryProposal).not.toHaveBeenCalled();
    expect(mockRejectBotMemoryProposal).not.toHaveBeenCalled();
  });

  it('approves and rejects for the strict owner and passes card proof fields', async () => {
    const approveRes = await handleCardAction(makeEvent({ decision: 'approve' }), deps, 'cli_bot');
    expect(approveRes.toast.type).toBe('info');
    await approveRes.afterAck();
    expect(mockApproveBotMemoryProposal).toHaveBeenCalledTimes(1);
    expect((mockApproveBotMemoryProposal.mock.calls[0] as unknown[])[0]).toBe('cli_bot');
    expect((mockApproveBotMemoryProposal.mock.calls[0] as unknown[])[1]).toBe(baseProposal.id);
    expect((mockApproveBotMemoryProposal.mock.calls[0] as unknown[])[2]).toMatchObject({
      resolvedBy: 'lark:ou_owner',
      cardNonce: baseProposal.nonce,
      cardMessageId: 'om_card_1',
    });

    const rejectRes = await handleCardAction(makeEvent({ decision: 'reject' }), deps, 'cli_bot');
    expect(rejectRes.toast.type).toBe('info');
    await rejectRes.afterAck();
    expect(mockRejectBotMemoryProposal).toHaveBeenCalledTimes(1);
    expect((mockRejectBotMemoryProposal.mock.calls[0] as unknown[])[2]).toMatchObject({
      resolvedBy: 'lark:ou_owner',
      cardNonce: baseProposal.nonce,
      cardMessageId: 'om_card_1',
    });
  });

  it('round10 routes all-never separately from legacy ignore and preserves saved-choice guards', async () => {
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [{}, {}, {}] });
    const all = await handleCardAction(makeEvent({ decision: 'never_all' }), deps, 'cli_bot');
    expect(all.toast.type).toBe('info');
    await all.afterAck();
    expect(mockApproveBotMemoryProposal).toHaveBeenCalledWith('cli_bot', baseProposal.id,
      expect.objectContaining({ choices: ['never', 'never', 'never'] }));
    expect(mockRejectBotMemoryProposal).not.toHaveBeenCalled();
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [{}, {}, {}], submittedChoices: ['never', 'never', 'never'] });
    const retry = await handleCardAction(makeEvent({ decision: 'never_all' }), deps, 'cli_bot');
    expect(retry.toast.type).toBe('info');
    await retry.afterAck();
    const legacy = await handleCardAction(makeEvent({ decision: 'reject' }), deps, 'cli_bot');
    expect(legacy.toast.type).toBe('warning');
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [{}, {}, {}] });
    const oldCard = await handleCardAction(makeEvent({ decision: 'reject' }), deps, 'cli_bot');
    await oldCard.afterAck();
    expect(mockRejectBotMemoryProposal).toHaveBeenCalledTimes(1);
  });

  it('round11 rejects a stale never-all action on a note-only proposal', async () => {
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [], processedInboxPaths: ['inbox/fictional.md'] });
    const result = await handleCardAction(makeEvent({ decision: 'never_all' }), deps, 'cli_bot');
    expect(result.toast.type).toBe('warning');
    expect(result.afterAck).toBeUndefined();
    expect(mockApproveBotMemoryProposal).not.toHaveBeenCalled();
    const ignore = await handleCardAction(makeEvent({ decision: 'reject' }), deps, 'cli_bot');
    await ignore.afterAck();
    expect(mockRejectBotMemoryProposal).toHaveBeenCalledTimes(1);
  });

  it('submits the owner form choices and rejects missing or invalid fields', async () => {
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [{}, {}, {}] });
    const formValue = { memory_choice_0: 'write', memory_choice_1: 'never', memory_choice_2: 'skip' };
    const result = await handleCardAction(makeEvent({ decision: 'submit', formValue }), deps, 'cli_bot');
    expect(result.toast.type).toBe('info');
    await result.afterAck();
    expect((mockApproveBotMemoryProposal.mock.calls[0] as unknown[])[2]).toMatchObject({ choices: ['write', 'never', 'skip'] });
    const invalid = await handleCardAction(makeEvent({ decision: 'submit', formValue: { memory_choice_0: 'write' } }), deps, 'cli_bot');
    expect(invalid.toast.type).toBe('warning');
    expect(invalid.afterAck).toBeUndefined();
  });

  it('round4-6 warns when a card requests choices different from a saved decision', async () => {
    mockGetBotMemoryProposal.mockReturnValue({ ...baseProposal, changes: [{}], submittedChoices: ['never'] });
    for (const decision of ['approve', 'reject'] as const) {
      const result = await handleCardAction(makeEvent({ decision }), deps, 'cli_bot');
      expect(result.toast.type).toBe('warning');
      expect(result.toast.content).toMatch(/之前提交的选择不同|different selection/i);
      expect(result.afterAck).toBeUndefined();
    }
    const same = await handleCardAction(makeEvent({ decision: 'submit', formValue: { memory_choice_0: 'never' } }), deps, 'cli_bot');
    expect(same.toast.type).toBe('info');
    await same.afterAck();
    expect(mockApproveBotMemoryProposal).toHaveBeenCalledTimes(1);
    expect(mockRejectBotMemoryProposal).not.toHaveBeenCalled();
  });

  it('skips duplicate updateMessage on proposal_conflict but refreshes on non-conflict errors', async () => {
    mockApproveBotMemoryProposal.mockRejectedValueOnce(
      new BotMemoryError(409, 'proposal_conflict', { conflictPaths: ['topics/Alpha.md'] }),
    );
    const conflictRes = await handleCardAction(makeEvent({ decision: 'approve' }), deps, 'cli_bot');
    await conflictRes.afterAck();
    expect(mockUpdateMessage).not.toHaveBeenCalled();

    mockApproveBotMemoryProposal.mockRejectedValueOnce(
      new BotMemoryError(409, 'proposal_not_pending', { status: 'rejected' }),
    );
    mockGetBotMemoryProposal
      .mockReturnValueOnce({ ...baseProposal })
      .mockReturnValueOnce({ ...baseProposal, status: 'rejected' });
    const staleRes = await handleCardAction(makeEvent({ decision: 'approve' }), deps, 'cli_bot');
    await staleRes.afterAck();
    expect(mockUpdateMessage).toHaveBeenCalledTimes(1);
    expect((mockUpdateMessage.mock.calls[0] as unknown[])[1]).toBe('om_card_1');
  });
});
