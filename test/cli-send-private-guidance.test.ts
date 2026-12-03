import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { dutyHistoryTurnPrefix, dutyPublishTurnPrefix } from '../src/utils/duty-turn.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';
import type { Session } from '../src/types.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const appId = 'cli_test';
const sessionId = 'private_guidance';

it.each(['claude-code', 'codex', 'codex-app', 'pi', 'traex', 'grok'] as const)('permits only an authorized auxiliary send to the frozen %s origin', async (cliId) => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-guidance-send-'));
  try {
    const dataDir = join(root, 'data');
    const markerDir = join(dataDir, '.botmux-cli-pids');
    const bots = join(root, 'bots.json');
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(bots, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId }]));
    function send(turnId: string, extra: string[] = [], responseKind = 'auxiliary') {
      writeFileSync(join(markerDir, String(process.pid)), JSON.stringify({ sessionId, turnId }));
      const target = { mode: 'thread', rootMessageId: 'om_original' } as const;
      seedPersistedSessionRows(dataDir, appId, { [sessionId]: {
        sessionId, status: 'active', cliId, larkAppId: appId, chatType: 'group',
        chatId: 'oc_test', rootMessageId: 'om_latest', scope: 'thread', workingDir: root,
        turnReplyContexts: { [turnId]: { target } },
        ...(cliId === 'codex-app' ? { codexAppDispatchLedger: [{ turnId, dispatchId: 'dispatch',
          state: 'prepared', deliverySink: 'http_wait', replyTarget: target, content: 'private prompt' }] } : {}),
      } });
      const result = spawnSyncTsScript(fixture, [
        'send', '--response-kind', responseKind, '--no-mention', ...extra, 'public result',
      ], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
          BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: appId,
          BOTMUX_TEST_TOPIC_STATES: JSON.stringify({ om_original: 'live', om_latest: 'live', om_else: 'live' }),
          BOTMUX_TEST_DUTY_PUBLICATION_IPC: '1', BOTMUX_DAEMON_IPC_PORT: '1' },
      });
      const writes = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      const outputs = String(result.stdout).split('\n').filter(line => line.startsWith('{"success":'))
        .map(line => JSON.parse(line));
      return { status: result.status, stderr: result.stderr, writes, outputs };
    }

    const ordinary = send(dutyHistoryTurnPrefix + 'private');
    expect(ordinary.status, ordinary.stderr).toBe(2);
    expect(ordinary.writes).toHaveLength(0);

    const expired = send(dutyPublishTurnPrefix + '1_expired');
    expect(expired.status, expired.stderr).toBe(2);
    expect(expired.writes).toHaveLength(0);

    const guidanceSession = { larkAppId: appId, sessionId, cliId, chatId: 'oc_test' } as Session;
    const guidanceIo: GuidanceIo = {
      context: async () => ({ question: 'question' }), conversation: async () => [],
      generate: async () => ({ answer: 'public result', draft: '', target: { mode: 'thread', rootMessageId: 'om_original' } }),
      publish: async () => { throw new Error('agent channel must not use manual publish'); },
    };
    const opened = await privateGuidance(dataDir, guidanceSession, { op: 'open' }, guidanceIo);
    await privateGuidance(dataDir, guidanceSession, { op: 'append', revision: opened.revision, text: 'publish', allowPublish: true }, guidanceIo);
    let ready = await privateGuidance(dataDir, guidanceSession, { op: 'open' }, guidanceIo);
    for (let i = 0; i < 20 && !ready.turns[0]?.answer; i++) {
      await new Promise(resolve => setTimeout(resolve, 1));
      ready = await privateGuidance(dataDir, guidanceSession, { op: 'open' }, guidanceIo);
    }
    const approved = ready.turns[0]!.dispatchTurnId!;
    for (const denied of [send(approved, ['--into', 'om_else']), send(approved, [], 'final')]) {
      expect(denied.status, denied.stderr).toBe(2);
      expect(denied.writes).toHaveLength(0);
    }

    const first = send(approved);
    const retry = send(approved);
    expect(first.status, first.stderr).toBe(0);
    expect(retry.status, retry.stderr).toBe(0);
    expect(first.writes).toHaveLength(1);
    expect(first.writes[0].path).toContain('/om_original/reply');
    expect(first.writes[0].body.content).toContain('public result');
    expect(first.writes[0].body.uuid).toEqual(expect.stringMatching(/^duty_/));
    expect(first.outputs[0]).toMatchObject({ success: true, guidanceReceiptRecorded: true });
    // Once the receipt is durable, an identical retry short-circuits at begin;
    // it does not rely on another provider request being deduplicated.
    expect(retry.writes).toHaveLength(0);
    expect(retry.outputs[0]).toMatchObject({ success: true, reused: true, guidanceReceiptRecorded: true });
    const persisted = await privateGuidance(dataDir, guidanceSession, { op: 'open' }, guidanceIo);
    expect(persisted.turns[0]).toMatchObject({ published: 'om_separate_message', publishedBy: 'agent' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
