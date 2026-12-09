/**
 * CLI-level authorization regression for `botmux bots invite --bot` local mode.
 *
 * The pure suites cover parsing / roster resolution / batching; these cases
 * drive the REAL cli.ts entry with a temp HOME + data dir, a seeded SQLite
 * session row and a PID marker, so the authorization glue in cli.ts is
 * exercised end to end without any Lark network call (the allowed-operator
 * cases stop at roster resolution because the target ref is absent).
 *
 * Source-structure guard (K3 高危回归绊线): this pins the security boundary of
 * a new write command — a session-shaped process that cannot be attested must
 * never fall through to the host-terminal proxy path (including partially
 * cleaned environments that retain any canonical session marker), and a
 * marker-attested turn is authorized only through the allowlist of the SAME
 * registry the command loaded (BOTS_CONFIG-aware), not the hard-coded default
 * ~/.botmux/bots.json.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript, spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const APP = 'cli_invite_auth';
const SID = 'invite-auth-session';
const TURN = 'om_turn_invite_auth';
const CHAT = 'oc_invite_chat';

interface Fixture {
  root: string;
  dataDir: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'bots-invite-auth-'));
  const dataDir = join(root, '.botmux', 'data');
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  return { root, dataDir };
}

/** Seed the SQLite session row + the strict PID marker for the test process. */
function seedMarkerTurn(f: Fixture, callerOpenId: string): void {
  seedPersistedSessionRows(f.dataDir, APP, {
    [SID]: {
      sessionId: SID,
      status: 'active',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: 'om_root',
      scope: 'chat',
      chatType: 'group',
      workingDir: f.root,
      cliId: 'claude-code',
      quoteTargetId: TURN,
      lastCallerOpenId: callerOpenId,
    },
  });
  // The spawned CLI's parent is this test process; the strict marker walk
  // starts at process.ppid and verifies the birth stamp.
  const procStart = readProcessStartIdentity(process.pid);
  if (!procStart) throw new Error('cannot read test process start identity');
  writeFileSync(
    join(f.dataDir, '.botmux-cli-pids', String(process.pid)),
    JSON.stringify({ sessionId: SID, turnId: TURN, procStart }),
    { mode: 0o600 },
  );
}

/** Write a bots.json registry at `path` (default: <root>/.botmux/bots.json).
 *  Entries carry a placeholder secret because loadBotConfigs() validates the
 *  registry shape (larkAppSecret/clientAssertion required), exactly like a
 *  real daemon-loaded registry; the operator path under test never calls Lark. */
function writeRegistry(f: Fixture, allowedUsers: string[], path?: string): string {
  const file = path ?? join(f.root, '.botmux', 'bots.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify([{
    larkAppId: APP,
    cliId: 'claude-code',
    larkAppSecret: 'test-secret-review-only',
    allowedUsers,
  }]));
  return file;
}

