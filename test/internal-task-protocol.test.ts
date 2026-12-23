import { describe, expect, it } from 'vitest';
import { admitInternalTaskMessage, classifyInternalTaskReplay, internalTaskEventKey,
  isInternalTaskEnvelope, extractInternalTaskProtocolText, resolveInternalTaskSource, validInternalTaskIngressConfig, INTERNAL_TASK_PREFIX, type InternalTaskEnvelope,
  type InternalTaskIngressIdentity } from '../src/services/internal-task-protocol.js';

const envelope: InternalTaskEnvelope = {
  version: 1, eventId: 'evt-1', kind: 'OFFER', taskId: 'task-1', parentTaskId: 'parent-1',
  attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'cli_remote', targetAppId: 'cli_local',
  executionChatId: 'oc_internal', executionRootId: 'om_task', payload: { goal: 'review' },
};
const host: InternalTaskIngressIdentity = {
  verifiedSourceAppId: 'cli_remote', senderType: 'app', receiverAppId: 'cli_local',
  chatId: 'oc_internal', rootId: 'om_task', fixedChatId: 'oc_internal',
  allowedAppIds: new Set(['cli_remote', 'cli_local']),
};
const wire = (e: unknown = envelope) => INTERNAL_TASK_PREFIX + JSON.stringify(e);

describe('internal task ingress', () => {
  it('admits a configured remote app without local Bot configuration', () => {
    expect(admitInternalTaskMessage(wire(), host)).toMatchObject({ kind: 'accepted', envelope });
  });
  it('leaves ordinary external bot messages on the ordinary path', () => {
    expect(admitInternalTaskMessage('hello @assistant', host)).toEqual({ kind: 'ordinary' });
  });
  it.each([
    ['unverified_source', { verifiedSourceAppId: undefined }],
    ['unverified_source', { senderType: 'user' }],
    ['wrong_collaboration_chat', { chatId: 'oc_external' }],
    ['unregistered_agent', { allowedAppIds: new Set(['cli_local']) }],
    ['execution_location_mismatch', { rootId: 'om_other' }],
    ['source_mismatch', { verifiedSourceAppId: 'cli_local' }],
  ])('rejects %s before chat routing', (reason, patch) => {
    expect(admitInternalTaskMessage(wire(), { ...host, ...patch })).toEqual({ kind: 'rejected', reason });
  });
  it.each([
    ['unsupported_version', { version: 2 }], ['unsupported_kind', { kind: 'PING' }],
    ['target_mismatch', { targetAppId: 'cli_other' }],
    ['source_mismatch', { sourceAppId: 'cli_forged' }],
    ['execution_location_mismatch', { executionChatId: 'oc_other' }],
    ['invalid_counter', { attempt: 0 }], ['invalid_counter', { seq: 1.5 }],
    ['invalid_identity_field', { taskId: '../escape' }],
    ['invalid_payload', { payload: null }], ['unknown_field', { trusted: true }],
    ['self_loop', { sourceAppId: 'cli_local' }],
  ])('quarantines invalid envelope: %s', (reason, patch) => {
    const identity = reason === 'self_loop' ? { ...host, verifiedSourceAppId: 'cli_local' } : host;
    expect(admitInternalTaskMessage(wire({ ...envelope, ...patch }), identity)).toEqual({ kind: 'rejected', reason });
  });
  it.each([
    { version: '1' }, { kind: ['RESULT'] }, { kind: { toString: 'RESULT' } },
    { eventId: 123 }, { taskId: ['task-1'] }, { parentTaskId: null },
    { attempt: '1' }, { planRevision: true }, { seq: Number.MAX_SAFE_INTEGER + 1 },
    { sourceAppId: ['cli_remote'] }, { targetAppId: 1 },
    { executionChatId: ['oc_internal'] }, { executionRootId: true }, { payload: [] },
  ])('rejects envelope field type coercion: %j', patch => {
    expect(admitInternalTaskMessage(wire({ ...envelope, ...patch }), host).kind).toBe('rejected');
  });
  it('consumes malformed reserved protocol instead of treating it as a prompt', () => {
    expect(admitInternalTaskMessage(INTERNAL_TASK_PREFIX + '{broken', host)).toMatchObject({ kind: 'rejected' });
    expect(admitInternalTaskMessage(wire({ ...envelope, payload: { text: 'x'.repeat(256 * 1024) } }), host))
      .toEqual({ kind: 'rejected', reason: 'envelope_too_large' });
  });
  it('rejects deeply nested input without throwing from host intake', () => {
    let nested: unknown = 'leaf';
    for (let i = 0; i < 40; i++) nested = { child: nested };
    expect(admitInternalTaskMessage(wire({ ...envelope, payload: nested }), host))
      .toEqual({ kind: 'rejected', reason: 'payload_too_deep' });
  });
  it('rejects JSON numeric overflow rather than fingerprinting it as null', () => {
    const input = wire({ ...envelope, payload: { amount: 'overflow-marker' } }).replace('"overflow-marker"', '1e400');
    expect(admitInternalTaskMessage(input, host)).toEqual({ kind: 'rejected', reason: 'invalid_payload_number' });
  });
  it('canonicalizes JSON property order for replay detection and rejects changed payload', () => {
    const a = admitInternalTaskMessage(wire(), host);
    const b = admitInternalTaskMessage(wire(Object.fromEntries(Object.entries(envelope).reverse())), host);
    const c = admitInternalTaskMessage(wire({ ...envelope, payload: { goal: 'write' } }), host);
    if (a.kind !== 'accepted' || b.kind !== 'accepted' || c.kind !== 'accepted') throw new Error('fixture rejected');
    expect(classifyInternalTaskReplay(undefined, a.fingerprint)).toBe('new');
    expect(classifyInternalTaskReplay(a.fingerprint, b.fingerprint)).toBe('duplicate');
    expect(classifyInternalTaskReplay(a.fingerprint, c.fingerprint)).toBe('conflict');
    expect(internalTaskEventKey(a.envelope)).toBe(internalTaskEventKey(c.envelope));
  });

});


