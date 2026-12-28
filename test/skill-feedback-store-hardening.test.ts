import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FeedbackWebhookDestination } from '../src/services/feedback-outbox.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { openDatabaseSync } from '../src/services/sqlite-compat.js';
import { tsEvalArgs } from './helpers/ts-runner.js';

const dirs: string[] = [];

function makeTempDir(prefix = 'botmux-feedback-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeDestination(id: string): FeedbackWebhookDestination {
  return {
    id,
    enabled: true,
    url: `https://${id}.example.test/hook`,
    eventTypes: ['turn.completed', 'feedback.revised'],
    secretRef: `secret-${id}`,
    timeoutMs: 1000,
  };
}

function makeTurnDeliveryInput(turnId: string, destinations: FeedbackWebhookDestination[] = []) {
  return {
    botAppId: 'app_harden',
    sessionId: 'session_harden',
    turnId,
    platform: 'lark',
    platformAppId: 'app_harden',
    platformMessageId: `msg_${turnId}`,
    chatId: 'chat_harden',
    content: `answer-${turnId}`,
    cardMode: 'feedback' as const,
    status: 'delivered' as const,
    webhookDestinations: destinations,
  };
}

async function spawnLockHolder(dbPath: string, sqlBeforeCommit: string, holdMs: number): Promise<{ ready: Promise<void>; done: Promise<void> }> {
  const script = `
    const dbPath = process.argv[1];
    const sqlBeforeCommit = process.argv[2];
    const holdMs = Number(process.argv[3]);
    const isBun = typeof Bun !== 'undefined';
    let db;
    if (isBun) {
      const { Database } = await import('bun:sqlite');
      db = new Database(dbPath);
    } else {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbPath);
    }
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec('BEGIN IMMEDIATE;');
    process.stdout.write('LOCKED\\n');
    await new Promise(resolve => setTimeout(resolve, holdMs));
    if (sqlBeforeCommit) db.exec(sqlBeforeCommit);
    db.exec('COMMIT;');
    db.close();
  `;
  const { command, args } = tsEvalArgs(script);
  const child = spawn(
    command,
    [...args, dbPath, sqlBeforeCommit, String(holdMs)],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });

  const ready = new Promise<void>((resolve, reject) => {
    let stdout = '';
    const onData = (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('LOCKED')) {
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.once('exit', code => {
      if (!stdout.includes('LOCKED')) {
        reject(new Error(`lock holder exited before locking (code=${code}): ${stderr}`));
      }
    });
  });

  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`lock holder failed (code=${code}): ${stderr}`));
    });
  });

  return { ready, done };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SkillFeedbackStore path & symlink hardening', () => {
  it('rejects empty, whitespace-only, NUL-containing, file, and dangling-symlink dataDir values', async () => {
    const baseDir = makeTempDir();
    const regularFile = join(baseDir, 'not-a-dir');
    writeFileSync(regularFile, 'plain-file');
    const danglingDirLink = join(baseDir, 'dangling-dir-link');
    symlinkSync(join(baseDir, 'does-not-exist'), danglingDirLink);

    for (const invalid of ['', '   \t\n ', `${baseDir}\0evil`, regularFile, danglingDirLink]) {
      await expect(SkillFeedbackStore.open(invalid)).rejects.toThrow('skill_feedback_unsafe_path');
    }
  });

  it('creates missing dataDir with 0700 mode and normalizes symlinked ancestor paths', async () => {
    const baseDir = makeTempDir();
    const realTarget = join(baseDir, 'real-root');
    mkdirSync(realTarget, { recursive: true });
    const aliasLink = join(baseDir, 'alias-root');
    symlinkSync(realTarget, aliasLink);

    const nestedViaLink = join(aliasLink, 'nested', 'feedback-data');
    const store = await SkillFeedbackStore.open(nestedViaLink);
    try {
      const normalizedNested = realpathSync(nestedViaLink);
      expect(store.path).toBe(join(normalizedNested, 'botmux-feedback.sqlite'));
      if (process.platform !== 'win32') {
        expect(statSync(normalizedNested).mode & 0o777).toBe(0o700);
      }
    } finally {
      store.close();
    }
  });

  it.each(['', '-wal', '-shm', '-journal'])(
    'rejects symlinked %s file before opening SQLite and leaves external target untouched',
    async (suffix) => {
      const dataDir = makeTempDir();
      const victimDir = makeTempDir('botmux-feedback-victim-');
      const victimFile = join(victimDir, 'victim.txt');
      writeFileSync(victimFile, 'DO_NOT_TOUCH');

      const symlinkPath = join(dataDir, `botmux-feedback.sqlite${suffix}`);
      symlinkSync(victimFile, symlinkPath);

      await expect(SkillFeedbackStore.open(dataDir)).rejects.toThrow('skill_feedback_unsafe_path');
      expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_TOUCH');
    },
  );

  it.each(['', '-wal', '-shm', '-journal'])(
    'rejects dangling symlink and non-regular directory at %s',
    async (suffix) => {
      const dataDirForDangling = makeTempDir();
      const ghostTarget = join(dataDirForDangling, 'ghost-target');
      symlinkSync(ghostTarget, join(dataDirForDangling, `botmux-feedback.sqlite${suffix}`));
      await expect(SkillFeedbackStore.open(dataDirForDangling)).rejects.toThrow('skill_feedback_unsafe_path');
      expect(existsSync(ghostTarget)).toBe(false);

      const dataDirForDir = makeTempDir();
      mkdirSync(join(dataDirForDir, `botmux-feedback.sqlite${suffix}`));
      await expect(SkillFeedbackStore.open(dataDirForDir)).rejects.toThrow('skill_feedback_unsafe_path');
    },
  );
});

