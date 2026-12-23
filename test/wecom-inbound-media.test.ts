import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  contentDispositionName,
  decryptWecomMedia,
  saveWecomAttachments,
  sniffImage,
  truncateUtf8Name,
  wecomAttachmentsBlock,
  wecomCoreAttachmentsDir,
  WecomMediaError,
  WECOM_MEDIA_MAX_ITEMS,
} from '../src/im/wecom/gateway/media.js';
import { normalizeWecomMessage } from '../src/im/wecom/protocol/messages.js';
import { WecomBridge, type WecomCore } from '../src/im/wecom/gateway/bridge.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import { peerFallbackInstruction } from '../src/im/wecom/gateway/bridge/peer.js';
import { writeViaRename } from '../src/core/attachment-write.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest } from '../src/services/trigger-types.js';

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-media-'));
  directories.push(dir);
  return dir;
}
/** The directories saved for `messageId` in `bucket` (`wecom-<msgid>-<random>`). */
function messageDirs(bucket: string, messageId: string): string[] {
  if (!existsSync(bucket)) return [];
  return readdirSync(bucket).filter(name => name.startsWith(`wecom-${messageId}-`)).map(name => join(bucket, name));
}
/** The one directory saved for `messageId` in `bucket`. */
function messageDir(bucket: string, messageId: string): string {
  const found = messageDirs(bucket, messageId);
  expect(found).toHaveLength(1);
  return found[0];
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
  it('附件桶就是专用 core 数据目录下 host-attachments/<core bot id>', () => {
    expect(wecomCoreAttachmentsDir('/data/core', 'local_wecom_abc')).toBe('/data/core/host-attachments/local_wecom_abc');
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
    const saveDir = messageDir(dir, 'msg1');
    expect(saved).toEqual([
      { type: 'image', path: join(saveDir, 'image-1.png'), name: 'image-1.png', mimeType: 'image/png' },
      { type: 'file', path: join(saveDir, '1-a.txt'), name: 'a.txt', quoted: true },
    ]);
    expect(statSync(saveDir).mode & 0o777).toBe(0o700);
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
    expect(messageDirs(dir, 'm2')).toEqual([]);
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
    const path = join(messageDir(f.mediaDir, 'm1'), 'image-1.png');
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
    const path = join(messageDir(f.mediaDir, 'mq1'), 'image-1.png');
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
    expect(renewed.instruction).toContain(join(messageDir(f.mediaDir, 'mrenew'), 'image-1.png'));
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
    expect(messageDirs(mediaDir, 'mstop')).toEqual([]);
    // The queued /stop command reports the pre-admission cancellation once.
    expect(transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'mstop-cmd' }), expect.stringContaining('已停止'));
  });

  it('下载在途时 /stop 既要取消媒体，也要停掉同一发起人已在跑的任务（不互斥）', async () => {
    // 回归对抗复核 F1：旧逻辑里媒体回执命中后整段任务停止被跳过，第一条 /stop
    // 回复「已停止该消息的处理」但运行中的 t1 未被中断，要再发一条 /stop 才行。
    const dir = tempDir();
    const replies: string[] = [];
    const transport = { reply: vi.fn(async (_m: unknown, text: string) => { replies.push(text); }), send: vi.fn(async () => {}) };
    const interrupt = vi.fn(async () => {});
    const core: WecomCore = {
      trigger: vi.fn(async () => ({ ok: true, triggerId: 't1', target: { kind: 'turn', sessionId: 's1' } })),
      result: vi.fn(async () => ({ ok: true, state: 'running' })),
      interrupt,
    };
    const download = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    })) as unknown as typeof fetch;
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
      media: { dir: join(dir, 'media'), download },
    } as any);
    const text = (messageId: string, content: string): WecomInboundMessage => ({
      messageId, userId: 'alice', conversationId: 'alice', chatType: 'single', text: content,
      attachments: [], replyContext: { requestId: `req-${messageId}` },
    });

    await bridge.receive(text('m1', '长任务'));
    await bridge.tick();
    const mediaP = bridge.receive(imageMessage('m2'));
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));

    await bridge.receive(text('stop1', '/stop'));
    await mediaP.catch(() => {});
    expect(interrupt).toHaveBeenCalledWith('s1', 't1');
    expect(replies.some(t => t.includes('停止当前任务'))).toBe(true);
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

