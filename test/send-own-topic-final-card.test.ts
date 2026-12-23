import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createCliCaptureRunner } from './helpers/cli-capture-runner.js';
import { mutatePersistedSessionRow, seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { sendReachesTurnConversation } from '../src/core/reply-target.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { TurnReplyCardStore, type TurnReplyCardEvent } from '../src/services/turn-reply-card.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { t } from '../src/i18n/index.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const runCaptureCli = createCliCaptureRunner({ fixturePath: fixture });
// 整群共用一个会话：卡片记录的 rootId 是群号，本轮提问却在 om_topic 话题里。
const key = { larkAppId: 'cli_test', sessionId: 'sid_group', turnId: 'om_question' };
const CHAT = 'oc_group';
const silentReceipt = t('worker.turn_terminal_receipt.silent_superseded', undefined, 'zh');
const FINAL = ['--response-kind', 'final'];

async function withGroupSession(
  routing: 'frozen' | 'slot' | 'thread-legacy',
  run: (ctx: {
    store: TurnReplyCardStore; dataDir: string;
    card: (event: TurnReplyCardEvent) => Promise<void>;
    send: (args: string[], env?: Record<string, string>, text?: string) => ReturnType<typeof runCaptureCli>;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'botmux-own-topic-'));
  const dataDir = join(root, 'data');
  const threadLegacy = routing === 'thread-legacy';
  try {
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: key.sessionId, turnId: key.turnId }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: key.larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code',
      replyCardMode: 'unified', disableStreamingCard: true,
    }]));
    const row = {
      status: 'active', cliId: 'claude-code', larkAppId: key.larkAppId, chatId: CHAT,
      rootMessageId: threadLegacy ? 'om_topic' : 'om_first',
      scope: threadLegacy ? 'thread' : 'chat', chatType: 'group', workingDir: root,
      replyTargets: { [key.turnId]: threadLegacy ? {} : { rootMessageId: 'om_topic' } },
      ...(routing === 'frozen'
        ? { turnReplyContexts: { [key.turnId]: { target: { mode: 'thread', rootMessageId: 'om_topic' }, inThread: true } } } : {}),
    };
    seedPersistedSessionRows(dataDir, key.larkAppId, {
      [key.sessionId]: { ...row, sessionId: key.sessionId },
      sid_child: { ...row, sessionId: 'sid_child' },
    });
    const store = new TurnReplyCardStore(dataDir);
    await store.prepare(key, { mode: 'unified', chatId: CHAT, rootId: threadLegacy ? 'om_topic' : CHAT });
    const card = async (event: TurnReplyCardEvent) => {
      await store.update(key, event, {
        beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_card', patch: async () => {},
        render: record => buildTurnReplyCard(record, { showProcess: true, showToolResults: false, canStop: false }),
      });
    };
    await card({ kind: 'start' });
    const send = (args: string[], env: Record<string, string> = {}, text = 'The answer') => runCaptureCli(['send', '--no-mention', ...args, text], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: key.sessionId, BOTMUX_TURN_ID: key.turnId, BOTMUX_LARK_APP_ID: key.larkAppId, ...env },
      timeout: 60_000,
    });
    await run({ store, dataDir, card, send });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const silentEnd: TurnReplyCardEvent = { kind: 'terminal', phase: 'completed', silent: true, durationMs: 60_000 };

