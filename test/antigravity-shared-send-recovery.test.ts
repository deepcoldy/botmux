import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { markerBelongsToLiveProcess, readProcessStartIdentity } from '../src/core/session-marker.js';
import { isValidMarkerIdentityTurnId } from '../src/core/turn-id-shape.js';
import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript, spawnTsEval } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const roots: string[] = [];
const children: Array<ReturnType<typeof spawnTsEval>> = [];
const CONV_ID = '278299f3-8715-4d67-b7e6-35d28d2f4f74';
const FIXTURE = join(__dirname, 'fixtures', 'send-reply-card-capture.ts');

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeSendWorld() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-send-recovery-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const thinClient = spawnTsEval('setInterval(() => {}, 60000)', { stdio: 'ignore' });
  children.push(thinClient);
  expect(thinClient.pid).toBeTruthy();
  const procStart = readProcessStartIdentity(thinClient.pid!);
  expect(procStart).toBeTruthy();
  const markerPath = join(dataDir, '.botmux-cli-pids', String(thinClient.pid!));
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(markerPath, JSON.stringify({
    sessionId: 'sid_capture',
    turnId: 'om_host_turn',
    procStart,
    queuedTurnId: 'om_next_turn',
    queuedTurns: [{ turnId: 'om_next_turn' }],
  }));
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: 'cli_test', larkAppSecret: 'test-secret', cliId: 'antigravity', replyCardMode: 'legacy',
  }]));
  seedPersistedSessionRows(dataDir, 'cli_test', { sid_capture: {
    sessionId: 'sid_capture',
    status: 'active',
    cliId: 'antigravity',
    cliSessionId: CONV_ID,
    sharedServer: { transport: 'agy-connect', serverFile: '/tmp/server.json', home: root },
    larkAppId: 'cli_test',
    chatId: 'oc_test',
    rootMessageId: 'om_chat_anchor',
    scope: 'chat',
    chatType: 'group',
    workingDir: root,
    turnReplyContexts: {
      om_host_turn: { target: { mode: 'thread', rootMessageId: 'om_live_topic' } },
      om_next_turn: { target: { mode: 'thread', rootMessageId: 'om_next_topic' } },
    },
    replyTargets: {
      om_host_turn: { rootMessageId: 'om_live_topic', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString() },
      om_next_turn: { rootMessageId: 'om_next_topic', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString() },
    },
  } });
  const run = (content = 'answer', extraArgs: string[] = []) => {
    const result = spawnSyncTsScript(FIXTURE, [
      'send', '--no-mention', '--response-kind', 'final', ...extraArgs, content,
    ], {
      cwd: join(__dirname, '..'),
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH!,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'),
        ANTIGRAVITY_CONVERSATION_ID: CONV_ID,
      },
    });
    const requests = String(result.stdout).split('\n')
      .filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)) as { path: string });
    return { result, requests };
  };
  return { dataDir, markerPath, procStart, run };
}

