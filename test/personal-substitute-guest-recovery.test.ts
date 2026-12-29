import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { GuestLedger } from '../src/core/guest-governance/ledger.js';
import { GuestWorkflow, type GuestServices } from '../src/core/guest-governance/workflow.js';
import type { Action, TaskOrigin } from '../src/core/guest-governance/policy.js';
import {
  personalOwnerDeliveryRequestId,
  sendSubstituteOwnerFinal,
  SubstituteOwnerSendError,
  type SubstituteOwnerFinalInput,
} from '../src/core/substitute-owner-reply.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';

const app = 'cli_guest_recovery';
const chatId = 'oc_recovery';
const owner = { openId: 'ou_owner', unionId: 'on_owner' };
const edit: Action = { tool: 'repo_update', target: 'shop', parameters: { branch: 'dev' } };
const receipt = { status: 200, json: { code: 0, data: { message_id: 'om_draft_receipt' } } };

function grant() {
  return {
    ok: true as const,
    value: {
      tool: 'lark-cli' as const, unionId: owner.unionId, expiresAt: Date.now() + 60_000,
      variables: { LARKSUITE_CLI_APP_ID: app, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
      grantedScopes: ['im:message.send_as_user'],
    },
  };
}

function fixture(messageId: string) {
  const target = { mode: 'quote' as const, rootMessageId: messageId };
  const ownerPolicy: NonNullable<TaskOrigin['delivery']>['ownerPolicy'] = {
    personal: true, transport: 'platform', personalOwner: owner,
    personalBridge: { providerChatId: chatId, source: {
      chatId, chatType: 'group', chatMode: 'group', internal: true, prefixedRequest: true,
      messageId, senderOpenId: 'ou_guest', replyTarget: target,
    } },
  };
  const origin: TaskOrigin = {
    appId: app, senderId: 'ou_guest', ownerId: owner.openId, chatId, rootId: messageId, messageId,
    chatType: 'group', cliId: 'codex-app', model: 'synthetic', revision: 'v1',
    delivery: { target, ownerPolicy },
  };
  const global = { plugins: [], personalSubstitute: {
    enabled: true, targetBotAppId: app, transport: 'platform' as const, inboundTransport: 'plugin' as const,
    chatScope: 'all' as const, allowExternal: false, targets: [owner], triggerPrefixes: ['ask'],
  } };
  const input: SubstituteOwnerFinalInput = {
    bot: { larkAppId: app, larkAppSecret: 'fixture' }, global, readLiveGlobal: () => global,
    sessionId: 'session-recovery', chatId, target, ownerPolicy,
    text: 'public conclusion', clientRequestId: 'caller', assertCurrent: () => {},
  };
  return { origin, input };
}

describe('guest delivery recovery across independent SQLite connections', () => {
  let root: string;
  let now: number;
  let first: GuestLedger;
  let second: GuestLedger;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'guest-delivery-race-'));
    now = Date.now();
    first = new GuestLedger(join(root, 'ledger'), () => now);
    second = new GuestLedger(join(root, 'ledger'), () => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    first.close();
    second.close();
    outputDeliveryJournal(config.session.dataDir, app).close();
    rmSync(root, { recursive: true, force: true });
  });

  function services(db: GuestLedger, input: SubstituteOwnerFinalInput,
    post: ReturnType<typeof vi.fn>, ask: ReturnType<typeof vi.fn>): GuestServices {
    return {
      ledger: db,
      current: () => true,
      tools: () => ({ names: [], inspect: () => ({ effect: 'read', description: 'unused', revision: '1' }), execute: async () => ({}) }),
      agent: async () => '',
      uncertain: vi.fn(async () => {}),
      answer: async (_origin, _text, key, final) => {
        try {
          await sendSubstituteOwnerFinal({
            ...input, clientRequestId: key, phase: final ? 'final' : 'draft',
            platform: { post, requestGrant: vi.fn(async () => grant()) },
          });
        } catch (error) {
          if (error instanceof SubstituteOwnerSendError && error.uncertain) db.deliveryUncertain(key);
          throw error;
        }
      },
      ask,
      canReconcileDelivery(row) {
        const policy = row.origin.delivery?.ownerPolicy;
        const source = policy?.personalBridge?.source;
        if (policy?.transport !== 'platform' || !source?.messageId || !policy.personalOwner?.unionId) return false;
        const requestId = personalOwnerDeliveryRequestId(app, policy.personalOwner.unionId, row.origin.chatId,
          source.messageId, row.drafts.length ? 'draft' : 'final');
        return outputDeliveryJournal(config.session.dataDir, app).personalDelivery(requestId)?.state === 'delivered';
      },
    };
  }

  it('lets the winning POST advance after a concurrent observer marks delivery uncertain', async () => {
    const f = fixture('om_race');
    const row = first.stage(f.origin, [edit], 'public conclusion');
    let resolvePost!: (value: typeof receipt) => void;
    const post = vi.fn(() => new Promise<typeof receipt>(resolve => { resolvePost = resolve; }));
    const askA = vi.fn(async () => ({ card: 'om_card', dm: 'oc_owner_dm' }));
    const askB = vi.fn(async () => ({ card: 'om_other_card', dm: 'oc_owner_dm' }));
    const a = new GuestWorkflow(services(first, f.input, post, askA));
    const b = new GuestWorkflow(services(second, f.input, post, askB));

    const winning = a.recover(false);
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    await b.recover(false);
    expect(first.read(row.id)?.state).toBe('delivery_uncertain');

    resolvePost(receipt);
    await winning;
    expect(first.read(row.id)?.state).toBe('pending');
    expect(askA).toHaveBeenCalledOnce();
    expect(askB).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
  });

  it('adopts a delivered receipt when the process stopped before advancing the task', async () => {
    const f = fixture('om_receipt_before_task');
    const row = first.stage(f.origin, [edit], 'public conclusion');
    const post = vi.fn(async () => receipt);
    await sendSubstituteOwnerFinal({
      ...f.input, clientRequestId: row.id, phase: 'draft',
      platform: { post, requestGrant: vi.fn(async () => grant()) },
    });
    first.deliveryUncertain(row.id);
    expect(second.read(row.id)?.state).toBe('delivery_uncertain');

    const ask = vi.fn(async () => ({ card: 'om_card', dm: 'oc_owner_dm' }));
    const recovered = new GuestWorkflow(services(second, f.input, post, ask));
    await recovered.recover(false);
    expect(second.read(row.id)?.state).toBe('pending');
    expect(ask).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
  });

  it('expires a delivered-but-unsettled approval instead of reconciling it forever', async () => {
    const f = fixture('om_expired_receipt');
    const row = first.stage(f.origin, [edit], 'public conclusion');
    const post = vi.fn(async () => receipt);
    await sendSubstituteOwnerFinal({
      ...f.input, clientRequestId: row.id, phase: 'draft',
      platform: { post, requestGrant: vi.fn(async () => grant()) },
    });
    first.deliveryUncertain(row.id);
    now = row.expires;

    const service = services(second, f.input, post, vi.fn(async () => ({ card: 'om_card', dm: 'oc_owner_dm' })));
    const answer = vi.spyOn(service, 'answer');
    const recovered = new GuestWorkflow(service);
    await recovered.recover(false);
    expect(second.read(row.id)?.state).toBe('expired');
    await recovered.recover(false);
    expect(second.read(row.id)?.state).toBe('expired');
    expect(answer).not.toHaveBeenCalled();
    expect(service.ask).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
  });

  it('does not recover or resend a genuinely uncertain delivery', async () => {
    const f = fixture('om_true_uncertain');
    const row = first.stage(f.origin, [edit], 'public conclusion');
    const requestId = personalOwnerDeliveryRequestId(app, owner.unionId, chatId, f.origin.messageId, 'draft');
    const journal = outputDeliveryJournal(config.session.dataDir, app);
    expect(journal.beginPersonalDelivery(requestId, chatId, 'draft', JSON.stringify(['quote', f.origin.messageId]))).toBe(true);
    journal.uncertainPersonalDelivery(requestId, 'interrupted_post');
    first.deliveryUncertain(row.id);

    const post = vi.fn(async () => receipt);
    const ask = vi.fn(async () => ({ card: 'om_card', dm: 'oc_owner_dm' }));
    const recovered = new GuestWorkflow(services(second, f.input, post, ask));
    await recovered.recover(false);
    expect(second.read(row.id)?.state).toBe('delivery_uncertain');
    expect(post).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });
});
