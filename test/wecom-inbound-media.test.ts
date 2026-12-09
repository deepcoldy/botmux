import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contentDispositionName,
  decryptWecomMedia,
  saveWecomAttachments,
  sniffImage,
  wecomAttachmentsBlock,
  wecomCoreAttachmentsDir,
  WecomMediaError,
  WECOM_MEDIA_MAX_ITEMS,
} from '../src/im/wecom/gateway/media.js';
import { normalizeWecomMessage } from '../src/im/wecom/protocol/messages.js';
import { WecomBridge, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import { peerFallbackInstruction } from '../src/im/wecom/gateway/bridge/peer.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-media-'));
  directories.push(dir);
  return dir;
}

/** WeCom's encryption: AES-256-CBC, IV = key[0..16), PKCS#7 padded to a multiple of 32 bytes. */
function encrypt(plain: Buffer, aesKey: string): Buffer {
  const key = Buffer.from(aesKey, 'base64');
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}
const aesKey = randomBytes(32).toString('base64');
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(100)]);

function downloads(map: Record<string, { body: Buffer; headers?: Record<string, string>; status?: number }>): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const hit = map[String(input)];
    if (!hit) throw new Error('unreachable');
    return new Response(hit.body, { status: hit.status ?? 200, headers: hit.headers });
  }) as unknown as typeof fetch;
}

describe('企微入站媒体：解密', () => {
  it('按 32 字节 PKCS#7 填充解密，包括超过 16 的填充长度', () => {
    for (const size of [1, 16, 17, 31, 32, 33, 100]) {
      const plain = randomBytes(size);
      expect(decryptWecomMedia(encrypt(plain, aesKey), aesKey)).toEqual(plain);
    }
  });
  it('密钥长度、密文块和填充不对时拒绝', () => {
    expect(() => decryptWecomMedia(Buffer.alloc(32), Buffer.alloc(16).toString('base64'))).toThrow(WecomMediaError);
    expect(() => decryptWecomMedia(Buffer.alloc(15), aesKey)).toThrow(WecomMediaError);
    const key = Buffer.from(aesKey, 'base64');
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const badPadding = Buffer.concat([cipher.update(Buffer.alloc(32, 0)), cipher.final()]);
    expect(() => decryptWecomMedia(badPadding, aesKey)).toThrow(/padding/);
  });
});

describe('企微入站媒体：识别与命名', () => {
  it('从文件头识别常见图片格式', () => {
    expect(sniffImage(png)?.mimeType).toBe('image/png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe('jpg');
    expect(sniffImage(Buffer.from('GIF89a'))?.ext).toBe('gif');
    expect(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))?.ext).toBe('webp');
    expect(sniffImage(Buffer.from('hello'))).toBeUndefined();
  });
  it('Content-Disposition 里的文件名只取最后一段，不能穿越目录', () => {
    expect(contentDispositionName("attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf")).toBe('报告.pdf');
    expect(contentDispositionName('attachment; filename="../../etc/passwd"')).toBe('passwd');
    expect(contentDispositionName('attachment; filename=..')).toBeUndefined();
    expect(contentDispositionName(null)).toBeUndefined();
  });
  it('附件桶就是专用 core 数据目录下 attachments/<core bot id>', () => {
    expect(wecomCoreAttachmentsDir('/data/core', 'local_wecom_abc')).toBe('/data/core/attachments/local_wecom_abc');
    expect(() => wecomCoreAttachmentsDir('/data/core', '..')).toThrow();
    expect(() => wecomCoreAttachmentsDir('/data/core', 'a/b')).toThrow();
  });
});

