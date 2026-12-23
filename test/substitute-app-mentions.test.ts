import { beforeEach, describe, expect, it, vi } from 'vitest';

const getMessageDetailMock = vi.fn();
vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: (...args: any[]) => getMessageDetailMock(...args),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));

import { resolveSubstituteAppMentions, substituteMentionIdentities } from '../src/im/lark/substitute-app-mentions.js';
import { resolveSubstituteTargets } from '../src/services/substitute-mode-store.js';

describe('stable App ID mention recovery', () => {
  const message = {
    message_id: 'om_probe', chat_id: 'oc_probe', message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 hello' }),
    mentions: [{ key: '@_user_1', name: 'Same name', id: { open_id: 'ou_observed' } }],
  };
  const canonical = () => ({
    message_id: message.message_id, chat_id: message.chat_id, msg_type: 'text',
    body: { content: message.content },
    mentions: [{ key: '@_user_1', name: 'Same name', id: 'cli_external', id_type: 'app_id' }],
  });
  const reply = (item: any, options: any) => ({ items: [{ ...item, mentions: options?.userIdType ? item.mentions : message.mentions }] });

  beforeEach(() => {
    getMessageDetailMock.mockReset().mockImplementation((_app, _id, options) => Promise.resolve(reply(canonical(), options)));
  });

  it('uses the exact REST message app_id and preserves the event Open ID', async () => {
    const resolved = await resolveSubstituteAppMentions('cli_receiver', message);
    expect(substituteMentionIdentities(resolved)[0]).toMatchObject({ appId: 'cli_external', openId: 'ou_observed' });
    expect(message.mentions[0].id).toEqual({ open_id: 'ou_observed' });
    expect(getMessageDetailMock).toHaveBeenCalledWith('cli_receiver', 'om_probe', expect.objectContaining({ timeoutMs: expect.any(Number) }));
  });

  it.each([
    { message_id: 'om_other' }, { chat_id: 'oc_other' }, { msg_type: 'interactive' },
    { body: { content: JSON.stringify({ text: '@_user_1 edited' }) } },
  ])('does not bind from a different or edited message: %j', async patch => {
    getMessageDetailMock.mockImplementation((_app, _id, options) => Promise.resolve(reply({ ...canonical(), ...patch }, options)));
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it('never guesses from a same-name person and fails closed on API failure', async () => {
    getMessageDetailMock.mockResolvedValueOnce({ items: [{ ...canonical(), mentions: [{ key: '@_user_1', name: 'Same name', id: 'ou_person', id_type: 'open_id' }] }] });
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
    getMessageDetailMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it.each(['interactive', 'merge_forward', 'image'])('does not fetch inherited %s mentions', async message_type => {
    expect(await resolveSubstituteAppMentions('cli_receiver', { ...message, message_type })).toMatchObject({ message_type });
    expect(getMessageDetailMock).not.toHaveBeenCalled();
  });

  it('does not fetch messages without a real mention or already carrying stable App IDs', async () => {
    await resolveSubstituteAppMentions('cli_receiver', { ...message, mentions: [] });
    await resolveSubstituteAppMentions('cli_receiver', { ...message, mentions: canonical().mentions });
    expect(getMessageDetailMock).not.toHaveBeenCalled();
  });
});

describe('App ID adversarial identity boundaries', () => {
  const message = {
    message_id: 'om_edit_probe', chat_id: 'oc_probe', message_type: 'text',
    create_time: '1000', update_time: '1000',
    content: JSON.stringify({ text: '@_user_1 hello' }),
    mentions: [{ key: '@_user_1', name: 'Same name', id: { open_id: 'ou_original' } }],
  };

  beforeEach(() => {
    getMessageDetailMock.mockReset();
  });

  it('does not attach an edited mention identity to the original event with identical text', async () => {
    getMessageDetailMock.mockResolvedValue({ items: [{
      message_id: message.message_id, chat_id: message.chat_id, msg_type: 'text',
      create_time: '1000', update_time: '2000',
      body: { content: message.content },
      mentions: [{ key: '@_user_1', name: 'Same name', id: 'cli_replacement', id_type: 'app_id' }],
    }] });
    const result = await resolveSubstituteAppMentions('cli_receiver', message);
    expect(substituteMentionIdentities(result).some(mention => mention.appId === 'cli_replacement')).toBe(false);
  });

  it('does not append a REST app mention whose placeholder is absent from the text event', async () => {
    getMessageDetailMock.mockResolvedValue({ items: [{
      message_id: message.message_id, chat_id: message.chat_id, msg_type: 'text',
      create_time: '1000', update_time: '1000', body: { content: message.content },
      mentions: [{ key: '@_user_2', name: 'Same name', id: 'cli_unmentioned', id_type: 'app_id' }],
    }] });
    const result = await resolveSubstituteAppMentions('cli_receiver', message);
    expect(substituteMentionIdentities(result).some(mention => mention.appId === 'cli_unmentioned')).toBe(false);
  });

  it('keeps concurrent message lookups separate when their REST responses complete in reverse order', async () => {
    const pending = new Map<string, (value: unknown) => void>();
    getMessageDetailMock.mockImplementation((_appId, messageId, options) => new Promise(resolve => pending.set(messageId + (options?.userIdType ? ':app' : ':open'), resolve)));
    const first = { ...message, message_id: 'om_first' };
    const second = { ...message, message_id: 'om_second' };
    const firstResult = resolveSubstituteAppMentions('cli_receiver', first);
    const secondResult = resolveSubstituteAppMentions('cli_receiver', second);
    const detail = (event: typeof message, appId: string) => ({ items: [{
      message_id: event.message_id, chat_id: event.chat_id, msg_type: 'text',
      create_time: '1000', update_time: '1000', body: { content: event.content },
      mentions: [{ key: '@_user_1', id: appId, id_type: 'app_id' }],
    }] });
    pending.get('om_second:app')!(detail(second, 'cli_second'));
    pending.get('om_second:open')!({ items: [{ ...detail(second, 'cli_second').items[0], mentions: message.mentions }] });
    expect(substituteMentionIdentities(await secondResult)[0].appId).toBe('cli_second');
    pending.get('om_first:app')!(detail(first, 'cli_first'));
    pending.get('om_first:open')!({ items: [{ ...detail(first, 'cli_first').items[0], mentions: message.mentions }] });
    expect(substituteMentionIdentities(await firstResult)[0].appId).toBe('cli_first');
    expect(message.mentions[0].id).toEqual({ open_id: 'ou_original' });
  });

  it.each(['', '  ', null])('marks an explicitly invalid empty App ID as invalid: %j', async appId => {
    const resolveRaw = vi.fn();
    const getProfile = vi.fn();
    const result = await resolveSubstituteTargets('cli_receiver', [
      { appId: 'cli_valid' }, { appId },
    ], { resolveRaw, getProfile });
    expect(result.invalidAppId).toBe(true);
    expect(result.resolution.some(entry => !entry.ok)).toBe(true);
    expect(resolveRaw).not.toHaveBeenCalled();
  });
});

describe('App ID dual-view identity proof', () => {
  const event = () => ({
    message_id: 'om_dual', chat_id: 'oc_dual', message_type: 'text',
    create_time: '1000', content: JSON.stringify({ text: '@_user_1 help' }),
    mentions: [{ key: '@_user_1', name: 'Target', id: { open_id: 'ou_original' } }],
  });

  function views(message = event()) {
    const common = {
      message_id: message.message_id, chat_id: message.chat_id,
      msg_type: message.message_type, create_time: '1000', update_time: '1001', body: { content: message.content },
    };
    return {
      app: { ...common, mentions: [{ key: '@_user_1', id: 'cli_original', id_type: 'app_id' }] },
      baseline: { ...common, mentions: [{ key: '@_user_1', id: 'ou_original', id_type: 'open_id' }] },
    };
  }

  function stubViews(pair: ReturnType<typeof views>) {
    getMessageDetailMock.mockImplementation(async (_app, _message, options) => ({
      items: [options.userIdType ? pair.app : pair.baseline],
    }));
  }

  beforeEach(() => {
    getMessageDetailMock.mockReset();
  });

  it('accepts an initial message whose REST update time exceeds create time and WS has no update time', async () => {
    const message = event();
    stubViews(views(message));
    expect(substituteMentionIdentities(await resolveSubstituteAppMentions('cli_receiver', message))[0])
      .toMatchObject({ openId: 'ou_original', appId: 'cli_original' });
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
    expect(getMessageDetailMock.mock.calls.map(call => call[2].userIdType)).toEqual(['open_id', undefined]);
  });

  it('rejects a same-body recipient replacement even when both REST views describe the newer version', async () => {
    const pair = views();
    pair.app.mentions[0].id = 'cli_replacement';
    pair.baseline.mentions[0].id = 'ou_replacement';
    pair.app.update_time = pair.baseline.update_time = '2000';
    stubViews(pair);
    const result = await resolveSubstituteAppMentions('cli_receiver', event());
    expect(substituteMentionIdentities(result).some(mention => mention.appId)).toBe(false);
  });

  it('rejects a version mismatch when WS does carry its update time', async () => {
    stubViews(views());
    const result = await resolveSubstituteAppMentions('cli_receiver', { ...event(), update_time: '1000' });
    expect(substituteMentionIdentities(result).some(mention => mention.appId)).toBe(false);
  });

  it.each(['app', 'baseline'] as const)('rejects an edit between REST reads when the %s view is newer', async newer => {
    const pair = views();
    pair[newer].update_time = '2000';
    if (newer === 'app') pair.app.mentions[0].id = 'cli_replacement';
    else pair.baseline.mentions[0].id = 'ou_replacement';
    stubViews(pair);
    const result = await resolveSubstituteAppMentions('cli_receiver', event());
    expect(substituteMentionIdentities(result).some(mention => mention.appId)).toBe(false);
  });

  it('rejects REST views that disagree on the body at the same version', async () => {
    const pair = views();
    pair.baseline.body = { content: JSON.stringify({ text: '@_user_1 something else' }) };
    stubViews(pair);
    const result = await resolveSubstituteAppMentions('cli_receiver', event());
    expect(substituteMentionIdentities(result).some(mention => mention.appId)).toBe(false);
  });

  it('does not find @_user_1 inside @_user_10', async () => {
    const message = { ...event(), content: JSON.stringify({ text: '@_user_10 help' }) };
    stubViews(views(message));
    const result = await resolveSubstituteAppMentions('cli_receiver', message);
    expect(substituteMentionIdentities(result).some(mention => mention.appId)).toBe(false);
  });

  it.each(['app', 'baseline'] as const)('fails closed if the %s view fails', async failing => {
    const pair = views();
    getMessageDetailMock.mockImplementation(async (_app, _message, options) => {
      const view = options.userIdType ? 'app' : 'baseline';
      if (view === failing) throw new Error('unavailable');
      return { items: [pair[view]] };
    });
    expect(await resolveSubstituteAppMentions('cli_receiver', event())).toEqual(event());
  });

  const restPost = (keys: string[]) => JSON.stringify({ title: '', content: [[
    ...keys.map(key => ({ tag: 'at', user_id: key, user_name: 'Target', style: [] })),
    { tag: 'text', text: ' help', style: [] },
  ]] });
  const wsPost = (openIds: string[], shape: 'locale' | 'flat' | 'reordered' = 'locale') => {
    const nodes = [...openIds.map(id => ({ tag: 'at', user_id: id, user_name: 'Target' })), { tag: 'text', text: ' help' }];
    if (shape === 'flat') return JSON.stringify({ content: [nodes] });
    if (shape === 'reordered') return JSON.stringify({ content: [nodes.map(node => Object.fromEntries(Object.entries(node).reverse()))], title: '' });
    return JSON.stringify({ zh_cn: { title: '', content: [nodes] } });
  };
  function postPair(content: string, rest: Array<{ key: string; app: string; open: string }>) {
    const common = { message_id: 'om_dual', chat_id: 'oc_dual', msg_type: 'post', create_time: '1000', update_time: '1001', body: { content } };
    return {
      app: { ...common, mentions: rest.map(m => ({ key: m.key, id: m.app, id_type: m.app.startsWith('cli_') ? 'app_id' : 'open_id' })) },
      baseline: { ...common, mentions: rest.map(m => ({ key: m.key, id: m.open, id_type: 'open_id' })) },
    };
  }
  const postEvent = (content: string, mentions?: any[]) => ({ ...event(), message_type: 'post', content, mentions });
  const appIds = (message: any) => substituteMentionIdentities(message).map(mention => mention.appId).filter(Boolean);

  it.each([
    ['app', { code: 'ECONNABORTED' }],
    ['baseline', { response: { status: 503 } }],
    ['app', { code: 230049 }],
  ] as const)('recovers a two-image post when only the %s view fails transiently: %j', async (failed, error) => {
    const images = [[{ tag: 'img', image_key: 'img_one' }], [{ tag: 'img', image_key: 'img_two' }]];
    const post = (id: string) => JSON.stringify({ content: [[{ tag: 'at', user_id: id }], ...images] });
    const message = postEvent(post('ou_original'), []);
    const pair = postPair(post('@_user_1'), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]);
    const reads = { app: 0, baseline: 0 };
    getMessageDetailMock.mockImplementation(async (_app, _message, options) => {
      const view = options.userIdType ? 'app' : 'baseline';
      if (++reads[view] === 1 && view === failed) throw error;
      return { items: [pair[view]] };
    });
    expect(appIds(await resolveSubstituteAppMentions('cli_receiver', message))).toEqual(['cli_original']);
    expect(reads[failed]).toBe(2);
    expect(reads[failed === 'app' ? 'baseline' : 'app']).toBe(1);
  });

  it('does not stitch a replacement recipient from a retried view onto the original version', async () => {
    const pair = views();
    pair.app.update_time = '2000';
    pair.app.mentions[0].id = 'cli_replacement';
    stubViews(pair);
    getMessageDetailMock.mockRejectedValueOnce({ code: 'ETIMEDOUT' });
    const message = event();
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [{ code: 'ECONNRESET' }, 4],
    [{ response: { status: 403 } }, 2],
    [{ response: { status: 429 } }, 2],
    [{ code: 230011 }, 2],
    [{ response: { status: 503, headers: { 'retry-after': '5' } } }, 2],
  ] as const)('bounds retries and fails closed for %j', async (error, calls) => {
    getMessageDetailMock.mockRejectedValue(error);
    const message = event();
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(calls);
  });

  it('skips the transient retry if the other read already denied access', async () => {
    getMessageDetailMock.mockRejectedValueOnce({ code: 'ETIMEDOUT' })
      .mockRejectedValueOnce({ response: { status: 403 } });
    const message = event();
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['503 carrying a numeric body code', { response: { status: 503, data: { code: 2200 } } }],
    ['502 carrying a numeric body code', { response: { status: 502, data: { code: 99991661 } } }],
    ['reset wrapped behind ERR_NETWORK', { code: 'ERR_NETWORK', cause: { code: 'ECONNRESET' } }],
    ['timeout wrapped behind ERR_NETWORK', { code: 'ERR_NETWORK', cause: { code: 'ETIMEDOUT' } }],
    ['standard DOM TimeoutError with legacy code 23', new DOMException('The operation timed out', 'TimeoutError')],
    ['plain Error carrying only read ECONNRESET text', new Error('read ECONNRESET')],
    ['Axios canonical Network Error text', new Error('Network Error')],
    ['Axios canonical timeout-of-ms text', new Error('timeout of 2000ms exceeded')],
    ['HTTP 408 request timeout', { response: { status: 408 } }],
    ['inner 503 masked by an outer 400 status', { response: { status: 400 }, cause: { response: { status: 503 } } }],
  ] as const)('recovers when the transient signal is masked, wrapped or text-only: %s', async (_label, error) => {
    const pair = views();
    let appCalls = 0;
    getMessageDetailMock.mockImplementation(async (_app, _id, options) => {
      const view = options.userIdType ? 'app' : 'baseline';
      if (view === 'app') {
        appCalls++;
        if (appCalls === 1) throw error;
      }
      return { items: [pair[view]] };
    });
    const resolved = await resolveSubstituteAppMentions('cli_receiver', event());
    expect(substituteMentionIdentities(resolved)[0]).toMatchObject({ openId: 'ou_original', appId: 'cli_original' });
    expect(getMessageDetailMock).toHaveBeenCalledTimes(3);
  });

  // A deterministic deny signal anywhere on the chain wins over a co-occurring
  // transient signal. These cross-shapes pin the deny branch; the flat 403/429
  // cases alone would stay green if the deny check were deleted.
  it.each([
    ['403 with a 230049 body code', { response: { status: 403, data: { code: 230049 } } }],
    ['429 wrapping an ECONNRESET cause', { response: { status: 429 }, cause: { code: 'ECONNRESET' } }],
    ['outer 503 wrapping an inner 429', { response: { status: 503 }, cause: { response: { status: 429 } } }],
    ['outer 403 wrapping an inner 503', { response: { status: 403 }, cause: { response: { status: 503 } } }],
  ] as const)('does not retry when a deny signal coexists: %s', async (_label, error) => {
    getMessageDetailMock.mockRejectedValue(error);
    const message = event();
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a bare generic timeout Error fail-closed (no code/name/socket token)', async () => {
    const pair = views();
    let appCalls = 0;
    getMessageDetailMock.mockImplementation(async (_app, _id, options) => {
      const view = options.userIdType ? 'app' : 'baseline';
      if (view === 'app') {
        appCalls++;
        if (appCalls === 1) throw new Error('timeout');
      }
      return { items: [pair[view]] };
    });
    const resolved = await resolveSubstituteAppMentions('cli_receiver', event());
    expect(substituteMentionIdentities(resolved).some(mention => mention.appId)).toBe(false);
    expect(getMessageDetailMock).toHaveBeenCalledTimes(2);
  });

  it.each(['locale', 'flat', 'reordered'] as const)('verifies a rich-text @ whose event mentions[] is filled (%s body)', async shape => {
    stubViews(postPair(restPost(['@_user_1']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]));
    const message = postEvent(wsPost(['ou_original'], shape), event().mentions);
    expect(appIds(await resolveSubstituteAppMentions('cli_receiver', message))).toEqual(['cli_original', 'cli_original']);
  });

  it.each([[[]], [undefined]])('verifies a rich-text @ whose event mentions[] is %j', async mentions => {
    stubViews(postPair(restPost(['@_user_1']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]));
    const message = postEvent(wsPost(['ou_original']), mentions);
    const result = await resolveSubstituteAppMentions('cli_receiver', message);
    expect(substituteMentionIdentities(result)).toEqual([expect.objectContaining({ openId: 'ou_original', appId: 'cli_original' })]);
    expect(message.mentions).toBe(mentions);
  });

  it('pairs a repeated rich-text @ with one REST mention each', async () => {
    const message = postEvent(wsPost(['ou_original', 'ou_original']));
    stubViews(postPair(restPost(['@_user_1', '@_user_2']), [
      { key: '@_user_1', app: 'cli_original', open: 'ou_original' },
      { key: '@_user_2', app: 'cli_original', open: 'ou_original' },
    ]));
    expect(appIds(await resolveSubstituteAppMentions('cli_receiver', message))).toEqual(['cli_original', 'cli_original']);
    stubViews(postPair(restPost(['@_user_1', '@_user_1']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]));
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it('fails closed when a second rich-text @ only matches an already used REST mention', async () => {
    stubViews(postPair(restPost(['@_user_1', '@_user_2']), [
      { key: '@_user_1', app: 'cli_original', open: 'ou_original' },
      { key: '@_user_2', app: 'cli_original', open: 'ou_original' },
    ]));
    const message = postEvent(wsPost(['ou_original', 'ou_other']));
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it.each([
    ['event key missing', { eventKey: undefined }],
    ['event key empty', { eventKey: '' }],
    ['REST key empty', { restKey: '' }],
    ['REST keys disagree', { baselineKey: '@_user_2' }],
  ])('fails closed when %s', async (_name, keys: { eventKey?: string; restKey?: string; baselineKey?: string }) => {
    const message = { ...event(), mentions: [{ ...('eventKey' in keys ? { key: keys.eventKey } : { key: '@_user_1' }), name: 'Target', id: { open_id: 'ou_original' } }] };
    const pair = views(message);
    if ('restKey' in keys) pair.app.mentions[0].key = pair.baseline.mentions[0].key = keys.restKey!;
    if (keys.baselineKey) pair.baseline.mentions[0].key = keys.baselineKey;
    stubViews(pair);
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it.each([undefined, ''])('fails closed when a rich-text event mention has key %j', async key => {
    stubViews(postPair(restPost(['@_user_1']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]));
    const message = postEvent(wsPost(['ou_original']), [{ key, name: 'Target', id: { open_id: 'ou_original' } }]);
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it('ignores a rich-text REST mention whose placeholder is not in the body', async () => {
    stubViews(postPair(restPost(['@_user_2']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]));
    const message = postEvent(wsPost(['ou_original']));
    expect(await resolveSubstituteAppMentions('cli_receiver', message)).toBe(message);
  });

  it.each([
    ['recipient replaced', (pair: any) => { pair.baseline.mentions[0].id = 'ou_replacement'; pair.app.mentions[0].id = 'cli_replacement'; }],
    ['event version older', (_pair: any, message: any) => { message.update_time = '1000'; }],
    ['text edited', (pair: any) => { pair.app.body.content = pair.baseline.body.content = restPost(['@_user_1']).replace(' help', ' edited'); }],
  ])('keeps the version and identity gates for rich text: %s', async (_name, patch: (pair: any, message: any) => void) => {
    const pair = postPair(restPost(['@_user_1']), [{ key: '@_user_1', app: 'cli_original', open: 'ou_original' }]);
    const message: any = postEvent(wsPost(['ou_original']));
    patch(pair, message);
    stubViews(pair);
    expect(appIds(await resolveSubstituteAppMentions('cli_receiver', message))).toEqual([]);
  });
});
