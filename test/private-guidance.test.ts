import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { privateGuidance, readGuidanceImage, type GuidanceIo } from '../src/services/private-guidance.js';

it('keeps one private conversation per session when its current reply target changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'bot1', sessionId: 's', cliId: 'codex-app', chatId: 'oc_test',
    chatType: 'group', scope: 'chat', currentReplyTarget: { rootMessageId: 'om_a' } } as Session;
  const io: GuidanceIo = {
    conversation: async () => [{ role: 'assistant', text: 'native message' }],
    context: async () => ({ question: 'original question' }),
    generate: vi.fn(async () => ({ answer: 'private assessment', draft: 'public answer' })),
    publish: vi.fn(async () => 'receipt'),
  };
  const call = (input: unknown) => privateGuidance(dir, session, input, io);
  const first = await call({ op: 'open' });
  expect((await call({ op: 'inspect' })).conversation?.[0].text).toBe('native message');
  const submit = { op: 'ask', revision: first.revision, text: 'internal clue' };
  await call(submit);
  await vi.waitFor(async () => expect((await call({ op: 'open' })).turns).toHaveLength(1));
  await expect(call(submit)).rejects.toThrow('刷新');
  session.currentReplyTarget!.rootMessageId = 'om_b';
  const other = await call({ op: 'open' });
  expect(other.turns).toHaveLength(1);
  const dashboard = await call({ op: 'open' });
  await call({ op: 'ask', revision: dashboard.revision, text: 'second clue' });
  await vi.waitFor(async () => expect((await call({ op: 'open' })).turns).toHaveLength(2));
  expect(vi.mocked(io.generate).mock.calls[1]).toEqual(['second clue']);
  expect(io.publish).not.toHaveBeenCalled();
  const latest = await call({ op: 'open' });
  const sent = await call({ op: 'publish', revision: latest.revision });
  await call({ op: 'publish', revision: sent.revision });
  expect(io.publish).toHaveBeenCalledTimes(1);
  expect(io.publish).toHaveBeenCalledWith('public answer', latest.turns[1].id, undefined, expect.any(Function));
});

it('retains an interrupted or failed private input for the operator without publishing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'app', sessionId: 'test', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => { throw new Error('worker unavailable'); }, publish: vi.fn() };
  const call = (input: unknown) => privateGuidance(dir, session, input, io);
  const first = await call({ op: 'open' });
  await call({ op: 'append', revision: first.revision, text: 'private clue' });
  const failed = await call({ op: 'open' });
  expect(failed.turns[0]).toMatchObject({ input: 'private clue', history: true, state: 'failed' });
  expect(failed.pending).toBeUndefined();
  const folder = join(dir, 'duty-sessions');
  const path = join(folder, readdirSync(folder)[0]);
  writeFileSync(path, JSON.stringify({ question: 'question', revision: 'previous', turns: [],
    pending: 'interrupted clue', pendingHistoryAt: 1 }));
  const restored = await call({ op: 'open' });
  expect(restored.turns[0]).toMatchObject({ input: 'interrupted clue', history: true, state: 'failed', askedAt: 1 });
  expect(io.publish).not.toHaveBeenCalled();
});

