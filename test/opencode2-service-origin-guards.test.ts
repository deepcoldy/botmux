/**
 * Negative provenance tests for the OpenCode 2 shared-service origin check.
 *
 * The happy-path ancestry/registration cases live in
 * opencode2-shared-send-authority.test.ts. These pin the two image/path
 * consistency guards inside matchesOpenCodeService: a marker client backed by
 * a different executable image, and a PTY helper outside the versioned layout,
 * must both be rejected (exit 2, zero provider writes). Each guard is
 * mutation-verified: neutralising it turns the corresponding case red.
 */
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openCodeServiceFixture } from './helpers/opencode2-service.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const SEND_CAPTURE = join(__dirname, 'fixtures', 'send-reply-card-capture.ts');
const NATIVE_CURRENT = 'ses_currentBBBBBBBBBBBBBBBB';
const roots: string[] = [];
const clients: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const child of clients.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function seedWorld(root: string) {
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const botsConfig = join(root, 'bots.json');
  writeFileSync(botsConfig, JSON.stringify([
    { larkAppId: 'cli_current', larkAppSecret: 'fake-b', cliId: 'opencode2', replyCardMode: 'legacy' },
  ]));
  seedPersistedSessionRows(dataDir, 'cli_current', {
    sid_current: {
      sessionId: 'sid_current', status: 'active', cliId: 'opencode2', cliSessionId: NATIVE_CURRENT,
      larkAppId: 'cli_current', chatId: 'oc_current', rootMessageId: 'om_root_current',
      scope: 'thread', chatType: 'group', workingDir: root,
      turnReplyContexts: {
        om_current_live_turn: {
          target: { mode: 'thread', rootMessageId: 'om_current_live_topic' },
          replyTargetSenderOpenId: 'ou_current', replyTargetSenderIsBot: false,
        },
      },
      replyTargets: {
        om_current_live_turn: {
          senderOpenId: 'ou_current', updatedAt: new Date().toISOString(),
          participants: [{ openId: 'ou_current', isBot: false }],
        },
      },
    },
  });
  const markersDir = join(dataDir, '.botmux-cli-pids');
  mkdirSync(markersDir, { recursive: true });
  return { dataDir, botsConfig, markersDir };
}

function writeLiveMarker(markersDir: string, pid: number) {
  const procStart = readProcessStartIdentity(pid);
  expect(procStart).toBeTruthy();
  writeFileSync(join(markersDir, String(pid)), JSON.stringify({
    sessionId: 'sid_current', turnId: 'om_current_live_turn', procStart,
  }));
}

function runSendThroughService(
  fixture: ReturnType<typeof openCodeServiceFixture>,
  root: string,
  dataDir: string,
  botsConfig: string,
) {
  const args = ['send', '--no-mention', '--response-kind', 'final', 'current-session-answer'];
  const env = {
    PATH: process.env.PATH!, HOME: root, SESSION_DATA_DIR: dataDir,
    BOTS_CONFIG: botsConfig, OPENCODE_SESSION_ID: NATIVE_CURRENT,
  };
  const tool = fixture.tool(SEND_CAPTURE, args, env);
  return spawnSync(tool.command, tool.args, {
    encoding: 'utf8', timeout: 30_000, ...tool.options,
  });
}

it.skipIf(process.platform !== 'linux')('rejects a marker client from a different executable image', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-inode-'));
  roots.push(root);
  const { dataDir, botsConfig, markersDir } = seedWorld(root);
  const fixture = openCodeServiceFixture(root, dataDir);

  // A second, distinct copy of the interpreter image: same basename class but
  // a different inode than the registered service image.
  const otherImage = join(root, 'other-opencode-image');
  copyFileSync('/bin/bash', otherImage);
  const client = fixture.thinClient('sid_current', otherImage);
  clients.push(client);
  expect(client.pid).toBeTruthy();
  writeLiveMarker(markersDir, client.pid!);

  const result = runSendThroughService(fixture, root, dataDir, botsConfig);
  expect(result.status, String(result.stderr)).toBe(2);
  expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
}, 60_000);

it.skipIf(process.platform !== 'linux')('rejects a PTY helper outside the versioned cache layout', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-pty-path-'));
  roots.push(root);
  const { dataDir, botsConfig, markersDir } = seedWorld(root);
  const fixture = openCodeServiceFixture(root, dataDir, { ptyLayout: 'flat' });

  const client = fixture.thinClient('sid_current');
  clients.push(client);
  expect(client.pid).toBeTruthy();
  writeLiveMarker(markersDir, client.pid!);

  const result = runSendThroughService(fixture, root, dataDir, botsConfig);
  expect(result.status, String(result.stderr)).toBe(2);
  expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
}, 60_000);
