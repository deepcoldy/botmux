import { describe, expect, it, vi } from 'vitest';

const mocks = {
  sent: [] as Buffer[],
  file: vi.fn(async (request: { data: { file_type: string; file_name: string; file: AsyncIterable<Buffer> } }) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request.data.file) chunks.push(chunk);
    mocks.sent.push(Buffer.concat(chunks));
    return { file_key: 'file_reply' };
  }),
  create: vi.fn(async () => ({ image_key: 'img_v3_uploaded' })),
};

vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { apiOnly: false } }),
  getBotUploadClient: () => ({ im: { v1: { image: { create: (...a: any[]) => mocks.create(...a) }, file: { create: (...a: any[]) => mocks.file(...a) } } } }),
  getBotClient: vi.fn(), getAllBots: () => [], loadBotConfigs: () => [],
  formatLarkError: (value: unknown) => String(value),
  LarkTransportDisabledError: class LarkTransportDisabledError extends Error {},
  LARK_REQUEST_TIMEOUT_MS: 10_000,
}));

import { uploadFile, uploadImage } from '../src/im/lark/client.js';

describe('uploadImage with inspected bytes', () => {
  it('passes the inspected buffer to the existing image upload API without reopening a path', async () => {
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    expect(await uploadImage('app', bytes)).toBe('img_v3_uploaded');
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      data: { image_type: 'message', image: bytes },
    });
  });

  it('does not start an upload when the diagram deadline has elapsed', async () => {
    const attempts = mocks.create.mock.calls.length;
    await expect(uploadImage('app', Buffer.from('expired'), { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(mocks.create.mock.calls).toHaveLength(attempts);
  });
});

it('uploads the full in-memory Markdown answer with its filename and stream type', async () => {
  const answer = '甲\0'.repeat(2_000_000);
  const bytes = Buffer.from(answer);
  expect(await uploadFile('app', { name: 'reply.md', bytes })).toBe('file_reply');
  expect(mocks.file).toHaveBeenCalledTimes(1);
  const { file, ...metadata } = mocks.file.mock.calls[0]![0].data;
  expect(metadata).toEqual({ file_type: 'stream', file_name: 'reply.md' });
  expect(file).toHaveProperty('path', expect.stringMatching(/reply\.md$/));
  expect(mocks.sent[0]!.equals(Buffer.from(answer))).toBe(true);
});

it('uses a fixed failure message for sensitive image uploads', async () => {
  mocks.create.mockResolvedValueOnce({ providerDiagnostic: 'SYNTHETIC_PRIVATE_CANARY' } as any);
  await expect(uploadImage('app', Buffer.from('private-image'), { sensitive: true }))
    .rejects.toMatchObject({ message: 'Protected result image upload failed' });
});
