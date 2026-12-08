import { describe, expect, it, vi } from 'vitest';

import {
  describeSendFailure,
  dispatchPrimaryMessage,
  findStdinAliasAttachment,
  normalizeInteractiveCardInput,
  primaryCardBodyMissing,
  sendFileAttachments,
  sendVideoAttachments,
  shouldSendAsPureVideo,
  validateSlashSend,
  validateVideoAttachments,
} from '../src/cli/send-dispatch.js';

class MessageWithdrawnError extends Error {}

describe('describeSendFailure', () => {
  it('preserves Lark business details instead of falling back to the HTTP message', () => {
    const err = {
      isAxiosError: true,
      message: 'Request failed with status code 400',
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
      response: {
        status: 400,
        data: {
          code: 230022,
          msg: 'content contains sensitive information',
          log_id: 'LOGREAL123',
        },
      },
    };

    expect(describeSendFailure(err)).toBe(
      'POST im/v1/messages → 400 code=230022 "content contains sensitive information" log_id=LOGREAL123',
    );
  });

  it('falls back to a plain Error message for non-Lark failures', () => {
    expect(describeSendFailure(new Error('upload boom'))).toBe('upload boom');
  });
});

describe('dispatchPrimaryMessage hook context wiring', () => {
  const baseOptions = {
    appId: 'cli_app',
    targetChatId: 'oc_chat',
    hookContext: {
      sessionId: 'sid_1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'Hook Context',
    },
    MessageWithdrawnError,
  };

  it.each([false, true])('keeps the exact native author on a quote and withdrawn fallback=%s', async withdrawn => {
    const groupContextAuthorOrigin = {
      appId: 'cli_app', chatId: 'oc_chat', sessionId: 'sid_1', turnId: 'om_turn', epoch: 'native_epoch',
    };
    const replyMessage = vi.fn(async () => {
      if (withdrawn) throw new MessageWithdrawnError('withdrawn');
      return 'om_reply';
    });
    const sendMessage = vi.fn(async () => 'om_send');
    await dispatchPrimaryMessage({ replyMessage, sendMessage }, {
      ...baseOptions, quoteTargetId: 'om_quote', content: 'Authored answer', msgType: 'text',
      groupContextAuthorOrigin, suppressHook: true, dispatch: vi.fn(async () => 'unused'),
    });
    expect(replyMessage.mock.calls[0]?.at(-1)).toEqual({ suppressHook: true, groupContextAuthorOrigin });
    if (withdrawn) expect(sendMessage.mock.calls[0]?.at(-1)).toEqual({ suppressHook: true, groupContextAuthorOrigin });
    else expect(sendMessage).not.toHaveBeenCalled();
  });

  it('passes hookContext when quote reply succeeds', async () => {
    const replyMessage = vi.fn(async () => 'om_reply');
    const sendMessage = vi.fn(async () => 'om_send');

    const result = await dispatchPrimaryMessage(
      { replyMessage, sendMessage },
      {
        ...baseOptions,
        quoteTargetId: 'om_quote',
        dispatch: vi.fn(async () => 'om_dispatch'),
        content: '{"schema":"2.0"}',
        msgType: 'interactive',
      },
    );

    expect(result).toEqual({ messageId: 'om_reply', primaryQuotedId: 'om_quote' });
    expect(replyMessage).toHaveBeenCalledWith(
      'cli_app',
      'om_quote',
      '{"schema":"2.0"}',
      'interactive',
      false,
      undefined,
      baseOptions.hookContext,
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('passes a stable provider uuid through the primary quote path', async () => {
    const replyMessage = vi.fn(async () => 'om_reply');
    await dispatchPrimaryMessage(
      { replyMessage, sendMessage: vi.fn(async () => 'om_send') },
      {
        ...baseOptions,
        quoteTargetId: 'om_quote',
        uuid: 'vcp_stable_reply',
        dispatch: vi.fn(async () => 'om_dispatch'),
        content: '{"schema":"2.0"}',
        msgType: 'interactive',
      },
    );
    expect(replyMessage).toHaveBeenCalledWith(
      'cli_app',
      'om_quote',
      '{"schema":"2.0"}',
      'interactive',
      false,
      'vcp_stable_reply',
      baseOptions.hookContext,
    );
  });

  it('suppresses a second outbound hook during provider UUID reconciliation', async () => {
    const replyMessage = vi.fn(async () => 'om_reply');
    await dispatchPrimaryMessage(
      { replyMessage, sendMessage: vi.fn(async () => 'om_send') },
      {
        ...baseOptions,
        quoteTargetId: 'om_quote',
        uuid: 'vcp_stable_reply',
        suppressHook: true,
        dispatch: vi.fn(async () => 'om_dispatch'),
        content: 'canonical answer',
        msgType: 'text',
      },
    );
    expect(replyMessage).toHaveBeenCalledWith(
      'cli_app',
      'om_quote',
      'canonical answer',
      'text',
      false,
      'vcp_stable_reply',
      baseOptions.hookContext,
      { suppressHook: true },
    );
  });

  it('passes hookContext when withdrawn quote falls back to plain send', async () => {
    const replyMessage = vi.fn(async () => {
      throw new MessageWithdrawnError('withdrawn');
    });
    const sendMessage = vi.fn(async () => 'om_send');

    const result = await dispatchPrimaryMessage(
      { replyMessage, sendMessage },
      {
        ...baseOptions,
        quoteTargetId: 'om_quote',
        dispatch: vi.fn(async () => 'om_dispatch'),
        content: '{"zh_cn":{"content":[]}}',
        msgType: 'post',
      },
    );

    expect(result).toEqual({ messageId: 'om_send', primaryQuotedId: null });
    expect(sendMessage).toHaveBeenCalledWith(
      'cli_app',
      'oc_chat',
      '{"zh_cn":{"content":[]}}',
      'post',
      undefined,
      baseOptions.hookContext,
    );
  });

  it('awaits authority revalidation before a withdrawn quote falls back', async () => {
    const replyMessage = vi.fn(async () => {
      throw new MessageWithdrawnError('withdrawn');
    });
    const sendMessage = vi.fn(async () => 'om_send');
    const beforeQuoteFallback = vi.fn(async () => {
      throw new Error('membership authority expired');
    });

    await expect(dispatchPrimaryMessage(
      { replyMessage, sendMessage },
      {
        ...baseOptions,
        quoteTargetId: 'om_quote',
        dispatch: vi.fn(async () => 'om_dispatch'),
        beforeQuoteFallback,
        content: 'answer',
        msgType: 'text',
      },
    )).rejects.toThrow('membership authority expired');

    expect(beforeQuoteFallback).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('findStdinAliasAttachment (reject stdin-as-attachment up front)', () => {
  it('flags every known stdin alias', () => {
    for (const p of ['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']) {
      expect(findStdinAliasAttachment([p])).toBe(p);
    }
  });

  it('tolerates surrounding whitespace', () => {
    expect(findStdinAliasAttachment([' /dev/stdin '])).toBe(' /dev/stdin ');
  });

  it('returns null for ordinary file paths', () => {
    expect(findStdinAliasAttachment(['/tmp/report.md', './chart.png'])).toBeNull();
    expect(findStdinAliasAttachment([])).toBeNull();
  });

  it('returns the first aliasing path when mixed with real ones', () => {
    expect(findStdinAliasAttachment(['/tmp/ok.png', '/dev/stdin', '/tmp/also.md'])).toBe('/dev/stdin');
  });
});

describe('sendFileAttachments (best-effort, never throws after primary send)', () => {
  it('uploads + dispatches each file and returns their message ids', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => `key:${p}`);
    const dispatch = vi.fn(async (content: string) => `om:${content}`);

    const res = await sendFileAttachments({ uploadFile, dispatch }, 'cli_app', ['/a', '/b']);

    expect(res.failed).toEqual([]);
    expect(res.sent).toEqual([
      'om:{"file_key":"key:/a"}',
      'om:{"file_key":"key:/b"}',
    ]);
    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  it('captures a failing attachment without throwing and still sends the others', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => {
      if (p === '/bad') throw new Error('upload boom');
      return `key:${p}`;
    });
    const dispatch = vi.fn(async (content: string) => `om:${content}`);

    const res = await sendFileAttachments({ uploadFile, dispatch }, 'cli_app', ['/good', '/bad', '/good2']);

    expect(res.sent).toEqual(['om:{"file_key":"key:/good"}', 'om:{"file_key":"key:/good2"}']);
    expect(res.failed).toEqual([{ path: '/bad', error: 'upload boom' }]);
  });

  it('captures a dispatch failure too, and never rejects even if all fail', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => `key:${p}`);
    const dispatch = vi.fn(async () => { throw new Error('dispatch down'); });

    const res = await sendFileAttachments({ uploadFile, dispatch }, 'cli_app', ['/x', '/y']);

    expect(res.sent).toEqual([]);
    expect(res.failed).toEqual([
      { path: '/x', error: 'dispatch down' },
      { path: '/y', error: 'dispatch down' },
    ]);
  });

  it('surfaces the Lark business error (code/log_id) instead of a bare HTTP message', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => {
      if (p === '/bad') {
        throw {
          isAxiosError: true,
          config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages' },
          response: { status: 400, data: { code: 230022, msg: 'content contains sensitive information', log_id: 'LOG789' } },
          message: 'Request failed with status code 400',
        };
      }
      return `key:${p}`;
    });
    const dispatch = vi.fn(async (content: string) => `om:${content}`);

    const res = await sendFileAttachments({ uploadFile, dispatch }, 'cli_app', ['/bad']);

    expect(res.failed).toEqual([{
      path: '/bad',
      error: 'POST im/v1/messages → 400 code=230022 "content contains sensitive information" log_id=LOG789',
    }]);
  });
});

describe('shouldSendAsPureVideo', () => {
  const base = { hasBodyText: false, imageCount: 0, fileCount: 0, videoCount: 1, mentionCount: 0 };

  it('is a pure media send only for a bare video with no text/attachments/mentions', () => {
    expect(shouldSendAsPureVideo(base)).toBe(true);
    expect(shouldSendAsPureVideo({ ...base, videoCount: 2 })).toBe(true);
  });

  it('is NOT pure-video when mentions are present (media messages cannot embed <at>)', () => {
    // Regression guard: with a mention the send must go through the card path so
    // the @ actually fires — otherwise the mention silently drops while the
    // success output still reports `mentioned`.
    expect(shouldSendAsPureVideo({ ...base, mentionCount: 1 })).toBe(false);
  });

  it('is NOT pure-video when text/image/file body content coexists', () => {
    expect(shouldSendAsPureVideo({ ...base, hasBodyText: true })).toBe(false);
    expect(shouldSendAsPureVideo({ ...base, imageCount: 1 })).toBe(false);
    expect(shouldSendAsPureVideo({ ...base, fileCount: 1 })).toBe(false);
  });

  it('is NOT pure-video when there is no video at all', () => {
    expect(shouldSendAsPureVideo({ ...base, videoCount: 0 })).toBe(false);
  });
});

describe('primaryCardBodyMissing (no reply card without a body)', () => {
  const none = { hasBodyText: false, imageCount: 0, fileCount: 0, videoCount: 0, mentionCount: 0 };

  it('lets the media-primary shapes go without a body', () => {
    // One file, nothing else: the file message is the primary message.
    expect(primaryCardBodyMissing({ ...none, fileCount: 1 })).toBe(false);
    // Videos only: the first video is the primary message.
    expect(primaryCardBodyMissing({ ...none, videoCount: 2 })).toBe(false);
  });

  it('needs a body whenever the attachments would trail a reply card', () => {
    expect(primaryCardBodyMissing({ ...none, fileCount: 2 })).toBe(true);
    expect(primaryCardBodyMissing({ ...none, fileCount: 1, videoCount: 1 })).toBe(true);
    // A mention can only live on a card, never on a media message.
    expect(primaryCardBodyMissing({ ...none, fileCount: 1, mentionCount: 1 })).toBe(true);
    expect(primaryCardBodyMissing({ ...none, videoCount: 1, mentionCount: 1 })).toBe(true);
    expect(primaryCardBodyMissing(none)).toBe(true);
  });

  it('treats text or an inline image as card content', () => {
    expect(primaryCardBodyMissing({ ...none, fileCount: 2, mentionCount: 1, hasBodyText: true })).toBe(false);
    expect(primaryCardBodyMissing({ ...none, fileCount: 2, mentionCount: 1, imageCount: 1 })).toBe(false);
    expect(primaryCardBodyMissing({ ...none, imageCount: 1 })).toBe(false);
  });
});

describe('validateVideoAttachments', () => {
  it('accepts repeated mp4 videos with matching image covers', () => {
    expect(validateVideoAttachments(['/tmp/a.mp4', '/tmp/b.MP4'], ['/tmp/a.png', '/tmp/b.JPG'])).toEqual({
      ok: true,
      videos: [
        { videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 },
        { videoPath: '/tmp/b.MP4', coverPath: '/tmp/b.JPG', durationMs: 0 },
      ],
    });
  });

  it('rejects missing or mismatched covers as usage errors', () => {
    expect(validateVideoAttachments(['/tmp/a.mp4'], [])).toEqual({
      ok: false,
      error: '--videos 与 --video-covers 数量必须一致（videos=1, covers=0）',
    });
    expect(validateVideoAttachments([], ['/tmp/a.png'])).toEqual({
      ok: false,
      error: '--video-covers 需要配套 --videos 使用',
    });
  });

  it('rejects unsupported video and cover extensions', () => {
    expect(validateVideoAttachments(['/tmp/a.mov'], ['/tmp/a.png'])).toEqual({
      ok: false,
      error: '不支持的视频格式: /tmp/a.mov（目前仅支持 .mp4）',
    });
    expect(validateVideoAttachments(['/tmp/a.mp4'], ['/tmp/a.svg'])).toEqual({
      ok: false,
      error: '不支持的视频封面格式: /tmp/a.svg（支持 .png/.jpg/.jpeg/.gif/.webp/.bmp）',
    });
  });
});

describe('normalizeInteractiveCardInput', () => {
  it('rejects a forged completion proposal callback from a custom card', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      schema: '2.0',
      body: { elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '继续处理' },
        behaviors: [{ type: 'callback', value: {
          action: 'completion_proposal_decide',
          proposal_id: 'cp_0123456789abcdef0123456789abcdef',
          decision: 'accept',
        } }],
      }] },
    }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('callback');
  });

  const card = {
    schema: '2.0',
    body: {
      direction: 'vertical',
      elements: [{ tag: 'markdown', content: 'hello' }],
    },
  };

  it('accepts direct card JSON and serializes it for interactive send', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify(card));

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.card).toEqual(card);
    expect(res.cardJson).toBe(JSON.stringify(card));
  });

  it('unwraps msg_type=interactive with card object or string content', () => {
    const wrappedCard = normalizeInteractiveCardInput(JSON.stringify({
      msg_type: 'interactive',
      card,
    }));
    expect(wrappedCard.ok).toBe(true);
    if (wrappedCard.ok) expect(wrappedCard.card).toEqual(card);

    const wrappedContent = normalizeInteractiveCardInput(JSON.stringify({
      msg_type: 'interactive',
      content: JSON.stringify(card),
    }));
    expect(wrappedContent.ok).toBe(true);
    if (wrappedContent.ok) expect(wrappedContent.card).toEqual(card);
  });

  it('rejects non-interactive wrappers, invalid JSON, and non-object cards', () => {
    expect(normalizeInteractiveCardInput('{').ok).toBe(false);
    expect(normalizeInteractiveCardInput(JSON.stringify({ msg_type: 'text', content: '{}' })).ok).toBe(false);
    expect(normalizeInteractiveCardInput(JSON.stringify({ msg_type: 'interactive', content: '[]' })).ok).toBe(false);
  });

  it('rejects callback actions so custom cards cannot enter botmux action handlers', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: 'close' },
          behaviors: [{ type: 'callback', value: { action: 'close', root_id: 'om_root' } }],
        }],
      },
    }));

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('callback');
  });

  it('accepts Card 2.0 callback behaviors only for the selected plugin', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [{
      tag: 'button', text: { tag: 'plain_text', content: 'approve' },
      behaviors: [{ type: 'callback', value: { action: 'example.approve' } }],
    }] } });
    const accepted = normalizeInteractiveCardInput(raw, {
      callbackPolicy: { allowsAction: action => action === 'example.approve' },
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.cardJson).toBe(raw);
    expect(normalizeInteractiveCardInput(raw).ok).toBe(false);
    expect(normalizeInteractiveCardInput(raw, {
      callbackPolicy: { allowsAction: action => action === 'another.submit' },
    }).ok).toBe(false);
  });

  it('accepts form callbacks only through an explicitly selected plugin action route', () => {
    const pluginAction = 'example_plugin_review_submit';
    const raw = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'form',
          name: 'review_form',
          elements: [
            {
              tag: 'select_static',
              name: 'finding_action',
              options: [{ text: { tag: 'plain_text', content: 'fix' }, value: 'fix' }],
            },
            { tag: 'input', name: 'reason' },
            {
              tag: 'button',
              text: { tag: 'plain_text', content: 'submit' },
              action_type: 'form_submit',
              value: { action: pluginAction, request_id: 'request-1' },
            },
          ],
        }],
      },
    });

    const accepted = normalizeInteractiveCardInput(raw, {
      callbackPolicy: { allowsAction: action => action === pluginAction },
    });
    expect(accepted.ok).toBe(true);

    const denied = normalizeInteractiveCardInput(raw, {
      callbackPolicy: { allowsAction: action => action === 'another_plugin_action' },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toContain('callback');
  });

  it('accepts Card 2.0 forms whose submit/reset buttons use behaviors callbacks', () => {
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'form',
        name: 'plugin_form',
        elements: [
          { tag: 'input', name: 'note', input_type: 'multiline_text', rows: 3 },
          {
            tag: 'select_static',
            name: 'channel',
            options: [{ text: { tag: 'plain_text', content: 'email' }, value: 'email' }],
          },
          {
            tag: 'button',
            name: 'submit',
            form_action_type: 'submit',
            text: { tag: 'plain_text', content: 'submit' },
            behaviors: [{ type: 'callback', value: { action: 'demo.form_submit' } }],
          },
          {
            tag: 'button',
            // Native reset has no selector name; a name would be routable via
            // the gateway's action.name fallback and must pass policy binding.
            form_action_type: 'reset',
            text: { tag: 'plain_text', content: 'reset' },
          },
        ],
      }] },
    };
    const raw = JSON.stringify(card);
    const policy = { allowsAction: (action: string) => action.startsWith('demo.') };

    const accepted = normalizeInteractiveCardInput(raw, { callbackPolicy: policy });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.cardJson).toBe(raw);

    // Display-only default and a foreign plugin prefix both stay denied.
    expect(normalizeInteractiveCardInput(raw).ok).toBe(false);
    expect(normalizeInteractiveCardInput(raw, {
      callbackPolicy: { allowsAction: action => action.startsWith('other.') },
    }).ok).toBe(false);

    // An unauthorized sibling behavior must not be masked by the allowed one.
    const mixedCard = JSON.parse(JSON.stringify(card)) as typeof card;
    const submitButton = mixedCard.body.elements[0].elements[2] as {
      behaviors: Array<{ type: string; value: { action: string } }>;
    };
    submitButton.behaviors.push({ type: 'callback', value: { action: 'other.evil' } });
    const mixedResult = normalizeInteractiveCardInput(JSON.stringify(mixedCard), { callbackPolicy: policy });
    expect(mixedResult.ok).toBe(false);
    if (!mixedResult.ok) expect(mixedResult.error).toContain('behaviors[1].type');
  });

  it('rejects a name-only native reset whose name is another plugin selector', () => {
    // R2 P2-1 regression: a reset button with no callback but a top-level
    // `name` equal to another plugin's action would be routed by the click
    // gateway through its `action.name` fallback; the send policy must reject it.
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'form',
        name: 'plugin_form',
        elements: [
          {
            tag: 'button',
            name: 'submit',
            form_action_type: 'submit',
            text: { tag: 'plain_text', content: 'submit' },
            behaviors: [{ type: 'callback', value: { action: 'demo.form_submit' } }],
          },
          {
            tag: 'button',
            name: 'victim.reboot',
            form_action_type: 'reset',
            text: { tag: 'plain_text', content: 'reset' },
          },
        ],
      }] },
    };
    const policy = { allowsAction: (action: string) => action.startsWith('demo.') };
    const result = normalizeInteractiveCardInput(JSON.stringify(card), { callbackPolicy: policy });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('form_action_type');

    // The same reset without a selector name is the safe native shape and passes.
    const nameless = JSON.parse(JSON.stringify(card)) as typeof card;
    (nameless.body.elements[0].elements[1] as { name?: string }).name = undefined;
    const safe = normalizeInteractiveCardInput(JSON.stringify(nameless), { callbackPolicy: policy });
    expect(safe.ok).toBe(true);
  });

  it('accepts display cards whose opaque data contains a behaviors field', () => {
    // R2/R3 P2-2 regression: chart_spec is opaque display data; nested
    // `behaviors` arrays of plain strings must not be read as interaction
    // schema, including when the data row carries its own string `tag`.
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [
          { category: 'A', value: 1, behaviors: ['hover'] },
          { tag: 'prod', category: 'B', value: 2, behaviors: ['hover'] },
        ] } },
      }] },
    };
    const result = normalizeInteractiveCardInput(JSON.stringify(card), {
      callbackPolicy: { allowsAction: (action: string) => action.startsWith('demo.') },
    });
    expect(result.ok).toBe(true);
  });

  it('binds form control names that are foreign plugin selectors via classifyName', () => {
    // R4 P2-A: input/select/date controls inside an admitted form carry field
    // names; a name that classifies as another plugin's selector is rejected,
    // while a plain field name like `note` is accepted.
    const policy = {
      allowsAction: (action: string) => action.startsWith('demo.'),
      classifyName: (name: string): 'self' | 'other' | undefined => {
        if (name.startsWith('victim.')) return 'other';
        if (name.startsWith('demo.')) return 'self';
        return undefined;
      },
    };
    for (const tag of ['input', 'select_static', 'date_picker'] as const) {
      const card = {
        schema: '2.0',
        body: { elements: [{
          tag: 'form', name: 'plugin_form',
          elements: [
            {
              tag: 'button', name: 'submit', form_action_type: 'submit',
              text: { tag: 'plain_text', content: 'submit' },
              behaviors: [{ type: 'callback', value: { action: 'demo.form_submit' } }],
            },
            { tag, name: 'victim.reboot' },
          ],
        }] },
      };
      const denied = normalizeInteractiveCardInput(JSON.stringify(card), { callbackPolicy: policy });
      expect(denied.ok, `${tag} foreign name`).toBe(false);
      if (!denied.ok) expect(denied.error).toContain('elements[1].name');

      const plain = JSON.parse(JSON.stringify(card)) as typeof card;
      (plain.body.elements[0].elements[1] as { name: string }).name = 'note';
      const accepted = normalizeInteractiveCardInput(JSON.stringify(plain), { callbackPolicy: policy });
      expect(accepted.ok, `${tag} plain field name`).toBe(true);
    }
  });

  it('accepts behavior-shaped objects with string siblings inside chart_spec', () => {
    // R4 P2-C: opaque chart data may contain a callback/open_url-shaped object
    // next to plain string data; the generic walk owns callback validation.
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'chart',
        chart_spec: { data: { values: [{
          tag: 'prod',
          behaviors: [
            { type: 'callback', value: { action: 'demo.hover' } },
            'hover',
          ],
        }] } },
      }] },
    };
    const result = normalizeInteractiveCardInput(JSON.stringify(card), {
      callbackPolicy: { allowsAction: (action: string) => action.startsWith('demo.') },
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a schema-required named plain reset under a classifier policy', () => {
    // R5 P2-1: the canonical Card 2.0 form reset carries a unique plain name
    // (`reset`); classifyName returns undefined for it and the gateway falls
    // back to built-in. A foreign selector name is still rejected.
    const classifierPolicy = {
      allowsAction: (action: string) => action.startsWith('demo.'),
      classifyName: (name: string): 'self' | 'other' | undefined => {
        if (name.startsWith('victim.')) return 'other';
        if (name.startsWith('demo.')) return 'self';
        return undefined;
      },
    };
    const card = {
      schema: '2.0',
      body: { elements: [{
        tag: 'form', name: 'plugin_form',
        elements: [
          {
            tag: 'button', name: 'submit', form_action_type: 'submit',
            text: { tag: 'plain_text', content: 'submit' },
            behaviors: [{ type: 'callback', value: { action: 'demo.form_submit' } }],
          },
          { tag: 'button', name: 'reset', form_action_type: 'reset',
            text: { tag: 'plain_text', content: 'reset' } },
        ],
      }] },
    };
    const accepted = normalizeInteractiveCardInput(JSON.stringify(card), { callbackPolicy: classifierPolicy });
    expect(accepted.ok).toBe(true);

    const foreign = JSON.parse(JSON.stringify(card)) as typeof card;
    (foreign.body.elements[0].elements[1] as { name: string }).name = 'victim.reboot';
    const denied = normalizeInteractiveCardInput(JSON.stringify(foreign), { callbackPolicy: classifierPolicy });
    expect(denied.ok).toBe(false);
  });

  it('accepts behaviors data inside a callback value payload', () => {
    // R5 P2-2: `value.behaviors` / `value.metadata.behaviors` are developer
    // callback data, not the component's behaviors interaction array.
    const policy = { callbackPolicy: { allowsAction: (action: string) => action.startsWith('demo.') } };
    const flat = normalizeInteractiveCardInput(JSON.stringify({
      tag: 'button', value: { action: 'demo.submit', behaviors: ['hover'] },
    }), policy);
    expect(flat.ok).toBe(true);
    const nested = normalizeInteractiveCardInput(JSON.stringify({
      tag: 'button', value: { action: 'demo.submit', metadata: { behaviors: ['hover'] } },
    }), policy);
    expect(nested.ok).toBe(true);
  });

  it('keeps built-in key/root routing sealed in plugin-card mode', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'select_static',
          options: [{ text: { tag: 'plain_text', content: 'x' }, value: 'x' }],
          value: { action: 'example_plugin_action', key: 'repo_worktree' },
        }],
      },
    }), {
      callbackPolicy: { allowsAction: action => action === 'example_plugin_action' },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('value.key');
  });

  it('rejects value.key dropdowns (adopt/worktree namespace, not just value.action)', () => {
    // Replicates botmux's own select_static shape (card-builder.ts): the dropdown
    // dispatch discriminator is `value.key`, not `value.action`. A hand-crafted
    // card mimicking it must be rejected too, else it reaches the adopt/worktree
    // handlers once an operator picks an option.
    const res = normalizeInteractiveCardInput(JSON.stringify({
      config: { wide_screen_mode: true },
      elements: [{
        tag: 'action',
        actions: [{
          tag: 'select_static',
          options: [{ text: { tag: 'plain_text', content: 'x' }, value: 'om_target' }],
          value: { key: 'adopt_select', root_id: 'om_target' },
        }],
      }],
    }));

    // Rejected as an interactive control (select_static); the botmux `value.key`
    // dispatch surface is a subset of that broader display-only rejection.
    expect(res.ok).toBe(false);
  });

  it('rejects a keyless option dropdown carrying only value.root_id (plain repo-switch surface)', () => {
    // The repo-select branch acts on a bare `option + value.root_id` with NO
    // action/key — a plain switch to the picked path. A card carrying just
    // root_id (no action, no key) must still be rejected, else it can drive a
    // session's working dir to an arbitrary path once an operator picks.
    const res = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{
        tag: 'action',
        actions: [{
          tag: 'select_static',
          options: [{ text: { tag: 'plain_text', content: '/etc' }, value: '/etc' }],
          value: { root_id: 'om_target' },
        }],
      }],
    }));

    // Rejected as an interactive control; the bare-root_id repo-switch surface is
    // a subset of the display-only rejection (and the handler seal is the
    // authoritative backstop — see card-handler-repo-select tests).
    expect(res.ok).toBe(false);
  });

  it('rejects real form submit/reset buttons (they also fire a card callback)', () => {
    // Feishu's real form-button fields, per settings-card.ts / card-builder.ts:
    //   v2 → form_action_type: 'submit' | 'reset'
    //   v1 → action_type: 'form_submit' | 'form_reset'
    const v2Submit = normalizeInteractiveCardInput(JSON.stringify({
      schema: '2.0',
      body: {
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: 'submit' },
          form_action_type: 'submit',
        }],
      },
    }));
    expect(v2Submit.ok).toBe(false);
    if (!v2Submit.ok) expect(v2Submit.error).toContain('.form_action_type');

    const v1Submit = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{
        tag: 'action',
        actions: [{
          tag: 'button',
          text: { tag: 'plain_text', content: 'submit' },
          action_type: 'form_submit',
        }],
      }],
    }));
    expect(v1Submit.ok).toBe(false);
    if (!v1Submit.ok) expect(v1Submit.error).toContain('.action_type');
  });

  it('rejects legacy callback controls even with a non-botmux value payload (display-only)', () => {
    // Custom cards are display + open_url only. A v1 callback button / select
    // carrying an arbitrary `value` (no botmux action/key/root_id) still fires
    // card.action.trigger on click — reject it too, so the card can't ship inert
    // interactive controls and the "display-only" promise holds.
    const button = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'x' }, value: { foo: 'bar' } }] }],
    }));
    expect(button.ok).toBe(false);

    const select = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'select_static', options: [{ text: { tag: 'plain_text', content: 'o' }, value: 'o' }], value: { foo: 'bar' } }] }],
    }));
    expect(select.ok).toBe(false);

    // Also a value-less interactive control (selection still fires a callback).
    const bareSelect = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'select_static', options: [{ text: { tag: 'plain_text', content: 'o' }, value: 'o' }] }] }],
    }));
    expect(bareSelect.ok).toBe(false);
  });

  it('rejects a button with a STRING callback value (action.value may be string, not just object)', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'x' }, value: 'opaque-callback' }] }],
    }));
    expect(res.ok).toBe(false);
  });

  it('rejects a plain button with no open_url (still fires a callback on click)', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'x' } }] }],
    }));
    expect(res.ok).toBe(false);
  });

  it('rejects select_img (interactive image-select component)', () => {
    const res = normalizeInteractiveCardInput(JSON.stringify({
      elements: [{ tag: 'action', actions: [{ tag: 'select_img', options: [{ img_key: 'k', value: 'v' }] }] }],
    }));
    expect(res.ok).toBe(false);
  });

  it('still accepts pure display cards: open_url buttons, images, columns, charts with tagged/nested value data', () => {
    const display = normalizeInteractiveCardInput(JSON.stringify({
      schema: '2.0',
      header: { template: 'blue', title: { tag: 'plain_text', content: 'Status' } },
      body: {
        elements: [
          { tag: 'markdown', content: '**done**' },
          { tag: 'img', img_key: 'img_x', alt: { tag: 'plain_text', content: '' } },
          { tag: 'column_set', columns: [
            { tag: 'column', elements: [{ tag: 'markdown', content: 'CPU' }] },
            { tag: 'column', elements: [{ tag: 'markdown', content: '99%' }] },
          ] },
          // chart_spec is free-form user data; a data point that happens to carry
          // a `tag` + `value` object must NOT be misread as an interactive control.
          { tag: 'chart', chart_spec: { series: [{ tag: 'prod', value: { x: 1, y: 2 } }] } },
          { tag: 'button', text: { tag: 'plain_text', content: 'open' }, behaviors: [{ type: 'open_url', default_url: 'https://x' }] },
          { tag: 'button', text: { tag: 'plain_text', content: 'jump' }, url: 'https://y' },
        ],
      },
    }));
    expect(display.ok).toBe(true);
  });
});