describe('SkillFeedbackStore outbox claim, bounds, and OOM/race hardening', () => {
  it('rejects non-finite now/limit and blank claimToken without mutating pending rows', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    try {
      const baseTime = Date.parse('2026-09-01T00:00:00.000Z');
      for (let i = 0; i < 3; i++) {
        store.recordTurnTerminal({ botAppId: 'app_harden', sessionId: 'session_harden', turnId: `t_${i}`, status: 'completed', completedAt: '2026-09-01T00:00:00.000Z' });
        store.recordTurnDelivery(makeTurnDeliveryInput(`t_${i}`, [makeDestination('hook')]));
      }

      const invalidInputs = [
        { now: Number.NaN, limit: 1, claimToken: 'worker-1' },
        { now: Number.POSITIVE_INFINITY, limit: 1, claimToken: 'worker-1' },
        { now: baseTime, limit: Number.NaN, claimToken: 'worker-1' },
        { now: baseTime, limit: Number.POSITIVE_INFINITY, claimToken: 'worker-1' },
        { now: baseTime, limit: Number.NEGATIVE_INFINITY, claimToken: 'worker-1' },
        { now: baseTime, limit: 1, claimToken: '' },
        { now: baseTime, limit: 1, claimToken: '   \t ' },
      ];
      for (const bad of invalidInputs) {
        expect(() => store.claimFeedbackOutbox(bad)).toThrow('feedback_outbox_invalid_input');
      }

      expect(store.listFeedbackOutbox().every(row => row.status === 'pending' && row.attempts === 0)).toBe(true);
    } finally {
      store.close();
    }
  });

  it('truncates fractional limits and clamps finite limits to [1, 100]', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    try {
      const completedAt = '2026-09-01T00:00:00.000Z';
      const now = Date.parse(completedAt);
      for (let i = 0; i < 105; i++) {
        const turnId = `t_${String(i).padStart(3, '0')}`;
        store.recordTurnTerminal({ botAppId: 'app_harden', sessionId: 'session_harden', turnId, status: 'completed', completedAt });
        store.recordTurnDelivery(makeTurnDeliveryInput(turnId, [makeDestination('hook')]));
      }

      const fractional = store.claimFeedbackOutbox({ now, limit: 1.9, claimToken: 'worker-frac' });
      expect(fractional).toHaveLength(1);

      const clampedMin = store.claimFeedbackOutbox({ now, limit: 0, claimToken: 'worker-min' });
      expect(clampedMin).toHaveLength(1);

      const clampedNeg = store.claimFeedbackOutbox({ now, limit: -10, claimToken: 'worker-neg' });
      expect(clampedNeg).toHaveLength(1);

      const clampedMax = store.claimFeedbackOutbox({ now, limit: 500, claimToken: 'worker-max' });
      expect(clampedMax).toHaveLength(100);

      const remaining = store.listFeedbackOutbox().filter(row => row.status === 'pending');
      expect(remaining).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it('returns only claimed rows without scanning unrelated historical outbox rows', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    const raw = await openDatabaseSync(store.path);
    try {
      const completedAt = '2026-09-01T00:00:00.000Z';
      const now = Date.parse(completedAt);
      // Seed an unrelated historical delivered row whose payload_json is unparseable.
      // A full-table scan via listFeedbackOutbox() would attempt JSON.parse on it and throw.
      raw.prepare(
        `INSERT INTO feedback_events(event_id,event_type,version,aggregate_id,payload_json,created_at) VALUES(?,?,?,?,?,?)`,
      ).run('evt_corrupt_history', 'turn.completed', 1, 'del_old', '{not-valid-json', completedAt);
      raw.prepare(
        `INSERT INTO feedback_outbox(outbox_id,event_id,destination_id,destination_json,status,attempts,next_attempt_at,created_at) VALUES(?,?,?,?,?,?,?,?)`,
      ).run('out_corrupt_history', 'evt_corrupt_history', 'hook', '{"id":"hook"}', 'delivered', 1, now, completedAt);

      // 0 due rows: fast path commits and returns [] without touching historical rows.
      expect(store.claimFeedbackOutbox({ now, limit: 10, claimToken: 'worker-empty' })).toEqual([]);

      // 1 valid due row: only that row is queried and mapped inside the transaction.
      store.recordTurnTerminal({ botAppId: 'app_harden', sessionId: 'session_harden', turnId: 'valid_turn', status: 'completed', completedAt });
      store.recordTurnDelivery(makeTurnDeliveryInput('valid_turn', [makeDestination('hook')]));

      const claimed = store.claimFeedbackOutbox({ now, limit: 10, claimToken: 'worker-valid' });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]).toMatchObject({
        status: 'inflight',
        attempts: 1,
        claimToken: 'worker-valid',
        destinationId: 'hook',
      });
    } finally {
      raw.close();
      store.close();
    }
  });

  it('rolls back outbox claim atomically if mapping a claimed row fails before COMMIT', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    const raw = await openDatabaseSync(store.path);
    try {
      const completedAt = '2026-09-01T00:00:00.000Z';
      const now = Date.parse(completedAt);
      raw.prepare(
        `INSERT INTO feedback_events(event_id,event_type,version,aggregate_id,payload_json,created_at) VALUES(?,?,?,?,?,?)`,
      ).run('evt_bad_pending', 'turn.completed', 1, 'del_bad', '{broken-json', completedAt);
      raw.prepare(
        `INSERT INTO feedback_outbox(outbox_id,event_id,destination_id,destination_json,status,attempts,next_attempt_at,created_at) VALUES(?,?,?,?,?,?,?,?)`,
      ).run('out_bad_pending', 'evt_bad_pending', 'hook', '{"id":"hook"}', 'pending', 0, now, completedAt);

      expect(() => store.claimFeedbackOutbox({ now, limit: 1, claimToken: 'worker-fail' })).toThrow();

      const after = raw.prepare(`SELECT status, attempts, claim_token FROM feedback_outbox WHERE outbox_id='out_bad_pending'`).get() as {
        status: string;
        attempts: number;
        claim_token: string | null;
      };
      expect(after).toEqual({ status: 'pending', attempts: 0, claim_token: null });
    } finally {
      raw.close();
      store.close();
    }
  });

  it('validates resetExpiredFeedbackOutboxClaims and rescheduleFeedbackOutbox inputs and truncates error text safely', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    const baselineTimeout = store.pragmas().busyTimeout;
    try {
      const completedAt = '2026-09-01T00:00:00.000Z';
      const now = Date.parse(completedAt);
      store.recordTurnTerminal({ botAppId: 'app_harden', sessionId: 'session_harden', turnId: 't_resched', status: 'completed', completedAt });
      store.recordTurnDelivery(makeTurnDeliveryInput('t_resched', [makeDestination('hook')]));
      const [claimed] = store.claimFeedbackOutbox({ now, limit: 1, claimToken: 'tok-1' });

      expect(() => store.resetExpiredFeedbackOutboxClaims(Number.NaN, 1000)).toThrow('feedback_outbox_invalid_input');
      expect(() => store.resetExpiredFeedbackOutboxClaims(now, Number.NaN)).toThrow('feedback_outbox_invalid_input');
      expect(() => store.resetExpiredFeedbackOutboxClaims(now, -1)).toThrow('feedback_outbox_invalid_input');
      expect(() => store.resetExpiredFeedbackOutboxClaims(Number.POSITIVE_INFINITY, 1000)).toThrow('feedback_outbox_invalid_input');
      expect(store.listFeedbackOutbox()[0].status).toBe('inflight');

      expect(() => store.rescheduleFeedbackOutbox(claimed.outboxId, 'tok-1', {
        now,
        nextAttemptAt: Number.NaN,
        error: 'oops',
      })).toThrow('feedback_outbox_invalid_input');
      expect(() => store.rescheduleFeedbackOutbox(claimed.outboxId, 'tok-1', {
        now,
        nextAttemptAt: Number.POSITIVE_INFINITY,
        error: 'oops',
      })).toThrow('feedback_outbox_invalid_input');

      // Handles missing/undefined runtime error without throwing TypeError.
      expect(store.rescheduleFeedbackOutbox(claimed.outboxId, 'tok-1', {
        now,
        nextAttemptAt: now + 100,
        error: undefined as unknown as string,
      })).toBe(true);
      expect(store.listFeedbackOutbox()[0].lastError).toBe('');

      // Re-claim and verify >500-char error is safely truncated to 500 chars.
      const [reclaimed] = store.claimFeedbackOutbox({ now: now + 100, limit: 1, claimToken: 'tok-2' });
      const longError = 'x'.repeat(800);
      expect(store.rescheduleFeedbackOutbox(reclaimed.outboxId, 'tok-2', {
        now: now + 100,
        nextAttemptAt: now + 200,
        error: longError,
      })).toBe(true);
      expect(store.listFeedbackOutbox()[0].lastError).toHaveLength(500);

      // Restores busy_timeout after invalid input through tryClaimFeedbackOutbox.
      expect(() => store.tryClaimFeedbackOutbox({ now: Number.NaN, limit: 1, claimToken: 'tok' })).toThrow('feedback_outbox_invalid_input');
      expect(store.pragmas().busyTimeout).toBe(baselineTimeout);
    } finally {
      store.close();
    }
  });
});

