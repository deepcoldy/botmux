import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { bindMessageListenerExecution, MESSAGE_LISTENER_CREATOR_HEADER, messageListenerWriteHeaders,
  resolveMessageListenerCreator, resolveMessageListenerExecution } from '../src/services/message-listener-identity.js';
import { registerPlatformTunnelBridge } from '../src/platform/tunnel-peers.js';
import { saveCustomGroupMessageListener, sanitizeMessageListenerUpdate, updateGlobalMessageListenerConfig,
  updateGroupMessageListenerMode, updateMessageListenerConfig } from '../src/services/message-listener-store.js';

const appId = 'cli_creator_test', chatId = 'oc_creator_test';
const creator = { larkAppId: appId, openId: 'ou_creator', unionId: 'on_creator' };
const other = { larkAppId: appId, openId: 'ou_other', unionId: 'on_other' };
let root: string | undefined;
const originalConfig = process.env.BOTS_CONFIG;
afterEach(() => {
  if (originalConfig === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = originalConfig;
  __testOnly_resetBotRegistry();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function config() {
  root = mkdtempSync(join(tmpdir(), 'listener-creator-'));
  const path = join(root, 'bots.json');
  process.env.BOTS_CONFIG = path;
  writeFileSync(path, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' }]));
  loadBotConfigs().forEach(registerBot);
  return () => JSON.parse(readFileSync(path, 'utf8'))[0];
}

describe('listener creator persistence', () => {
  it('ignores payload identities and preserves the host-certified creator across updates and reloads', async () => {
    const read = config();
    const patch = sanitizeMessageListenerUpdate({ enabled: true, prompt: 'handle alerts', creator: other, executionRevision: 'forged' })!;
    expect(patch).not.toHaveProperty('creator');
    expect(patch).not.toHaveProperty('executionRevision');
    const first = await saveCustomGroupMessageListener(appId, chatId, patch, creator);
    expect(first).toMatchObject({ ok: true, listener: { creator } });
    const before = read().groupMessageListenerOverrides[chatId].listener;
    expect(before.executionRevision).toBeTruthy();
    const edited = await updateMessageListenerConfig(appId, chatId, { enabled: true, prompt: 'updated task' }, other);
    expect(edited).toMatchObject({ ok: true, listener: { creator } });
    const after = read();
    expect(after.messageListeners[chatId].creator).toEqual(creator);
    expect(after.messageListeners[chatId].executionRevision).not.toBe(before.executionRevision);
    __testOnly_resetBotRegistry();
    const loaded = loadBotConfigs()[0];
    expect(loaded.groupMessageListenerOverrides?.[chatId]).toMatchObject({ mode: 'custom', listener: { creator } });
    if (edited.ok && edited.listener) expect(resolveMessageListenerExecution({
      execution: bindMessageListenerExecution('om_listener', edited.listener, after.messageListenerGroupRevisions[chatId]),
      turnId: 'om_listener', larkAppId: appId, groupRevision: loaded.messageListenerGroupRevisions?.[chatId],
      listener: loaded.messageListeners?.[chatId],
    })).toMatchObject({ kind: 'verified', creator });
  });

  it('binds a legacy rule on a trusted save and starts a new creator after deleting the rule', async () => {
    const read = config();
    await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'legacy' });
    expect(read().messageListeners[chatId].creator).toBeUndefined();
    await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'legacy' }, creator);
    expect(read().messageListeners[chatId].creator).toEqual(creator);
    const oldRevision = read().messageListeners[chatId].executionRevision;
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'legacy' }, other);
    expect(read().messageListeners[chatId].creator).toEqual(other);
    expect(read().messageListeners[chatId].executionRevision).not.toBe(oldRevision);
  });

  it('keeps global and custom group creators separate', async () => {
    const read = config();
    await updateGlobalMessageListenerConfig(appId, { enabled: true, prompt: 'global task' }, creator);
    await saveCustomGroupMessageListener(appId, chatId, { enabled: true, prompt: 'custom task' }, other);
    expect(read().globalMessageListener.creator).toEqual(creator);
    expect(read().groupMessageListenerOverrides[chatId].listener.creator).toEqual(other);
    await updateGlobalMessageListenerConfig(appId, { enabled: false, prompt: 'global task' });
    expect(read().globalMessageListener.creator).toEqual(creator);
  });

  it('revokes a stopped inherited group without revoking other groups', async () => {
    const read = config();
    const saved = await updateGlobalMessageListenerConfig(appId, { enabled: true, prompt: 'global task' }, creator);
    expect(saved.ok).toBe(true);
    if (!saved.ok || !saved.listener) return;
    const stopped = bindMessageListenerExecution('om_stopped', saved.listener);
    const otherGroup = bindMessageListenerExecution('om_other', saved.listener);
    await updateGroupMessageListenerMode(appId, chatId, 'disabled');
    await updateGroupMessageListenerMode(appId, chatId, 'inherit');
    const loaded = loadBotConfigs()[0];
    expect(read().globalMessageListener.creator).toEqual(creator);
    expect(resolveMessageListenerExecution({ execution: stopped, turnId: 'om_stopped', larkAppId: appId,
      listener: loaded.globalMessageListener, groupRevision: loaded.messageListenerGroupRevisions?.[chatId] }))
      .toEqual({ kind: 'unavailable' });
    expect(resolveMessageListenerExecution({ execution: otherGroup, turnId: 'om_other', larkAppId: appId,
      listener: loaded.globalMessageListener, groupRevision: loaded.messageListenerGroupRevisions?.oc_other }))
      .toMatchObject({ kind: 'verified', creator });
  });
});