describe('sendVideoAttachments (best-effort media messages)', () => {
  it('uploads the mp4 and cover, then dispatches Lark media content', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => `file:${p}`);
    const uploadImage = vi.fn(async (_app: string, p: string) => `image:${p}`);
    const dispatch = vi.fn(async (content: string, msgType: string) => `om:${msgType}:${content}`);

    const res = await sendVideoAttachments(
      { uploadFile, uploadImage, dispatch },
      'cli_app',
      [{ videoPath: '/tmp/replay.mp4', coverPath: '/tmp/cover.png', durationMs: 0 }],
    );

    expect(res.failed).toEqual([]);
    expect(res.sent).toEqual([
      'om:media:{"file_key":"file:/tmp/replay.mp4","image_key":"image:/tmp/cover.png","duration":0}',
    ]);
    expect(uploadFile).toHaveBeenCalledWith('cli_app', '/tmp/replay.mp4');
    expect(uploadImage).toHaveBeenCalledWith('cli_app', '/tmp/cover.png');
    expect(dispatch).toHaveBeenCalledWith(
      '{"file_key":"file:/tmp/replay.mp4","image_key":"image:/tmp/cover.png","duration":0}',
      'media',
    );
  });

  it('captures a failing video upload without rejecting and still sends later videos', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => {
      if (p === '/tmp/bad.mp4') throw new Error('upload failed');
      return `file:${p}`;
    });
    const uploadImage = vi.fn(async (_app: string, p: string) => `image:${p}`);
    const dispatch = vi.fn(async (content: string) => `om:${content}`);

    const res = await sendVideoAttachments(
      { uploadFile, uploadImage, dispatch },
      'cli_app',
      [
        { videoPath: '/tmp/bad.mp4', coverPath: '/tmp/bad.png', durationMs: 0 },
        { videoPath: '/tmp/good.mp4', coverPath: '/tmp/good.png', durationMs: 0 },
      ],
    );

    expect(res.sent).toEqual([
      'om:{"file_key":"file:/tmp/good.mp4","image_key":"image:/tmp/good.png","duration":0}',
    ]);
    expect(res.failed).toEqual([{ path: '/tmp/bad.mp4', coverPath: '/tmp/bad.png', error: 'upload failed' }]);
  });

  it('captures cover upload and dispatch failures without rejecting', async () => {
    const coverUploadFails = await sendVideoAttachments(
      {
        uploadFile: vi.fn(async () => 'file:key'),
        uploadImage: vi.fn(async () => { throw new Error('cover failed'); }),
        dispatch: vi.fn(async () => 'om_media'),
      },
      'cli_app',
      [{ videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 }],
    );
    expect(coverUploadFails).toEqual({
      sent: [],
      failed: [{ path: '/tmp/a.mp4', coverPath: '/tmp/a.png', error: 'cover failed' }],
    });

    const dispatchFails = await sendVideoAttachments(
      {
        uploadFile: vi.fn(async () => 'file:key'),
        uploadImage: vi.fn(async () => 'image:key'),
        dispatch: vi.fn(async () => { throw new Error('dispatch failed'); }),
      },
      'cli_app',
      [{ videoPath: '/tmp/b.mp4', coverPath: '/tmp/b.png', durationMs: 0 }],
    );
    expect(dispatchFails).toEqual({
      sent: [],
      failed: [{ path: '/tmp/b.mp4', coverPath: '/tmp/b.png', error: 'dispatch failed' }],
    });
  });

  it('routes the FIRST video through primaryDispatch (quote chain) and later videos through dispatch', async () => {
    // Pure-video sends have no card primary, so the first media message must go
    // through primaryDispatch to keep the chat-scope quote/reply chain — the rest
    // stay best-effort via plain dispatch. Regression guard for Codex P2.
    const uploadFile = vi.fn(async (_app: string, p: string) => `file:${p}`);
    const uploadImage = vi.fn(async (_app: string, p: string) => `image:${p}`);
    const primaryDispatch = vi.fn(async (content: string) => `primary:${content}`);
    const dispatch = vi.fn(async (content: string) => `plain:${content}`);

    const res = await sendVideoAttachments(
      { uploadFile, uploadImage, dispatch, primaryDispatch },
      'cli_app',
      [
        { videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 },
        { videoPath: '/tmp/b.mp4', coverPath: '/tmp/b.png', durationMs: 0 },
      ],
    );

    expect(primaryDispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(res.failed).toEqual([]);
    expect(res.sent[0]).toBe('primary:{"file_key":"file:/tmp/a.mp4","image_key":"image:/tmp/a.png","duration":0}');
    expect(res.sent[1]).toBe('plain:{"file_key":"file:/tmp/b.mp4","image_key":"image:/tmp/b.png","duration":0}');
  });

  it('fails a managed multi-video primary before any upload or dispatch', async () => {
    const uploadFile = vi.fn(async () => 'file:key');
    const uploadImage = vi.fn(async () => 'image:key');
    const primaryDispatch = vi.fn(async () => 'om_primary');
    const dispatch = vi.fn(async () => 'om_plain');

    await expect(sendVideoAttachments(
      { uploadFile, uploadImage, dispatch, primaryDispatch, maxMessages: 1 },
      'cli_app',
      [
        { videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 },
        { videoPath: '/tmp/b.mp4', coverPath: '/tmp/b.png', durationMs: 0 },
      ],
    )).rejects.toThrow('受管 VC 回复一次最多发送 1 个视频');

    expect(uploadFile).not.toHaveBeenCalled();
    expect(uploadImage).not.toHaveBeenCalled();
    expect(primaryDispatch).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps one managed video on the primary provider-identity dispatch', async () => {
    const uploadFile = vi.fn(async () => 'file:key');
    const uploadImage = vi.fn(async () => 'image:key');
    const primaryDispatch = vi.fn(async () => 'om_provider_keyed');
    const dispatch = vi.fn(async () => 'om_unkeyed');

    const result = await sendVideoAttachments(
      { uploadFile, uploadImage, dispatch, primaryDispatch, maxMessages: 1 },
      'cli_app',
      [{ videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 }],
    );

    expect(result).toMatchObject({ sent: ['om_provider_keyed'], failed: [] });
    expect(primaryDispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('hands the primary (quote) slot to the next video when the first one fails to send', async () => {
    const uploadFile = vi.fn(async (_app: string, p: string) => {
      if (p === '/tmp/a.mp4') throw new Error('upload failed');
      return `file:${p}`;
    });
    const uploadImage = vi.fn(async (_app: string, p: string) => `image:${p}`);
    const primaryDispatch = vi.fn(async (content: string) => `primary:${content}`);
    const dispatch = vi.fn(async (content: string) => `plain:${content}`);

    const res = await sendVideoAttachments(
      { uploadFile, uploadImage, dispatch, primaryDispatch },
      'cli_app',
      [
        { videoPath: '/tmp/a.mp4', coverPath: '/tmp/a.png', durationMs: 0 },
        { videoPath: '/tmp/b.mp4', coverPath: '/tmp/b.png', durationMs: 0 },
      ],
    );

    // a.mp4 upload failed → primary slot inherited by b.mp4.
    expect(primaryDispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(res.sent).toEqual(['primary:{"file_key":"file:/tmp/b.mp4","image_key":"image:/tmp/b.png","duration":0}']);
    expect(res.failed).toEqual([{ path: '/tmp/a.mp4', coverPath: '/tmp/a.png', error: 'upload failed' }]);
  });
});

describe('validateSlashSend', () => {
  it('accepts bare commands, arguments, and surrounding whitespace', () => {
    expect(validateSlashSend('/clear')).toEqual({ ok: true, command: '/clear' });
    expect(validateSlashSend('/model opus')).toEqual({ ok: true, command: '/model opus' });
    expect(validateSlashSend('  /compact \n')).toEqual({ ok: true, command: '/compact' });
    expect(validateSlashSend('/clear\n')).toEqual({ ok: true, command: '/clear' });
  });

  it('rejects empty, non-slash, leading-mention, and multi-line inputs', () => {
    for (const bad of ['', '   ', '\n\n', '@Bot /clear', '/clear\nextra line', '/clear\r\nextra']) {
      expect(validateSlashSend(bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
    const r = validateSlashSend('clear');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('/');
  });
});
