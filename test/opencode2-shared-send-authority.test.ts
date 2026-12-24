/** Real CLI provider-capture regressions for OpenCode 2 shared-service send
 * authority: fresh native identity outranks stale service-start env, and a
 * final may not degrade to a turn-less ordinary send without a live marker. */
import { spawnSync } from 'node:child_process';
import { openCodeServiceFixture } from './helpers/opencode2-service.js';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { mutatePersistedSessionRow, seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript, spawnTsEval } from './helpers/ts-runner.js';

const SEND_CAPTURE = join(__dirname, 'fixtures', 'send-reply-card-capture.ts');
const NATIVE_AMBIENT = 'ses_ambientAAAAAAAAAAAAAAAA';
const NATIVE_CURRENT = 'ses_currentBBBBBBBBBBBBBBBB';
const roots: string[] = [];
const children: Array<ReturnType<typeof spawnTsEval>> = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeWorld(cliId: 'opencode' | 'opencode2' = 'opencode2') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-send-authority-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const botsConfig = join(root, 'bots.json');
  writeFileSync(botsConfig, JSON.stringify([
    { larkAppId: 'cli_ambient', larkAppSecret: 'fake-a', cliId, replyCardMode: 'legacy' },
    { larkAppId: 'cli_current', larkAppSecret: 'fake-b', cliId, replyCardMode: 'legacy' },
  ]));
  seedPersistedSessionRows(dataDir, 'cli_ambient', {
    sid_ambient: {
      sessionId: 'sid_ambient', status: 'active', cliId, cliSessionId: NATIVE_AMBIENT,
      larkAppId: 'cli_ambient', chatId: 'oc_ambient', rootMessageId: 'om_root_ambient',
      scope: 'thread', chatType: 'group', workingDir: root,
      turnReplyContexts: {
        om_ambient_live_turn: { target: { mode: 'thread', rootMessageId: 'om_ambient_live_topic' } },
      },
    },
  });
  seedPersistedSessionRows(dataDir, 'cli_current', {
    sid_current: {
      sessionId: 'sid_current', status: 'active', cliId, cliSessionId: NATIVE_CURRENT,
      larkAppId: 'cli_current', chatId: 'oc_current', rootMessageId: 'om_root_current',
      scope: 'thread', chatType: 'group', workingDir: root,
      turnReplyContexts: {
        om_current_live_turn: { target: { mode: 'thread', rootMessageId: 'om_current_live_topic' },
          replyTargetSenderOpenId: 'ou_current', replyTargetSenderIsBot: false },
      },
      replyTargets: {
        om_current_live_turn: { senderOpenId: 'ou_current', updatedAt: new Date().toISOString(),
          participants: [{ openId: 'ou_current', isBot: false }] },
      },
    },
  });

  const service = process.platform === 'linux' && cliId === 'opencode2' ? openCodeServiceFixture(root, dataDir) : undefined;
  const first = service?.thinClient('sid_current') ?? spawnTsEval('setInterval(() => {}, 60000)', { stdio: 'ignore' });
  const second = spawnTsEval('setInterval(() => {}, 60000)', { stdio: 'ignore' });
  children.push(first, second);
  const firstStart = readProcessStartIdentity(first.pid!);
  const secondStart = readProcessStartIdentity(second.pid!);
  expect(firstStart).toBeTruthy();
  expect(secondStart).toBeTruthy();
  const markersDir = join(dataDir, '.botmux-cli-pids');
  mkdirSync(markersDir, { recursive: true });
  const writeMarker = (pid: number, body: Record<string, unknown>) => {
    writeFileSync(join(markersDir, String(pid)), JSON.stringify(body));
  };
  const liveTurnMarker = (procStart: string) => ({
    sessionId: 'sid_current', turnId: 'om_current_live_turn', procStart,
  });

  const run = (
    extraEnv: Record<string, string> = {},
    responseKind: 'final' | 'progress' = 'final',
    shared = true,
    mentionBack = false,
  ) => {
    const args = ['send', mentionBack ? '--mention-back' : '--no-mention', '--response-kind', responseKind, 'current-session-answer'];
    const env = { PATH: process.env.PATH!, HOME: root, SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: botsConfig, OPENCODE_SESSION_ID: NATIVE_CURRENT, ...extraEnv };
    const tool = shared && service?.tool(SEND_CAPTURE, args, env);
    const opts = { encoding: 'utf8' as const, timeout: 30_000 };
    const result = tool ? spawnSync(tool.command, tool.args, { ...opts, ...tool.options })
      : spawnSyncTsScript(SEND_CAPTURE, args, { ...opts, cwd: join(__dirname, '..'), env });
    const requests = String(result.stdout).split('\n')
      .filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)) as { path: string });
    return { result, requests };
  };

  return {
    dataDir, markersDir, first, second, firstStart: firstStart!, secondStart: secondStart!,
    writeMarker, liveTurnMarker, run,
  };
}

