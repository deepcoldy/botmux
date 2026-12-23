import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { evaluateMessageListener } from '../src/services/message-listener.js';
import { messageListenerTaskAnchor, isSilentMessageListenerSession, messageListenerSendBlocked } from '../src/core/message-listener-silence.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { bindMessageListenerExecution, messageListenerExecutionForTurn, resolveMessageListenerExecution } from '../src/services/message-listener-identity.js';

const dataDirs: string[] = [];
const previousDataDir = config.session.dataDir;
afterEach(() => {
  sessionStore.init('listener-silent-test'); // detach the open SQLite handle
  config.session.dataDir = previousDataDir;
  dataDirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

describe('silent message listener tasks', () => {
  it('restores the first durable listener authority and refuses it after the source rule changes', () => {
    config.session.dataDir = mkdtempSync(join(tmpdir(), 'botmux-listener-actor-'));
    dataDirs.push(config.session.dataDir);
    sessionStore.init('listener-actor-test');
    const listener = { enabled: true, prompt: 'execute task', executionRevision: 'one',
      creator: { larkAppId: 'cli_listener', openId: 'ou_creator' } };
    const row = sessionStore.createSession('oc_source', 'om_source', 'task', 'group', 'thread', {
      messageListenerExecution: bindMessageListenerExecution('om_source', listener),
    });
    sessionStore.init('listener-actor-test');
    const restored = sessionStore.getSession(row.sessionId)!;
    expect(resolveMessageListenerExecution({ execution: messageListenerExecutionForTurn(restored, 'om_source'),
      turnId: 'om_source', larkAppId: 'cli_listener', listener })).toMatchObject({ kind: 'verified', creator: { openId: 'ou_creator' } });
    expect(resolveMessageListenerExecution({ execution: messageListenerExecutionForTurn(restored, 'om_source'),
      turnId: 'om_source', larkAppId: 'cli_listener', listener: { ...listener, prompt: 'changed task' } })).toEqual({ kind: 'unavailable' });
    expect(resolveMessageListenerExecution({ execution: messageListenerExecutionForTurn(restored, 'om_source'),
      turnId: 'om_followup', larkAppId: 'cli_listener', listener })).toEqual({ kind: 'none' });
  });
  it('freezes silence in the first durable row and restores it independently of the rule', () => {
    config.session.dataDir = mkdtempSync(join(tmpdir(), 'botmux-listener-silent-'));
    dataDirs.push(config.session.dataDir);
    sessionStore.init('listener-silent-test');
    const sourceMessageId = 'om_source';
    const row = sessionStore.createSession('oc_source', messageListenerTaskAnchor(sourceMessageId), 'task', 'group', 'thread', {
      messageListenerRun: { sourceMessageId, replyMode: 'none' },
    });
    sessionStore.init('listener-silent-test');
    const restored = sessionStore.getSession(row.sessionId)!;
    expect(restored.messageListenerRun).toEqual({ sourceMessageId: 'om_source', replyMode: 'none' });
    expect(isSilentMessageListenerSession(restored)).toBe(true);
    expect(messageListenerSendBlocked(restored, 'oc_source')).toBe(true);
    expect(messageListenerSendBlocked(restored, 'oc_target')).toBe(false);
    const background = { session: restored, scope: 'thread', chatId: 'oc_source', larkAppId: 'app' } as DaemonSession;
    const human = { ...background, session: { ...restored, rootMessageId: sourceMessageId, messageListenerRun: undefined } } as DaemonSession;
    expect(activeSessionKey(background)).not.toBe(activeSessionKey(human));
    expect(messageListenerSendBlocked(human.session, 'oc_source')).toBe(false);
  });

  it('keeps matched task data and the silent policy together', () => {
    const match = evaluateMessageListener({
      bot: { config: { globalMessageListener: {
        enabled: true, prompt: 'execute existing task', contentPolicy: { includeKeywords: ['alert'] },
        replyPolicy: { mode: 'none' },
      } } } as any,
      chatId: 'oc_source', message: { message_id: 'om_source', message_type: 'text', content: JSON.stringify({ text: 'an alert' }) },
      senderOpenId: 'ou_sender', senderTypeRaw: 'user', explicitlyMentionedThisBot: false,
    });
    expect(match).toMatchObject({ replyMode: 'none', prompt: 'execute existing task', sourceMessageId: 'om_source', messageText: 'an alert' });
  });
});
