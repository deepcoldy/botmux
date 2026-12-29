import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalSubstituteReactions } from '../src/core/personal-substitute-reactions.js';
import type { ImUserBridgeGateway, ImUserBridgeReactOutcome } from '../src/core/plugins/im-user-bridge/gateway.js';
import type { DaemonSession } from '../src/core/types.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';
import { logger } from '../src/utils/logger.js';

const app = 'cli_synthetic', chat = 'oc_fixture', message = 'om_question', plugin = 'fixture-bridge';
const policy: SubstituteOwnerTurnPolicy = {
  personal: true, transport: 'platform',
  personalBridge: { providerChatId: chat, source: {
    messageId: message, rootMessageId: 'om_root', chatType: 'group', internal: true, reactionPluginId: plugin,
  } },
};
const ok = (reactionId?: string): ImUserBridgeReactOutcome => ({ ok: true, status: 200, pluginId: plugin, reactionId });
const tick = () => vi.advanceTimersByTimeAsync(0);

function fixture(run: ImUserBridgeGateway['react'] = async () => ok('rx_plugin')) {
  const react = vi.fn<ImUserBridgeGateway['react']>((platform, payload, opts) => {
    opts.onDispatch?.();
    return run(platform, payload, opts);
  });
  const state = new PersonalSubstituteReactions(react, () => ['other', plugin]);
  const begin = () => state.begin(app, chat, message, policy, 'session');
  const end = () => state.end(app, chat, message);
  const delivered = () => state.delivered(app, chat, policy);
  const writes = () => react.mock.calls.map(([, p]) => [p.action, p.emojiType, p.reactionId]);
  return { begin, end, delivered, state, writes, react };
}

