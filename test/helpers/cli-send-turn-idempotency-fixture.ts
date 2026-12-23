import { mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { spawnSyncTsScript } from './ts-runner.js';
import { seedPersistedSessionRows } from './session-store-disk.js';

const fixture = fileURLToPath(new URL('../fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('../..', import.meta.url));

export function createFixture(
  topicUnavailablePolicy?: 'stop',
  session: Record<string, unknown> = {},
  turnId = 'om_turn_idempotency',
) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-turn-idempotency-'));
  const dataDir = join(root, 'data');
  const sessionId = 'sid_turn_idempotency';
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId, turnId }));
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: 'cli_test', larkAppSecret: 'test-secret', cliId: 'codex', replyCardMode: 'legacy', topicUnavailablePolicy,
  }]));
  seedPersistedSessionRows(dataDir, 'cli_test', { [sessionId]: {
    sessionId, status: 'active', cliId: 'codex', larkAppId: 'cli_test',
    chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
    ...session,
  } });
  const run = (
    kind: 'progress' | 'final' | 'auxiliary',
    content: string,
    extraArgs: string[] = [],
    topicState = 'live',
  ) => {
    const hasAddressing = extraArgs.some(arg =>
      arg === '--mention' || arg.startsWith('--mention=')
      || arg === '--mention-back' || arg === '--no-mention');
    const result = spawnSyncTsScript(fixture, [
      'send', ...(hasAddressing ? [] : ['--no-mention']),
      '--response-kind', kind, ...extraArgs, content,
    ], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'), BOTMUX_SESSION_ID: sessionId, BOTMUX_TURN_ID: turnId,
        BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_TEST_ALLOW_IMAGE_UPLOAD: '1',
        ...(topicUnavailablePolicy ? { BOTMUX_TEST_TOPIC_STATE: topicState } : {}) },
      encoding: 'utf8', timeout: 30_000,
    });
    const requests = String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='));
    return { result, requests };
  };
  return { root, dataDir, sessionId, turnId, run };
}

// The relay restages every attachment to relay-staging/<request id>-att<i>-<name>,
// so a retried final presents the same bytes under a new path and mtime.
export function restage(f: { root: string }, attempt: number, name: string, bytes: string): string {
  const path = join(f.root, 'relay-staging', `${attempt}0f3c-att0-${name}`);
  mkdirSync(join(f.root, 'relay-staging'), { recursive: true });
  writeFileSync(path, bytes);
  utimesSync(path, attempt * 1000, attempt * 1000);
  return path;
}

/** Path of the single record the fixture's session wrote (per-session layout). */
export function readdirLedger(dataDir: string): string {
  const root = join(dataDir, 'turn-send-ledger');
  const sessions = readdirSync(root).filter(name => !name.startsWith('.'));
  expect(sessions).toHaveLength(1);
  const sessionDir = join(root, sessions[0]!);
  return join(sessionDir, readdirSync(sessionDir).find(name => name.endsWith('.json'))!);
}