describe('group session: a turn asked inside a topic', () => {
  it.concurrent.each([
    { name: '--into this topic', args: ['--into', 'om_topic', ...FINAL], routing: 'frozen', answered: true },
    { name: '--into this topic, older session row', args: ['--into', 'om_topic', ...FINAL], routing: 'slot', answered: true },
    { name: '--into the question itself', args: ['--into', key.turnId, ...FINAL], routing: 'frozen', answered: true },
    { name: '--chat-id of this same group', args: ['--chat-id', CHAT, ...FINAL], routing: 'frozen', answered: true },
    { name: '--into another topic', args: ['--into', 'om_other_topic', ...FINAL], routing: 'frozen', answered: false },
    { name: '--chat-id of another group', args: ['--chat-id', 'oc_elsewhere', ...FINAL], routing: 'frozen', answered: false },
    { name: '--top-level', args: ['--top-level', ...FINAL], routing: 'frozen', answered: false },
    { name: 'progress only', args: ['--into', 'om_topic', '--response-kind', 'progress'], routing: 'frozen', answered: false },
    { name: 'unclassified only', args: ['--into', 'om_topic'], routing: 'frozen', answered: false },
    { name: 'supplement only', args: ['--into', 'om_topic', '--response-kind', 'auxiliary'], routing: 'frozen', answered: false },
  ] as const)('$name → answered=$answered', async ({ args, routing, answered }) => {
    await withGroupSession(routing, async ({ store, dataDir, card, send }) => {
      const result = await send([...args]);
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).toContain('CAPTURE_REPLY=');
      await card(silentEnd);
      const record = store.read(key)!;
      expect(record.externalFinal).toBe(answered ? true : undefined);
      expect(record.lastCard!.includes(silentReceipt)).toBe(!answered);
      expect(record).toMatchObject({ phase: 'completed', durationMs: 60_000 });
      if (args.includes('--into') && args.includes('final')) {
        // 卡片认了答复，但显式改投仍不许把排队的后续提问一并当成已答。
        const final = new TurnSendLedger(dataDir).read(key)?.final;
        expect(final).toMatchObject({ absorbedSettlementIneligible: true, marker: { deliveryKind: 'detoured_send' } });
        expect(final?.settledAbsorbedTurnIds).toBeUndefined();
      }
    });
  }, 90_000);

  it.concurrent.each([
    { name: 'each its own message', progress: ['--into', 'om_topic', '--response-kind', 'progress'], inCard: 0 },
    { name: 'kept on the card', progress: ['--response-kind', 'progress'], inCard: 2 },
  ])('a long turn that reports progress twice and then answers with --into this topic is answered ($name)', async ({ progress, inCard }) => {
    await withGroupSession('frozen', async ({ store, card, send }) => {
      for (const text of ['Step one', 'Step two']) {
        const sent = await send(progress, {}, text);
        expect(sent.status, String(sent.stderr)).toBe(0);
      }
      expect(store.read(key)!.progress).toHaveLength(inCard);
      expect(store.read(key)!.externalFinal).toBeUndefined();
      const final = await send(['--into', 'om_topic', ...FINAL]);
      expect(final.status, String(final.stderr)).toBe(0);
      await card({ kind: 'terminal', phase: 'completed', silent: true, durationMs: 90_000, progressDelivered: true });
      const record = store.read(key)!;
      expect(record.externalFinal).toBe(true);
      expect(record).toMatchObject({ phase: 'completed', durationMs: 90_000, progressDelivered: true });
      expect(record.lastCard).not.toContain(silentReceipt);
    });
  }, 150_000);

  it('marks the original topic when an exact --into replay catches up to the next turn', async () => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      const first = await send(['--into', 'om_topic', ...FINAL]);
      expect(first.status, String(first.stderr)).toBe(0);

      // The provider committed the final, but this turn lost its card mark.
      const persisted = store.read(key)!;
      delete persisted.externalFinal;
      delete persisted.publishPending;
      (store as unknown as { write(k: object, r: object): void }).write(key, persisted);
      await card(silentEnd);
      expect(store.read(key)!.lastCard).toContain(silentReceipt);

      const nextTurn = 'om_next';
      mutatePersistedSessionRow(dataDir, key.larkAppId, key.sessionId, row => {
        row.replyTargets[nextTurn] = { rootMessageId: 'om_next_topic' };
        row.turnReplyContexts[nextTurn] = { target: { mode: 'thread', rootMessageId: 'om_next_topic' }, inThread: true };
      });
      const markerPath = join(dataDir, '.botmux-cli-pids', String(process.pid));
      writeFileSync(markerPath, JSON.stringify({
        sessionId: key.sessionId, turnId: key.turnId, queuedTurns: [{ turnId: nextTurn }],
      }));
      const retry = await send(['--into', 'om_topic', ...FINAL], {
        BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_CARD_ANSWERED: '1',
      });
      expect(retry.status, String(retry.stderr)).toBe(0);
      expect(String(retry.stdout)).toContain('"replayed":true');
      expect(JSON.parse(readFileSync(markerPath, 'utf8')).turnId).toBe(nextTurn);
      expect(store.read(key)?.externalFinal).toBe(true);
      expect(String(retry.stdout)).toContain('CAPTURE_CARD_ANSWERED=');
    });
  }, 90_000);

  it('does not count a top-level answer when the topic routing evidence was pruned', async () => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      mutatePersistedSessionRow(dataDir, key.larkAppId, key.sessionId, row => {
        delete row.replyTargets[key.turnId];
        delete row.turnReplyContexts[key.turnId];
      });
      const result = await send(['--top-level', ...FINAL]);
      expect(result.status, String(result.stderr)).toBe(0);
      await card(silentEnd);
      expect(store.read(key)?.externalFinal).toBeUndefined();
      expect(store.read(key)!.lastCard).toContain(silentReceipt);
    });
  }, 90_000);

  it('keeps an explicit reply to the immutable thread root answered after per-turn pruning', async () => {
    await withGroupSession('thread-legacy', async ({ store, card, send }) => {
      const result = await send(['--into', 'om_topic', ...FINAL]);
      expect(result.status, String(result.stderr)).toBe(0);
      await card(silentEnd);
      expect(store.read(key)?.externalFinal).toBe(true);
      expect(store.read(key)!.lastCard).not.toContain(silentReceipt);
    });
  }, 90_000);

  it('does not treat a native topic seed with a plain fallback target as a top-level question', async () => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      mutatePersistedSessionRow(dataDir, key.larkAppId, key.sessionId, row => {
        row.replyTargets[key.turnId] = {};
        row.turnReplyContexts[key.turnId] = { target: { mode: 'plain', chatId: CHAT }, inThread: true };
      });
      const result = await send(['--top-level', ...FINAL]);
      expect(result.status, String(result.stderr)).toBe(0);
      await card(silentEnd);
      expect(store.read(key)?.externalFinal).toBeUndefined();
      expect(store.read(key)!.lastCard).toContain(silentReceipt);
    });
  }, 90_000);

  it('counts a top-level answer when the exact frozen context proves a top-level question', async () => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      mutatePersistedSessionRow(dataDir, key.larkAppId, key.sessionId, row => {
        row.replyTargets[key.turnId] = {};
        row.turnReplyContexts[key.turnId] = { target: { mode: 'plain', chatId: CHAT }, inThread: false };
      });
      const result = await send(['--top-level', ...FINAL]);
      expect(result.status, String(result.stderr)).toBe(0);
      await card(silentEnd);
      expect(store.read(key)?.externalFinal).toBe(true);
      expect(store.read(key)!.lastCard).not.toContain(silentReceipt);
    });
  }, 90_000);

  it('keeps the line when nothing was sent', async () => {
    await withGroupSession('frozen', async ({ store, card }) => {
      await card(silentEnd);
      expect(store.read(key)!.lastCard).toContain(silentReceipt);
    });
  });

  it.concurrent.each([
    { name: 'its own session, --into this topic', args: ['--into', 'om_topic', ...FINAL] },
    { name: '--session-id of this one, --into this topic', args: ['--session-id', key.sessionId, '--into', 'om_topic', ...FINAL] },
  ])('does not count what another session posts here ($name)', async ({ args }) => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      // 子会话替同一条消息干活：轮次号相同，会话不同。
      writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: 'sid_child', turnId: key.turnId }));
      const result = await send(args, { BOTMUX_SESSION_ID: 'sid_child' });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).toContain('CAPTURE_REPLY=');
      await card(silentEnd);
      expect(store.read(key)!.externalFinal).toBeUndefined();
      expect(store.read(key)!.lastCard).toContain(silentReceipt);
    });
  }, 90_000);

  it.each([
    { name: 'this topic', into: 'om_topic', asked: true },
    { name: 'another topic', into: 'om_other_topic', asked: false },
  ])('asks the daemon to correct a card that settled before the answer ($name)', async ({ into, asked }) => {
    await withGroupSession('frozen', async ({ store, card, send }) => {
      await card(silentEnd);
      const result = await send(['--into', into, ...FINAL], { BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_CARD_ANSWERED: '1' });
      expect(result.status, String(result.stderr)).toBe(0);
      const calls = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_CARD_ANSWERED='));
      expect(calls).toHaveLength(asked ? 1 : 0);
      if (asked) expect(JSON.parse(calls[0]!.slice('CAPTURE_CARD_ANSWERED='.length))).toMatchObject({ expectedTurnId: key.turnId });
      expect(store.read(key)!.publishPending).toBe(asked ? true : undefined);
    });
  }, 90_000);

  it.each(['1', '0', 'throw'])('corrects the card last, and nothing it does reaches the send (daemon: %s)', async daemon => {
    await withGroupSession('frozen', async ({ store, dataDir, card, send }) => {
      await card(silentEnd);
      const file = join(dataDir, 'report.txt');
      writeFileSync(file, 'report');
      const result = await send(['--into', 'om_topic', ...FINAL, '--files', file],
        { BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_CARD_ANSWERED: daemon, BOTMUX_TEST_DISTINCT_MESSAGE_IDS: '1' });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stderr)).not.toMatch(/injected daemon failure|发送失败/);
      const lines = String(result.stdout).split('\n').filter(Boolean);
      // Answer and attachment first, then the printed result, then the card.
      expect(lines.filter(line => line.startsWith('CAPTURE_REPLY='))).toHaveLength(2);
      const printed = lines.findIndex(line => line.includes('"success":true'));
      expect(JSON.parse(lines[printed]!)).toMatchObject({ success: true, attachmentMessageIds: [expect.any(String)] });
      expect(lines.findIndex(line => line.startsWith('CAPTURE_CARD_ANSWERED='))).toBeGreaterThan(printed);
      expect(lines).toContain('CAPTURE_RECORD_WRITTEN=true');
      // The mark stays, so the startup sweep still corrects a card nobody repainted.
      expect(store.read(key)).toMatchObject({ externalFinal: true, publishPending: true });
    });
  }, 90_000);

  it.each(['never answers', 'stops halfway through its answer'])('corrects the card last, and gives up soon on a daemon that %s', async kind => {
    let askedAt = 0;
    let gaveUpAfterMs: number | undefined;
    const server = createServer((request, response) => {
      if (!request.url!.endsWith('/reply-card-answered')) { response.statusCode = 503; response.end('{}'); return; }
      askedAt = Date.now();
      response.on('close', () => { gaveUpAfterMs = Date.now() - askedAt; });
      if (kind !== 'never answers') { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"ok":'); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await withGroupSession('frozen', async ({ card, send }) => {
        await card(silentEnd);
        const result = await send(['--into', 'om_topic', ...FINAL],
          { BOTMUX_DAEMON_IPC_PORT: String((server.address() as AddressInfo).port) });
        expect(result.status, String(result.stderr)).toBe(0);
        expect(String(result.stdout)).toContain('"success":true');
        expect(String(result.stderr)).not.toMatch(/Timeout|Abort|发送失败/);
        expect(askedAt).toBeGreaterThan(0);
        await vi.waitFor(() => expect(gaveUpAfterMs).toBeLessThan(2_500));
      });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }, 90_000);

  it('does not call the daemon for an answer that beats the end of its turn, nor fail when the call is refused', async () => {
    await withGroupSession('frozen', async ({ send }) => {
      const early = await send(['--into', 'om_topic', ...FINAL], { BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_CARD_ANSWERED: '1' });
      expect(early.status, String(early.stderr)).toBe(0);
      expect(String(early.stdout)).not.toContain('CAPTURE_CARD_ANSWERED=');
    });
    await withGroupSession('frozen', async ({ card, send }) => {
      await card(silentEnd);
      const refused = await send(['--into', 'om_topic', ...FINAL], { BOTMUX_DAEMON_IPC_PORT: '49501', BOTMUX_TEST_CARD_ANSWERED: '0' });
      expect(refused.status, String(refused.stderr)).toBe(0);
      expect(String(refused.stdout)).toContain('"success":true');
    });
  }, 150_000);
});

describe('sendReachesTurnConversation', () => {
  const topic = { mode: 'thread', rootMessageId: 'om_topic' } as const;
  const plain = { mode: 'plain', chatId: CHAT } as const;
  const quote = { mode: 'quote', rootMessageId: 'om_question' } as const;
  it.each([
    [topic, topic, true],
    [topic, { mode: 'thread', rootMessageId: 'om_question' }, true],
    [topic, { mode: 'thread', rootMessageId: 'om_other' }, false],
    [topic, plain, false],
    // 群里直接问、群里直接答是同一处；为它另开话题不是。
    [plain, plain, true],
    [quote, plain, true],
    [plain, { mode: 'plain', chatId: 'oc_elsewhere' }, false],
    [plain, { mode: 'thread', rootMessageId: 'om_question' }, false],
    [quote, { mode: 'thread', rootMessageId: 'om_question' }, false],
  ] as const)('own %j, sent %j → %s', (own, sent, expected) => {
    expect(sendReachesTurnConversation({ own, sent, chatId: CHAT, turnId: 'om_question' })).toBe(expected);
  });
});