describe('receiver-scoped provider identity mapping', () => {
  const config = { enabled: true, fixedChatId: 'oc_internal', peers: [
    { appId: 'cli_remote', receiverOpenId: 'ou_remote', unionId: 'on_remote' },
  ] };
  const input = { text: '', receiverAppId: 'cli_local', messageId: 'om_msg', chatId: 'oc_internal', rootId: 'om_root',
    sender: { type: 'bot', openId: 'ou_remote' } };
  it('maps remote app without local registry or message-body identity', () => {
    expect(resolveInternalTaskSource(input, config)).toBe('cli_remote');
  });
  it('rejects conflicting, ambiguous and human identities', () => {
    expect(resolveInternalTaskSource({ ...input, sender: { ...input.sender, appId: 'cli_other' } }, config)).toBeUndefined();
    expect(resolveInternalTaskSource({ ...input, sender: { ...input.sender, type: 'user' } }, config)).toBeUndefined();
    expect(resolveInternalTaskSource(input, { ...config, peers: [...config.peers, { appId: 'cli_other', receiverOpenId: 'ou_remote' }] })).toBeUndefined();
  });
});


describe('internal transport configuration', () => {
  const good = { enabled: true, fixedChatId: 'oc_internal', peers: [{ appId: 'cli_remote', receiverOpenId: 'ou_remote' }] };
  it('requires valid fixed group and unambiguous peer mappings', () => {
    expect(validInternalTaskIngressConfig(good)).toBe(true);
    for (const value of [null, {}, { ...good, peers: undefined }, { ...good, fixedChatId: '' },
      { ...good, peers: [...good.peers, ...good.peers] },
      { ...good, peers: [...good.peers, { appId: 'cli_second', receiverOpenId: 'ou_remote' }] }]) {
      expect(validInternalTaskIngressConfig(value)).toBe(false);
    }
  });
});


describe('protocol-only provider addressing decoder', () => {
  const mentions = [{ key: '@_user_1', name: 'BotA', id: { open_id: 'ou_a' } },
    { key: '@_user_10', name: '机器人二', id: { open_id: 'ou_b' } }];
  const tail = 'BOTMUX_INTERNAL_TASK:' + JSON.stringify({ payload: {
    text: '请 @BotA 确认，@_user_1 @_user_10', code: 'const x = "@BotA"; // @_user_1',
    multilingual: 'العربية 日本語 🚀 @机器人二',
  } }) + '  \n\t';
  const extract = (text: string, providerMentions: unknown = mentions) =>
    extractInternalTaskProtocolText({ message_type: 'text', content: JSON.stringify({ text }), mentions: providerMentions });
  it.each(['', '  \n', '@_user_1 ', '@_user_1 @_user_1 @_user_10\n', '@_user_10'])('preserves bytes after prefix for header %j', header => {
    expect(extract(header + tail)).toBe(tail);
  });
  it('does not treat display names, unknown keys or key-prefix collisions as provider addressing', () => {
    for (const header of ['@BotA ', '@未知 ', '@_user_11 ', '@_user_1suffix ', 'please ', '```json\n']) {
      expect(extract(header + tail)).toBeUndefined();
    }
    expect(extract('@_user_1 ' + tail, [{ key: '@_user_1', name: 'BotA' }])).toBeUndefined();
  });
  it('does not rewrite unknown or repeated mentions inside the JSON body', () => {
    expect(extract(tail, [])).toBe(tail);
  });
  it('requires a machine text wire and tolerates malformed provider shapes', () => {
    for (const input of [null, {}, { content: '{}' }, { content: 'invalid' }, { content: '{"text":[]}' }]) {
      expect(extractInternalTaskProtocolText(input)).toBeUndefined();
    }
  });
});


describe('runtime envelope schema uses real values without JSON coercion', () => {
  it('rejects non-JSON payload values and exotic objects', () => {
    for (const value of [undefined, () => 1, Symbol('x'), 1n, NaN, Infinity, new Date(), new Map()]) {
      expect(isInternalTaskEnvelope({ ...envelope, payload: { value } })).toBe(false);
    }
  });
  it('rejects cycles, sparse arrays and getters without invoking payload code', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    let invoked = false;
    const accessor = Object.defineProperty({}, 'value', { enumerable: true, get() { invoked = true; return 1; } });
    for (const value of [cycle, new Array(2), accessor, { [Symbol('hidden')]: 1 }]) {
      expect(isInternalTaskEnvelope({ ...envelope, payload: { value } })).toBe(false);
    }
    expect(invoked).toBe(false);
  });
  it('accepts valid JSON payload without mutating values', () => {
    const value = { ...envelope, payload: { values: [null, true, 0, '请 @BotA 确认'] } };
    const before = structuredClone(value);
    expect(isInternalTaskEnvelope(value)).toBe(true);
    expect(value).toEqual(before);
  });
});
