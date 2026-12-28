import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  approveAndClaimVcMeetingAction,
  beginVcMeetingAction,
  claimVcMeetingActionAttempt,
  claimVcMeetingApprovalCardAttempt,
  findVcMeetingAction,
  finishVcMeetingAction,
  finishVcMeetingApprovalCard,
  listVcMeetingActions,
  listVcMeetingActionScopes,
  markVcMeetingActionPendingApproval,
  reconcileVcMeetingActionsOnBoot,
  rejectVcMeetingAction,
  resolveVcMeetingActionApproval,
  type VcMeetingActionBeginInput,
  type VcMeetingActionRecord,
  type VcMeetingActionRef,
  type VcMeetingActionScope,
} from '../src/services/vc-meeting-action-store.js';
import { nodeTsRunnerPrefix } from './helpers/ts-runner.js';

const LISTENER = 'cli_listener';
const MEETING = 'meeting-1';
const isPosix = process.platform !== 'win32';

function action(overrides: Partial<VcMeetingActionBeginInput> = {}): VcMeetingActionBeginInput {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    memberId: 'member-speaker',
    memberEpoch: 2,
    agentAppId: 'cli_agent',
    ownerGeneration: 7,
    source: { kind: 'delivery', key: 'vc_delivery_123', deliverySeq: 9 },
    sink: 'meeting_text',
    actionSlot: 'primary',
    canonicalInput: { content: 'hello', format: 'text' },
    ...overrides,
  };
}

function expectRecord(result: ReturnType<typeof beginVcMeetingAction>): VcMeetingActionRecord {
  expect(result.kind).not.toBe('conflict');
  return (result as Extract<typeof result, { record: unknown }>).record;
}

function ref(record: VcMeetingActionRecord, overrides: Partial<VcMeetingActionRef> = {}): VcMeetingActionRef {
  return {
    listenerAppId: record.listenerAppId,
    meetingId: record.meetingId,
    actionId: record.actionId,
    inputHash: record.inputHash,
    ...overrides,
  };
}

function singleLedgerFile(dataDir: string): string {
  const actionDir = join(dataDir, 'vc-meeting-actions');
  const files = readdirSync(actionDir).filter((name) => name.endsWith('.json'));
  expect(files).toHaveLength(1);
  return join(actionDir, files[0]!);
}