describe('trusted listener creator attribution', () => {
  it('only forwards a platform creator from the tunnel that authenticated it', () => {
    const req = { socket: { remoteAddress: '127.0.0.1', remotePort: 54409 }, headers: { 'x-botmux-actor': 'on_other' } };
    expect(messageListenerWriteHeaders(req, true)[MESSAGE_LISTENER_CREATOR_HEADER]).toBeUndefined();
    const forget = registerPlatformTunnelBridge(54409);
    try {
      expect(messageListenerWriteHeaders(req, true)[MESSAGE_LISTENER_CREATOR_HEADER]).toBe('on_other');
      expect(messageListenerWriteHeaders(req, false)[MESSAGE_LISTENER_CREATOR_HEADER]).toBeUndefined();
    } finally { forget(); }
  });
  const input = () => ({ trustedHost: true, larkAppId: appId, chatId, header: undefined as unknown,
    ownerOpenId: 'ou_creator', resolveOpenId: async (_app: string, union: string) => union === 'on_other' ? 'ou_other' : undefined,
    resolveUnionId: async (_app: string, id: string) => id === 'ou_creator' ? 'on_creator' : undefined,
    canOperate: (_app: string, _chat: string, id: string) => id === 'ou_creator' || id === 'ou_other' });

  it('attributes a trusted local management save to its own bot owner', async () => {
    expect(await resolveMessageListenerCreator(input())).toEqual(creator);
  });

  it('uses the verified platform person in the target app', async () => {
    expect(await resolveMessageListenerCreator({ ...input(), header: 'on_other' })).toEqual(other);
  });

  it('does not substitute the owner for an invalid or unauthorized platform person', async () => {
    expect(await resolveMessageListenerCreator({ ...input(), header: 'on_unknown' })).toBeUndefined();
    expect(await resolveMessageListenerCreator({ ...input(), header: 'on_other', canOperate: () => false })).toBeUndefined();
    expect(await resolveMessageListenerCreator({ ...input(), header: ['on_other'] })).toBeUndefined();
  });

  it('does not believe creator headers without authenticated host IPC', async () => {
    expect(await resolveMessageListenerCreator({ ...input(), trustedHost: false, header: 'on_other' })).toBeUndefined();
  });
});
