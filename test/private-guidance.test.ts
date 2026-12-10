import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { privateGuidance, readGuidanceImage, recordAgentGuidancePublication, recordAgentGuidancePublicationAttempt, recordLateGuidanceFailure, recordLateGuidanceFinal, type GuidanceIo } from '../src/services/private-guidance.js';
import { dutyPublicationTextHash, dutyPublicationUuid } from '../src/services/duty-publication.js';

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
  const second = (await call({ op: 'open' })).turns[1]!;
  expect(vi.mocked(io.generate).mock.calls[1]).toEqual(['second clue', undefined, undefined, second.dispatchTurnId]);
  expect(io.publish).not.toHaveBeenCalled();
  const latest = await call({ op: 'open' });
  const sent = await call({ op: 'publish', revision: latest.revision });
  await call({ op: 'publish', revision: sent.revision });
  expect(io.publish).toHaveBeenCalledTimes(1);
  expect(io.publish).toHaveBeenCalledWith('public answer', expect.stringMatching(/^duty_/), undefined, expect.any(Function));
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
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatch(/^duty_[0-9a-f]{32}$/);
    expect(writes[1]).toBe(writes[0]);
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
  expect(io.generate).toHaveBeenCalledWith(expect.any(String), [image], undefined, turn.dispatchTurnId);
  expect(turn.images).toEqual([{ name: 'shot.png', mimeType: 'image/png' }]);
  expect(readGuidanceImage(dir, session, turn.id, '0', true)?.bytes).toEqual(Buffer.from(image.dataBase64, 'base64'));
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
  ], undefined, turn.dispatchTurnId);
});

it.each([
  { history: true, content: 'late private answer', answer: 'late private answer', draft: '' },
  { history: false, content: JSON.stringify({ answer: 'late assessment', draft: 'late public draft' }), answer: 'late assessment', draft: 'late public draft' },
])('writes a late final into the same running guidance record (history=$history)', async ({ history, content, answer, draft }) => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-late-'));
  const session = { larkAppId: 'app', sessionId: 'late-' + history, cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: '', draft: '', waiting: true }), publish: vi.fn() };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  const opened = await call({ op: 'open' });
  await call(history
    ? { op: 'append', revision: opened.revision, text: 'long task' }
    : { op: 'ask', revision: opened.revision, text: 'long task' });
  const running = await call({ op: 'open' });
  expect(running.busy).toBe(true);
  const dispatchTurnId = running.turns[0]!.dispatchTurnId!;
  expect(running.turns[0]).toMatchObject({ state: 'running', dispatchTurnId: expect.stringMatching(/^trg_duty_/) });
  expect(recordLateGuidanceFinal(dir, session, dispatchTurnId, content)).toBe(true);
  const answered = await call({ op: 'open' });
  expect(answered.busy).toBe(false);
  expect(answered.turns[0]).toMatchObject({ answer, draft, answeredAt: expect.any(Number) });
  expect(answered.turns[0]!.state).toBeUndefined();
  expect(recordLateGuidanceFinal(dir, session, dispatchTurnId, 'stale duplicate')).toBe(true);
  expect((await call({ op: 'open' })).turns[0]!.answer).toBe(answer);
});

it('does not move a late worker failure back to running when the timeout return settles afterwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-late-failure-'));
  const session = { larkAppId: 'app', sessionId: 'late-failure', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  let finish!: (result: { answer: string; draft: string; waiting: true }) => void;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: () => new Promise(resolve => { finish = resolve; }), publish: vi.fn() };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  await call({ op: 'append', revision: (await call({ op: 'open' })).revision, text: 'long task' });
  await vi.waitFor(() => expect(finish).toBeDefined());
  const turn = (await call({ op: 'open' })).turns[0]!;
  expect(recordLateGuidanceFailure(dir, session, turn.dispatchTurnId!)).toBe(true);
  finish({ answer: '', draft: '', waiting: true });
  await vi.waitFor(async () => expect((await call({ op: 'open' })).busy).toBe(false));
  expect((await call({ op: 'open' })).turns[0]).toMatchObject({ state: 'failed', answeredAt: expect.any(Number) });
});