function rewritePromotedMarkerWithRealWorker(
  world: ReturnType<typeof makeSendWorld>,
  opts: { consumedSuccessor?: boolean } = {},
): void {
  const scope: Record<string, any> = {
    heldPidMarkerPaths: new Set<string>(),
    existsSync,
    readFileSync,
    unlinkSync,
    basename,
    withFileLockSync,
    atomicWriteFileSync,
    readProcessStartIdentity,
    markerBelongsToLiveProcess,
    isValidMarkerIdentityTurnId,
    sessionId: 'sid_capture',
    cliPidMarker: world.markerPath,
    rpcEnginePidMarker: null,
    currentBotmuxTurnId: 'om_host_turn',
    currentBotmuxDispatchAttempt: undefined,
    currentBotmuxCallerOpenId: undefined,
    currentBotmuxLinkRefMode: undefined,
    currentTurnSteerPromoted: false,
    currentPromotedAbsorbedTurn: false,
    currentPromotedFromReplayEligible: false,
    currentPromotedFromTurnId: undefined,
    currentPromotedFromDispatchAttempt: undefined,
    currentVcMeetingImTurnOrigin: undefined,
    sandboxRelayCapability: null,
    activeTurnAuthority: new ActiveTurnAuthority(),
    retiredTurnIds: new Set<string>(),
    emittedTurnTerminals: new TurnTerminalDeduper(),
    queuedTypeAheadTurns: [{
      turnId: 'om_next_turn',
      ...(opts.consumedSuccessor ? { inputConsumed: true as const } : {}),
    }],
    queuedTurnAdvanceConsumedForPrompt: undefined,
    workerSessionEventScope: undefined,
    send: () => {},
    markTurnRetired: (turnId: string) => scope.retiredTurnIds.add(turnId),
    markActiveTurnStarted: () => {},
    adoptDisplacedActiveTurn: () => { throw new Error('unexpected displaced turn'); },
    publishActiveTurn: () => {},
    publishSandboxRelayCapability: () => true,
    rememberQueuedTurnAdvanceForPendingReady: () => {},
    log: () => {},
    setCaptureIdentity: (turnId?: string, dispatchAttempt?: number, callerOpenId?: string) => {
      scope.currentBotmuxTurnId = turnId;
      scope.currentBotmuxDispatchAttempt = dispatchAttempt;
      scope.currentBotmuxCallerOpenId = callerOpenId;
    },
  };
  for (const name of [
    'withPidMarkerLock',
    'writeCliPidMarker',
    'restoreQueuedTurnsFromMarkerDisk',
    'syncQueuedTurnsFromMarkerDisk',
    'adoptInitialActiveTurn',
    'activeAuthorityMatchesMarker',
    'markerIdentityTurnId',
    'turnTerminalEmitted',
    'dropQueuedTurnRecord',
    'retireTerminatedMarkerTurn',
    'markerQueuedTurnStillLive',
  ]) scope[name] = loadWorkerFunction(name, scope);
  scope.writeCliPidMarker();
  expect(scope.currentBotmuxTurnId).toBe('om_next_turn');
}

