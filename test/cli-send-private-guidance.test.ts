import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { dutyHistoryTurnPrefix, dutyPublishTurnPrefix } from '../src/utils/duty-turn.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const appId = 'cli_test';
const sessionId = 'private_guidance';

it.each(['claude-code', 'codex', 'codex-app', 'pi', 'traex', 'grok'] as const)('permits only an authorized auxiliary send to the frozen %s origin', (cliId) => {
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
          BOTMUX_TEST_TOPIC_STATES: JSON.stringify({ om_original: 'live', om_latest: 'live', om_else: 'live' }) },
      });
      const writes = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
      return { status: result.status, stderr: result.stderr, writes };
    }

    const ordinary = send(dutyHistoryTurnPrefix + 'private');
    expect(ordinary.status, ordinary.stderr).toBe(2);
    expect(ordinary.writes).toHaveLength(0);

    const expired = send(dutyPublishTurnPrefix + '1_expired');
    expect(expired.status, expired.stderr).toBe(2);
    expect(expired.writes).toHaveLength(0);

    const approved = dutyPublishTurnPrefix + (Date.now() + 300_000) + '_allowed';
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
    expect(retry.writes[0].body.uuid).toBe(first.writes[0].body.uuid);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