it('binds an agent receipt and blocks manual publication of the same turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-agent-receipt-'));
  const target = { mode: 'thread', rootMessageId: 'om_original' } as const;
  const session = { larkAppId: 'app', sessionId: 'agent-receipt', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'public answer', draft: '', target }), publish: vi.fn(async () => 'om_manual') };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  const opened = await call({ op: 'open' });
  await call({ op: 'append', revision: opened.revision, text: 'publish this', allowPublish: true });
  const ready = await call({ op: 'open' });
  const turn = ready.turns[0]!;
  expect(turn.allowPublish).toBe(true);
  const sharedUuid = dutyPublicationUuid('app', session.sessionId, turn.dispatchTurnId!, target, 'public answer');
  expect(recordAgentGuidancePublicationAttempt(dir, session, turn.dispatchTurnId!, {
    uuid: sharedUuid, textHash: dutyPublicationTextHash('public answer'), source: 'agent',
  })).toMatchObject({ found: true });
  expect(recordAgentGuidancePublication(dir, session, turn.dispatchTurnId!, 'om_agent', sharedUuid)).toBe(true);
  const published = await call({ op: 'open' });
  expect(published.turns[0]).toMatchObject({ published: 'om_agent', publishedBy: 'agent' });
  await call({ op: 'publish-answer', revision: published.revision, turnId: turn.id });
  expect(io.publish).not.toHaveBeenCalled();

  // Simulate a lost agent-receipt callback on that SAME record. Manual
  // publication must reuse the key the agent already used at the provider.
  const folder = join(dir, 'duty-sessions');
  const path = join(folder, readdirSync(folder)[0]!);
  const persisted = JSON.parse(readFileSync(path, 'utf8'));
  delete persisted.turns[0].published;
  delete persisted.turns[0].publishedBy;
  writeFileSync(path, JSON.stringify(persisted));
  const receiptLost = await call({ op: 'open' });
  await call({ op: 'publish-answer', revision: receiptLost.revision, turnId: turn.id });
  expect(vi.mocked(io.publish).mock.calls[0]![1]).toBe(sharedUuid);
});

it('converges an orphaned running record after restart and still lets a recovered final win', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-restart-recovery-'));
  const session = { larkAppId: 'app', sessionId: 'restart-recovery', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: vi.fn(), publish: vi.fn() };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  await call({ op: 'open' });
  const folder = join(dir, 'duty-sessions');
  const path = join(folder, readdirSync(folder)[0]!);
  const dispatchTurnId = 'trg_duty_history_restart_orphan';
  writeFileSync(path, JSON.stringify({ question: 'question', revision: 'restart', turns: [{
    id: '11111111-1111-4111-8111-111111111111', input: 'long task', answer: '', draft: '', history: true,
    state: 'running', dispatchTurnId, askedAt: 1,
  }] }));
  const recovered = await call({ op: 'open' });
  expect(recovered.busy).toBe(false);
  expect(recovered.turns[0]).toMatchObject({ state: 'failed' });
  expect(recordLateGuidanceFinal(dir, session, dispatchTurnId, 'recovered answer')).toBe(true);
  expect((await call({ op: 'open' })).turns[0]).toMatchObject({ answer: 'recovered answer' });
  expect((await call({ op: 'open' })).turns[0]!.state).toBeUndefined();
});