describe('personal substitute status on the authenticated inbound bridge', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('orders writes once for the original message and pinpoints the creator across duplicates and late receipts', async () => {
    const f = fixture();
    f.begin();
    f.begin();
    await tick();
    f.delivered();
    f.begin();
    f.delivered();
    f.end();
    await tick();
    expect(f.writes()).toEqual([['add', 'OnIt', undefined], ['remove', 'OnIt', 'rx_plugin'], ['add', 'DONE', undefined]]);
    const turnKey = f.react.mock.calls[0][1].turnKey;
    expect(turnKey).toBeTruthy();
    for (const [platform, body, opts] of f.react.mock.calls) {
      expect(platform).toBe('lark');
      expect(body).toMatchObject({ chatId: chat, messageId: message, turnKey });
      expect(opts).toMatchObject({ bridgePluginId: plugin, enabledPluginIds: ['other', plugin] });
    }
  });

  it('neither crosses sessions nor reacts to a bot, missing evidence, external group or peer DM', async () => {
    const f = fixture();
    const bridge = policy.personalBridge!;
    for (const patch of [{ transport: 'plugin' }, { personal: false }, { personalBridge: undefined },
      ...[{ internal: undefined }, { reactionPluginId: undefined }, { chatType: 'p2p' }].map(change => ({
        personalBridge: { ...bridge, source: { ...bridge.source, ...change } },
      }))]) {
      const invalid = { ...policy, ...patch } as SubstituteOwnerTurnPolicy;
      f.state.begin(app, chat, message, invalid);
      f.state.delivered(app, chat, invalid);
    }
    f.state.begin(app, chat, 'om_other', policy);
    f.state.begin(app, 'oc_other', message, policy);
    await tick();
    expect(f.react).not.toHaveBeenCalled();
    f.begin();
    f.state.begin('cli_other', chat, message, policy, 'another');
    await tick();
    const ds = { larkAppId: app, chatId: chat, session: { sessionId: 'session', substitutePersonalBridge: true } } as DaemonSession;
    f.state.endWorkerTurn(ds, 'om_other');
    f.state.endSession('unrelated');
    await tick();
    expect(f.react).toHaveBeenCalledTimes(2);
    expect(f.react.mock.calls[0][1].turnKey).not.toBe(f.react.mock.calls[1][1].turnKey);
    f.state.endWorkerTurn(ds, message);
    f.state.endSession('another');
    await tick();
    expect(f.writes().slice(2)).toEqual([['remove', 'OnIt', 'rx_plugin'], ['remove', 'OnIt', 'rx_plugin']]);
  });

  it.each([true, false])('skips unopened work for a fast terminal (delivered=%s)', async success => {
    const f = fixture();
    f.begin();
    if (success) f.delivered(); else f.end();
    await tick();
    expect(f.writes()).toEqual(success ? [['add', 'DONE', undefined]] : []);
  });

  it.each([true, false])('waits only on its own in-flight add (delivered=%s)', async success => {
    const f = fixture(async (_platform, body) => {
      if (body.action === 'add' && body.emojiType === 'OnIt') await new Promise(r => setTimeout(r, 750));
      return ok('rx_late');
    });
    f.begin();
    await tick();
    const at = Date.now();
    if (success) expect(f.delivered()).toBeUndefined();
    else expect(f.end()).toBeUndefined();
    expect(Date.now()).toBe(at);
    await vi.advanceTimersByTimeAsync(749);
    expect(f.react).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.writes().slice(1)).toEqual([['remove', 'OnIt', 'rx_late'], ...(success ? [['add', 'DONE', undefined]] : [])]);
  });

  it('does not upgrade a cancelled worker turn on a late partial output', async () => {
    const f = fixture();
    f.begin();
    await tick();
    const ds = { larkAppId: app, chatId: chat, session: { sessionId: 'session', substitutePersonalBridge: true } } as DaemonSession;
    f.state.endWorkerTurn(ds, message, true);
    f.delivered();
    await tick();
    expect(f.writes()).toEqual([['add', 'OnIt', undefined], ['remove', 'OnIt', 'rx_plugin']]);
  });

  it('retracts pending approval and upgrades only on a subsequent actual final receipt', async () => {
    const f = fixture();
    f.begin();
    await tick();
    f.end();
    await tick();
    expect(f.writes().at(-1)).toEqual(['remove', 'OnIt', 'rx_plugin']);
    f.delivered();
    f.delivered();
    await tick();
    expect(f.writes().slice(2)).toEqual([['add', 'DONE', undefined]]);
  });

  it('aborts a stuck add without guessing which reaction to remove', async () => {
    const f = fixture(async (_platform, body) => body.action === 'add' && body.emojiType === 'OnIt'
      ? new Promise(() => {}) : ok());
    f.begin();
    await tick();
    f.delivered();
    const [, first, opts] = f.react.mock.calls[0];
    await vi.advanceTimersByTimeAsync(opts.timeoutMs! + 1);
    expect(opts.signal?.aborted).toBe(true);
    expect(f.writes().slice(1)).toEqual([['add', 'DONE', undefined]]);
    expect(f.react.mock.calls[1][1].turnKey).toEqual(first.turnKey);
  });

  it.each([401, 403, 429, 500, 9499, 'throw', 'invalid', 'no handle'])('isolates one-shot faults and never logs upstream content (%s)', async status => {
    const log = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const f = fixture(async () => {
      if (status === 'throw') throw new Error('SYNTHETIC_BODY');
      if (status === 'invalid') return undefined as never;
      if (status === 'no handle') return ok();
      return { ok: false, status, code: 'failure', message: 'SYNTHETIC_BODY' };
    });
    f.begin();
    await tick();
    f.delivered();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.writes()).toEqual([['add', 'OnIt', undefined], ['add', 'DONE', undefined]]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/SYNTHETIC_BODY|om_question|oc_fixture|cli_synthetic/);
  });

  it('withdraws unconfirmed work once even if a terminal never arrives', async () => {
    const f = fixture();
    f.begin();
    await tick();
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    f.end();
    await tick();
    expect(f.writes()).toEqual([['add', 'OnIt', undefined], ['remove', 'OnIt', 'rx_plugin']]);
  });
});