// External on-disk format used by released v3.86.0–v3.95.0 ledgers. Keep this
// fixture independent from the current digest-based naming implementation.
function legacyLedgerFileName(scope: VcMeetingActionScope): string {
  const token = (raw: string) => raw.replace(
    /[^A-Za-z0-9._-]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16)}`,
  );
  return `${token(scope.listenerAppId)}__${token(scope.meetingId)}.json`;
}

function moveSingleLedgerToLegacyName(
  dataDir: string,
  scope: VcMeetingActionScope,
): { currentFp: string; legacyFp: string } {
  const currentFp = singleLedgerFile(dataDir);
  const legacyFp = join(dataDir, 'vc-meeting-actions', legacyLedgerFileName(scope));
  renameSync(currentFp, legacyFp);
  return { currentFp, legacyFp };
}

describe('vc meeting action store hardening', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-vc-action-hardening-'));
    dir = join(root, 'data');
    mkdirSync(dir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('symlink, non-regular file, and directory safety', () => {
    it.skipIf(!isPosix)('fails closed when vc-meeting-actions directory is a symlink and does not touch external dir', () => {
      const outsideDir = join(root, 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(dir, 'vc-meeting-actions'));

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/directory is unsafe/);
      expect(() => findVcMeetingAction(dir, scope, 'vca_any')).toThrow(/directory is unsafe/);
      expect(() => listVcMeetingActions(dir, scope)).toThrow(/directory is unsafe/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/directory is unsafe/);
      expect(() => reconcileVcMeetingActionsOnBoot(dir, scope, 100)).toThrow(/directory is unsafe/);
      expect(readdirSync(outsideDir)).toEqual([]);
    });

    it.skipIf(!isPosix)('fails closed when vc-meeting-actions is a dangling symlink or regular file', () => {
      symlinkSync(join(root, 'nonexistent-dir'), join(dir, 'vc-meeting-actions'));
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/directory is unsafe/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/directory is unsafe/);

      rmSync(join(dir, 'vc-meeting-actions'), { force: true });
      writeFileSync(join(dir, 'vc-meeting-actions'), 'not a dir', 'utf8');
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/directory is unsafe/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/directory is unsafe/);
    });

    it.skipIf(!isPosix)('fails closed when target ledger path is a symlink to an external file without overwriting it', () => {
      // Discover the deterministic ledger filename by creating in a probe dir first.
      const probeDir = join(root, 'probe');
      mkdirSync(probeDir, { recursive: true });
      const created = expectRecord(beginVcMeetingAction(probeDir, action(), 100));
      const ledgerName = readdirSync(join(probeDir, 'vc-meeting-actions')).find((n) => n.endsWith('.json'))!;

      const outsideFile = join(root, 'outside-secret.txt');
      writeFileSync(outsideFile, 'DO_NOT_OVERWRITE', 'utf8');
      chmodSync(outsideFile, 0o644);

      const actionDir = join(dir, 'vc-meeting-actions');
      mkdirSync(actionDir, { recursive: true, mode: 0o700 });
      symlinkSync(outsideFile, join(actionDir, ledgerName));

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/unreadable|unsafe/);
      expect(() => findVcMeetingAction(dir, scope, created.actionId)).toThrow(/unreadable|unsafe/);
      expect(() => listVcMeetingActions(dir, scope)).toThrow(/unreadable|unsafe/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/unreadable|unsafe/);
      expect(() => reconcileVcMeetingActionsOnBoot(dir, scope, 100)).toThrow(/unreadable|unsafe/);
      expect(() => claimVcMeetingActionAttempt(dir, ref(created), 110)).toThrow(/unreadable|unsafe/);

      expect(readFileSync(outsideFile, 'utf8')).toBe('DO_NOT_OVERWRITE');
      expect(statSync(outsideFile).mode & 0o777).toBe(0o644);
    });

    it.skipIf(!isPosix)('fails closed on a dangling symlink at the target ledger path instead of treating it as absent', () => {
      const probeDir = join(root, 'probe-dangling');
      mkdirSync(probeDir, { recursive: true });
      const created = expectRecord(beginVcMeetingAction(probeDir, action(), 100));
      const ledgerName = readdirSync(join(probeDir, 'vc-meeting-actions')).find((n) => n.endsWith('.json'))!;

      const actionDir = join(dir, 'vc-meeting-actions');
      mkdirSync(actionDir, { recursive: true, mode: 0o700 });
      const danglingTarget = join(root, 'never-created.json');
      symlinkSync(danglingTarget, join(actionDir, ledgerName));

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      expect(() => findVcMeetingAction(dir, scope, created.actionId)).toThrow(/unreadable|unsafe/);
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/unreadable|unsafe/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/unreadable|unsafe/);
      expect(() => statSync(danglingTarget)).toThrow();
    });

    it.skipIf(!isPosix)('fails closed without blocking when target ledger path is a directory or FIFO', () => {
      const probeDir = join(root, 'probe-special');
      mkdirSync(probeDir, { recursive: true });
      const created = expectRecord(beginVcMeetingAction(probeDir, action(), 100));
      const ledgerName = readdirSync(join(probeDir, 'vc-meeting-actions')).find((n) => n.endsWith('.json'))!;

      const actionDir = join(dir, 'vc-meeting-actions');
      mkdirSync(actionDir, { recursive: true, mode: 0o700 });
      const fp = join(actionDir, ledgerName);
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };

      // Directory masquerading as a .json ledger
      mkdirSync(fp);
      expect(() => findVcMeetingAction(dir, scope, created.actionId)).toThrow(/unreadable|not a regular file/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/unreadable|not a regular file/);
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/unreadable|not a regular file/);
      rmSync(fp, { recursive: true, force: true });

      // FIFO (named pipe) must fail closed immediately without blocking on open
      execFileSync('mkfifo', [fp]);
      expect(() => findVcMeetingAction(dir, scope, created.actionId)).toThrow(/unreadable|not a regular file/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/unreadable|not a regular file/);
      expect(() => beginVcMeetingAction(dir, action(), 100)).toThrow(/unreadable|not a regular file/);
    });
  });

  describe('injective bounded scope filenames', () => {
    it.each<[string, VcMeetingActionScope, VcMeetingActionScope]>([
      [
        'underscore boundary shift',
        { listenerAppId: 'app_', meetingId: 'm1' },
        { listenerAppId: 'app', meetingId: '_m1' },
      ],
      [
        'double underscore separator inside id',
        { listenerAppId: 'a', meetingId: 'b__c' },
        { listenerAppId: 'a__b', meetingId: 'c' },
      ],
      [
        'variable-width hex escape collision',
        { listenerAppId: 'app\n0', meetingId: 'm1' },
        { listenerAppId: 'app\u00a0', meetingId: 'm1' },
      ],
      [
        'punctuation-only scopes',
        { listenerAppId: '!!!', meetingId: '@@@' },
        { listenerAppId: '???', meetingId: '###' },
      ],
    ])('isolates colliding scopes: %s', (_label, scopeA, scopeB) => {
      const recA = expectRecord(beginVcMeetingAction(dir, action({
        ...scopeA,
        canonicalInput: { content: 'from-A' },
      }), 100));
      const recB = expectRecord(beginVcMeetingAction(dir, action({
        ...scopeB,
        canonicalInput: { content: 'from-B' },
      }), 101));

      const files = readdirSync(join(dir, 'vc-meeting-actions')).filter((n) => n.endsWith('.json'));
      expect(files).toHaveLength(2);
      expect(files[0]).not.toBe(files[1]);

      expect(findVcMeetingAction(dir, scopeA, recA.actionId)?.canonicalInput).toEqual({ content: 'from-A' });
      expect(findVcMeetingAction(dir, scopeB, recB.actionId)?.canonicalInput).toEqual({ content: 'from-B' });
      expect(claimVcMeetingActionAttempt(dir, ref(recA), 200)).toMatchObject({ kind: 'claimed' });
      expect(findVcMeetingAction(dir, scopeB, recB.actionId)?.status).toBe('requested');

      const scopes = listVcMeetingActionScopes(dir);
      expect(scopes).toHaveLength(2);
      expect(scopes).toContainEqual(scopeA);
      expect(scopes).toContainEqual(scopeB);
    });

    it('keeps ledger filenames bounded for very long scopes with non-ASCII characters', () => {
      const longScopeA: VcMeetingActionScope = {
        listenerAppId: `cli_${'监听器_'.repeat(50)}A`,
        meetingId: `mtg_${'会议/路径:'.repeat(40)}1`,
      };
      const longScopeB: VcMeetingActionScope = {
        listenerAppId: `cli_${'监听器_'.repeat(50)}B`,
        meetingId: `mtg_${'会议/路径:'.repeat(40)}1`,
      };

      const recA = expectRecord(beginVcMeetingAction(dir, action({ ...longScopeA }), 100));
      const recB = expectRecord(beginVcMeetingAction(dir, action({ ...longScopeB }), 101));

      const files = readdirSync(join(dir, 'vc-meeting-actions')).filter((n) => n.endsWith('.json'));
      expect(files).toHaveLength(2);
      for (const name of files) {
        expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(100);
      }

      expect(findVcMeetingAction(dir, longScopeA, recA.actionId)?.listenerAppId).toBe(longScopeA.listenerAppId);
      expect(findVcMeetingAction(dir, longScopeB, recB.actionId)?.listenerAppId).toBe(longScopeB.listenerAppId);
      expect(listVcMeetingActionScopes(dir)).toHaveLength(2);
    });

    it('fails closed when a ledger file is renamed to break scope-filename binding', () => {
      expectRecord(beginVcMeetingAction(dir, action(), 100));
      const fp = singleLedgerFile(dir);
      renameSync(fp, join(dir, 'vc-meeting-actions', 'renamed_tampered.json'));
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/binding\/schema mismatch/);
    });
  });

  describe('released legacy ledger filename compatibility', () => {
    it('reads, lists, migrates, and repeatedly reconciles a legacy ledger without rewriting its bytes', () => {
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      const requested = expectRecord(beginVcMeetingAction(dir, action(), 100));
      const attempting = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'legacy-attempting', deliverySeq: 10 },
      }), 110));
      expect(claimVcMeetingActionAttempt(dir, ref(attempting), 120)).toMatchObject({ kind: 'claimed' });
      const { currentFp, legacyFp } = moveSingleLedgerToLegacyName(dir, scope);
      const legacyBytes = readFileSync(legacyFp);
      const legacyStat = statSync(legacyFp);

      // Read-only callers accept the old name but leave migration to a locked writer.
      expect(findVcMeetingAction(dir, scope, requested.actionId)).toMatchObject({ status: 'requested' });
      expect(findVcMeetingAction(dir, scope, attempting.actionId)).toMatchObject({ status: 'attempting' });
      expect(listVcMeetingActions(dir, scope)).toHaveLength(2);
      expect(listVcMeetingActionScopes(dir)).toEqual([scope]);
      expect(existsSync(currentFp)).toBe(false);
      expect(readFileSync(legacyFp)).toEqual(legacyBytes);

      const firstBoot = reconcileVcMeetingActionsOnBoot(dir, scope, 200);
      expect(firstBoot.providerAttempts.map((item) => item.actionId)).toEqual([attempting.actionId]);
      expect(firstBoot.approvalCards).toEqual([]);
      expect(firstBoot.terminalizedUnknown).toEqual([]);
      expect(firstBoot.terminalizedExpired).toEqual([]);
      expect(existsSync(legacyFp)).toBe(false);
      expect(readFileSync(currentFp)).toEqual(legacyBytes);
      if (isPosix) {
        // A real rename preserves identity; an atomic-write rewrite would not.
        expect(statSync(currentFp).dev).toBe(legacyStat.dev);
        expect(statSync(currentFp).ino).toBe(legacyStat.ino);
      }

      const secondBoot = reconcileVcMeetingActionsOnBoot(dir, scope, 300);
      expect(secondBoot.providerAttempts.map((item) => item.actionId)).toEqual([attempting.actionId]);
      expect(secondBoot.terminalizedUnknown).toEqual([]);
      expect(secondBoot.terminalizedExpired).toEqual([]);
      expect(readFileSync(currentFp)).toEqual(legacyBytes);
      expect(beginVcMeetingAction(dir, action(), 400)).toMatchObject({
        kind: 'existing',
        record: { actionId: requested.actionId },
      });
      expect(listVcMeetingActions(dir, scope)).toHaveLength(2);
    });

    it('deduplicates coexisting legacy/current names and reconciles only the current state', () => {
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      const record = expectRecord(beginVcMeetingAction(dir, action(), 100));
      expect(claimVcMeetingActionAttempt(dir, ref(record), 110)).toMatchObject({ kind: 'claimed' });
      const currentFp = singleLedgerFile(dir);
      const legacyFp = join(dir, 'vc-meeting-actions', legacyLedgerFileName(scope));
      copyFileSync(currentFp, legacyFp);

      // The stale legacy copy still says attempting; current state is terminal.
      expect(finishVcMeetingAction(dir, ref(record), { status: 'succeeded' }, 120)).toMatchObject({
        kind: 'updated',
      });
      expect(listVcMeetingActionScopes(dir)).toEqual([scope]);
      const recovered = reconcileVcMeetingActionsOnBoot(dir, scope, 200);
      expect(recovered.providerAttempts).toEqual([]);
      expect(recovered.approvalCards).toEqual([]);
      expect(recovered.terminalizedUnknown).toEqual([]);
      expect(recovered.terminalizedExpired).toEqual([]);
      expect(findVcMeetingAction(dir, scope, record.actionId)).toMatchObject({ status: 'succeeded' });
      expect(existsSync(legacyFp)).toBe(true);
    });

    it('validates legacy file content against the requested scope despite historical name collisions', () => {
      const scopeA: VcMeetingActionScope = { listenerAppId: 'app_', meetingId: 'm1' };
      const scopeB: VcMeetingActionScope = { listenerAppId: 'app', meetingId: '_m1' };
      expect(legacyLedgerFileName(scopeA)).toBe(legacyLedgerFileName(scopeB));
      const record = expectRecord(beginVcMeetingAction(dir, action({ ...scopeA }), 100));
      moveSingleLedgerToLegacyName(dir, scopeA);

      expect(findVcMeetingAction(dir, scopeA, record.actionId)).toMatchObject({ actionId: record.actionId });
      expect(() => findVcMeetingAction(dir, scopeB, record.actionId)).toThrow(/binding\/schema mismatch/);
      expect(listVcMeetingActionScopes(dir)).toEqual([scopeA]);
    });

    it.each(['read-recheck', 'scan-retry', 'migrate-enoent'] as const)(
      'recovers when a concurrent legacy rename interleaves at %s',
      (mode) => {
        const { command, prefixArgs } = nodeTsRunnerPrefix();
        const fixture = fileURLToPath(new URL('./fixtures/vc-meeting-action-legacy-race.ts', import.meta.url));
        const stdout = execFileSync(command, [...prefixArgs, fixture, mode], {
          encoding: 'utf8',
          timeout: 20_000,
        });
        expect(JSON.parse(stdout)).toEqual({ mode, recovered: true });
      },
    );
  });

  describe('prototype-chain key confusion protection', () => {
    it.each(['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'])(
      'does not resolve Object.prototype property %s as an action record',
      (protoKey) => {
        const record = expectRecord(beginVcMeetingAction(dir, action(), 100));
        const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };

        expect(findVcMeetingAction(dir, scope, protoKey)).toBeUndefined();

        const badRef: VcMeetingActionRef = {
          listenerAppId: LISTENER,
          meetingId: MEETING,
          actionId: protoKey,
          inputHash: record.inputHash,
        };
        expect(claimVcMeetingActionAttempt(dir, badRef, 200)).toEqual({
          kind: 'conflict',
          reason: 'not_found',
        });
        expect(markVcMeetingActionPendingApproval(dir, badRef, 200)).toEqual({
          kind: 'conflict',
          reason: 'not_found',
        });
        expect(finishVcMeetingAction(dir, badRef, { status: 'succeeded' }, 200)).toEqual({
          kind: 'conflict',
          reason: 'not_found',
        });
        expect(rejectVcMeetingAction(dir, badRef, { errorCode: 'denied' }, 200)).toEqual({
          kind: 'conflict',
          reason: 'not_found',
        });
      },
    );

    it('fails closed if an on-disk ledger injects an own __proto__ key into actions', () => {
      expectRecord(beginVcMeetingAction(dir, action(), 100));
      const fp = singleLedgerFile(dir);
      const raw = readFileSync(fp, 'utf8');
      const injected = raw.replace('"actions": {', '"actions": { "__proto__": { "tampered": true },');
      writeFileSync(fp, injected, 'utf8');

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      expect(() => findVcMeetingAction(dir, scope, '__proto__')).toThrow(/invalid action record|action/);
      expect(() => listVcMeetingActions(dir, scope)).toThrow(/invalid action record|action/);
      expect(() => listVcMeetingActionScopes(dir)).toThrow(/invalid action record|action/);
    });
  });

  describe('boot reconcile completeness and deterministic ordering', () => {
    it('reports expired actions caused by failed or unknown approval cards in terminalizedExpired', () => {
      const failedCardAction = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'delivery-card-failed', deliverySeq: 1 },
      }), 200));
      const unknownCardAction = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'delivery-card-unknown', deliverySeq: 2 },
      }), 100));

      for (const [rec, cardStatus] of [
        [failedCardAction, 'failed'],
        [unknownCardAction, 'unknown'],
      ] as const) {
        expect(markVcMeetingActionPendingApproval(dir, ref(rec), 210)).toMatchObject({ kind: 'updated' });
        expect(claimVcMeetingApprovalCardAttempt(dir, ref(rec), 220)).toMatchObject({ kind: 'claimed' });
        expect(finishVcMeetingApprovalCard(dir, ref(rec), {
          status: cardStatus,
          errorCode: `lark_${cardStatus}`,
        }, 230)).toMatchObject({ kind: 'updated' });
      }

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      const reconciled = reconcileVcMeetingActionsOnBoot(dir, scope, 500);

      expect(reconciled.approvalCards).toEqual([]);
      expect(reconciled.providerAttempts).toEqual([]);
      expect(reconciled.terminalizedUnknown).toEqual([]);
      // Ordered deterministically by createdAt asc (100 before 200)
      expect(reconciled.terminalizedExpired).toMatchObject([
        {
          actionId: unknownCardAction.actionId,
          status: 'expired',
          errorCode: 'approval_card_unknown',
          finishedAt: 500,
          updatedAt: 500,
        },
        {
          actionId: failedCardAction.actionId,
          status: 'expired',
          errorCode: 'approval_card_failed',
          finishedAt: 500,
          updatedAt: 500,
        },
      ]);

      expect(findVcMeetingAction(dir, scope, failedCardAction.actionId)).toMatchObject({
        status: 'expired',
        errorCode: 'approval_card_failed',
        finishedAt: 500,
      });
      expect(findVcMeetingAction(dir, scope, unknownCardAction.actionId)).toMatchObject({
        status: 'expired',
        errorCode: 'approval_card_unknown',
        finishedAt: 500,
      });

      // Second boot reconcile is idempotent
      expect(reconcileVcMeetingActionsOnBoot(dir, scope, 600).terminalizedExpired).toEqual([]);
    });

    it('returns providerAttempts and approvalCards in deterministic createdAt/actionId order', () => {
      const later = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'later', deliverySeq: 2 },
      }), 300));
      const earlier = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'earlier', deliverySeq: 1 },
      }), 100));
      const middle = expectRecord(beginVcMeetingAction(dir, action({
        source: { kind: 'delivery', key: 'middle', deliverySeq: 3 },
      }), 200));

      claimVcMeetingActionAttempt(dir, ref(later), 310);
      claimVcMeetingActionAttempt(dir, ref(earlier), 110);
      claimVcMeetingActionAttempt(dir, ref(middle), 210);

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      const reconciled = reconcileVcMeetingActionsOnBoot(dir, scope, 400);
      expect(reconciled.providerAttempts.map((item) => item.actionId)).toEqual([
        earlier.actionId,
        middle.actionId,
        later.actionId,
      ]);
    });
  });

  describe('bidirectional state-machine structural invariants', () => {
    function tamperAndExpectReject(
      prepare: (rec: VcMeetingActionRecord) => void,
      mutate: (record: any) => void,
    ): void {
      const rec = expectRecord(beginVcMeetingAction(dir, action(), 100));
      prepare(rec);
      const fp = singleLedgerFile(dir);
      const state = JSON.parse(readFileSync(fp, 'utf8'));
      mutate(state.actions[rec.actionId]);
      writeFileSync(fp, JSON.stringify(state, null, 2), 'utf8');

      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };
      expect(() => findVcMeetingAction(dir, scope, rec.actionId)).toThrow(/action|approval card|invalid/);
      expect(() => listVcMeetingActions(dir, scope)).toThrow(/action|approval card|invalid/);
      expect(() => claimVcMeetingActionAttempt(dir, ref(rec), 500)).toThrow(/action|approval card|invalid/);
    }

    it('rejects requested action carrying attemptCount, attemptedAt, or finishedAt', () => {
      tamperAndExpectReject(() => {}, (r) => { r.attemptCount = 1; r.attemptedAt = 110; });
    });

    it('rejects requested action carrying finishedAt', () => {
      tamperAndExpectReject(() => {}, (r) => { r.finishedAt = 120; });
    });

    it('rejects pendingApproval action carrying attempt evidence or finishedAt', () => {
      tamperAndExpectReject(
        (rec) => { markVcMeetingActionPendingApproval(dir, ref(rec), 110); },
        (r) => { r.attemptCount = 1; r.attemptedAt = 115; },
      );
    });

    it('rejects approved action missing approvalCard or carrying attempt evidence', () => {
      tamperAndExpectReject(
        (rec) => {
          markVcMeetingActionPendingApproval(dir, ref(rec), 110);
          resolveVcMeetingActionApproval(dir, ref(rec), 'approved', {}, 120);
        },
        (r) => { delete r.approvalCard; },
      );
    });

    it('rejects attempting action carrying finishedAt', () => {
      tamperAndExpectReject(
        (rec) => { claimVcMeetingActionAttempt(dir, ref(rec), 110); },
        (r) => { r.finishedAt = 120; },
      );
    });

    it.each(['succeeded', 'failed', 'unknown'] as const)(
      'rejects post-attempt terminal status %s missing attemptCount or attemptedAt',
      (terminalStatus) => {
        tamperAndExpectReject(
          (rec) => {
            claimVcMeetingActionAttempt(dir, ref(rec), 110);
            finishVcMeetingAction(dir, ref(rec), { status: terminalStatus }, 120);
          },
          (r) => {
            r.attemptCount = 0;
            delete r.attemptedAt;
          },
        );
      },
    );

    it.each(['rejected', 'expired'] as const)(
      'rejects pre-attempt terminal status %s carrying attemptCount or attemptedAt',
      (terminalStatus) => {
        tamperAndExpectReject(
          (rec) => {
            markVcMeetingActionPendingApproval(dir, ref(rec), 110);
            resolveVcMeetingActionApproval(dir, ref(rec), terminalStatus, {}, 120);
          },
          (r) => {
            r.attemptCount = 1;
            r.attemptedAt = 115;
          },
        );
      },
    );

    it('rejects requested or attempting approvalCard carrying finishedAt or non-plain-object approvalCard', () => {
      tamperAndExpectReject(
        (rec) => { markVcMeetingActionPendingApproval(dir, ref(rec), 110); },
        (r) => { r.approvalCard.finishedAt = 120; },
      );
    });

    it('rejects attempting approvalCard carrying finishedAt', () => {
      tamperAndExpectReject(
        (rec) => {
          markVcMeetingActionPendingApproval(dir, ref(rec), 110);
          claimVcMeetingApprovalCardAttempt(dir, ref(rec), 115);
        },
        (r) => { r.approvalCard.finishedAt = 120; },
      );
    });

    it('rejects null or non-object approvalCard', () => {
      tamperAndExpectReject(
        (rec) => { markVcMeetingActionPendingApproval(dir, ref(rec), 110); },
        (r) => { r.approvalCard = null; },
      );
    });

    it('clears stale errorCode when claimVcMeetingActionAttempt claims an approved record', () => {
      const rec = expectRecord(beginVcMeetingAction(dir, action(), 100));
      markVcMeetingActionPendingApproval(dir, ref(rec), 110);
      resolveVcMeetingActionApproval(dir, ref(rec), 'approved', { errorCode: 'prior_warning' }, 120);
      const claimed = claimVcMeetingActionAttempt(dir, ref(rec), 130);
      expect(claimed).toMatchObject({ kind: 'claimed', record: { status: 'attempting', attemptCount: 1 } });
      expect((claimed as Extract<typeof claimed, { record: unknown }>).record.errorCode).toBeUndefined();
    });
  });

  describe('timestamp and malformed top-level argument validation', () => {
    const badTimestamps = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      '100' as unknown as number,
      null as unknown as number,
    ];

    it.each(badTimestamps)('rejects invalid timestamp %s in beginVcMeetingAction without touching disk', (badNow) => {
      expect(beginVcMeetingAction(dir, action(), badNow)).toMatchObject({
        kind: 'conflict',
        reason: 'invalid',
      });
      expect(listVcMeetingActionScopes(dir)).toEqual([]);
    });

    it.each(badTimestamps)('rejects invalid timestamp %s in transitions without corrupting existing ledger', (badNow) => {
      const rec = expectRecord(beginVcMeetingAction(dir, action(), 100));
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };

      expect(claimVcMeetingActionAttempt(dir, ref(rec), badNow)).toEqual({
        kind: 'conflict',
        reason: 'invalid',
      });
      expect(markVcMeetingActionPendingApproval(dir, ref(rec), badNow)).toEqual({
        kind: 'conflict',
        reason: 'invalid',
      });
      expect(rejectVcMeetingAction(dir, ref(rec), { errorCode: 'denied' }, badNow)).toEqual({
        kind: 'conflict',
        reason: 'invalid',
      });

      // Existing ledger remains intact and readable
      expect(findVcMeetingAction(dir, scope, rec.actionId)).toMatchObject({
        status: 'requested',
        createdAt: 100,
        updatedAt: 100,
      });
      expect(listVcMeetingActionScopes(dir)).toEqual([scope]);
    });

    it.each(badTimestamps)('throws RangeError for invalid timestamp %s in reconcileVcMeetingActionsOnBoot', (badNow) => {
      const rec = expectRecord(beginVcMeetingAction(dir, action(), 100));
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };

      expect(() => reconcileVcMeetingActionsOnBoot(dir, scope, badNow)).toThrow(RangeError);
      expect(findVcMeetingAction(dir, scope, rec.actionId)).toMatchObject({
        status: 'requested',
        createdAt: 100,
        updatedAt: 100,
      });
    });

    it('handles null or non-plain-object top-level parameters safely without uncaught TypeError', () => {
      const rec = expectRecord(beginVcMeetingAction(dir, action(), 100));
      const scope: VcMeetingActionScope = { listenerAppId: LISTENER, meetingId: MEETING };

      for (const badObj of [null, undefined, [], 'str', 123] as any[]) {
        expect(beginVcMeetingAction(dir, badObj, 100)).toMatchObject({ kind: 'conflict', reason: 'invalid' });
        expect(claimVcMeetingActionAttempt(dir, badObj, 100)).toEqual({ kind: 'conflict', reason: 'invalid' });
        expect(markVcMeetingActionPendingApproval(dir, badObj, 100)).toEqual({ kind: 'conflict', reason: 'invalid' });
        expect(findVcMeetingAction(dir, badObj, rec.actionId)).toBeUndefined();
        expect(listVcMeetingActions(dir, badObj)).toEqual([]);
        expect(reconcileVcMeetingActionsOnBoot(dir, badObj, 100)).toEqual({
          providerAttempts: [],
          approvalCards: [],
          terminalizedUnknown: [],
          terminalizedExpired: [],
        });
      }

      for (const badOpts of [null, [], 'str', 123] as any[]) {
        expect(finishVcMeetingAction(dir, ref(rec), badOpts, 200)).toEqual({ kind: 'conflict', reason: 'invalid' });
        expect(finishVcMeetingApprovalCard(dir, ref(rec), badOpts, 200)).toEqual({ kind: 'conflict', reason: 'invalid' });
        expect(resolveVcMeetingActionApproval(dir, ref(rec), 'approved', badOpts, 200)).toEqual({
          kind: 'conflict',
          reason: 'invalid',
        });
        expect(approveAndClaimVcMeetingAction(dir, ref(rec), badOpts, 200)).toEqual({
          kind: 'conflict',
          reason: 'invalid',
        });
        expect(rejectVcMeetingAction(dir, ref(rec), badOpts, 200)).toEqual({ kind: 'conflict', reason: 'invalid' });
        expect(listVcMeetingActions(dir, scope, badOpts)).toEqual([]);
      }
    });
  });
});