describe('企微入站媒体：下载保存', () => {
  it('下载、解密、按消息分目录保存，文件仅本人可读', async () => {
    const dir = tempDir();
    const saved = await saveWecomAttachments('msg1', [
      { type: 'image', url: 'https://w/img', aesKey },
      { type: 'file', url: 'https://w/file', aesKey, quoted: true },
    ], {
      dir,
      download: downloads({
        'https://w/img': { body: encrypt(png, aesKey) },
        'https://w/file': { body: encrypt(Buffer.from('report'), aesKey), headers: { 'content-disposition': 'attachment; filename="a.txt"' } },
      }),
    });
    expect(saved).toEqual([
      { type: 'image', path: join(dir, 'wecom-msg1', 'image-1.png'), name: 'image-1.png', mimeType: 'image/png' },
      { type: 'file', path: join(dir, 'wecom-msg1', 'a.txt'), name: 'a.txt', quoted: true },
    ]);
    expect(readFileSync(saved[0].path)).toEqual(png);
    expect(readFileSync(saved[1].path, 'utf8')).toBe('report');
    expect(statSync(saved[0].path).mode & 0o777).toBe(0o600);
  });
  it('超过数量或大小上限、下载失败时整条拒收', async () => {
    const dir = tempDir();
    const many = Array.from({ length: WECOM_MEDIA_MAX_ITEMS + 1 }, (_, i) => ({ type: 'image' as const, url: `https://w/${i}` }));
    await expect(saveWecomAttachments('m', many, { dir })).rejects.toMatchObject({ reason: 'too_many' });
    await expect(saveWecomAttachments('m', [{ type: 'image', url: 'https://w/big' }], {
      dir, maxBytes: 10, download: downloads({ 'https://w/big': { body: randomBytes(100) } }),
    })).rejects.toMatchObject({ reason: 'too_large' });
    await expect(saveWecomAttachments('m', [{ type: 'image', url: 'https://w/gone' }], {
      dir, download: downloads({ 'https://w/gone': { body: Buffer.alloc(0), status: 403 } }),
    })).rejects.toMatchObject({ reason: 'download' });
  });
  it('同一条消息的附件并行下载；任何一个失败就中止其余下载，不留下半个目录', async () => {
    const dir = tempDir();
    let aborted = false;
    const download = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === 'https://w/bad') return new Response(Buffer.alloc(0), { status: 500 });
      // The slow item only ends when the failure aborts it.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
      });
    }) as unknown as typeof fetch;
    await expect(saveWecomAttachments('m2', [
      { type: 'image', url: 'https://w/slow' },
      { type: 'image', url: 'https://w/bad' },
    ], { dir, download })).rejects.toMatchObject({ reason: 'download' });
    expect(download).toHaveBeenCalledTimes(2);
    expect(aborted).toBe(true);
    expect(existsSync(join(dir, 'wecom-m2'))).toBe(false);
  });
  it('附件清单沿用飞书的 <attachments> 形状，引用来的标 source="quote"', () => {
    const block = wecomAttachmentsBlock([
      { type: 'image', path: '/a/image-1.png', name: 'image-1.png', mimeType: 'image/png' },
      { type: 'image', path: '/a/image-2.jpg', name: 'image-2.jpg', quoted: true },
      { type: 'file', path: '/a/x "y".pdf', name: 'x "y".pdf' },
    ]);
    expect(block).toBe([
      '<attachments>',
      '  <image n="1" path="/a/image-1.png" mime_type="image/png" />',
      '  <image n="2" path="/a/image-2.jpg" source="quote" />',
      '  <file n="1" path="/a/x &quot;y&quot;.pdf" />',
      '</attachments>',
    ].join('\n'));
  });
});

describe('企微入站媒体：消息解析', () => {
  it('图文混排和引用消息里的图片都带出来', () => {
    const message = normalizeWecomMessage({
      msgid: 'm', chattype: 'group', chatid: 'g', from: { userid: 'alice' }, msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '@bot 看看' } }, { msgtype: 'image', image: { url: 'https://w/1', aeskey: 'k' } }] },
      quote: { msgtype: 'image', image: { url: 'https://w/q', aeskey: 'kq' } },
    }, 'req');
    expect(message?.text).toBe('@bot 看看');
    expect(message?.attachments).toEqual([{ type: 'image', url: 'https://w/1', aesKey: 'k' }]);
    expect(message?.quote).toEqual({ type: 'image', text: '', attachments: [{ type: 'image', url: 'https://w/q', aesKey: 'kq' }] });
  });
});