describe('SkillFeedbackStore schema concurrency, safe rollback, and busy_timeout guards', () => {
  it('rejects negative user_version on open without touching existing data', async () => {
    const dir = makeTempDir();
    const raw = await openDatabaseSync(join(dir, 'botmux-feedback.sqlite'));
    raw.exec(`CREATE TABLE sentinel(v TEXT); INSERT INTO sentinel VALUES('keep'); PRAGMA user_version=-1;`);
    raw.close();

    await expect(SkillFeedbackStore.open(dir)).rejects.toThrow('skill_feedback_schema_invalid:version_-1');

    const verify = await openDatabaseSync(join(dir, 'botmux-feedback.sqlite'));
    try {
      expect((verify.prepare('SELECT v FROM sentinel').get() as { v: string }).v).toBe('keep');
    } finally {
      verify.close();
    }
  });

  it('re-validates user_version inside migrateStep write lock when another process upgrades to a newer schema', async () => {
    const dir = makeTempDir();
    const initial = await SkillFeedbackStore.open(dir);
    const dbPath = initial.path;
    initial.close();

    // Downgrade user_version to 9 while keeping all v10 tables in WAL mode so
    // open() enters runMigrations() and blocks on migrateStep's BEGIN IMMEDIATE.
    const raw = await openDatabaseSync(dbPath);
    raw.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=9;');
    raw.close();

    const holder = await spawnLockHolder(dbPath, 'PRAGMA user_version=11;', 250);
    await holder.ready;
    try {
      await expect(SkillFeedbackStore.open(dir)).rejects.toThrow('skill_feedback_schema_newer:11');
    } finally {
      await holder.done;
    }
  });

  it('re-validates user_version inside migrateStep write lock when another process writes a negative version', async () => {
    const dir = makeTempDir();
    const initial = await SkillFeedbackStore.open(dir);
    const dbPath = initial.path;
    initial.close();

    const raw = await openDatabaseSync(dbPath);
    raw.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=9;');
    raw.close();

    const holder = await spawnLockHolder(dbPath, 'PRAGMA user_version=-2;', 250);
    await holder.ready;
    try {
      await expect(SkillFeedbackStore.open(dir)).rejects.toThrow('skill_feedback_schema_invalid:version_-2');
    } finally {
      await holder.done;
    }
  });

  it('preserves the original error when SQLite auto-rolls back a transaction (safeRollback)', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    const raw = await openDatabaseSync(store.path);
    try {
      // Seed a valid delivery for the recordFeedback test before adding triggers.
      const resp = store.createResponse({ interactionId: 'int_rb', content: 'ans' });
      store.createDelivery({ responseId: resp.responseId, platform: 'lark', platformAppId: 'app_rb', platformMessageId: 'msg_rb' });

      raw.exec(`
        CREATE TRIGGER force_delivery_rollback BEFORE INSERT ON deliveries
        WHEN NEW.platform_message_id = 'msg_trigger_rb'
        BEGIN SELECT RAISE(ROLLBACK, 'forced_delivery_rollback'); END;

        CREATE TRIGGER force_terminal_rollback BEFORE INSERT ON turn_terminals
        WHEN NEW.turn_id = 'turn_trigger_rb'
        BEGIN SELECT RAISE(ROLLBACK, 'forced_terminal_rollback'); END;

        CREATE TRIGGER force_feedback_rollback BEFORE INSERT ON feedback_revisions
        WHEN NEW.callback_key = 'cb_trigger_rb'
        BEGIN SELECT RAISE(ROLLBACK, 'forced_feedback_rollback'); END;
      `);

      expect(() => store.recordTurnDelivery({
        ...makeTurnDeliveryInput('turn_del_rb'),
        platformMessageId: 'msg_trigger_rb',
      })).toThrow('forced_delivery_rollback');

      expect(() => store.recordTurnTerminal({
        botAppId: 'app_harden',
        sessionId: 'session_harden',
        turnId: 'turn_trigger_rb',
        status: 'completed',
      })).toThrow('forced_terminal_rollback');

      expect(() => store.recordFeedback({
        platform: 'lark',
        platformAppId: 'app_rb',
        platformMessageId: 'msg_rb',
        operatorSubjectId: 'op_1',
        result: 'helpful',
        callbackKey: 'cb_trigger_rb',
      })).toThrow('forced_feedback_rollback');
    } finally {
      raw.close();
      store.close();
    }
  });

  it('installs the feedback event stream lazily under write-lock contention without duplicate work', async () => {
    const dir = makeTempDir();
    const writer = await SkillFeedbackStore.open(dir);
    const reader = await SkillFeedbackStore.open(dir);
    const baselineTimeout = reader.pragmas().busyTimeout;
    try {
      writer.recordTurnTerminal({
        botAppId: 'app_harden',
        sessionId: 'session_harden',
        turnId: 'stream_turn_1',
        status: 'completed',
        completedAt: '2026-09-01T00:00:00.000Z',
      });
      writer.recordTurnDelivery(makeTurnDeliveryInput('stream_turn_1'));

      // Another process holds the write lock while also installing the stream schema.
      const installSql = `
        CREATE TABLE IF NOT EXISTS feedback_event_stream(
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE REFERENCES feedback_events(event_id)
        );
        INSERT OR IGNORE INTO feedback_event_stream(event_id)
          SELECT event_id FROM feedback_events ORDER BY rowid;
        CREATE TRIGGER IF NOT EXISTS feedback_event_stream_insert AFTER INSERT ON feedback_events BEGIN
          INSERT OR IGNORE INTO feedback_event_stream(event_id) VALUES(NEW.event_id);
        END;
      `;
      const holder = await spawnLockHolder(reader.path, installSql, 200);
      await holder.ready;
      try {
        // Fast-fail this tick instead of replaying the migration helper's
        // blocking retries; the cursor is unchanged so the next tick re-reads.
        const t0 = Date.now();
        const skipped = reader.readFeedbackEventsAfter({ after: 0, limit: 10 });
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(skipped).toEqual([]);
        expect(reader.pragmas().busyTimeout).toBe(baselineTimeout);
      } finally {
        await holder.done;
      }

      // After the lock is released the in-lock double-check sees the trigger
      // and the read succeeds without running the schema DDL again.
      const events = reader.readFeedbackEventsAfter({ after: 0, limit: 10 });
      expect(events).toHaveLength(1);
      expect(events[0].event.data.turnId).toBe('stream_turn_1');
      expect(reader.integrityCheck()).toEqual({ integrity: 'ok', foreignKeys: [] });
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('does not block the event loop with retries under a sustained write lock when lazily installing the stream', async () => {
    const dir = makeTempDir();
    const reader = await SkillFeedbackStore.open(dir);
    const baselineTimeout = reader.pragmas().busyTimeout;
    try {
      // The holder keeps the write lock far longer than a single busy_timeout.
      // A ten-attempt retry loop would block ~50s; fast-fail must return in ms.
      const holder = await spawnLockHolder(reader.path, '', 6000);
      await holder.ready;
      try {
        const t0 = Date.now();
        const skipped = reader.readFeedbackEventsAfter({ after: 0, limit: 10 });
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeLessThan(1000);
        expect(skipped).toEqual([]);
        expect(reader.pragmas().busyTimeout).toBe(baselineTimeout);
      } finally {
        await holder.done;
      }

      // Next tick installs the stream once the lock is free.
      const installed = reader.readFeedbackEventsAfter({ after: 0, limit: 10 });
      expect(installed).toEqual([]);
      const raw = await openDatabaseSync(reader.path);
      try {
        const trigger = raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='feedback_event_stream_insert'").get();
        expect(trigger).toBeTruthy();
      } finally {
        raw.close();
      }
    } finally {
      reader.close();
    }
  }, 20000);

  it('does not mask primary errors in tryRecordTurnTerminal when finally restores busy_timeout on a closed handle', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    try {
      expect(() => store.tryRecordTurnTerminal(
        { botAppId: 'app_harden', sessionId: 'session_harden', turnId: 't_close', status: 'completed' },
        () => {
          store.close();
          throw new Error('primary_resolver_failure');
        },
      )).toThrow('primary_resolver_failure');
    } finally {
      try { store.close(); } catch { /* already closed by resolver */ }
    }
  });

  it('restores the borrowed busy_timeout after tryRecordTurnTerminal contention and business errors', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    const baselineTimeout = store.pragmas().busyTimeout;
    try {
      store.recordTurnTerminal({ botAppId: 'app_harden', sessionId: 'session_harden', turnId: 't_conflict', status: 'completed' });
      expect(() => store.tryRecordTurnTerminal({
        botAppId: 'app_harden',
        sessionId: 'session_harden',
        turnId: 't_conflict',
        status: 'failed',
      })).toThrow('turn_terminal_status_conflict');
      expect(store.pragmas().busyTimeout).toBe(baselineTimeout);

      const holder = await spawnLockHolder(store.path, '', 250);
      await holder.ready;
      try {
        const busyResult = store.tryRecordTurnTerminal({
          botAppId: 'app_harden',
          sessionId: 'session_harden',
          turnId: 't_busy',
          status: 'completed',
        });
        expect(busyResult).toEqual({ done: false, busy: true });
        expect(store.pragmas().busyTimeout).toBe(baselineTimeout);
      } finally {
        await holder.done;
      }
    } finally {
      store.close();
    }
  });
});

