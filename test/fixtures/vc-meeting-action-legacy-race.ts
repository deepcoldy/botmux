import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginVcMeetingAction,
  findVcMeetingAction,
  listVcMeetingActionScopes,
  reconcileVcMeetingActionsOnBoot,
} from '../../src/services/vc-meeting-action-store.js';

const mode = process.argv[2];
assert.ok(mode === 'read-recheck' || mode === 'scan-retry' || mode === 'migrate-enoent');
const root = mkdtempSync(join(tmpdir(), `botmux-vc-legacy-${mode}-`));
const dataDir = join(root, 'data');
mkdirSync(dataDir, { recursive: true });
const scope = { listenerAppId: 'cli_listener', meetingId: 'meeting-1' };
const originalOpenSync = fs.openSync;
const originalRenameSync = fs.renameSync;
let intercepted = 0;
let result: { mode: string; recovered: boolean };
try {
  const created = beginVcMeetingAction(dataDir, {
    ...scope,
    memberId: 'member-speaker',
    memberEpoch: 2,
    agentAppId: 'cli_agent',
    ownerGeneration: 7,
    source: { kind: 'delivery', key: 'legacy-race', deliverySeq: 1 },
    sink: 'meeting_text',
    actionSlot: 'primary',
    canonicalInput: { content: 'hello' },
  }, 100);
  assert.equal(created.kind, 'created');
  const ledgerDir = join(dataDir, 'vc-meeting-actions');
  const currentName = readdirSync(ledgerDir).find((name) => name.endsWith('.json'));
  assert.ok(currentName);
  const currentPath = join(ledgerDir, currentName);
  const legacyPath = join(ledgerDir, 'cli_listener__meeting-1.json');
  renameSync(currentPath, legacyPath);

  fs.openSync = ((path: fs.PathLike, flags: fs.OpenMode, openMode?: fs.Mode | null) => {
    if (mode === 'read-recheck' && intercepted === 0 && String(path) === currentPath) {
      intercepted += 1;
      try {
        return originalOpenSync(path, flags, openMode);
      } catch (error) {
        // Simulate another process completing legacy→current migration after
        // the reader observed the current-path ENOENT.
        assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
        renameSync(legacyPath, currentPath);
        throw error;
      }
    }
    if (mode === 'scan-retry' && intercepted === 0 && String(path) === legacyPath) {
      intercepted += 1;
      // The first readdir has already returned legacyPath. Move it before the
      // scanner opens it, forcing a rescan that must discover currentPath.
      renameSync(legacyPath, currentPath);
    }
    return originalOpenSync(path, flags, openMode);
  }) as typeof fs.openSync;
  if (mode === 'migrate-enoent') {
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (intercepted === 0 && String(from) === legacyPath && String(to) === currentPath) {
        intercepted += 1;
        // Another migrator wins first; this caller then observes the same ENOENT
        // that a losing rename would produce and must re-read the winner.
        originalRenameSync(from, to);
        const error = new Error('simulated losing rename') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return originalRenameSync(from, to);
    }) as typeof fs.renameSync;
  }
  syncBuiltinESMExports();

  if (mode === 'read-recheck') {
    const found = findVcMeetingAction(dataDir, scope, created.record.actionId);
    assert.equal(found?.status, 'requested');
  } else if (mode === 'scan-retry') {
    assert.deepEqual(listVcMeetingActionScopes(dataDir), [scope]);
  } else {
    const recovered = reconcileVcMeetingActionsOnBoot(dataDir, scope, 200);
    assert.deepEqual(recovered, {
      providerAttempts: [],
      approvalCards: [],
      terminalizedUnknown: [],
      terminalizedExpired: [],
    });
    assert.equal(existsSync(legacyPath), false);
    assert.equal(existsSync(currentPath), true);
  }
  assert.equal(intercepted, 1);
  result = { mode, recovered: true };
} finally {
  fs.openSync = originalOpenSync;
  fs.renameSync = originalRenameSync;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(result));