function runInvite(f: Fixture, envExtra: Record<string, string>, args: string[]): { code: number | null; out: string } {
  // Minimal env: never inherit the ambient fleet session markers of the test
  // runner; every session signal under test is set explicitly.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: f.root,
    SESSION_DATA_DIR: f.dataDir,
    NO_COLOR: '1',
    ...envExtra,
  };
  const r = spawnSyncTsScript(cli, ['bots', 'invite', ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 170_000,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Async spawn so an in-test fake daemon HTTP server can answer while the CLI runs. */
function runInviteAsync(
  f: Fixture,
  envExtra: Record<string, string>,
  args: string[],
): Promise<{ code: number | null; out: string }> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: f.root,
    SESSION_DATA_DIR: f.dataDir,
    NO_COLOR: '1',
    ...envExtra,
  };
  const child = spawnTsScript(cli, ['bots', 'invite', ...args], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', d => { out += d; });
  child.stderr?.on('data', d => { out += d; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* exited */ }
      reject(new Error('invite CLI timed out'));
    }, 170_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/** Start a minimal fake daemon answering POST /api/current-actor with a valid doc. */
async function startFakeActorDaemon(): Promise<{ server: Server; port: number; seenTurns: string[] }> {
  const seenTurns: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/current-actor') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        let expected = '';
        try { expected = JSON.parse(body).expectedScheduledTurnId ?? ''; } catch { /* ignore */ }
        seenTurns.push(expected);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          schema: 'botmux.current-actor.v2',
          status: 'verified',
          actor: { email: 'owner@example.com' },
          chatId: CHAT,
          turnId: expected || 'om_actor_turn',
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, port, seenTurns };
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

/** Seed a scheduled-turn marker + active session + per-bot schedules.json + registry. */
function seedScheduledTurn(f: Fixture, task: Record<string, unknown>, turnId: string, ownerOpenId = 'ou_owner'): void {
  seedPersistedSessionRows(f.dataDir, APP, {
    [SID]: {
      sessionId: SID,
      status: 'active',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: 'om_root',
      scope: 'chat',
      chatType: 'group',
      workingDir: f.root,
      cliId: 'claude-code',
      quoteTargetId: turnId,
      lastCallerOpenId: ownerOpenId,
    },
  });
  const procStart = readProcessStartIdentity(process.pid);
  if (!procStart) throw new Error('cannot read test process start identity');
  writeFileSync(
    join(f.dataDir, '.botmux-cli-pids', String(process.pid)),
    JSON.stringify({ sessionId: SID, turnId, procStart }),
    { mode: 0o600 },
  );
  const botsDir = join(f.root, '.botmux', 'bots', APP);
  mkdirSync(botsDir, { recursive: true });
  writeFileSync(join(botsDir, 'schedules.json'), JSON.stringify({ [String(task.id)]: task }));
  writeRegistry(f, [ownerOpenId]);
}

const baseScheduledTask = (over: Record<string, unknown>): Record<string, unknown> => ({
  name: 'review-task',
  prompt: 'do the thing',
  workingDir: '/tmp',
  chatId: CHAT,
  larkAppId: APP,
  scope: 'chat',
  executionPosition: 'new-topic',
  deliver: 'origin',
  createdAt: '2026-01-01T00:00:00.000Z',
  ownerOpenId: 'ou_owner',
  ...over,
});

const INVITE_ARGS = ['--chat', CHAT, '--bot', 'cli_target'];

describe('bots invite --bot authorization glue (real CLI)', () => {
  it.each([
    ['owner identity markers', { BOTMUX_OWNER_OPEN_ID: 'ou_owner_marker', __OWNER_OPEN_ID: 'ou_owner_marker' }],
    ['BOTMUX pane marker (ownerless session)', { BOTMUX: '1' }],
    ['BOTMUX_CHAT_TYPE', { BOTMUX_CHAT_TYPE: 'group' }],
    ['BOTMUX_SESSION_SCOPE', { BOTMUX_SESSION_SCOPE: 'chat' }],
    ['BOTMUX_ROOT_MESSAGE_ID', { BOTMUX_ROOT_MESSAGE_ID: 'om_root' }],
    ['BOTMUX_READ_ISOLATION verdict', { BOTMUX_READ_ISOLATION: '1' }],
  ])('refuses a partially cleaned session carrying only %s', (_label, markers) => {
    const f = makeFixture();
    try {
      const r = runInvite(f, markers, INVITE_ARGS);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('当前进程带有 botmux 会话环境');
      // Must not downgrade to the host proxy path.
      expect(r.out).not.toContain('本机没有已在群');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('denies a marker-attested turn whose caller is not an allowed operator of the default registry', () => {
    const f = makeFixture();
    try {
      seedMarkerTurn(f, 'ou_intruder');
      writeRegistry(f, ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, INVITE_ARGS);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('会话内补人只允许');
      expect(r.out).toContain('not an allowed bot operator');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('lets an allowed operator of the default registry pass authorization to roster resolution (positive control)', () => {
    const f = makeFixture();
    try {
      seedMarkerTurn(f, 'ou_owner');
      writeRegistry(f, ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, INVITE_ARGS);
      // The target ref is absent from every roster in the fixture, so the
      // command stops at resolution — AFTER the operator gate passed.
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('无法解析的 --bot 引用');
      expect(r.out).not.toContain('会话内补人只允许');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('authorizes the operator fallback against the BOTS_CONFIG registry, not the hard-coded default file', () => {
    // G1: custom BOTS_CONFIG allows the caller; the default ~/.botmux/bots.json
    // is absent → the command must use the custom registry and reach resolution.
    const f1 = makeFixture();
    try {
      const custom1 = writeRegistry(f1, ['ou_owner'], join(f1.root, 'custom-bots.json'));
      seedMarkerTurn(f1, 'ou_owner');
      const r1 = runInvite(f1, { BOTMUX_LARK_APP_ID: APP, BOTS_CONFIG: custom1 }, INVITE_ARGS);
      expect(r1.code, r1.out).toBe(1);
      expect(r1.out).toContain('无法解析的 --bot 引用');
      expect(r1.out).not.toContain('cannot load bot config');
    } finally {
      rmSync(f1.root, { recursive: true, force: true });
    }

    // G2: custom registry allows only ou_owner; a divergent default file
    // allows ou_intruder → the intruder must be denied via BOTS_CONFIG.
    const f2 = makeFixture();
    try {
      const custom2 = writeRegistry(f2, ['ou_owner'], join(f2.root, 'custom-bots.json'));
      writeRegistry(f2, ['ou_intruder']); // default <root>/.botmux/bots.json decoy
      seedMarkerTurn(f2, 'ou_intruder');
      const r2 = runInvite(f2, { BOTMUX_LARK_APP_ID: APP, BOTS_CONFIG: custom2 }, INVITE_ARGS);
      expect(r2.code, r2.out).toBe(1);
      expect(r2.out).toContain('会话内补人只允许');
      expect(r2.out).toContain('not an allowed bot operator');
      expect(r2.out).not.toContain('无法解析的 --bot 引用');
    } finally {
      rmSync(f2.root, { recursive: true, force: true });
    }
  }, 300_000);

  it('keeps the genuine host-terminal path working: --chat required, proxy miss reported', () => {
    const f1 = makeFixture();
    try {
      const r1 = runInvite(f1, {}, ['--bot', 'cli_target']);
      expect(r1.code, r1.out).toBe(1);
      expect(r1.out).toContain('会话外必须用 --chat');
    } finally {
      rmSync(f1.root, { recursive: true, force: true });
    }

    const f2 = makeFixture();
    try {
      const r2 = runInvite(f2, {}, INVITE_ARGS);
      expect(r2.code, r2.out).toBe(1);
      expect(r2.out).toContain('本机没有已在群');
    } finally {
      rmSync(f2.root, { recursive: true, force: true });
    }
  }, 180_000);
});

describe('bots invite --bot scheduled-turn exact-live authorization (R4 P2-1)', () => {
  const scheduleTurnId = (taskId: string) => `schedule:${taskId}:11111111-2222-4333-8444-555555555555`;

  it('allows an enabled scheduled task turn through to roster resolution', async () => {
    const f = makeFixture();
    try {
      const tid = 'a1b2c3d4';
      seedScheduledTurn(f, baseScheduledTask({
        id: tid,
        schedule: '0 12 * * *',
        parsed: { kind: 'cron', expr: '0 12 * * *', display: 'daily' },
        enabled: true,
        nextRunAt: '2030-01-01T04:00:00.000Z',
      }), scheduleTurnId(tid));
      const r = await runInviteAsync(f, { BOTMUX_LARK_APP_ID: APP }, INVITE_ARGS);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('无法解析的 --bot 引用');
      expect(r.out).not.toContain('定时任务已被禁用');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 240_000);

  it('bridges an auto-completed one-shot whose exact turn is still live via the daemon actor proof', async () => {
    const f = makeFixture();
    const daemon = await startFakeActorDaemon();
    try {
      const tid = 'b2c3d4e5';
      const turnId = scheduleTurnId(tid);
      seedScheduledTurn(f, baseScheduledTask({
        id: tid,
        schedule: 'once',
        parsed: { kind: 'once' },
        enabled: false,
        disabledReason: 'once_completed',
      }), turnId);
      const r = await runInviteAsync(f, { BOTMUX_LARK_APP_ID: APP, BOTMUX_DAEMON_IPC_PORT: String(daemon.port) }, INVITE_ARGS);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('无法解析的 --bot 引用');
      expect(r.out).not.toContain('定时任务已被禁用');
      expect(daemon.seenTurns).toContain(turnId);
    } finally {
      await closeServer(daemon.server);
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 240_000);

  it('rejects a manually disabled scheduled task even when the actor daemon answers', async () => {
    const f = makeFixture();
    const daemon = await startFakeActorDaemon();
    try {
      const tid = 'c3d4e5f6';
      const turnId = scheduleTurnId(tid);
      seedScheduledTurn(f, baseScheduledTask({
        id: tid,
        schedule: '0 12 * * *',
        parsed: { kind: 'cron', expr: '0 12 * * *', display: 'daily' },
        enabled: false,
        disabledReason: 'manual',
        disabledReasonAt: '2026-01-02T00:00:00.000Z',
      }), turnId);
      const r = await runInviteAsync(f, { BOTMUX_LARK_APP_ID: APP, BOTMUX_DAEMON_IPC_PORT: String(daemon.port) }, INVITE_ARGS);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('定时任务已被禁用');
      expect(r.out).not.toContain('无法解析的 --bot 引用');
    } finally {
      await closeServer(daemon.server);
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 240_000);
});

describe('bots invite --bot incomplete remote roster gate (R4 P2-2 / R7 strict appId)', () => {
  it('blocks name and appId-shaped-but-unknown refs when a hub source fails; allows exact known appId', () => {
    const f = makeFixture();
    try {
      // One membership pointing at a closed local port: roster fetch fails fast.
      writeFileSync(join(f.dataDir, 'federation-memberships.json'), JSON.stringify({
        'http://127.0.0.1:1::t1': {
          hubUrl: 'http://127.0.0.1:1', teamId: 't1', teamName: 'dead-hub',
          syncToken: 'tok', deploymentId: 'd1', joinedAt: 1,
        },
      }));
      // Session bot (operator allowlist) + local candidates.
      writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
        { larkAppId: APP, cliId: 'claude-code', larkAppSecret: 'test-secret', allowedUsers: ['ou_owner'] },
        { larkAppId: 'cli_local_nova', cliId: 'claude-code', larkAppSecret: 'test-secret', allowedUsers: [] },
        { larkAppId: 'cli_local_clinova', cliId: 'claude-code', larkAppSecret: 'test-secret', allowedUsers: [] },
      ]));
      // bots-info gives display names: 'Nova' for cli_local_nova and a
      // `cli_nova`-shaped NAME for cli_local_clinova (the R7 finding-1 case).
      writeFileSync(join(f.dataDir, 'bots-info.json'), JSON.stringify([
        { larkAppId: 'cli_local_nova', botName: 'Nova' },
        { larkAppId: 'cli_local_clinova', botName: 'cli_nova' },
      ]));
      seedMarkerTurn(f, 'ou_owner');

      const gateMarker = '无法在当前名册中按精确 appId 确认';

      const byName = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', CHAT, '--bot', 'Nova']);
      expect(byName.code, byName.out).toBe(1);
      expect(byName.out).toContain(gateMarker);
      expect(byName.out).toContain('Nova');
      expect(byName.out).toContain('http://127.0.0.1:1');

      // `cli_nova` is appId-SHAPED but is a display name of cli_local_clinova
      // and not a known appId: the strict gate must block the name fallback.
      const byCliShapedName = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', CHAT, '--bot', 'cli_nova']);
      expect(byCliShapedName.code, byCliShapedName.out).toBe(1);
      expect(byCliShapedName.out).toContain(gateMarker);
      expect(byCliShapedName.out).toContain('cli_nova');
      expect(byCliShapedName.out).not.toContain('无法解析的 --bot 引用');

      // A ref exactly matching a locally-known appId passes the gate and enters
      // the invite path (it then fails on the fake Lark transport, not the gate).
      const byKnownAppId = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', CHAT, '--bot', 'cli_local_nova']);
      expect(byKnownAppId.code, byKnownAppId.out).toBe(1);
      expect(byKnownAppId.out).not.toContain(gateMarker);
      expect(byKnownAppId.out).toContain('查不到群');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 240_000);
});

const FOLLOWED_CHAT = 'oc_followed_chat';

/** A turn the daemon routed in from a cross-chat followed thread: the human
 *  spoke in FOLLOWED_CHAT, the live quote slot still names an older same-chat
 *  turn, and only the per-turn registry records this turn's sender. */
function seedCrossChatMarkerTurn(f: Fixture, callerOpenId: string): void {
  const crossChatOrigin = {
    sourceChatId: CHAT, followedChatId: FOLLOWED_CHAT, followedRootMessageId: 'om_followed_root',
  };
  seedPersistedSessionRows(f.dataDir, APP, {
    [SID]: {
      sessionId: SID,
      status: 'active',
      larkAppId: APP,
      chatId: CHAT,
      rootMessageId: 'om_root',
      scope: 'chat',
      chatType: 'group',
      workingDir: f.root,
      cliId: 'claude-code',
      quoteTargetId: 'om_previous_same_chat',
      lastCallerOpenId: callerOpenId,
      replyTargets: {
        [TURN]: {
          updatedAt: '2026-12-01T08:00:00.000Z',
          senderOpenId: callerOpenId,
          participants: [{ openId: callerOpenId, isBot: false }],
          crossChatOrigin,
        },
      },
      turnReplyContexts: {
        [TURN]: { target: { mode: 'plain', chatId: CHAT }, crossChatOrigin },
      },
    },
  });
  const procStart = readProcessStartIdentity(process.pid);
  if (!procStart) throw new Error('cannot read test process start identity');
  writeFileSync(
    join(f.dataDir, '.botmux-cli-pids', String(process.pid)),
    JSON.stringify({ sessionId: SID, turnId: TURN, procStart }),
    { mode: 0o600 },
  );
}

describe('bots invite --bot from a cross-chat followed turn (real CLI)', () => {
  it('lets the allowed operator who spoke in the followed chat invite into that chat', () => {
    const f = makeFixture();
    try {
      seedCrossChatMarkerTurn(f, 'ou_owner');
      writeRegistry(f, ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', FOLLOWED_CHAT, '--bot', 'cli_target']);
      // Stops at roster resolution: provenance, operator gate and chat scope passed.
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('无法解析的 --bot 引用');
      expect(r.out).not.toContain('无法核验本轮的发起人');
      expect(r.out).not.toContain('会话内只能往当前群补人');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('refuses a third chat that is neither the session chat nor the followed chat', () => {
    const f = makeFixture();
    try {
      seedCrossChatMarkerTurn(f, 'ou_owner');
      writeRegistry(f, ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', 'oc_unrelated', '--bot', 'cli_target']);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('会话内只能往当前群补人');
      expect(r.out).not.toContain('无法解析的 --bot 引用');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('still applies the operator gate to a cross-chat sender', () => {
    const f = makeFixture();
    try {
      seedCrossChatMarkerTurn(f, 'ou_stranger');
      writeRegistry(f, ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', FOLLOWED_CHAT, '--bot', 'cli_target']);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('会话内补人只允许');
      expect(r.out).not.toContain('无法解析的 --bot 引用');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);
});
