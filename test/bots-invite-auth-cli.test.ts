/**
 * CLI-level authorization regression for `botmux bots invite --bot` local mode.
 *
 * The pure suites cover parsing / roster resolution / batching; these cases
 * drive the REAL cli.ts entry with a temp HOME + data dir, a seeded SQLite
 * session row and a PID marker, so the authorization glue in cli.ts is
 * exercised end to end without any Lark network call (the allowed-operator
 * case stops at roster resolution because the target ref is absent).
 *
 * Source-structure guard (K3 高危回归绊线): this pins the security boundary of
 * a new write command — a session-shaped process that cannot be attested must
 * never fall through to the host-terminal proxy path, and a marker-attested
 * turn is authorized only through the bot's allowed-users operator rule.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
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

function seedMarkerTurn(f: Fixture, callerOpenId: string, allowedUsers: string[]): void {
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
  mkdirSync(join(f.root, '.botmux'), { recursive: true });
  writeFileSync(
    join(f.root, '.botmux', 'bots.json'),
    JSON.stringify([{ larkAppId: APP, cliId: 'claude-code', allowedUsers }]),
  );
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

describe('bots invite --bot authorization glue (real CLI)', () => {
  it('refuses an owner-marker-only process on the host fallback (session-context fail-closed)', () => {
    const f = makeFixture();
    try {
      const r = runInvite(f, {
        BOTMUX_OWNER_OPEN_ID: 'ou_owner_marker',
        __OWNER_OPEN_ID: 'ou_owner_marker',
      }, ['--chat', CHAT, '--bot', 'cli_target']);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('当前进程带有 botmux 会话环境');
      // Must not downgrade to the host proxy path.
      expect(r.out).not.toContain('本机没有已在群');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('denies a marker-attested turn whose caller is not an allowed operator', () => {
    const f = makeFixture();
    try {
      seedMarkerTurn(f, 'ou_intruder', ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', CHAT, '--bot', 'cli_target']);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('会话内补人只允许');
      expect(r.out).toContain('not an allowed bot operator');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

  it('lets an allowed operator pass authorization and reach roster resolution (positive control)', () => {
    const f = makeFixture();
    try {
      seedMarkerTurn(f, 'ou_owner', ['ou_owner']);
      const r = runInvite(f, { BOTMUX_LARK_APP_ID: APP }, ['--chat', CHAT, '--bot', 'cli_target']);
      // The target ref is absent from every roster in the fixture, so the
      // command stops at resolution — AFTER the operator gate passed.
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('无法解析的 --bot 引用');
      expect(r.out).not.toContain('会话内补人只允许');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }, 180_000);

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
      const r2 = runInvite(f2, {}, ['--chat', CHAT, '--bot', 'cli_target']);
      expect(r2.code, r2.out).toBe(1);
      expect(r2.out).toContain('本机没有已在群');
    } finally {
      rmSync(f2.root, { recursive: true, force: true });
    }
  }, 180_000);
});