it('blocks a manual provider write after an agent write-ahead attempt loses its receipt beyond the dedup window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-agent-expiry-'));
  const session = { larkAppId: 'app', sessionId: 'agent-expiry', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const target = { mode: 'thread', rootMessageId: 'om_root' } as const;
  let providerCalls = 0;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'public answer', draft: '', target }),
    publish: async (_text, _uuid, _target, beforeWrite) => { beforeWrite(); providerCalls++; return 'om_manual'; } };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  vi.useFakeTimers();
  try {
    const start = Date.now();
    await call({ op: 'append', revision: (await call({ op: 'open' })).revision, text: 'publish', allowPublish: true });
    const ready = await call({ op: 'open' });
    const turn = ready.turns[0]!;
    const uuid = dutyPublicationUuid('app', session.sessionId, turn.dispatchTurnId!, target, turn.answer);
    recordAgentGuidancePublicationAttempt(dir, session, turn.dispatchTurnId!, {
      uuid, textHash: dutyPublicationTextHash(turn.answer), source: 'agent',
    });
    const attempted = await call({ op: 'open' });
    vi.setSystemTime(start + 60 * 60_000 + 1);
    await expect(call({ op: 'publish-answer', revision: attempted.revision, turnId: turn.id })).rejects.toThrow('去重时限');
    expect(providerCalls).toBe(0);
    expect((await call({ op: 'open' })).turns[0]!.publicationAttempt).toMatchObject({ uuid, startedAt: start });
  } finally { vi.useRealTimers(); }
});

it.each(['before-write', 'after-write'] as const)('preserves a confirmed agent receipt across a stale manual publication (%s)', async stage => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-publish-race-'));
  const session = { larkAppId: 'app', sessionId: 'race-' + stage, cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const target = { mode: 'thread', rootMessageId: 'om_root' } as const;
  let release!: () => void;
  let manualStarted!: () => void;
  const started = new Promise<void>(resolve => { manualStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let providerCalls = 0;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'public answer', draft: '', target }),
    publish: async (_text, _uuid, _target, beforeWrite) => {
      if (stage === 'after-write') beforeWrite();
      manualStarted();
      await gate;
      if (stage === 'before-write') beforeWrite();
      providerCalls++;
      return 'om_manual';
    } };
  const call = (input: object) => privateGuidance(dir, session, input, io);
  await call({ op: 'append', revision: (await call({ op: 'open' })).revision, text: 'publish', allowPublish: true });
  const ready = await call({ op: 'open' });
  const turn = ready.turns[0]!;
  const uuid = dutyPublicationUuid('app', session.sessionId, turn.dispatchTurnId!, target, turn.answer);
  const manual = call({ op: 'publish-answer', revision: ready.revision, turnId: turn.id });
  await started;
  recordAgentGuidancePublicationAttempt(dir, session, turn.dispatchTurnId!, {
    uuid, textHash: dutyPublicationTextHash(turn.answer), source: 'agent',
  });
  recordAgentGuidancePublication(dir, session, turn.dispatchTurnId!, 'om_agent', uuid);
  release();
  await manual;
  const final = (await call({ op: 'open' })).turns[0]!;
  expect(final).toMatchObject({ published: 'om_agent', publishedBy: 'agent' });
  if (stage === 'before-write') expect(providerCalls).toBe(0);
});

it('refuses to bind an agent receipt to an unapproved or foreign turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-agent-auth-'));
  const session = { larkAppId: 'app', sessionId: 'agent-auth', cliId: 'codex-app', chatId: 'oc_test' } as Session;
  const io: GuidanceIo = { context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'private only', draft: '' }), publish: vi.fn() };
  const opened = await privateGuidance(dir, session, { op: 'open' }, io);
  await privateGuidance(dir, session, { op: 'append', revision: opened.revision, text: 'keep private' }, io);
  const turn = (await privateGuidance(dir, session, { op: 'open' }, io)).turns[0]!;
  const forbiddenUuid = 'duty_' + '0'.repeat(32);
  expect(() => recordAgentGuidancePublication(dir, session, turn.dispatchTurnId!, 'om_forbidden', forbiddenUuid)).toThrow('没有代发授权');
  expect(recordAgentGuidancePublication(dir, { ...session, sessionId: 'foreign' }, turn.dispatchTurnId!, 'om_foreign', forbiddenUuid)).toBe(false);
  expect((await privateGuidance(dir, session, { op: 'open' }, io)).turns[0]!.published).toBeUndefined();
});