describe('OpenCode 2 shared-service send authority', () => {
  it('uses the current native session and live turn instead of the stale ambient session', () => {
    const world = makeWorld();
    world.writeMarker(world.first.pid!, world.liveTurnMarker(world.firstStart));
    const sent = world.run({
      BOTMUX_SESSION_ID: 'sid_ambient',
      BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_CHAT_ID: 'oc_ambient',
      BOTMUX_ROOT_MESSAGE_ID: 'om_root_ambient',
      BOTMUX_SESSION_SCOPE: 'thread',
      BOTMUX_TURN_ID: 'om_ambient_stale_turn',
    });
    expect(sent.result.status, String(sent.result.stderr)).toBe(0);
    expect(sent.requests.map(request => request.path)).toEqual([
      '/open-apis/im/v1/messages/om_current_live_topic/reply',
    ]);
    expect(sent.requests.some(request => request.path.includes('om_root_ambient'))).toBe(false);

    const ledger = new TurnSendLedger(world.dataDir);
    try {
      expect(ledger.read({
        larkAppId: 'cli_current', sessionId: 'sid_current', turnId: 'om_current_live_turn',
      })?.final).toBeDefined();
    } finally {
      ledger.close();
    }
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_ambient.jsonl'))).toBe(false);
  }, 60_000);

  it('keeps a visible live ancestor turn authoritative when unrelated native identities conflict', () => {
    const world = makeWorld();
    seedPersistedSessionRows(world.dataDir, 'cli_agy', {
      sid_agy: {
        sessionId: 'sid_agy', status: 'active', cliId: 'antigravity',
        cliSessionId: '278299f3-8715-4d67-b7e6-35d28d2f4f74',
        sharedServer: { transport: 'agy-connect', serverFile: '/tmp/agy.json', home: '/tmp/agy' },
      },
    });
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    // The spawned CLI is a direct child of this test process, so this marker is
    // visible through real ancestry rather than the shared-service fallback.
    world.writeMarker(process.pid, {
      sessionId: 'sid_current', turnId: 'om_current_live_turn', procStart,
    });
    const sent = world.run({ ANTIGRAVITY_CONVERSATION_ID: '278299f3-8715-4d67-b7e6-35d28d2f4f74' }, 'final', false);
    expect(sent.result.status, String(sent.result.stderr)).toBe(0);
    expect(sent.requests.map(request => request.path)).toEqual([
      '/open-apis/im/v1/messages/om_current_live_topic/reply',
    ]);
  }, 60_000);

  it('rejects a vanished native binding for known opencode2 ambient but preserves v1 behavior', () => {
    const world = makeWorld();
    world.writeMarker(world.first.pid!, world.liveTurnMarker(world.firstStart));
    mutatePersistedSessionRow(world.dataDir, 'cli_current', 'sid_current', row => { row.status = 'closed'; });
    const refused = world.run({
      BOTMUX_SESSION_ID: 'sid_ambient',
      BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_CHAT_ID: 'oc_ambient',
      BOTMUX_ROOT_MESSAGE_ID: 'om_root_ambient',
      BOTMUX_TURN_ID: 'om_ambient_stale_turn',
    });
    expect(refused.result.status, String(refused.result.stderr)).toBe(2);
    expect(refused.requests).toEqual([]);
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_ambient.jsonl'))).toBe(false);
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_current.jsonl'))).toBe(false);

    const v1 = makeWorld('opencode');
    mutatePersistedSessionRow(v1.dataDir, 'cli_current', 'sid_current', row => { row.status = 'closed'; });
    const allowed = v1.run({
      BOTMUX_SESSION_ID: 'sid_ambient',
      BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_CHAT_ID: 'oc_ambient',
      BOTMUX_ROOT_MESSAGE_ID: 'om_root_ambient',
      BOTMUX_TURN_ID: 'om_ambient_stale_turn',
    });
    expect(allowed.result.status, String(allowed.result.stderr)).toBe(0);
    expect(allowed.requests.map(request => request.path)).toEqual([
      '/open-apis/im/v1/messages/om_root_ambient/reply',
    ]);
  }, 90_000);

  it('rejects when the unique native session and live ancestor marker name different sessions', () => {
    const world = makeWorld();
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    world.writeMarker(process.pid, {
      sessionId: 'sid_ambient', turnId: 'om_ambient_live_turn', procStart,
    });
    const sent = world.run({
      BOTMUX_SESSION_ID: 'sid_ambient',
      BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_TURN_ID: 'om_ambient_live_turn',
    }, 'final', false);
    expect(sent.result.status, String(sent.result.stderr)).toBe(2);
    expect(sent.requests).toEqual([]);
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_ambient.jsonl'))).toBe(false);
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_current.jsonl'))).toBe(false);

    const progress = world.run({
      BOTMUX_SESSION_ID: 'sid_ambient',
      BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_TURN_ID: 'om_ambient_live_turn',
    }, 'progress', false);
    expect(progress.result.status, String(progress.result.stderr)).toBe(2);
    expect(progress.requests).toEqual([]);
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('requires the registered service and stops at its ancestry boundary', () => {
    const world = makeWorld();
    world.writeMarker(world.first.pid!, world.liveTurnMarker(world.firstStart));
    const forged = world.run({}, 'final', false);
    expect(forged.requests).toEqual([]);
    expect(forged.result.status).toBe(2);
    const wrongRegistration = world.run({ REGISTER_PID: '1' });
    expect(wrongRegistration.result.status).toBe(2);
    expect(wrongRegistration.requests).toEqual([]);
    world.writeMarker(process.pid, {
      sessionId: 'sid_ambient', turnId: 'om_ambient_live_turn', procStart: readProcessStartIdentity(process.pid),
    });
    const sent = world.run({ BOTMUX_SESSION_ID: 'sid_ambient' }, 'final', true, true);
    expect(sent.result.status, String(sent.result.stderr)).toBe(0);
    expect(JSON.stringify(sent.requests)).toContain('ou_current');
    expect(sent.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_current_live_topic/reply']);
  }, 60_000);

  it('rejects final without a unique live turn and performs no provider write or final ledger write', () => {
    const world = makeWorld();
    const cases: Array<[string, () => void]> = [
      ['missing marker', () => {}],
      ['dead marker', () => world.writeMarker(999_999_999, {
        sessionId: 'sid_current', turnId: 'om_current_live_turn', procStart: '12345',
      })],
      ['duplicate live markers', () => {
        world.writeMarker(world.first.pid!, world.liveTurnMarker(world.firstStart));
        world.writeMarker(world.second.pid!, world.liveTurnMarker(world.secondStart));
      }],
      ['recycled marker birth', () => world.writeMarker(world.first.pid!, {
        sessionId: 'sid_current', turnId: 'om_current_live_turn', procStart: '1',
      })],
      ['live marker without a current turn', () => world.writeMarker(world.first.pid!, {
        sessionId: 'sid_current', procStart: world.firstStart,
      })],
    ];
    for (const [label, arrange] of cases) {
      rmSync(world.markersDir, { recursive: true, force: true });
      mkdirSync(world.markersDir, { recursive: true });
      arrange();
      const sent = world.run();
      expect(sent.result.status, `${label}: ${String(sent.result.stderr)}`).toBe(2);
      expect(sent.requests, label).toEqual([]);
      expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_current.jsonl')), label).toBe(false);
    }
  }, 90_000);
});