it('retries with the original UUID inside the provider window and avoids a second send after expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'app', sessionId: 'retry', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const writes: string[] = [];
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'selected', draft: '' }),
    publish: async (_text, id, _target, beforeWrite) => {
      beforeWrite(); writes.push(id); throw new Error('receipt lost');
    } };
  const call = (input: unknown) => privateGuidance(dir, session, input, io);
  const opened = await call({ op: 'open' });
  await call({ op: 'append', revision: opened.revision, text: 'question' });
  const ready = await call({ op: 'open' });
  const turnId = ready.turns[0].id;
  const publish = { op: 'publish-answer', revision: ready.revision, turnId };
  vi.useFakeTimers();
  try {
    const start = Date.now();
    await expect(call(publish)).rejects.toThrow('receipt lost');
    vi.setSystemTime(start + 30 * 60_000);
    await expect(call(publish)).rejects.toThrow('receipt lost');
    vi.setSystemTime(start + 60 * 60_000 + 1);
    await expect(call(publish)).rejects.toThrow('回执');
    expect(writes).toEqual([turnId, turnId]);
    expect((await call({ op: 'open' })).turns[0].published).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it('keeps both messages when a second guidance arrives before the first answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'app', sessionId: 'test', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const finish = new Map<string, (value: { answer: string; draft: string; guided?: boolean }) => void>();
  const io: GuidanceIo = { context: async () => ({ question: 'A' }), conversation: async () => [],
    generate: text => new Promise(resolve => finish.set(text, resolve)), publish: vi.fn() };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  for (const text of ['first', 'second']) {
    const view = await call({ op: 'open' });
    await call({ op: 'append', text, revision: view.revision });
  }
  finish.get('second')!({ answer: '', draft: '', guided: true });
  finish.get('first')!({ answer: 'one answer', draft: '' });
  await vi.waitFor(async () => expect((await call({ op: 'open' })).busy).toBe(false));
  const { turns } = await call({ op: 'open' });
  expect(turns.map(t => [t.input, t.answer, t.state])).toEqual([['first', 'one answer', undefined], ['second', '', 'guided']]);
});

it('retains an image-only input after a failed answer and restricts the original to its session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-images-'));
  const session = { larkAppId: 'cli_fixture', sessionId: 'selected', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const image = { name: 'shot.png', mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/zQAAAAASUVORK5CYII=' };
  const io: GuidanceIo = { context: async () => ({ question: 'original' }), conversation: async () => [],
    generate: vi.fn(async () => { throw new Error('offline'); }), publish: vi.fn() };
  const open = () => privateGuidance(dir, session, { op: 'open' }, io);
  const revision = (await open()).revision;
  await expect(privateGuidance(dir, session, { op: 'append', text: '', images: [{ ...image, mimeType: 'image/jpeg' }], revision }, io)).rejects.toThrow();
  expect((await open()).turns).toHaveLength(0);
  await privateGuidance(dir, session, { op: 'append', text: '', images: [image], revision }, io);
  await vi.waitFor(async () => expect((await open()).turns[0]?.state).toBe('failed'));
  const [turn] = (await open()).turns;
  expect(io.generate).toHaveBeenCalledWith(expect.any(String), [image]);
  expect(turn.images).toEqual([{ name: 'shot.png', mimeType: 'image/png' }]);
  expect(readGuidanceImage(dir, session, turn.id, '0')?.bytes).toEqual(Buffer.from(image.dataBase64, 'base64'));
  expect(readGuidanceImage(dir, { ...session, sessionId: 'other' }, turn.id, '0')).toBeUndefined();
});

it('keeps mixed files and screenshots in order and restores the original download bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-files-'));
  const session = { larkAppId: 'cli_fixture', sessionId: 'mixed', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const log = Buffer.from('diagnostic entry');
  const name = 'x'.repeat(56) + '.log';
  const files = [
    { name: '../' + 'x'.repeat(100) + '.log', mimeType: '', dataBase64: log.toString('base64') },
    { name: 'screen.gif', mimeType: 'image/gif', dataBase64: Buffer.from('GIF89a').toString('base64') },
  ];
  const io: GuidanceIo = { context: async () => ({ question: 'original' }), conversation: async () => [],
    generate: vi.fn(async () => ({ answer: 'done', draft: '' })), publish: vi.fn() };
  const open = () => privateGuidance(dir, session, { op: 'open' }, io);
  await privateGuidance(dir, session, { op: 'append', text: '', attachments: files, revision: (await open()).revision }, io);
  const [turn] = (await open()).turns;
  expect(turn.attachments).toEqual([{ name, mimeType: 'application/octet-stream' }, { name: 'screen.gif', mimeType: 'image/gif' }]);
  expect(readGuidanceImage(dir, session, turn.id, '0')?.bytes).toEqual(log);
  expect(readGuidanceImage(dir, session, turn.id, '1')?.bytes).toEqual(Buffer.from('GIF89a'));
  expect(io.generate).toHaveBeenCalledWith(expect.any(String), [
    { ...files[0], name, mimeType: 'application/octet-stream' }, files[1],
  ]);
});
