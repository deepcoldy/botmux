import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/bots-list-target-chat-capture.ts', import.meta.url));
const APP_ID = 'cli_steward';
const WORKER_APP_ID = 'cli_worker';
const SESSION_ID = '11111111-2222-3333-4444-555555555555';

let dir: string;
let dataDir: string;
let botsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-bots-target-chat-'));
  dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  botsPath = join(dir, 'bots.json');
  writeFileSync(botsPath, JSON.stringify([
    { larkAppId: APP_ID, larkAppSecret: 'steward-secret', cliId: 'claude-code', allowedUsers: [], workingDir: dir },
    { larkAppId: WORKER_APP_ID, larkAppSecret: 'worker-secret', cliId: 'codex', allowedUsers: [], workingDir: dir },
  ]));
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
    { larkAppId: APP_ID, botOpenId: 'ou_caller_self_registry', botName: 'Steward Bot', cliId: 'claude-code' },
    { larkAppId: WORKER_APP_ID, botOpenId: 'ou_worker_self_registry', botName: 'Worker Bot', cliId: 'codex' },
  ]));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seedSession(chatId = 'oc_owner_dm'): void {
  seedPersistedSessionRows(dataDir, APP_ID, {
    [SESSION_ID]: {
      sessionId: SESSION_ID, larkAppId: APP_ID, chatId, chatType: chatId === 'oc_owner_dm' ? 'p2p' : 'group',
      scope: 'chat', status: 'active', cliId: 'claude-code', workingDir: dir,
      ownerOpenId: 'ou_owner', createdAt: new Date(0).toISOString(),
    },
  });
}

function run(args: string[], opts: { chatId?: string; mode?: string } = {}) {
  const chatId = opts.chatId ?? 'oc_owner_dm';
  return spawnSyncTsScript(FIXTURE, args, {
    env: {
      ...process.env,
      HOME: dir,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: botsPath,
      BOTMUX_LARK_APP_ID: APP_ID,
      BOTMUX_SESSION_ID: SESSION_ID,
      BOTMUX_CHAT_ID: chatId,
      BOTMUX_SESSION_SCOPE: 'chat',
      BOTMUX_LARK_LIST_BOTS_API_ENABLED: 'true',
      BOTMUX_TEST_ROSTER_MODE: opts.mode ?? 'success',
      BOTMUX_WORKFLOW: '',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('botmux bots list --chat-id', () => {
  it('resolves a dispatch-group worker in the caller app scope from an owner DM session', () => {
    seedSession();
    const result = run(['bots', 'list', '--chat-id', 'oc_dispatch']);
    expect(result.status, String(result.stderr)).toBe(0);
    const payload = JSON.parse(String(result.stdout));
    expect(payload.sessionId).toBe(SESSION_ID);
    expect(payload.chatId).toBe('oc_dispatch');
    const worker = payload.bots.find((bot: any) => bot.larkAppId === WORKER_APP_ID);
    expect(worker).toMatchObject({ openId: 'ou_worker_observer', mentionable: true });
    expect(String(result.stdout)).not.toContain('ou_worker_self_registry');
    expect(String(result.stderr)).toContain('ROSTER_LOOKUP=oc_dispatch');
    expect(String(result.stderr)).not.toContain('ROSTER_LOOKUP=oc_owner_dm');
  });

  it('keeps the current session chat as the default target', () => {
    seedSession();
    const result = run(['bots', 'list']);
    expect(result.status, String(result.stderr)).toBe(0);
    expect(JSON.parse(String(result.stdout)).chatId).toBe('oc_owner_dm');
    expect(String(result.stderr)).toContain('ROSTER_LOOKUP=oc_owner_dm');
    expect(String(result.stderr)).not.toContain('ROSTER_LOOKUP=oc_dispatch');
  });

  it('rejects a malformed target before any roster lookup', () => {
    seedSession();
    const result = run(['bots', 'list', '--chat-id', 'not-a-chat']);
    expect(result.status).toBe(2);
    expect(String(result.stderr)).toContain('--chat-id');
    expect(String(result.stderr)).not.toContain('ROSTER_LOOKUP=');
  });

  it('refuses a no-transport headless session instead of using the target override as a bypass', () => {
    seedSession('headless_roster_test');
    const result = run(['bots', 'list', '--chat-id', 'oc_dispatch'], { chatId: 'headless_roster_test' });
    expect(result.status).toBe(2);
    expect(String(result.stderr)).toContain('unavailable');
    expect(String(result.stderr)).not.toContain('ROSTER_LOOKUP=');
  });

  it('fails closed on a live target-roster error without leaking any shared self-scoped open_id', () => {
    seedSession();
    const result = run(['bots', 'list', '--chat-id', 'oc_dispatch'], { mode: 'api-error' });
    expect(result.status).toBe(1);
    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).not.toContain('ou_worker_self_registry');
    expect(combined).not.toContain('ou_caller_self_registry');
    expect(combined).toContain('live members/bots lookup failed');
  });

  it('keeps the legacy fallback and response shape for a default current-chat query', () => {
    seedSession();
    const result = run(['bots', 'list'], { mode: 'api-error' });
    expect(result.status, String(result.stderr)).toBe(0);
    const payload = JSON.parse(String(result.stdout));
    expect(payload.chatId).toBe('oc_owner_dm');
    expect(payload.bots.find((bot: any) => bot.larkAppId === WORKER_APP_ID))
      .toMatchObject({ openId: 'ou_worker_self_registry', mentionable: false, mentionSource: 'self' });
  });
});