describe('企微入站媒体：复审回归（符号链接、/stop 归属、文件名、过期附件）', () => {
  const imageItem = [{ type: 'image' as const, url: 'https://w/img', aesKey }];
  const imageDownload = () => downloads({ 'https://w/img': { body: encrypt(png, aesKey) } });
  const named = (name: string, body: string) => ({
    body: encrypt(Buffer.from(body), aesKey),
    headers: { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
  });
  /** attachments/<bot> under a temp dir, plus a sibling directory outside the attachment root. */
  function bucketAndOutside() {
    const dir = tempDir();
    const bucket = join(dir, 'attachments', 'bot');
    const outside = join(dir, 'outside');
    mkdirSync(bucket, { recursive: true });
    mkdirSync(outside);
    return { dir, bucket, outside };
  }

  it('符号链接：预置在消息目录名上的链接不会被跟随，文件只落在桶内新建的目录', async () => {
    const { bucket, outside } = bucketAndOutside();
    symlinkSync(outside, join(bucket, 'wecom-msg'));
    const saved = await saveWecomAttachments('msg', imageItem, { dir: bucket, download: imageDownload() });
    expect(readdirSync(outside)).toEqual([]);
    expect(saved[0].path.startsWith(join(bucket, 'wecom-msg-'))).toBe(true);
    expect(readFileSync(saved[0].path)).toEqual(png);
  });
  it('符号链接：桶本身被换成指向附件根目录外的链接时整条拒收，桶外不落文件', async () => {
    const { dir, outside } = bucketAndOutside();
    const bucket = join(dir, 'attachments', 'linked');
    symlinkSync(outside, bucket);
    await expect(saveWecomAttachments('msg', imageItem, { dir: bucket, download: imageDownload() })).rejects.toThrow(/outside/);
    expect(readdirSync(outside)).toEqual([]);
  });
  it('符号链接：消息目录建好后被并发换成链接时拒收，不经链接写到桶外，链接本身被清掉', async () => {
    const { bucket, outside } = bucketAndOutside();
    await expect(saveWecomAttachments('msg', imageItem, {
      dir: bucket,
      download: imageDownload(),
      afterDirectory: created => {
        rmSync(created, { recursive: true });
        symlinkSync(outside, created);
      },
    })).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
    expect(messageDirs(bucket, 'msg')).toEqual([]);
  });
  it('文件名：同一条消息的 a.txt 与 A.txt 存成两个编号不同的文件，大小写不敏感的文件系统上也不互相覆盖', async () => {
    const dir = tempDir();
    const saved = await saveWecomAttachments('case', [
      { type: 'file', url: 'https://w/a', aesKey },
      { type: 'file', url: 'https://w/b', aesKey },
    ], { dir, download: downloads({ 'https://w/a': named('a.txt', 'lower'), 'https://w/b': named('A.txt', 'upper') }) });
    expect(saved.map(item => basename(item.path))).toEqual(['1-a.txt', '2-A.txt']);
    expect(saved.map(item => item.name)).toEqual(['a.txt', 'A.txt']);
    expect(saved.map(item => readFileSync(item.path, 'utf8'))).toEqual(['lower', 'upper']);
  });
  it('文件名：排他发布——目标已存在时失败，不覆盖原文件，也不留暂存文件', async () => {
    const dir = tempDir();
    const target = join(dir, 't.txt');
    writeFileSync(target, 'old');
    await expect(writeViaRename(target, async fd => { writeFileSync(fd, 'new'); }, undefined, { exclusive: true }))
      .rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(readdirSync(dir)).toEqual(['t.txt']);
  });
  it('文件名：超长中文文件名按 UTF-8 字节截断并保留扩展名，整条消息照常保存', async () => {
    const long = `${'报'.repeat(100)}.txt`;
    expect(Buffer.byteLength(truncateUtf8Name(long, 200))).toBeLessThanOrEqual(200);
    expect(truncateUtf8Name(long, 200)).toMatch(/^报+\.txt$/);
    expect(truncateUtf8Name('short.txt', 200)).toBe('short.txt');
    const dir = tempDir();
    const saved = await saveWecomAttachments('long', [{ type: 'file', url: 'https://w/l', aesKey }], {
      dir, download: downloads({ 'https://w/l': named(long, 'content') }),
    });
    expect(Buffer.byteLength(basename(saved[0].path))).toBeLessThanOrEqual(255);
    expect(saved[0].path.endsWith('.txt')).toBe(true);
    expect(readFileSync(saved[0].path, 'utf8')).toBe('content');
  });

  /** A bridge whose single download stays pending until `release()`. */
  function pendingDownloadBridge(policy: () => Record<string, unknown>, allowedUsers: string[]) {
    const dir = tempDir();
    const transport = { reply: vi.fn(async (_m: WecomInboundMessage, _t: string, _o?: unknown) => {}), send: vi.fn(async () => {}) };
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
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers, transport, core, policy,
      media: { dir: mediaDir, download },
    } as any);
    return {
      bridge, transport, trigger, download, mediaDir,
      release: () => resolveDownload(new Response(encrypt(png, aesKey), { status: 200 })),
      /** The text each message id was answered with. */
      replyTo: (messageId: string) => transport.reply.mock.calls
        .filter(call => call[0].messageId === messageId).map(call => call[1]),
    };
  }
  const groupImage = (messageId: string, userId: string): WecomInboundMessage => ({
    messageId, userId, conversationId: 'g1', chatType: 'group', text: '@bot 看图',
    attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: `req-${messageId}` },
  });
  const stopFrom = (messageId: string, userId: string, chat: { chatType: 'single' | 'group'; conversationId: string }): WecomInboundMessage => ({
    messageId, userId, ...chat, text: chat.chatType === 'group' ? '@bot /stop' : '/stop',
    attachments: [], replyContext: { requestId: `req-${messageId}` },
  });

  it('/stop：开放私聊里第一次发图的人（还没有任何任务）下载期间 /stop，排在前面的 tick 也不派发', async () => {
    const f = pendingDownloadBridge(() => ({ allowedUsers: ['alice'], p2pOpen: true, disableStreamingCard: true }), ['alice']);
    const media: WecomInboundMessage = {
      messageId: 'bob-img', userId: 'bob', conversationId: 'bob', chatType: 'single', text: '',
      attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: 'req-bob-img' },
    };
    const mediaP = f.bridge.receive(media);
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    const tickP = f.bridge.tick();
    const stopP = f.bridge.receive(stopFrom('bob-stop', 'bob', { chatType: 'single', conversationId: 'bob' }));
    f.release();
    await Promise.all([mediaP, tickP, stopP]);
    expect(f.trigger).not.toHaveBeenCalled();
    expect(messageDirs(f.mediaDir, 'bob-img')).toEqual([]);
    expect(f.replyTo('bob-stop')).toEqual(['已停止该消息的处理。']);
  });
  it('/stop：下载期间群会话方式从按人切到全群共享，发图人的 /stop 仍能拦住这条消息', async () => {
    let shared = false;
    const f = pendingDownloadBridge(() => ({
      allowedUsers: ['alice'], disableStreamingCard: true,
      ...(shared ? { sessionMode: { regularGroupReplyMode: 'chat' } } : {}),
    }), ['alice']);
    const mediaP = f.bridge.receive(groupImage('g-img', 'alice'));
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    shared = true;
    const tickP = f.bridge.tick();
    const stopP = f.bridge.receive(stopFrom('g-stop', 'alice', { chatType: 'group', conversationId: 'g1' }));
    f.release();
    await Promise.all([mediaP, tickP, stopP]);
    expect(f.trigger).not.toHaveBeenCalled();
    expect(f.replyTo('g-stop')).toEqual(['已停止该消息的处理。']);
  });
  // 同一条 /stop 既拦下了正在下载的图片，又取消了同机机器人转交过来、还在受理的请求：
  // 回复要两件事都说。转交受理在 lane 外、等选仓库时才在登记表里，这里直接放一条登记代替。
  // 变异：媒体分支只回「已停止该消息的处理。」即变红。
  it('/stop：同时拦下下载中的图片和在途的转交时，回复把两件事都说清楚', async () => {
    const f = pendingDownloadBridge(() => ({ allowedUsers: ['alice'], disableStreamingCard: true }), ['alice']);
    const mediaP = f.bridge.receive(groupImage('g-img', 'alice'));
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    f.bridge.mentionAdmissions.set('peer-request', {
      userId: 'alice', chatType: 'group', conversationId: 'g1',
      receipt: { hash: 'h', sourceId: 'peer', sourceUser: 'alice' },
    });
    const stopP = f.bridge.receive(stopFrom('g-stop', 'alice', { chatType: 'group', conversationId: 'g1' }));
    f.release();
    await Promise.all([mediaP, stopP]);
    expect(f.trigger).not.toHaveBeenCalled();
    expect(f.replyTo('g-stop')).toEqual(['已停止该消息的处理，也停止了其他机器人转交过来的请求。']);
    expect(f.bridge.state.native!.peerReceipts?.['peer-request']).toMatchObject({ status: 'cancelled', operation: 'mention' });
    expect(f.bridge.stopCancelledMentions.size).toBe(0);
  });
  it('/stop：全群共享会话下别人的 /stop 拦不住、也拿不走发图人的「已停止」回执', async () => {
    const f = pendingDownloadBridge(() => ({
      allowedUsers: ['alice', 'bob'], disableStreamingCard: true, sessionMode: { regularGroupReplyMode: 'chat' },
    }), ['alice', 'bob']);
    const mediaP = f.bridge.receive(groupImage('a-img', 'alice'));
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    const bobP = f.bridge.receive(stopFrom('b-stop', 'bob', { chatType: 'group', conversationId: 'g1' }));
    const aliceP = f.bridge.receive(stopFrom('a-stop', 'alice', { chatType: 'group', conversationId: 'g1' }));
    f.release();
    await Promise.all([mediaP, bobP, aliceP]);
    expect(f.trigger).not.toHaveBeenCalled();
    expect(f.replyTo('b-stop')).toEqual(['当前没有运行中的任务。']);
    expect(f.replyTo('a-stop')).toEqual(['已停止该消息的处理。']);
  });

  it('/stop：另一条下载占住 lane 时，后排媒体也能在排在前面的 tick 前取消', async () => {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const trigger = vi.fn(async () => ({ ok: true, triggerId: 'turn', target: { kind: 'turn', sessionId: 'session' } }));
    const core: WecomCore = {
      trigger,
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'ANSWER' } })),
      interrupt: vi.fn(async () => {}),
    };
    let releaseAlice!: (response: Response) => void;
    const download = vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith('/alice')) return new Promise<Response>(resolve => { releaseAlice = resolve; });
      return Promise.resolve(new Response(encrypt(png, aesKey)));
    }) as unknown as typeof fetch;
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice', 'bob'], transport, core,
      policy: () => ({ allowedUsers: ['alice', 'bob'], disableStreamingCard: true }),
      media: { dir: join(dir, 'media'), download },
    });
    bridge.localPeerIds = () => [];
    const privateImage = (id: string, userId: string): WecomInboundMessage => ({
      messageId: id, userId, conversationId: userId, chatType: 'single', text: '',
      attachments: [{ type: 'image', url: `https://w/${id}`, aesKey }], replyContext: { requestId: id },
    });

    const alice = bridge.receive(privateImage('alice', 'alice'));
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    const bob = bridge.receive(privateImage('bob', 'bob'));
    const tick = bridge.tick();
    const stop = bridge.receive(stopFrom('bob-stop', 'bob', { chatType: 'single', conversationId: 'bob' }));
    releaseAlice(new Response(encrypt(png, aesKey)));
    await Promise.all([alice, bob, tick, stop]);

    expect(trigger.mock.calls.map(call => call[0].source.requestId)).not.toContain('bob');
    expect(messageDirs(join(dir, 'media'), 'bob')).toEqual([]);
  });

  it('/stop：共享群中他人任务已活动时，仍优先消费这条停止的取消回执', async () => {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const trigger = vi.fn(async () => ({ ok: true, triggerId: 'turn', target: { kind: 'turn', sessionId: 'session' } }));
    const core: WecomCore = {
      trigger,
      result: vi.fn(async () => ({ ok: true, state: 'running' })),
      interrupt: vi.fn(async () => {}),
    };
    let releaseFirst!: (response: Response) => void;
    const download = vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith('/a1')) return new Promise<Response>(resolve => { releaseFirst = resolve; });
      return Promise.resolve(new Response(encrypt(png, aesKey)));
    }) as unknown as typeof fetch;
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice', 'bob'], transport, core,
      policy: () => ({ allowedUsers: ['alice', 'bob'], disableStreamingCard: true, sessionMode: { regularGroupReplyMode: 'chat' } }),
      media: { dir: join(dir, 'media'), download },
    });
    bridge.localPeerIds = () => [];
    const mediaMessage = (id: string, userId: string): WecomInboundMessage => ({
      messageId: id, userId, conversationId: 'shared-room', chatType: 'group', text: '',
      attachments: [{ type: 'image', url: `https://w/${id}`, aesKey }], replyContext: { requestId: id },
    });

    const first = bridge.receive(mediaMessage('a1', 'alice'));
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    const second = bridge.receive(mediaMessage('a2', 'alice'));
    const bob = bridge.receive(mediaMessage('bob-media', 'bob'));
    const tick = bridge.tick();
    const stop = bridge.receive(stopFrom('alice-stop', 'alice', { chatType: 'group', conversationId: 'shared-room' }));
    releaseFirst(new Response(encrypt(png, aesKey)));
    await Promise.all([first, second, bob, tick, stop]);

    expect(trigger.mock.calls.map(call => call[0].source.requestId)).toEqual(['bob-media']);
    expect(transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'alice-stop' }), '已停止该消息的处理。');
    expect(bridge.stopCancelledAdmissions.size).toBe(0);
    const bobTask = Object.values(bridge.state.tasks).find(task => task.message.messageId === 'bob-media');
    expect(bobTask?.stopRequested).toBeUndefined();
  });

  it('/stop：同一发送人的多张排队媒体一并取消，并立即 abort 当前下载', async () => {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const trigger = vi.fn(async () => ({ ok: true, triggerId: 'turn', target: { kind: 'turn', sessionId: 'session' } }));
    const core: WecomCore = {
      trigger,
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'ANSWER' } })),
      interrupt: vi.fn(async () => {}),
    };
    const events: string[] = [];
    let releaseFirst!: (response: Response) => void;
    const download = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/second')) return Promise.resolve(new Response(encrypt(png, aesKey)));
      return new Promise<Response>((resolve, reject) => {
        releaseFirst = resolve;
        init?.signal?.addEventListener('abort', () => { events.push('abort'); reject(new Error('aborted')); }, { once: true });
      });
    }) as unknown as typeof fetch;
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
      media: { dir: join(dir, 'media'), download },
    });
    bridge.localPeerIds = () => [];
    const image = (id: string): WecomInboundMessage => ({
      messageId: id, userId: 'alice', conversationId: 'alice', chatType: 'single', text: '',
      attachments: [{ type: 'image', url: `https://w/${id}`, aesKey }], replyContext: { requestId: id },
    });

    const first = bridge.receive(image('first'));
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    const second = bridge.receive(image('second'));
    const tick = bridge.tick();
    const stop = bridge.receive(stopFrom('alice-stop', 'alice', { chatType: 'single', conversationId: 'alice' }));
    events.push('release');
    releaseFirst(new Response(encrypt(png, aesKey)));
    await Promise.all([first, second, tick, stop]);

    expect(events).toEqual(['abort', 'release']);
    expect(trigger).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
    expect(transport.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'alice-stop' }), '已停止该消息的处理。');
  });

  it('过期附件：任务还没派发出去时附件目录被清理，不把失效路径交给 core，而是告诉用户重发', async () => {
    const dir = tempDir();
    const transport = { reply: vi.fn(async () => {}), send: vi.fn(async () => {}) };
    const trigger = vi.fn(async (_r: TriggerRequest) => { throw new Error('core offline'); });
    const core: WecomCore = {
      trigger: trigger as unknown as WecomCore['trigger'],
      result: vi.fn(async () => ({ ok: true, state: 'completed', output: { content: 'answer' } })),
      interrupt: vi.fn(async () => {}),
    };
    const mediaDir = join(dir, 'attachments', 'local_wecom_x');
    const bridge = new WecomBridge({
      botId: 'bot', stateFile: join(dir, 'state.json'), allowedUsers: ['alice'], transport, core,
      policy: () => ({ allowedUsers: ['alice'], disableStreamingCard: true }),
      media: { dir: mediaDir, download: imageDownload() },
    } as any);
    await bridge.receive({
      messageId: 'old', userId: 'alice', conversationId: 'alice', chatType: 'single', text: '',
      attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: 'req-old' },
    });
    await bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(1);
    // The core's startup prune removed the directory while the task waited.
    rmSync(messageDir(mediaDir, 'old'), { recursive: true });
    await bridge.tick();
    await bridge.tick();
    expect(trigger).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify([...transport.reply.mock.calls, ...transport.send.mock.calls]);
    expect(sent).toContain('过期被清理');
  });

  it('P2-3：下载期间 Dashboard suspend 提交锁，建任务前复核命中则不派发并提示恢复', async () => {
    const f = pendingDownloadBridge(() => ({ allowedUsers: ['alice'], disableStreamingCard: true }), ['alice']);
    const media: WecomInboundMessage = {
      messageId: 'susp-img', userId: 'alice', conversationId: 'alice', chatType: 'single', text: '',
      attachments: [{ type: 'image', url: 'https://w/img', aesKey }], replyContext: { requestId: 'req-susp-img' },
    };
    // An existing session the pre-download check is evaluated against.
    f.bridge.state.routes[f.bridge.routeForMessage(media)] = 's1';
    const mediaP = f.bridge.receive(media);
    await vi.waitFor(() => expect(f.download).toHaveBeenCalledTimes(1));
    // controlSession commits the lock synchronously before its lane action runs.
    f.bridge.state.sessionLocks = { s1: 'pending' };
    const tickP = f.bridge.tick();
    f.release();
    await Promise.all([mediaP, tickP]);
    expect(f.trigger).not.toHaveBeenCalled();
    expect(f.replyTo('susp-img').join(' ')).toContain('暂停');
    expect(messageDirs(f.mediaDir, 'susp-img')).toEqual([]);
  });
});