describe('Antigravity shared-server committed-final recovery', () => {
  it('replays a lost host result after queue promotion but still allows a distinct successor final', () => {
    const world = makeSendWorld();
    const first = world.run();
    expect(first.result.status, String(first.result.stderr)).toBe(0);
    expect(first.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_live_topic/reply']);
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8')).turnId).toBe('om_next_turn');

    // The first process committed every durable write but its result was lost.
    // Retrying the identical command must recover the host, not publish into B.
    const retry = world.run();
    expect(retry.result.status, String(retry.result.stderr)).toBe(0);
    expect(retry.requests, String(retry.result.stderr)).toEqual([]);
    expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1))).toMatchObject({
      messageId: 'om_separate_message',
      turnId: 'om_host_turn',
      replayed: true,
    });

    // Previous-host replay is not a blanket duplicate-content fence. Once the
    // request genuinely changes, the active successor may publish normally.
    const successor = world.run('a genuinely different successor answer');
    expect(successor.result.status, String(successor.result.stderr)).toBe(0);
    expect(successor.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_next_topic/reply']);
  }, 60_000);

  it('preserves ordinary previous-host lineage through a real worker marker rewrite', () => {
    const world = makeSendWorld();
    const first = world.run();
    expect(first.result.status, String(first.result.stderr)).toBe(0);
    expect(first.requests).toHaveLength(1);
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8'))).toMatchObject({
      turnId: 'om_next_turn',
      promotedFromTurnId: 'om_host_turn',
    });

    rewritePromotedMarkerWithRealWorker(world);
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8'))).toMatchObject({
      turnId: 'om_next_turn',
      promotedFromTurnId: 'om_host_turn',
    });

    const retry = world.run();
    expect(retry.result.status, String(retry.result.stderr)).toBe(0);
    expect(retry.requests, String(retry.result.stderr)).toEqual([]);
    expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1))).toMatchObject({
      turnId: 'om_host_turn',
      replayed: true,
    });
  }, 60_000);

  it('does not manufacture previous-host replay lineage for a consumed non-absorbed successor', () => {
    const world = makeSendWorld();
    const first = world.run();
    expect(first.result.status, String(first.result.stderr)).toBe(0);
    const marker = JSON.parse(readFileSync(world.markerPath, 'utf8')) as Record<string, unknown>;
    // Model a consumed-but-not-absorbed successor: it has no previous-host
    // replay lineage and its own identical final must remain a new request.
    delete marker.promotedFromTurnId;
    delete marker.promotedFromDispatchAttempt;
    delete marker.promotedAbsorbedTurn;
    writeFileSync(world.markerPath, JSON.stringify(marker));

    rewritePromotedMarkerWithRealWorker(world, { consumedSuccessor: true });
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8'))).not.toHaveProperty('promotedFromTurnId');

    const successor = world.run();
    expect(successor.result.status, String(successor.result.stderr)).toBe(0);
    expect(successor.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_next_topic/reply']);
  }, 60_000);

  it('does not full-destination replay a consumed non-absorbed successor during catchup', () => {
    const world = makeSendWorld();
    writeFileSync(join(world.dataDir, 'turn-sends'), 'blocked');
    const first = world.run('answer', ['--quote', 'om_quote']);
    expect(first.result.status).toBe(1);
    expect(first.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_live_topic/reply']);
    const marker = JSON.parse(readFileSync(world.markerPath, 'utf8')) as Record<string, unknown>;
    expect(marker.turnId).toBe('om_host_turn');
    // The host final was formulated before B consumed input. Flip only after
    // that provider write so the original destination stays unambiguous.
    marker.queuedTurns = [{ turnId: 'om_next_turn', inputConsumed: true }];
    writeFileSync(world.markerPath, JSON.stringify(marker));
    rmSync(join(world.dataDir, 'turn-sends'));

    const successor = world.run('answer', ['--quote', 'om_quote']);
    expect(successor.result.status, String(successor.result.stderr)).toBe(0);
    expect(successor.requests.map(r => r.path), String(successor.result.stderr))
      .toEqual(['/open-apis/im/v1/messages/om_next_topic/reply']);
    expect(new TurnSendLedger(world.dataDir).read({
      larkAppId: 'cli_test', sessionId: 'sid_capture', turnId: 'om_next_turn',
    })?.final).toBeDefined();
  }, 60_000);

  it('recovers a committed final after bridge-marker persistence fails, without a second provider write', () => {
    const world = makeSendWorld();
    // A non-directory at the journal path fails only the post-delivery bridge
    // marker write; the provider and TurnSendLedger remain fully functional.
    writeFileSync(join(world.dataDir, 'turn-sends'), 'blocked');
    const first = world.run();
    expect(first.requests.map(r => r.path)).toEqual(['/open-apis/im/v1/messages/om_live_topic/reply']);
    expect(first.result.status).toBe(1);
    expect(String(first.result.stderr)).toContain('最终答复已投递 om_separate_message');
    expect(String(first.result.stderr)).not.toContain('发送失败: ENOTDIR');
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8')).turnId).toBe('om_host_turn');

    rmSync(join(world.dataDir, 'turn-sends'));
    const retry = world.run();
    expect(retry.result.status, String(retry.result.stderr)).toBe(0);
    expect(retry.requests, String(retry.result.stderr)).toEqual([]);
    expect(JSON.parse(String(retry.result.stdout).trim().split('\n').at(-1))).toMatchObject({
      turnId: 'om_host_turn',
      replayed: true,
    });
    expect(JSON.parse(readFileSync(world.markerPath, 'utf8'))).toMatchObject({
      turnId: 'om_next_turn',
      procStart: world.procStart,
    });
    expect(readFileSync(join(world.dataDir, 'turn-sends', 'sid_capture.jsonl'), 'utf8')).toContain('om_host_turn');
  }, 60_000);
});