describe('企微入站媒体：桥接', () => {
  function fixture(withMedia: boolean, download?: typeof fetch) {
    const dir = tempDir();
    const transport = { reply: vi.fn(async (_m: WecomInboundMessage, _t: string, _o?: unknown) => {}), send: vi.fn(async () => {}) };
    let counter = 0;
    const core: WecomCore = {
      trigger: vi.fn(async (_r: TriggerRequest) => ({ ok: true, triggerId: `t${++counter}`, target: { kind: 'turn', sessionId: `s${counter}` } })),
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'answer' } })),
      interrupt: vi.fn(async () => {}),
    };
    const mediaDir = join(dir, 'attachments', 'local_wecom_x');
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      ...(withMedia ? { media: { dir: mediaDir, download } } : {}),
    });
    return { bridge, core, transport, mediaDir };
  }
  const image = (messageId: string, text = ''): WecomInboundMessage => ({
    messageId, userId: 'alice', conversationId: 'alice', chatType: 'single', text,
    attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: `req-${messageId}` },
  });

  it('知道 core 附件目录时：只发图也派发，附件清单写进受信任的任务说明而不是用户文字', async () => {
    const f = fixture(true, downloads({ 'https://w/img': { body: encrypt(png, aesKey) } }));
    await f.bridge.receive(image('m1'));
    await f.bridge.tick();
    expect(f.core.trigger).toHaveBeenCalledTimes(1);
    const request = vi.mocked(f.core.trigger).mock.calls[0][0];
    const path = join(f.mediaDir, 'wecom-m1', 'image-1.png');
    expect(request.instruction).toContain(`<image n="1" path="${path}" mime_type="image/png" />`);
    expect(request.envelope.rawText).not.toContain(path);
    expect(request.envelope.rawText).toContain('只有图片或文件');
    expect(readFileSync(path)).toEqual(png);
  });
  it('下载失败时告诉用户重发，不派发', async () => {
    const f = fixture(true, downloads({}));
    await f.bridge.receive(image('m2', '看看'));
    await f.bridge.tick();
    expect(f.core.trigger).not.toHaveBeenCalled();
    expect(f.transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm2' }), expect.stringContaining('下载失败'));
  });
  it('不知道 core 附件目录（外部 core）时维持原样：带媒体拒收，引用里的媒体忽略', async () => {
    const f = fixture(false);
    await f.bridge.receive(image('m3', '看看'));
    await f.bridge.receive({ ...image('m4', '解释一下'), attachments: [], quote: { type: 'image', text: '', attachments: [{ type: 'image', url: 'https://w/q' }] } });
    await f.bridge.tick();
    expect(f.core.trigger).toHaveBeenCalledTimes(1);
    const request = vi.mocked(f.core.trigger).mock.calls[0][0];
    expect(request.envelope.rawText).toContain('解释一下');
    expect(request.instruction).not.toContain('<attachments>');
    expect(f.transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm3' }), expect.stringContaining('图片、文件'));
  });
});