describe('SkillFeedbackStore feedbackCardTemplate zero-redundant-clone optimization', () => {
  it('returns undefined without cloning baseCard when botmux_feedback element is absent', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    try {
      let bodyGetterReads = 0;
      const hugeCard: Record<string, unknown> = {
        schema: '2.0',
        nonCloneableTop: () => 'should-never-be-cloned',
        body: {
          elements: [
            {
              tag: 'markdown',
              get content() {
                bodyGetterReads += 1;
                return 'massive answer';
              },
            },
          ],
        },
      };

      const resp = store.createResponse({ interactionId: 'int_no_fb', content: 'ans' });
      const delivery = store.createDelivery({
        responseId: resp.responseId,
        platform: 'lark',
        platformAppId: 'app_card',
        platformMessageId: 'msg_no_fb',
        baseCard: hugeCard,
      });
      expect(delivery.baseCard).toBeUndefined();
      expect(bodyGetterReads).toBe(0);
    } finally {
      store.close();
    }
  });

  it('clones only outer shell and feedback tail without touching or cloning stripped answer elements', async () => {
    const dir = makeTempDir();
    const store = await SkillFeedbackStore.open(dir);
    try {
      let strippedElementReads = 0;
      const strippedAnswerElement = {
        tag: 'markdown',
        nonCloneableFn: () => 'would-throw-DataCloneError-if-cloned',
        get content() {
          strippedElementReads += 1;
          return 'huge answer body that must not be cloned';
        },
      };
      const feedbackElement = { tag: 'column_set', element_id: 'botmux_feedback', columns: [{ tag: 'column' }] };
      const footerElement = { tag: 'div', element_id: 'botmux_footer', text: { tag: 'plain_text', content: 'footer' } };
      const baseCard: Record<string, unknown> = {
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: 'Card Title' } },
        body: {
          direction: 'vertical',
          elements: [strippedAnswerElement, feedbackElement, footerElement],
        },
      };

      const resp = store.createResponse({ interactionId: 'int_tail', content: 'ans' });
      const delivery = store.createDelivery({
        responseId: resp.responseId,
        platform: 'lark',
        platformAppId: 'app_card',
        platformMessageId: 'msg_tail',
        baseCard,
      });

      expect(strippedElementReads).toBe(0);
      expect(delivery.baseCard).toEqual({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: 'Card Title' } },
        body: {
          direction: 'vertical',
          elements: [feedbackElement, footerElement],
        },
      });
    } finally {
      store.close();
    }
  });
});
