/**
 * 入站语音转写编排（resolveInboundAudio）：
 * msg_type=audio → 下载 opus → ASR 转写 → 带 🎤 前缀文本。
 * Run: pnpm vitest run test/audio-transcribe.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ResolvedAsrConfig } from '../src/services/voice/asr.js';

vi.mock('../src/services/voice/index.js', () => ({
  resolveAsrConfig: vi.fn(),
}));

vi.mock('../src/services/voice/asr.js', () => ({
  transcribeAudioFile: vi.fn(),
}));

vi.mock('../src/im/lark/client.js', () => {
  class UserTokenMissingError extends Error {
    constructor(message: string) { super(message); this.name = 'UserTokenMissingError'; }
  }
  return {
    downloadMessageResource: vi.fn(),
    deleteMessage: vi.fn(),
    UserTokenMissingError,
  };
});

import { resolveInboundAudio, AUDIO_TRANSCRIPTION_PREFIX } from '../src/im/lark/audio-transcribe.js';
import { resolveAsrConfig } from '../src/services/voice/index.js';
import { transcribeAudioFile } from '../src/services/voice/asr.js';
import { deleteMessage, downloadMessageResource, UserTokenMissingError } from '../src/im/lark/client.js';

const mocks = {
  resolveAsrConfig: vi.mocked(resolveAsrConfig),
  transcribeAudioFile: vi.mocked(transcribeAudioFile),
  downloadMessageResource: vi.mocked(downloadMessageResource),
  deleteMessage: vi.mocked(deleteMessage),
} as any;

const APP = 'cli_test';
const MSG = 'om_test_msg';
const AUDIO_CONTENT = JSON.stringify({ file_key: 'file_vc_123', duration: 5000 });
const cfg: ResolvedAsrConfig = { baseUrl: 'http://asr.example/v1', model: 'whisper-1', timeoutMs: 60000 };

/** reply 回调：记录调用并返回消息 id；可配置为抛错模拟反馈通道故障。 */
function makeReply(fail = false) {
  const calls: string[] = [];
  const fn = vi.fn(async (text: string) => {
    calls.push(text);
    if (fail) throw new Error('reply boom');
    return `om_reply_${calls.length}`;
  });
  return { fn, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.downloadMessageResource.mockResolvedValue(undefined);
  mocks.deleteMessage.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveInboundAudio', () => {
  it('非 audio 消息零开销返回 not_audio', async () => {
    const { fn } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'text', '{}', '你好', fn);
    expect(r).toEqual({ kind: 'not_audio' });
    expect(mocks.resolveAsrConfig).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });

  it('已带前缀的内容幂等跳过（不重复转写）', async () => {
    const { fn } = makeReply();
    const already = `${AUDIO_TRANSCRIPTION_PREFIX}\n之前的转写`;
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, already, fn);
    expect(r).toEqual({ kind: 'transcribed', text: already });
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
    expect(mocks.downloadMessageResource).not.toHaveBeenCalled();
  });

  it('未配置 ASR：回复提示并返回 failed', async () => {
    mocks.resolveAsrConfig.mockReturnValue(null);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn);
    expect(r.kind).toBe('failed');
    expect(calls.some(t => t.includes('未配置语音识别'))).toBe(true);
    expect(mocks.downloadMessageResource).not.toHaveBeenCalled();
  });

  it('内容缺 file_key：回复解析失败并返回 failed', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', JSON.stringify({ duration: 1000 }), '[语音]', fn);
    expect(r.kind).toBe('failed');
    expect(calls.some(t => t.includes('缺少 file_key'))).toBe(true);
    expect(mocks.downloadMessageResource).not.toHaveBeenCalled();
  });

  it('普通下载失败：错误透传，但不按错误文本误发授权卡', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.downloadMessageResource.mockRejectedValue(new Error('UserTokenMissing: 请 /login'));
    const requestAuthorization = vi.fn(async () => 'delivered' as const);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(
      APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_speaker', { requestAuthorization },
    );
    expect(r.kind).toBe('failed');
    expect(calls.some(t => t.includes('语音下载失败') && t.includes('/login'))).toBe(true);
    expect(requestAuthorization).not.toHaveBeenCalled();
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('缺少资源授权：清占位并交给授权卡，不重复旧 /login 提示', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.downloadMessageResource.mockRejectedValue(new UserTokenMissingError('no token, send /login'));
    const requestAuthorization = vi.fn(async () => 'delivered' as const);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(
      APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_speaker', { requestAuthorization },
    );
    expect(r.kind).toBe('failed');
    expect(requestAuthorization).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
    expect(mocks.deleteMessage).toHaveBeenCalledTimes(1);
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('bot sender uses app-token-only download and never requests human OAuth', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.downloadMessageResource.mockRejectedValue(new UserTokenMissingError('no token, send /login'));
    const requestAuthorization = vi.fn(async () => 'delivered' as const);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(
      APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_bot',
      { senderType: 'app', senderIsBot: true, requestAuthorization },
    );
    expect(r.kind).toBe('failed');
    expect(mocks.downloadMessageResource).toHaveBeenCalledWith(
      APP, MSG, 'file_vc_123', 'file', expect.stringContaining('voice.ogg'), 'ou_bot',
      { allowUserTokenFallback: false },
    );
    expect(requestAuthorization).not.toHaveBeenCalled();
    expect(calls.some(text => text.includes('/login'))).toBe(false);
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('authorization in-flight cancellation keeps the turn silent after placeholder', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.downloadMessageResource.mockRejectedValue(new UserTokenMissingError('no token'));
    const requestAuthorization = vi.fn(async () => 'cancelled' as const);
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(
      APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_speaker', { requestAuthorization },
    );
    expect(r.kind).toBe('failed');
    expect(requestAuthorization).toHaveBeenCalledOnce();
    // Only the pre-cancellation transcription placeholder exists; no download
    // failure text is emitted after the cancelled authorization result.
    expect(calls).toHaveLength(1);
    expect(mocks.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['unavailable', 'throws'] as const)('授权卡 %s 时保留旧下载提示', async outcome => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.downloadMessageResource.mockRejectedValue(new UserTokenMissingError('no token, send /login'));
    const requestAuthorization = vi.fn(async () => {
      if (outcome === 'throws') throw new Error('card failed');
      return 'unavailable' as const;
    });
    const { fn, calls } = makeReply();
    await expect(resolveInboundAudio(
      APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_speaker', { requestAuthorization },
    )).resolves.toMatchObject({ kind: 'failed' });
    expect(requestAuthorization).toHaveBeenCalledOnce();
    expect(calls.some(t => t.includes('语音下载失败') && t.includes('/login'))).toBe(true);
    expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
  });

  it('ASR 转写失败：回复错误并返回 failed', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.transcribeAudioFile.mockRejectedValue(new Error('429 Too Many Requests'));
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn);
    expect(r.kind).toBe('failed');
    expect(calls.some(t => t.includes('语音转写失败') && t.includes('429'))).toBe(true);
  });

  it('转写结果为空：回复空结果提示并返回 failed', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.transcribeAudioFile.mockResolvedValue('   \n  ');
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn);
    expect(r.kind).toBe('failed');
    expect(calls.some(t => t.includes('转写结果为空'))).toBe(true);
  });

  it('成功：占位消息发出后删除，转写文本带前缀', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.transcribeAudioFile.mockResolvedValue('帮我看下这个函数为什么报错');
    const { fn, calls } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn, 'ou_speaker');
    expect(r).toEqual({ kind: 'transcribed', text: `${AUDIO_TRANSCRIPTION_PREFIX}\n帮我看下这个函数为什么报错` });
    // 占位「正在转写」先发，成功后删除
    expect(calls[0]).toContain('正在转写');
    expect(mocks.deleteMessage).toHaveBeenCalledTimes(1);
    // 最后一参是说话人：token 按人存，不传就等于拿空 key 去查——本人刚授权过也
    // 会取不到，然后报一句「请 /login」给一个刚 login 完的人。
    expect(mocks.downloadMessageResource).toHaveBeenCalledWith(
      APP, MSG, 'file_vc_123', 'file', expect.stringContaining('voice.ogg'), 'ou_speaker',
      { allowUserTokenFallback: true },
    );
    expect(mocks.transcribeAudioFile).toHaveBeenCalledWith(cfg, expect.stringContaining('voice.ogg'));
  });

  it('占位消息发送失败不影响转写主流程', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.transcribeAudioFile.mockResolvedValue('测试内容');
    const { fn } = makeReply(true); // reply 全程抛错
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn);
    expect(r).toEqual({ kind: 'transcribed', text: `${AUDIO_TRANSCRIPTION_PREFIX}\n测试内容` });
  });

  it('占位消息删除失败被容错（不炸主流程）', async () => {
    mocks.resolveAsrConfig.mockReturnValue(cfg);
    mocks.transcribeAudioFile.mockResolvedValue('测试内容');
    mocks.deleteMessage.mockRejectedValue(new Error('delete boom'));
    const { fn } = makeReply();
    const r = await resolveInboundAudio(APP, MSG, 'audio', AUDIO_CONTENT, '[语音]', fn);
    expect(r).toEqual({ kind: 'transcribed', text: `${AUDIO_TRANSCRIPTION_PREFIX}\n测试内容` });
  });
});