// 独立评审补充：把变异分析中没有区分力的几条新防线/接线钉成行为测试。
describe('企微入站媒体：评审补充的完整性与交叠覆盖', () => {
  it('填充长度自洽但内部填充字节错误时拒绝（逐字节校验不能省）', () => {
    const key = Buffer.from(aesKey, 'base64');
    // 末字节是合法 pad=3，但倒数第二个填充字节被改成 0。
    const bad = Buffer.alloc(32, 0);
    bad[29] = 3;
    bad[30] = 0;
    bad[31] = 3;
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    const ciphertext = Buffer.concat([cipher.update(bad), cipher.final()]);
    expect(() => decryptWecomMedia(ciphertext, aesKey)).toThrow(/padding/);
  });

  it('密文落在读取上限内、解密后明文却超过上限时拒收', async () => {
    const dir = tempDir();
    const plain = randomBytes(11);
    await expect(saveWecomAttachments('m-plain-cap', [{ type: 'file', url: 'https://w/plain', aesKey }], {
      dir, maxBytes: 10,
      download: downloads({ 'https://w/plain': { body: encrypt(plain, aesKey) } }),
    })).rejects.toMatchObject({ reason: 'too_large' });
  });

  it('无 Content-Length 的流式响应超限时取消读取，不在内存里攒完整响应', async () => {
    const dir = tempDir();
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 8; i++) controller.enqueue(Buffer.alloc(8, 0x61));
        controller.close();
      },
      cancel() { cancelled = true; },
    });
    const download = vi.fn(async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    await expect(saveWecomAttachments('m-stream-cap', [{ type: 'file', url: 'https://w/stream' }], {
      dir, maxBytes: 10, download,
    })).rejects.toMatchObject({ reason: 'too_large' });
    expect(cancelled).toBe(true);
  });

  function bridgeFixture(download?: typeof fetch, trigger?: WecomCore['trigger']) {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const core: WecomCore = {
      trigger: trigger ?? vi.fn(async (_r: TriggerRequest) => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'answer' } })),
      interrupt: vi.fn(async () => {}),
    };
    const mediaDir = join(dir, 'attachments', 'local_wecom_x');
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      media: { dir: mediaDir, download },
    } as any);
    return { bridge, core, transport, mediaDir };
  }
  const imageMessage = (messageId: string): WecomInboundMessage => ({
    messageId, userId: 'alice', conversationId: 'alice', chatType: 'single', text: '',
    attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: `req-${messageId}` },
  });

  it('桥接：引用消息里的图片在媒体开启时下载并以 source="quote" 列入清单', async () => {
    const f = bridgeFixture(downloads({ 'https://w/q': { body: encrypt(png, aesKey) } }));
    const message: WecomInboundMessage = {
      messageId: 'mq1', userId: 'alice', conversationId: 'alice', chatType: 'single', text: '解释一下',
      attachments: [],
      quote: { type: 'image', text: '', attachments: [{ type: 'image', url: 'https://w/q', aesKey }] },
      replyContext: { requestId: 'req-mq1' },
    };
    await f.bridge.receive(message);
    await f.bridge.tick();
    expect(f.core.trigger).toHaveBeenCalledTimes(1);
    const request = vi.mocked(f.core.trigger).mock.calls[0][0];
    const path = join(f.mediaDir, 'wecom-mq1', 'image-1.png');
    expect(request.instruction).toContain(`<image n="1" path="${path}" mime_type="image/png" source="quote" />`);
    expect(request.envelope.rawText).toContain('解释一下');
  });

  it('桥接：core 会话失效而重建新会话时，原附件清单仍带进新请求', async () => {
    const trigger = vi.fn()
      .mockRejectedValueOnce(new CoreRejectedError('session gone', 404, 'session_not_found'))
      .mockResolvedValueOnce({ ok: true, triggerId: 't2', target: { kind: 'turn', sessionId: 'sess-new' } });
    const f = bridgeFixture(downloads({ 'https://w/img': { body: encrypt(png, aesKey) } }), trigger);
    const message = imageMessage('mrenew');
    f.bridge.state.routes[f.bridge.routeForMessage(message)] = 'sess-old';
    await f.bridge.receive(message);
    await f.bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(2);
    const renewed = trigger.mock.calls[1][0] as TriggerRequest;
    expect(renewed.target.sessionId).toBeUndefined();
    expect(renewed.instruction).toContain(join(f.mediaDir, 'wecom-mrenew', 'image-1.png'));
    expect(renewed.instruction).toContain('<attachments>');
  });

  it('交叠：下载期间收到 /stop，排在 stop 前入队的 tick 也不得派发该媒体任务', async () => {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const trigger = vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } }));
    const core: WecomCore = {
      trigger,
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'ANSWER' } })),
      interrupt: vi.fn(async () => {}),
    };
    let resolveDownload: (response: Response) => void = () => {};
    const download = vi.fn(() => new Promise<Response>(resolve => {
      resolveDownload = resolve;
    })) as unknown as typeof fetch;
    const mediaDir = join(dir, 'attachments', 'local_wecom_x');
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
      media: { dir: mediaDir, download },
    } as any);

    const media = imageMessage('mstop');
    const mediaP = bridge.receive(media);
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));

    // A periodic tick enqueued while the download is pending goes ahead of the
    // /stop lane job (the /stop fast path only sees a task once admission ran).
    const tickP = bridge.tick();
    const stop: WecomInboundMessage = {
      messageId: 'mstop-cmd', userId: 'alice', conversationId: 'alice', chatType: 'single',
      text: '/stop', attachments: [], replyContext: { requestId: 'req-mstop-cmd' },
    };
    const stopP = bridge.receive(stop);

    resolveDownload(new Response(encrypt(png, aesKey), { status: 200 }));
    await Promise.all([mediaP, tickP, stopP]);

    expect(trigger).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
    // The cancelled admission must not leave the downloaded plaintext behind.
    expect(existsSync(join(mediaDir, 'wecom-mstop'))).toBe(false);
    // The queued /stop command reports the pre-admission cancellation once.
    expect(transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'mstop-cmd' }), expect.stringContaining('已停止'));
  });

  it('额度交接重建请求时，源指令带附件则明确告知备用 Bot 无法读取，不静默丢失', () => {
    const base = peerFallbackInstruction(undefined);
    expect(base).toContain('受控交接');
    expect(peerFallbackInstruction('无关指令')).toBe(base);
    const withMedia = peerFallbackInstruction('前缀\n<attachments>\n  <image n="1" path="/x/a.png" />\n</attachments>');
    expect(withMedia).toContain('无法读取');
    expect(withMedia).toContain('重新发送');
  });
});
