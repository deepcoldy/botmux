/**
 * Resume-without-cliSessionId → fresh-session policy.
 *
 * Adapters whose buildArgs can only resume a PRECISE cliSessionId (cursor /
 * copilot — no --continue/latest fallback, which would risk loading a
 * SIBLING session's conversation) declare `resumeRequiresCliSessionId`.
 * Kimi finds its own session from the botmux id instead
 * (`resumeFindsOwnSession`); for it the receipt follows the same
 * `checkResumeTargetExists` probe the worker runs. This file covers:
 *
 *   1. `resumeStartsFresh` — the shared predicate upper layers (closed card,
 *      resume receipt) use to distinguish "route reactivated" from "CLI
 *      history restored".
 *   2. The closed-session card built for such a session warns that resume
 *      starts fresh instead of implying the CLI history is back. (The resume
 *      receipt variant is covered in card-handler-resume-receipt.test.ts; the
 *      worker's fresh-demotion wiring lives in spawnCli and has no unit seam.)
 *
 * Run: pnpm vitest run test/resume-fresh-policy.test.ts
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resumeStartsFresh } from '../src/services/resume-fresh-policy.js';
import { findKimiSessionForBotmuxSession } from '../src/adapters/cli/kimi-session.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { findTraexSessionIdByBotmuxSessionId } from '../src/services/traex-transcript.js';
import { resumeSuccessMessage } from '../src/core/resume-result-message.js';
import { opencodeDbPath } from '../src/services/opencode-paths.js';
import { mimocodeDbPath } from '../src/services/mimocode-paths.js';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import { getCliDisplayName } from '../src/im/lark/card-builder.js';
import { getBot } from '../src/bot-registry.js';
import { t } from '../src/i18n/index.js';
import type { Session } from '../src/types.js';

const DEFAULT_BOT = { config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex' } };

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex' } })),
}));

const getBotMock = vi.mocked(getBot);
afterEach(() => { getBotMock.mockReturnValue(DEFAULT_BOT as never); });

describe('resumeStartsFresh', () => {
  it('restores the exact TraeX mapping without requiring a persisted native id', () => {
    const root = mkdtempSync(join(tmpdir(), 'resume-traex-'));
    const previous = process.env.TRAE_HOME;
    const session = { cliId: 'traex', sessionId: 'botmux-owned-route' };
    try {
      process.env.TRAE_HOME = root;
      mkdirSync(join(root, 'cli'), { recursive: true });
      const db = openDatabaseSyncNow(join(root, 'cli', 'state_5.sqlite'))!;
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, first_user_message TEXT, created_at INTEGER)');
      db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(
        'native-thread-owned', '<session_id>botmux-owned-route</session_id>', 1,
      );
      db.close();
      expect(findTraexSessionIdByBotmuxSessionId(session.sessionId)).toBe('native-thread-owned');
      expect(resumeStartsFresh(session)).toBe(false);
      expect(resumeStartsFresh({ ...session, sessionId: 'unmapped-route' })).toBe(true);
      expect(resumeSuccessMessage({ ds: { session } }, 'TraeX', 'zh')).toBe(
        resumeSuccessMessage({ ds: { session: { ...session, cliSessionId: 'native-thread-owned' } } }, 'TraeX', 'zh'),
      );
    } finally {
      if (previous === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('copilot / cursor without a persisted cliSessionId start fresh', () => {
    expect(resumeStartsFresh({ cliId: 'copilot' })).toBe(true);
    expect(resumeStartsFresh({ cliId: 'cursor' })).toBe(true);
  });

  it('kimi finds its own session: fresh exactly when the same probe the worker runs finds none', () => {
    const root = mkdtempSync(join(tmpdir(), 'resume-fresh-'));
    const prev = { KIMI_CODE_HOME: process.env.KIMI_CODE_HOME };
    try {
      process.env.KIMI_CODE_HOME = join(root, 'kimi');
      const work = join(root, 'work');
      mkdirSync(work, { recursive: true });
      const sid = '4c0a8f9e-1b2d-4e3f-8a5b-6c7d8e9f0a1b';
      // Nothing on disk yet: the receipt must say "starts fresh".
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: work })).toBe(true);
      // Kimi has the session (its prompt carries the botmux id): history is back.
      const kdir = join(root, 'kimi', 'sessions', 'wd_work_0', 'session_aaaa');
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(join(kdir, 'agents', 'main', 'wire.jsonl'), `{"type":"metadata","protocol_version":"1.4"}\n{"content":"<session_id>${sid}</session_id>"}\n`);
      writeFileSync(join(root, 'kimi', 'session_index.jsonl'), JSON.stringify({ sessionId: 'session_aaaa', sessionDir: kdir, workDir: work }) + '\n');
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: work })).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('kimi custom KIMI_CODE_HOME via the composed probe env is found (not fresh)', () => {
    // R2 regression for PR #4275: the daemon-side receipt probe must use the
    // same effective env as the worker tier-1 probe. A Kimi bot with a custom
    // `KIMI_CODE_HOME` in bots.json `env` keeps its native sessions only in
    // that directory; the daemon process itself never receives that overlay.
    // Forwarding the composed env must make the receipt agree with the worker's
    // `--session` resume instead of promising a fresh conversation.
    const root = mkdtempSync(join(tmpdir(), 'resume-kimi-env-'));
    const prevKimiHome = process.env.KIMI_CODE_HOME;
    try {
      delete process.env.KIMI_CODE_HOME;
      const customHome = join(root, 'bot-kimi-home');
      const work = join(root, 'work');
      mkdirSync(work, { recursive: true });
      const sid = '7d2c1f90-3a4e-4b6d-9c8f-1e2a3b4c5d6e';
      const kdir = join(customHome, 'sessions', 'wd_work_0', 'session_custom');
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(
        join(kdir, 'agents', 'main', 'wire.jsonl'),
        `{"type":"metadata","protocol_version":"1.4"}\n{"content":"<session_id>${sid}</session_id>"}\n`,
      );
      writeFileSync(
        join(customHome, 'session_index.jsonl'),
        JSON.stringify({ sessionId: 'session_custom', sessionDir: kdir, workDir: work }) + '\n',
      );

      // Today's daemon call shape (no env forwarded): the daemon default home
      // cannot see the bot-specific directory → the receipt says fresh.
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: work })).toBe(true);
      // The worker-composed effective env reaches the probe: the custom-home
      // session carrying this botmux id is found → history is restored.
      const probeEnv = { KIMI_CODE_HOME: customHome };
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: work, env: probeEnv })).toBe(false);
      const receipt = resumeSuccessMessage(
        { ds: { session: { cliId: 'kimi', sessionId: sid, workingDir: work } } },
        'Kimi Code', 'zh', undefined, probeEnv,
      );
      expect(receipt).toContain('会话已恢复');
      expect(receipt).not.toContain('旧上下文不会带回');
    } finally {
      if (prevKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = prevKimiHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // R3 regression (PR #4275 review 6138805125, scenario A): an unpinned Kimi
  // session originally ran in the bot's old default dir ($HOME-like); after the
  // bot default working dir changes, the persisted session.workingDir stays empty
  // (the spawn path deliberately does not pin a resolved $HOME). The worker
  // probes with getSessionWorkingDir(ds) = the NEW default and filters the old
  // index entry out → fresh. The daemon receipt must use that same effective
  // cwd instead of skipping the workdir filter on an undefined session dir.
  it('kimi receipt filters by the EFFECTIVE working dir after a bot default-dir change (R3-A)', () => {
    const root = mkdtempSync(join(tmpdir(), 'resume-kimi-cwd-'));
    const prevKimiHome = process.env.KIMI_CODE_HOME;
    try {
      delete process.env.KIMI_CODE_HOME;
      const oldDefault = join(root, 'old-home');
      const newDefault = join(root, 'new-work');
      mkdirSync(oldDefault, { recursive: true });
      mkdirSync(newDefault, { recursive: true });
      const kimiHome = join(root, 'kimi-home');
      const sid = 'a1b2c3d4-0000-4000-8000-111122223333';
      const kdir = join(kimiHome, 'sessions', 'wd_old', 'session_old');
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(join(kdir, 'agents', 'main', 'wire.jsonl'), `{"content":"<session_id>${sid}</session_id>"}\n`);
      writeFileSync(
        join(kimiHome, 'session_index.jsonl'),
        JSON.stringify({ sessionId: 'session_old', sessionDir: kdir, workDir: oldDefault }) + '\n',
      );
      const probeEnv = { KIMI_CODE_HOME: kimiHome };

      // The lookup itself filters index entries by the explicit cwd base.
      expect(findKimiSessionForBotmuxSession(sid, oldDefault, probeEnv)).toBe('session_old');
      expect(findKimiSessionForBotmuxSession(sid, newDefault, probeEnv)).toBeUndefined();
      // Policy with the effective new cwd: target absent → fresh receipt.
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: newDefault, env: probeEnv })).toBe(true);
      // Message seam: persisted session has NO pinned workingDir; the caller
      // supplies getSessionWorkingDir(ds) (new default) as probeWorkingDir.
      const freshReceipt = resumeSuccessMessage(
        { ds: { session: { cliId: 'kimi', sessionId: sid } } },
        'Kimi', 'zh', undefined, probeEnv, newDefault,
      );
      expect(freshReceipt).toContain('新起干净会话');
      expect(freshReceipt).not.toContain('会话已恢复');
      // Positive control: the same session under the OLD effective cwd restores.
      const restoredReceipt = resumeSuccessMessage(
        { ds: { session: { cliId: 'kimi', sessionId: sid, workingDir: oldDefault } } },
        'Kimi', 'zh', undefined, probeEnv, oldDefault,
      );
      expect(restoredReceipt).toContain('会话已恢复');
      expect(restoredReceipt).not.toContain('旧上下文不会带回');
    } finally {
      if (prevKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = prevKimiHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // R3 regression (scenario B): a RELATIVE KIMI_CODE_HOME (`.kimi-code`) must
  // resolve against the session's effective cwd — the same explicit base the
  // worker probes/spawns with — never against the multi-session daemon's cwd.
  it('resolves a relative KIMI_CODE_HOME against the effective session cwd (R3-B)', () => {
    const root = mkdtempSync(join(tmpdir(), 'resume-kimi-rel-'));
    const prevKimiHome = process.env.KIMI_CODE_HOME;
    try {
      delete process.env.KIMI_CODE_HOME;
      const work = join(root, 'session-work');
      const relHome = '.kimi-code';
      const kimiHomeAbs = join(work, relHome);
      const sid = 'b2c3d4e5-0000-4000-8000-222233334444';
      const kdir = join(kimiHomeAbs, 'sessions', 'wd_work', 'session_relative_home');
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(
        join(kdir, 'agents', 'main', 'wire.jsonl'),
        `{"content":"<session_id>${sid}</session_id>"}\n`,
      );
      writeFileSync(
        join(kimiHomeAbs, 'session_index.jsonl'),
        JSON.stringify({ sessionId: 'session_relative_home', sessionDir: kdir, workDir: work }) + '\n',
      );
      const probeEnv = { KIMI_CODE_HOME: relHome };

      // Explicit effective cwd base: the relocated relative home is found.
      expect(findKimiSessionForBotmuxSession(sid, work, probeEnv)).toBe('session_relative_home');
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: work, env: probeEnv })).toBe(false);
      const receipt = resumeSuccessMessage(
        { ds: { session: { cliId: 'kimi', sessionId: sid } } },
        'Kimi', 'zh', undefined, probeEnv, work,
      );
      expect(receipt).toContain('会话已恢复');
      expect(receipt).not.toContain('旧上下文不会带回');
      // Daemon-style call without the effective cwd: the relative path resolves
      // against the test process cwd (the repo root), where no such session
      // exists → fresh, which is exactly the wrong receipt the fix removes.
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, env: probeEnv })).toBe(true);
    } finally {
      if (prevKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = prevKimiHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  // R4 regression (PR #4275 review 6139589031): when the session working dir is
  // a symlink, the lexical cfg.workingDir (symlink path) and the worker's
  // physical process.cwd / Kimi's physical index sessionDir differ. The
  // containment prefix check must normalise both sides with realpath or a valid
  // resumable session is rejected and the worker drops --session → fresh.
  // Covers all three surfaces: the adapter probe, buildArgs --session, receipt.
  it('kimi symlinked working dir keeps the session across probe, buildArgs and receipt (R4)', () => {
    const root = mkdtempSync(join(tmpdir(), 'resume-kimi-symlink-'));
    const prevKimiHome = process.env.KIMI_CODE_HOME;
    try {
      delete process.env.KIMI_CODE_HOME;
      const physicalWork = join(root, 'physical-work');
      const linkedWork = join(root, 'linked-work');
      mkdirSync(physicalWork, { recursive: true });
      symlinkSync(physicalWork, linkedWork);
      const relHome = '.kimi-code';
      const sid = 'c3d4e5f6-0000-4000-8000-333344445555';
      const kimiSessionId = 'session_symlink_cwd';
      // Kimi records the PHYSICAL sessionDir/workDir (its process.cwd is real).
      const physicalKimiHome = join(physicalWork, relHome);
      const kdir = join(physicalKimiHome, 'sessions', 'wd_phys', kimiSessionId);
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(
        join(kdir, 'agents', 'main', 'wire.jsonl'),
        `{"content":"<session_id>${sid}</session_id>"}\n`,
      );
      writeFileSync(
        join(physicalKimiHome, 'session_index.jsonl'),
        JSON.stringify({ sessionId: kimiSessionId, sessionDir: kdir, workDir: physicalWork }) + '\n',
      );
      const probeEnv = { KIMI_CODE_HOME: relHome };
      const adapter = createCliAdapterSync('kimi');

      // 1) Helper lookup with the LEXICAL symlink cwd base still finds it.
      expect(findKimiSessionForBotmuxSession(sid, linkedWork, probeEnv)).toBe(kimiSessionId);
      // 2) The worker's adapter probe reports the target exists (not fresh).
      expect(adapter.checkResumeTargetExists?.({ sessionId: sid, workingDir: linkedWork, env: probeEnv })).toBe(true);
      expect(resumeStartsFresh({ cliId: 'kimi', sessionId: sid, workingDir: linkedWork, env: probeEnv })).toBe(false);
      // 3) The worker launch args keep --session <id> (no fresh demotion).
      const args = adapter.buildArgs({ sessionId: sid, resume: true, workingDir: linkedWork, env: probeEnv } as never);
      expect(args).toContain('--session');
      expect(args).toContain(kimiSessionId);
      // 4) The receipt rendered through the shared message seam is restored.
      const receipt = resumeSuccessMessage(
        { ds: { session: { cliId: 'kimi', sessionId: sid } } },
        'Kimi', 'zh', undefined, probeEnv, linkedWork,
      );
      expect(receipt).toContain('会话已恢复');
      expect(receipt).not.toContain('旧上下文不会带回');
    } finally {
      if (prevKimiHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = prevKimiHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { cliId: 'opencode', table: 'part', dbPath: opencodeDbPath },
    { cliId: 'opencode2', table: 'session_message', dbPath: opencodeDbPath },
    // mimocode 与 opencode 共用 createOpenCodeLikeAdapter 的 v1 查询，
    // 但库路径是自己的 mimocode.db（#3087）。
    { cliId: 'mimocode', table: 'part', dbPath: mimocodeDbPath },
  ])('$cliId finds its own session: fresh exactly when the same probe the worker runs finds none', ({ cliId, table, dbPath }) => {
    const root = mkdtempSync(join(tmpdir(), 'resume-fresh-'));
    const prev = { XDG_DATA_HOME: process.env.XDG_DATA_HOME };
    try {
      process.env.XDG_DATA_HOME = root;
      const sid = '4c0a8f9e-1b2d-4e3f-8a5b-6c7d8e9f0a1b';
      // No CLI DB at all: the probe cannot tell, keep the restored copy.
      expect(resumeStartsFresh({ cliId, sessionId: sid })).toBe(false);
      // The CLI has a DB but no session carrying this botmux id: the worker starts fresh.
      mkdirSync(dirname(dbPath()), { recursive: true });
      const db = new DatabaseSync(dbPath());
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      `);
      expect(resumeStartsFresh({ cliId, sessionId: sid })).toBe(true);
      // OpenCode has the session (its prompt carries the botmux id): history is back.
      const text = `<session_id>${sid}</session_id>`;
      if (table === 'part') {
        db.prepare('INSERT INTO session (id) VALUES (?)').run('ses_v1');
        db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_1', 'ses_v1', 1000, JSON.stringify({ role: 'user' }));
        db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('prt_1', 'msg_1', 'ses_v1', 1000, JSON.stringify({ type: 'text', text }));
      } else {
        db.prepare('INSERT INTO session_v2 (id) VALUES (?)').run('ses_v2');
        db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?)').run('msg_1', 'ses_v2', 'user', 1000, JSON.stringify({ text }));
      }
      db.close();
      expect(resumeStartsFresh({ cliId, sessionId: sid })).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copilot / kimi / cursor WITH a cliSessionId resume precisely (not fresh)', () => {
    expect(resumeStartsFresh({ cliId: 'copilot', cliSessionId: 'sess-1' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'kimi', cliSessionId: 'session_1' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'cursor', cliSessionId: 'chat-1' })).toBe(false);
  });

  it('adapters that can always resume (botmux sessionId is the CLI id) never start fresh', () => {
    expect(resumeStartsFresh({ cliId: 'claude-code' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'grok' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'hermes' })).toBe(false);
  });

  it('own-session adapters without a botmux sessionId cannot run the probe → fail safe to the restored copy', () => {
    // #3087 后 mimocode 已声明 resumeFindsOwnSession（命中会话时
    // buildResumeCommand 返回 `mimo -s <ses_…>`，并非 ignore resume）；
    // 但探针必须有 botmux sessionId 才能反查，缺字段时谓词保持 false，
    // 不误报「新起干净会话」。
    expect(resumeStartsFresh({ cliId: 'mimocode' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'opencode' })).toBe(false);
  });

  it('missing cliId / unknown cliId → false (fail safe, no false "history lost" claim)', () => {
    expect(resumeStartsFresh({})).toBe(false);
    expect(resumeStartsFresh({ cliId: 'not-a-real-cli' })).toBe(false);
  });

  // Regression: the worker resolves the EFFECTIVE adapter from the bot's LIVE
  // `dshRuntime` toggle, but a session row only persists `cliId='dsh'`. Asking
  // the policy with the raw cliId used to build the headless dsh adapter (which
  // can "resume"), so the closed card / receipt promised restored history that
  // the PTY-driven dsh-tui can never deliver — it records no native id.
  it('a dsh bot configured with dshRuntime=tui cannot pretend to resume history', () => {
    expect(resumeStartsFresh({ cliId: 'dsh', dshRuntime: 'tui' })).toBe(true);
    expect(resumeStartsFresh({ cliId: 'dsh', dshRuntime: 'tui', cliSessionId: 'native-1' })).toBe(false);
    // Headless dsh keeps its prior behaviour.
    expect(resumeStartsFresh({ cliId: 'dsh', dshRuntime: 'official' })).toBe(false);
    expect(resumeStartsFresh({ cliId: 'dsh' })).toBe(false);
  });

  it('the persisted dsh-tui cliId resolves to the same answer', () => {
    expect(resumeStartsFresh({ cliId: 'dsh-tui' })).toBe(true);
    expect(resumeStartsFresh({ cliId: 'dsh-tui', cliSessionId: 'native-1' })).toBe(false);
  });
});

// ─── Closed-session card ────────────────────────────────────────────────────
describe('closed-session card for a precise-id-only CLI', () => {
  const session = (cliSessionId?: string) => ({
    sessionId: 'botmux-session', rootMessageId: 'om_root', chatId: 'oc_chat', chatType: 'group',
    title: 'Topic', status: 'closed', createdAt: '2026-08-03T00:00:00.000Z', workingDir: '/repo',
    cliId: 'cursor', agentFrozen: true, larkAppId: 'app_test',
    ...(cliSessionId ? { cliSessionId } : {}),
  }) as unknown as Session;
  const markdown = (cardJson: string): string =>
    (JSON.parse(cardJson) as { elements: Array<{ tag: string; content?: string }> })
      .elements.find(e => e.tag === 'markdown')?.content ?? '';
  const freshNote = t('card.body.resume_starts_fresh', { cliName: getCliDisplayName('cursor') }, 'zh');

  it('warns that resume starts fresh when no cliSessionId was persisted', () => {
    expect(markdown(buildClosedSessionCard(session(), 'zh'))).toContain(freshNote);
  });

  it('prints the precise resume command instead when a cliSessionId exists', () => {
    const md = markdown(buildClosedSessionCard(session('chat-1'), 'zh'));
    expect(md).toContain('cursor-agent --resume chat-1');
    expect(md).not.toContain(freshNote);
  });
});

// ─── Configured dsh-tui (cliId='dsh' + bot dshRuntime='tui') ────────────────
describe('display chain for a configured dsh-tui bot', () => {
  const session = (cliSessionId?: string) => ({
    sessionId: 'botmux-dsh-tui', rootMessageId: 'om_root', chatId: 'oc_chat', chatType: 'group',
    title: 'Topic', status: 'closed', createdAt: '2026-08-03T00:00:00.000Z', workingDir: '/repo',
    cliId: 'dsh', agentFrozen: true, larkAppId: 'app_test',
    ...(cliSessionId ? { cliSessionId } : {}),
  }) as unknown as Session;
  const markdown = (cardJson: string): string =>
    (JSON.parse(cardJson) as { elements: Array<{ tag: string; content?: string }> })
      .elements.find(e => e.tag === 'markdown')?.content ?? '';
  const freshNote = t('card.body.resume_starts_fresh', { cliName: getCliDisplayName('dsh') }, 'zh');

  const asTuiBot = () => getBotMock.mockReturnValue({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'dsh', dshRuntime: 'tui' },
  } as never);

  it('closed card warns the resume starts fresh (never claims history is back)', () => {
    asTuiBot();
    const md = markdown(buildClosedSessionCard(session(), 'zh'));
    expect(md).toContain(freshNote);
    expect(md).not.toContain('会话已恢复');
  });

  it('closed card stops warning once a native id was persisted', () => {
    asTuiBot();
    const md = markdown(buildClosedSessionCard(session('native-1'), 'zh'));
    expect(md).not.toContain(freshNote);
  });

  it('resume receipt says "fresh session" for the TUI runtime', () => {
    const msg = resumeSuccessMessage({ ds: { session: { cliId: 'dsh' } } }, 'dsh', 'zh', 'tui');
    expect(msg).toContain('新起干净会话');
    expect(msg).not.toContain('会话已恢复');
  });

  it('resume receipt keeps the restored wording for headless dsh', () => {
    const msg = resumeSuccessMessage({ ds: { session: { cliId: 'dsh' } } }, 'dsh', 'zh');
    expect(msg).toContain('会话已恢复');
  });
});
