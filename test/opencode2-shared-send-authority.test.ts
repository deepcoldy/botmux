/** Real CLI provider-capture regressions for OpenCode 2 shared-service send
 * authority: fresh native identity outranks stale service-start env, and a
 * final may not degrade to a turn-less ordinary send without a live marker. */
import { spawn, spawnSync } from 'node:child_process';
import { openCodeServiceFixture } from './helpers/opencode2-service.js';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { startOutboxWatcher } from '../src/adapters/backend/sandbox.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { mutatePersistedSessionRow, seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript, spawnTsEval, tsRunnerPrefix } from './helpers/ts-runner.js';

const SEND_CAPTURE = join(__dirname, 'fixtures', 'send-reply-card-capture.ts');
const NATIVE_AMBIENT = 'ses_ambientAAAAAAAAAAAAAAAA';
const NATIVE_CURRENT = 'ses_currentBBBBBBBBBBBBBBBB';
const canRunBwrap = process.platform === 'linux' && spawnSync('bwrap', [
  '--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', '--', '/bin/true',
], { stdio: 'ignore', timeout: 5_000 }).status === 0;
const roots: string[] = [];
const children: Array<ReturnType<typeof spawnTsEval>> = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeWorld(cliId: 'opencode' | 'opencode2' = 'opencode2') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oc2-send-authority-')));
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
    root, service,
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

  it.skipIf(!canRunBwrap)('delegates a PID-namespace send only when native and relay sessions agree', async () => {
    const world = makeWorld();
    world.writeMarker(world.first.pid!, world.liveTurnMarker(world.firstStart));
    const outbox = join(world.root, 'outbox');
    const ambientOutbox = join(world.root, 'ambient-outbox');
    mkdirSync(outbox);
    mkdirSync(ambientOutbox);
    const capability = 'ab'.repeat(32);
    const ambientCapability = 'cd'.repeat(32);
    writeFileSync(join(outbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
      token: capability, turnId: 'om_current_live_turn', dispatchAttempt: 2,
    }), { mode: 0o600 });
    writeFileSync(join(ambientOutbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
      token: ambientCapability, turnId: 'om_ambient_live_turn', dispatchAttempt: 1,
    }), { mode: 0o600 });
    const hostFixture = join(world.root, 'relay-host.mjs');
    writeFileSync(hostFixture, `
      import { readFileSync } from 'node:fs';
      const argv = process.argv.slice(2);
      const value = flag => argv[argv.indexOf(flag) + 1];
      console.log('HOST_CAPTURE=' + JSON.stringify({
        command: argv[0], content: readFileSync(value('--content-file'), 'utf8'),
        sessionId: value('--session-id'), turnId: process.env.BOTMUX_TURN_ID,
        dispatchAttempt: process.env.BOTMUX_DISPATCH_ATTEMPT,
        nativeId: process.env.OPENCODE_SESSION_ID ?? null,
        relay: process.env.BOTMUX_SEND_RELAY ?? null,
      }));
    `);
    const authorized: Array<string | undefined> = [];
    const ambientAuthorized: Array<string | undefined> = [];
    const baseEnv = {
      PATH: process.env.PATH!, HOME: world.root, SESSION_DATA_DIR: world.dataDir,
      BOTS_CONFIG: join(world.root, 'bots.json'),
    };
    const stop = startOutboxWatcher(outbox, baseEnv, 'sid_current', {
      cliPath: hostFixture,
      authorize: claim => {
        authorized.push(claim.capability);
        return claim.capability === capability
          ? { ok: true, origin: { turnId: 'om_current_live_turn', dispatchAttempt: 2 } }
          : { ok: false, error: 'stale' };
      },
    });
    const stopAmbient = startOutboxWatcher(ambientOutbox, baseEnv, 'sid_ambient', {
      cliPath: hostFixture,
      authorize: claim => {
        ambientAuthorized.push(claim.capability);
        return claim.capability === ambientCapability
          ? { ok: true, origin: { turnId: 'om_ambient_live_turn', dispatchAttempt: 1 } }
          : { ok: false, error: 'stale' };
      },
    });
    try {
      const runner = tsRunnerPrefix();
      const inner = [runner.command, ...runner.prefixArgs, SEND_CAPTURE,
        'send', '--no-mention', '--response-kind', 'final', 'body-from-pid-namespace'];
      const wrapper = join(world.root, 'sandbox-send.ts');
      writeFileSync(wrapper, `
        import { spawnSync } from 'node:child_process';
        const inner = ${JSON.stringify(inner)};
        const result = spawnSync('bwrap', [
          '--ro-bind', '/', '/',
          '--bind', ${JSON.stringify(outbox)}, ${JSON.stringify(outbox)},
          '--bind', ${JSON.stringify(ambientOutbox)}, ${JSON.stringify(ambientOutbox)},
          '--unshare-user', '--unshare-pid', '--proc', '/proc', '--die-with-parent',
          '--', inner[0], ...inner.slice(1),
        ], { env: process.env, encoding: 'utf8' });
        process.stdout.write(result.stdout ?? '');
        process.stderr.write(result.stderr ?? '');
        if (result.error) console.error(result.error);
        process.exit(result.status ?? 1);
      `);
      const runSandboxed = async (sessionId: string, larkAppId: string, relayDir: string) => {
        const tool = world.service!.tool(wrapper, [], {
          ...baseEnv, OPENCODE_SESSION_ID: NATIVE_CURRENT,
          BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: larkAppId,
          BOTMUX_SEND_RELAY: relayDir,
        });
        const child = spawn(tool.command, tool.args, { ...tool.options, stdio: ['ignore', 'pipe', 'pipe'] });
        return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`sandboxed send timed out: ${stderr}`)); }, 30_000);
          child.stdout.on('data', chunk => { stdout += String(chunk); });
          child.stderr.on('data', chunk => { stderr += String(chunk); });
          child.once('error', reject);
          child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
        });
      };
      const result = await runSandboxed('sid_current', 'cli_current', outbox);
      expect(result.status, result.stderr).toBe(0);
      expect(authorized).toEqual([capability]);
      const capture = result.stdout.split('\n').find(line => line.startsWith('HOST_CAPTURE='));
      expect(capture, result.stdout).toBeTruthy();
      expect(JSON.parse(capture!.slice('HOST_CAPTURE='.length))).toEqual({
        command: 'send', content: 'body-from-pid-namespace', sessionId: 'sid_current',
        turnId: 'om_current_live_turn', dispatchAttempt: '2', nativeId: null, relay: null,
      });

      // A valid capability for the stale ambient session must not erase the
      // fresher native identity. Otherwise service-start env would route B's
      // tool call through A's outbox with a fully authorized A turn.
      const crossed = await runSandboxed('sid_ambient', 'cli_ambient', ambientOutbox);
      expect(crossed.status, crossed.stderr).toBe(2);
      expect(crossed.stderr).toContain('unverified OpenCode 2 service ancestry');
      expect(crossed.stdout).not.toContain('HOST_CAPTURE=');
      expect(ambientAuthorized).toEqual([]);
    } finally {
      stop();
      stopAmbient();
    }
  }, 90_000);

  it('does not let a relay environment variable bypass failed origin verification on the host', () => {
    const world = makeWorld();
    const outbox = join(world.root, 'outbox-without-capability');
    mkdirSync(outbox);
    world.writeMarker(process.pid, {
      sessionId: 'sid_ambient', turnId: 'om_ambient_live_turn', procStart: readProcessStartIdentity(process.pid),
    });
    const sent = world.run({
      BOTMUX_SESSION_ID: 'sid_ambient', BOTMUX_LARK_APP_ID: 'cli_ambient',
      BOTMUX_SEND_RELAY: outbox,
    }, 'progress', false);
    expect(sent.result.status, String(sent.result.stderr)).toBe(2);
    expect(sent.result.stderr).toContain('unverified OpenCode 2 service ancestry');
    expect(sent.requests).toEqual([]);
    expect(existsSync(join(world.dataDir, 'turn-sends', 'sid_ambient.jsonl'))).toBe(false);
  }, 60_000);
});
