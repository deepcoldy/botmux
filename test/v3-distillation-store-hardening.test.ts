import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  V3DistillationStoreError,
  acceptProposal,
  beginCommit,
  listActiveV3DistillationProposals,
  loadProposal,
  markCommitted,
  prepareProposal,
  publishProposal,
  rejectProposal,
  v3DistillationProposalDir,
  v3DistillationStoreRoot,
  type PrepareV3DistillationProposalInput,
} from '../src/workflows/v3/distillation-store.js';
import {
  V3_DISTILLATION_COMPILER_VERSION,
  type V3DistillationCompiledBodyV1,
} from '../src/workflows/v3/distillation-schema.js';
import { computeSavedWorkflowGateDigest } from '../src/workflows/v3/library-schema.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;
const SHA_C = `sha256:${'c'.repeat(64)}`;
const SHA_D = `sha256:${'d'.repeat(64)}`;
const SHA_E = `sha256:${'e'.repeat(64)}`;
const SHA_F = `sha256:${'f'.repeat(64)}`;
const WORKFLOW_ID = `wf_${'1'.repeat(32)}`;
const REVISION_ID = `rev_${'2'.repeat(64)}`;
const REVISION_HASH = `sha256:${'3'.repeat(64)}`;
const MISSING_PROPOSAL_ID = `dp_${'0'.repeat(32)}`;

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-v3-distill-hardening-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function prepareInput(requestKey = 'om_harden_1'): PrepareV3DistillationProposalInput {
  return {
    requestKey,
    compilerVersion: V3_DISTILLATION_COMPILER_VERSION,
    displayName: 'Hardening test workflow',
    replyTarget: { kind: 'thread', rootMessageId: requestKey },
    sourceIdentity: {
      runId: 'harden-260716-120000-abcd1234',
      runEnvelopeSha256: SHA_A,
      dagSha256: SHA_B,
      specSha256: SHA_C,
      botSnapshotsSha256: SHA_D,
      baselineRevisionSha256: SHA_E,
      ownerOpenId: 'ou_owner',
      larkAppId: 'cli_app',
      chatId: 'oc_chat',
    },
    now: new Date('2026-07-16T01:00:00.000Z'),
  };
}

function compiledBody(): V3DistillationCompiledBodyV1 {
  const dagTemplate = {
    schemaVersion: 2 as const,
    nodes: [{
      id: 'research',
      type: 'goal' as const,
      goal: 'Research ${params.topic}',
      bot: 'cli_research',
      depends: [],
      inputs: [],
      humanGate: null,
    }],
  };
  return {
    schemaVersion: 1,
    compilerVersion: V3_DISTILLATION_COMPILER_VERSION,
    baselineRevisionSha256: SHA_E,
    revisionDraft: {
      sourceRunId: 'harden-260716-120000-abcd1234',
      inputs: { topic: { type: 'string', required: true } },
      contextRefs: [],
      specTemplate: {
        schemaVersion: 1,
        title: 'Research report',
        requirement: 'Research ${params.topic}',
        nodes: [{
          sketchId: 'research',
          goal: 'Research ${params.topic}',
          input_needs: [],
          expected_outputs: ['report'],
          acceptance: 'complete',
          risk_gate: false,
          unknowns: [],
        }],
      },
      specStatus: 'current',
      dagTemplate,
      safety: {
        gateDigest: computeSavedWorkflowGateDigest(dagTemplate),
        sideEffects: [],
      },
    },
    replacements: [
      {
        path: '/dagTemplate/nodes/0/goal',
        startUtf8: 9,
        endUtf8: 16,
        literalSha256: SHA_F,
        replacement: '${params.topic}',
        paramName: 'topic',
        fieldCategory: 'goal',
      },
      {
        path: '/specTemplate/requirement',
        startUtf8: 9,
        endUtf8: 16,
        literalSha256: SHA_F,
        replacement: '${params.topic}',
        paramName: 'topic',
        fieldCategory: 'spec',
      },
    ],
    safeSummary: {
      parameters: [{
        name: 'topic',
        type: 'string',
        required: true,
        hasDefault: false,
        replacementCount: 2,
        fields: [{ nodeOrdinal: 1, field: 'goal' }],
      }],
      roundTripVerified: true,
      structuralFieldsUnchanged: true,
    },
  };
}

function prepareAndPublish(requestKey = 'om_harden_1') {
  const prepared = prepareProposal(dataDir, prepareInput(requestKey));
  return publishProposal(dataDir, prepared.prepared.proposalId, {
    compiled: compiledBody(),
    now: new Date('2026-07-16T01:01:00.000Z'),
  });
}

function actor(proposalHash: string) {
  return {
    proposalHash,
    operatorOpenId: 'ou_owner',
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    now: new Date('2026-07-16T01:02:00.000Z'),
  };
}

function expectStoreError(fn: () => unknown, code: string, forbiddenSubstrings: string[] = []): void {
  try {
    fn();
    throw new Error(`expected V3DistillationStoreError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(V3DistillationStoreError);
    expect((error as V3DistillationStoreError).code).toBe(code);
    for (const secret of forbiddenSubstrings) {
      expect((error as Error).message).not.toContain(secret);
    }
  }
}

function waitChild(
  child: ReturnType<typeof spawnTsEvalWithRepoImports>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('v3 distillation store hardening', () => {
  describe('dangling symlink fail-closed protection', () => {
    it.runIf(process.platform !== 'win32')(
      'rejects a dangling symlink at identity-index.json without bypassing IDENTITY_BUSY or overwriting the link',
      () => {
        const proposed = prepareAndPublish('om_accepted_lock');
        acceptProposal(dataDir, proposed.prepared.proposalId, actor(proposed.proposal!.proposalHash));

        const indexFile = join(v3DistillationStoreRoot(dataDir), 'identity-index.json');
        const missingTarget = join(dataDir, 'secret-nonexistent-index-target.json');
        unlinkSync(indexFile);
        symlinkSync(missingTarget, indexFile);

        expectStoreError(
          () => listActiveV3DistillationProposals(dataDir),
          'STORE_CORRUPT',
          ['secret-nonexistent-index-target'],
        );
        expectStoreError(
          () => prepareProposal(dataDir, prepareInput('om_bypass_attempt')),
          'STORE_CORRUPT',
          ['secret-nonexistent-index-target'],
        );
        // The dangling symlink must still be intact rather than silently replaced.
        expect(lstatSync(indexFile).isSymbolicLink()).toBe(true);
      },
    );

    it.runIf(process.platform !== 'win32')(
      'rejects dangling symlinks at proposals/<id>, prepared.json, proposal.json, and state.json',
      () => {
        // 1. Dangling symlink at proposal.json while state is still prepared (optional body path).
        const prepared = prepareProposal(dataDir, prepareInput('om_dangling_proposal'));
        const id = prepared.prepared.proposalId;
        const dir = v3DistillationProposalDir(dataDir, id);
        const propFile = join(dir, 'proposal.json');
        symlinkSync(join(dataDir, 'missing-proposal-secret.json'), propFile);

        expectStoreError(() => loadProposal(dataDir, id), 'STORE_CORRUPT', ['missing-proposal-secret']);
        expectStoreError(
          () => publishProposal(dataDir, id, { compiled: compiledBody() }),
          'STORE_CORRUPT',
          ['missing-proposal-secret'],
        );
        expect(lstatSync(propFile).isSymbolicLink()).toBe(true);
        unlinkSync(propFile);

        // 2. Dangling symlink at state.json.
        const stateFile = join(dir, 'state.json');
        const originalState = readFileSync(stateFile, 'utf8');
        unlinkSync(stateFile);
        symlinkSync(join(dataDir, 'missing-state-secret.json'), stateFile);
        expectStoreError(() => loadProposal(dataDir, id), 'STORE_CORRUPT', ['missing-state-secret']);
        expect(lstatSync(stateFile).isSymbolicLink()).toBe(true);
        unlinkSync(stateFile);
        writeFileSync(stateFile, originalState, { mode: 0o600 });

        // 3. Dangling symlink at prepared.json.
        const prepFile = join(dir, 'prepared.json');
        unlinkSync(prepFile);
        symlinkSync(join(dataDir, 'missing-prepared-secret.json'), prepFile);
        expectStoreError(() => loadProposal(dataDir, id), 'STORE_CORRUPT', ['missing-prepared-secret']);
        expect(lstatSync(prepFile).isSymbolicLink()).toBe(true);

        // 4. Dangling symlink at proposals/<id> directory itself.
        const poisonedId = `dp_${'a'.repeat(32)}`;
        const poisonedDir = v3DistillationProposalDir(dataDir, poisonedId);
        symlinkSync(join(dataDir, 'missing-dir-secret'), poisonedDir);
        expectStoreError(() => loadProposal(dataDir, poisonedId), 'STORE_CORRUPT', ['missing-dir-secret']);
        expectStoreError(
          () => publishProposal(dataDir, poisonedId, { compiled: compiledBody() }),
          'STORE_CORRUPT',
          ['missing-dir-secret'],
        );
        expect(lstatSync(poisonedDir).isSymbolicLink()).toBe(true);
      },
    );

    it.runIf(process.platform !== 'win32')(
      'does not silently overwrite a dangling state.json symlink during replacing recovery',
      () => {
        const first = prepareAndPublish('om_old_state_symlink');
        const second = prepareProposal(dataDir, {
          ...prepareInput('om_new_state_symlink'),
          displayName: 'Replacement workflow',
          now: new Date('2026-07-16T02:00:00.000Z'),
        });
        const secondStateFile = join(v3DistillationProposalDir(dataDir, second.prepared.proposalId), 'state.json');
        unlinkSync(secondStateFile);
        symlinkSync(join(dataDir, 'missing-recovery-state.json'), secondStateFile);
        writeFileSync(
          join(v3DistillationStoreRoot(dataDir), 'identity-index.json'),
          `${JSON.stringify({
            schemaVersion: 1,
            entries: {
              [first.prepared.liveKey]: {
                state: 'replacing',
                proposalId: second.prepared.proposalId,
                prepared: second.prepared,
                preparedAt: second.state.preparedAt,
                previousProposalId: first.prepared.proposalId,
              },
            },
          })}\n`,
          { mode: 0o600 },
        );

        expectStoreError(
          () => listActiveV3DistillationProposals(dataDir),
          'STORE_CORRUPT',
          ['missing-recovery-state'],
        );
        expect(lstatSync(secondStateFile).isSymbolicLink()).toBe(true);
      },
    );

    it.runIf(process.platform !== 'win32')(
      'rejects a dangling symlink at store root or proposals directory',
      () => {
        const root = v3DistillationStoreRoot(dataDir);
        symlinkSync(join(dataDir, 'missing-root-secret'), root);
        expectStoreError(
          () => listActiveV3DistillationProposals(dataDir),
          'STORE_CORRUPT',
          ['missing-root-secret'],
        );
        expect(lstatSync(root).isSymbolicLink()).toBe(true);
      },
    );
  });

  describe('bounded reads and permission boundaries', () => {
    it('reads valid multi-chunk JSON files (> 64 KiB) cleanly while rejecting oversized index and proposal files', () => {
      const proposed = prepareAndPublish('om_chunk_read');
      const indexFile = join(v3DistillationStoreRoot(dataDir), 'identity-index.json');
      const validIndexJson = readFileSync(indexFile, 'utf8').trim();
      // Pad with > 128 KiB of trailing spaces so readFdBoundedSync must assemble multiple 64 KiB chunks.
      writeFileSync(indexFile, `${validIndexJson}${' '.repeat(140 * 1024)}\n`, { mode: 0o600 });
      const active = listActiveV3DistillationProposals(dataDir);
      expect(active).toHaveLength(1);
      expect(active[0]?.prepared.proposalId).toBe(proposed.prepared.proposalId);

      // Exceed MAX_INDEX_BYTES (4 MiB).
      writeFileSync(indexFile, `${validIndexJson}${' '.repeat(4 * 1024 * 1024 + 64)}\n`, { mode: 0o600 });
      expectStoreError(() => listActiveV3DistillationProposals(dataDir), 'STORE_CORRUPT');
      expectStoreError(() => prepareProposal(dataDir, prepareInput('om_after_oversize')), 'STORE_CORRUPT');

      // Restore valid index, then exceed MAX_PRIVATE_JSON_BYTES (16 MiB) on proposal.json.
      writeFileSync(indexFile, `${validIndexJson}\n`, { mode: 0o600 });
      const propFile = join(v3DistillationProposalDir(dataDir, proposed.prepared.proposalId), 'proposal.json');
      const validPropJson = readFileSync(propFile, 'utf8').trim();
      writeFileSync(propFile, `${validPropJson}${' '.repeat(16 * 1024 * 1024 + 64)}\n`, { mode: 0o600 });
      expectStoreError(() => loadProposal(dataDir, proposed.prepared.proposalId), 'STORE_CORRUPT');
    });

    it.runIf(process.platform !== 'win32')(
      'rejects weakened directory (0755) and file (0644) permissions',
      () => {
        const proposed = prepareAndPublish('om_perms');
        const id = proposed.prepared.proposalId;
        const dir = v3DistillationProposalDir(dataDir, id);
        const indexFile = join(v3DistillationStoreRoot(dataDir), 'identity-index.json');

        chmodSync(indexFile, 0o644);
        expectStoreError(() => listActiveV3DistillationProposals(dataDir), 'STORE_CORRUPT');
        chmodSync(indexFile, 0o600);

        chmodSync(dir, 0o755);
        expectStoreError(() => loadProposal(dataDir, id), 'STORE_CORRUPT');
        chmodSync(dir, 0o700);
        expect(loadProposal(dataDir, id).state.state).toBe('proposed');
      },
    );
  });

  describe('crash recovery, terminal index self-healing, and error code accuracy', () => {
    it('returns PROPOSAL_NOT_FOUND (not STORE_CORRUPT) for non-existent valid proposalIds without creating directories', () => {
      prepareAndPublish('om_seed_store');
      const missingDir = v3DistillationProposalDir(dataDir, MISSING_PROPOSAL_ID);

      expectStoreError(() => loadProposal(dataDir, MISSING_PROPOSAL_ID), 'PROPOSAL_NOT_FOUND');
      expectStoreError(
        () => publishProposal(dataDir, MISSING_PROPOSAL_ID, { compiled: compiledBody() }),
        'PROPOSAL_NOT_FOUND',
      );
      expectStoreError(
        () => acceptProposal(dataDir, MISSING_PROPOSAL_ID, actor(SHA_A)),
        'PROPOSAL_NOT_FOUND',
      );
      expectStoreError(
        () => rejectProposal(dataDir, MISSING_PROPOSAL_ID, actor(SHA_A)),
        'PROPOSAL_NOT_FOUND',
      );
      expectStoreError(
        () => beginCommit(dataDir, MISSING_PROPOSAL_ID, {
          proposalHash: SHA_A,
          workflowId: WORKFLOW_ID,
          createdAt: '2026-07-16T01:03:00.000Z',
        }),
        'PROPOSAL_NOT_FOUND',
      );
      expectStoreError(
        () => markCommitted(dataDir, MISSING_PROPOSAL_ID, {
          proposalHash: SHA_A,
          workflowId: WORKFLOW_ID,
          revisionId: REVISION_ID,
        }),
        'PROPOSAL_NOT_FOUND',
      );
      expect(() => lstatSync(missingDir)).toThrow();
    });

    it('recovers a durable replacing intent directly during publishProposal when the new proposal directory does not exist yet', () => {
      const first = prepareAndPublish('om_old_crash_no_dir');
      const second = prepareProposal(dataDir, {
        ...prepareInput('om_new_crash_no_dir'),
        displayName: 'New workflow after crash',
        now: new Date('2026-07-16T02:00:00.000Z'),
      });
      // Simulate crash right after writing replacing intent: new dir not created and old proposal still proposed.
      rmSync(v3DistillationProposalDir(dataDir, second.prepared.proposalId), { recursive: true, force: true });
      writeFileSync(
        join(v3DistillationProposalDir(dataDir, first.prepared.proposalId), 'state.json'),
        `${JSON.stringify(first.state)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(v3DistillationStoreRoot(dataDir), 'identity-index.json'),
        `${JSON.stringify({
          schemaVersion: 1,
          entries: {
            [first.prepared.liveKey]: {
              state: 'replacing',
              proposalId: second.prepared.proposalId,
              prepared: second.prepared,
              preparedAt: second.state.preparedAt,
              previousProposalId: first.prepared.proposalId,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );

      const published = publishProposal(dataDir, second.prepared.proposalId, {
        compiled: compiledBody(),
        now: new Date('2026-07-16T02:05:00.000Z'),
      });
      expect(published.state.state).toBe('proposed');
      expect(published.prepared.proposalId).toBe(second.prepared.proposalId);
      expect(loadProposal(dataDir, first.prepared.proposalId).state).toMatchObject({
        state: 'superseded',
        supersededByProposalId: second.prepared.proposalId,
      });
    });

    it('recovers a durable replacing intent directly during publishProposal when the new proposal directory already exists', () => {
      const first = prepareAndPublish('om_old_crash_with_dir');
      const second = prepareProposal(dataDir, {
        ...prepareInput('om_new_crash_with_dir'),
        displayName: 'New workflow with dir',
        now: new Date('2026-07-16T02:00:00.000Z'),
      });
      writeFileSync(
        join(v3DistillationProposalDir(dataDir, first.prepared.proposalId), 'state.json'),
        `${JSON.stringify(first.state)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(v3DistillationStoreRoot(dataDir), 'identity-index.json'),
        `${JSON.stringify({
          schemaVersion: 1,
          entries: {
            [first.prepared.liveKey]: {
              state: 'replacing',
              proposalId: second.prepared.proposalId,
              prepared: second.prepared,
              preparedAt: second.state.preparedAt,
              previousProposalId: first.prepared.proposalId,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );

      const published = publishProposal(dataDir, second.prepared.proposalId, {
        compiled: compiledBody(),
        now: new Date('2026-07-16T02:06:00.000Z'),
      });
      expect(published.state.state).toBe('proposed');
      expect(loadProposal(dataDir, first.prepared.proposalId).state).toMatchObject({
        state: 'superseded',
        supersededByProposalId: second.prepared.proposalId,
      });
    });

    it('finishes a pending replacing supersession before handling acceptProposal on the superseded proposal', () => {
      const first = prepareAndPublish('om_old_accept_race');
      const second = prepareProposal(dataDir, {
        ...prepareInput('om_new_accept_race'),
        displayName: 'Superseding workflow',
        now: new Date('2026-07-16T02:00:00.000Z'),
      });
      writeFileSync(
        join(v3DistillationProposalDir(dataDir, first.prepared.proposalId), 'state.json'),
        `${JSON.stringify(first.state)}\n`,
        { mode: 0o600 },
      );
      writeFileSync(
        join(v3DistillationStoreRoot(dataDir), 'identity-index.json'),
        `${JSON.stringify({
          schemaVersion: 1,
          entries: {
            [first.prepared.liveKey]: {
              state: 'replacing',
              proposalId: second.prepared.proposalId,
              prepared: second.prepared,
              preparedAt: second.state.preparedAt,
              previousProposalId: first.prepared.proposalId,
            },
          },
        })}\n`,
        { mode: 0o600 },
      );

      expectStoreError(
        () => acceptProposal(dataDir, first.prepared.proposalId, actor(first.proposal!.proposalHash)),
        'STATE_CONFLICT',
      );
      expect(loadProposal(dataDir, first.prepared.proposalId).state).toMatchObject({
        state: 'superseded',
        supersededByProposalId: second.prepared.proposalId,
      });
    });

    it('self-heals stale active index entries left behind after committed or rejected terminal writes', () => {
      // Case 1: committed proposal still referenced as active in identity-index.json.
      const first = prepareAndPublish('om_terminal_committed');
      const firstId = first.prepared.proposalId;
      const firstHash = first.proposal!.proposalHash;
      acceptProposal(dataDir, firstId, actor(firstHash));
      beginCommit(dataDir, firstId, {
        proposalHash: firstHash,
        workflowId: WORKFLOW_ID,
        createdAt: '2026-07-16T01:03:00.000Z',
        now: new Date('2026-07-16T01:03:00.000Z'),
      });
      markCommitted(dataDir, firstId, {
        proposalHash: firstHash,
        workflowId: WORKFLOW_ID,
        revisionId: REVISION_ID,
        revisionContentHash: REVISION_HASH,
        now: new Date('2026-07-16T01:04:00.000Z'),
      });
      const indexFile = join(v3DistillationStoreRoot(dataDir), 'identity-index.json');
      writeFileSync(
        indexFile,
        `${JSON.stringify({
          schemaVersion: 1,
          entries: {
            [first.prepared.liveKey]: { state: 'active', proposalId: firstId },
          },
        })}\n`,
        { mode: 0o600 },
      );

      expect(listActiveV3DistillationProposals(dataDir)).toEqual([]);
      expect(JSON.parse(readFileSync(indexFile, 'utf8')).entries).toEqual({});

      // Case 2: rejected proposal still referenced as active in identity-index.json.
      const second = prepareAndPublish('om_terminal_rejected');
      const secondId = second.prepared.proposalId;
      rejectProposal(dataDir, secondId, actor(second.proposal!.proposalHash));
      writeFileSync(
        indexFile,
        `${JSON.stringify({
          schemaVersion: 1,
          entries: {
            [second.prepared.liveKey]: { state: 'active', proposalId: secondId },
          },
        })}\n`,
        { mode: 0o600 },
      );

      expect(listActiveV3DistillationProposals(dataDir)).toEqual([]);
      expect(JSON.parse(readFileSync(indexFile, 'utf8')).entries).toEqual({});
    });
  });

  describe('input validation and fixed-message contract', () => {
    it('maps invalid Date inputs to V3DistillationStoreError(INVALID_ARGUMENT) instead of RangeError', () => {
      const invalidDates = [
        new Date('invalid'),
        new Date(Date.UTC(10000, 0, 1)),
        '2026-07-16T01:00:00.000Z' as unknown as Date,
      ];

      for (const badNow of invalidDates) {
        expectStoreError(
          () => prepareProposal(dataDir, { ...prepareInput('om_bad_date_prep'), now: badNow }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
      }

      const prepared = prepareProposal(dataDir, prepareInput('om_bad_date_flow'));
      const id = prepared.prepared.proposalId;
      for (const badNow of invalidDates) {
        expectStoreError(
          () => publishProposal(dataDir, id, { compiled: compiledBody(), now: badNow }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
      }

      const proposed = publishProposal(dataDir, id, {
        compiled: compiledBody(),
        now: new Date('2026-07-16T01:01:00.000Z'),
      });
      const hash = proposed.proposal!.proposalHash;
      for (const badNow of invalidDates) {
        expectStoreError(
          () => acceptProposal(dataDir, id, { ...actor(hash), now: badNow }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
        expectStoreError(
          () => rejectProposal(dataDir, id, { ...actor(hash), now: badNow }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
      }

      acceptProposal(dataDir, id, actor(hash));
      for (const badNow of invalidDates) {
        expectStoreError(
          () => beginCommit(dataDir, id, {
            proposalHash: hash,
            workflowId: WORKFLOW_ID,
            createdAt: '2026-07-16T01:03:00.000Z',
            now: badNow,
          }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
      }

      beginCommit(dataDir, id, {
        proposalHash: hash,
        workflowId: WORKFLOW_ID,
        createdAt: '2026-07-16T01:03:00.000Z',
        now: new Date('2026-07-16T01:03:00.000Z'),
      });
      for (const badNow of invalidDates) {
        expectStoreError(
          () => markCommitted(dataDir, id, {
            proposalHash: hash,
            workflowId: WORKFLOW_ID,
            revisionId: REVISION_ID,
            now: badNow,
          }),
          'INVALID_ARGUMENT',
          ['Invalid time value'],
        );
      }
    });

    it('rejects malformed actor fields on acceptProposal and rejectProposal as INVALID_ARGUMENT instead of STORE_CORRUPT', () => {
      const proposed = prepareAndPublish('om_bad_actor');
      const id = proposed.prepared.proposalId;
      const hash = proposed.proposal!.proposalHash;
      const base = actor(hash);
      const badActors = [
        { ...base, operatorOpenId: '' },
        { ...base, operatorOpenId: 'ou_secret\0injected' },
        { ...base, larkAppId: '' },
        { ...base, larkAppId: 'cli_secret\0injected' },
        { ...base, chatId: '' },
        { ...base, chatId: 'oc_secret\0injected' },
      ];

      for (const bad of badActors) {
        expectStoreError(
          () => acceptProposal(dataDir, id, bad),
          'INVALID_ARGUMENT',
          ['ou_secret', 'cli_secret', 'oc_secret'],
        );
        expectStoreError(
          () => rejectProposal(dataDir, id, bad),
          'INVALID_ARGUMENT',
          ['ou_secret', 'cli_secret', 'oc_secret'],
        );
      }
      expect(loadProposal(dataDir, id).state.state).toBe('proposed');
    });

    it('maps malformed compiled bodies in publishProposal to V3DistillationStoreError(INVALID_ARGUMENT) without leaking details', () => {
      const prepared = prepareProposal(dataDir, prepareInput('om_bad_compiled'));
      const badCompiled = {
        schemaVersion: 1,
        leakedDetail: 'private-secret-payload-xyz',
      } as unknown as V3DistillationCompiledBodyV1;

      expectStoreError(
        () => publishProposal(dataDir, prepared.prepared.proposalId, { compiled: badCompiled }),
        'INVALID_ARGUMENT',
        ['private-secret-payload-xyz', 'leakedDetail'],
      );
      expect(loadProposal(dataDir, prepared.prepared.proposalId).state.state).toBe('prepared');
    });
  });

  describe('multi-process locking and concurrency safety', () => {
    it.runIf(process.platform !== 'win32')(
      'serializes loadProposal with the per-proposal state lock so concurrent readers never unlink an active writer temp hard link',
      async () => {
        const proposed = prepareAndPublish('om_lock_serialization');
        const id = proposed.prepared.proposalId;
        const dir = v3DistillationProposalDir(dataDir, id);
        const stateFile = join(dir, 'state.json');
        const propFile = join(dir, 'proposal.json');

        // Child holds the exact state.json lock, creates a writer-owned hard link
        // (simulating writeImmutablePrivateJson between linkSync and unlinkSync),
        // signals readiness, sleeps 200ms, then unlinks its own temp file.
        // An unlocked loadProposal would race in during the 200ms sleep and
        // unlink the child's temp file, causing the child's unlinkSync to throw ENOENT.
        const child = spawnTsEvalWithRepoImports(`
          import { linkSync, unlinkSync } from 'node:fs';
          import { join } from 'node:path';
          import { withFileLockSync } from './src/utils/file-lock.js';

          const stateFile = ${JSON.stringify(stateFile)};
          const propFile = ${JSON.stringify(propFile)};
          const dir = ${JSON.stringify(dir)};
          const temp = join(dir, \`.proposal.json.\${process.pid}.0123456789abcdef.tmp\`);
          const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

          withFileLockSync(stateFile, () => {
            linkSync(propFile, temp);
            process.stdout.write('LOCKED\\n');
            Atomics.wait(sleepBuf, 0, 0, 220);
            unlinkSync(temp);
            process.stdout.write('UNLINKED_BY_WRITER\\n');
          });
        `, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });

        await new Promise<void>((resolve, reject) => {
          let buf = '';
          child.stdout?.on('data', (chunk) => {
            buf += String(chunk);
            if (buf.includes('LOCKED\n')) resolve();
          });
          child.on('error', reject);
          child.on('close', (code) => {
            if (!buf.includes('LOCKED\n')) reject(new Error(`child exited early: ${code}`));
          });
        });

        const startedAt = Date.now();
        const loaded = loadProposal(dataDir, id);
        const waitedMs = Date.now() - startedAt;

        const result = await waitChild(child);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('UNLINKED_BY_WRITER');
        expect(loaded.proposal?.proposalHash).toBe(proposed.proposal?.proposalHash);
        expect(waitedMs).toBeGreaterThanOrEqual(120);
      },
      15_000,
    );

    it('handles concurrent cold store initialization and read/write traffic across processes without STORE_CORRUPT', async () => {
      const freshDataDir = join(dataDir, 'cold-concurrent-root');
      const workers = Array.from({ length: 4 }, (_, idx) => spawnTsEvalWithRepoImports(`
        import {
          acceptProposal,
          listActiveV3DistillationProposals,
          loadProposal,
          prepareProposal,
          publishProposal,
        } from './src/workflows/v3/distillation-store.js';
        import { V3_DISTILLATION_COMPILER_VERSION } from './src/workflows/v3/distillation-schema.js';
        import { computeSavedWorkflowGateDigest } from './src/workflows/v3/library-schema.js';

        const dataDir = ${JSON.stringify(freshDataDir)};
        const workerId = ${idx};
        const sha = (c) => 'sha256:' + c.repeat(64);
        const dagTemplate = {
          schemaVersion: 2,
          nodes: [{
            id: 'research',
            type: 'goal',
            goal: 'Research \${params.topic}',
            bot: 'cli_research',
            depends: [],
            inputs: [],
            humanGate: null,
          }],
        };
        const compiled = {
          schemaVersion: 1,
          compilerVersion: V3_DISTILLATION_COMPILER_VERSION,
          baselineRevisionSha256: sha('e'),
          revisionDraft: {
            sourceRunId: 'conc-' + workerId + '-260716-120000-abcd1234',
            inputs: { topic: { type: 'string', required: true } },
            contextRefs: [],
            specTemplate: {
              schemaVersion: 1,
              title: 'Research report',
              requirement: 'Research \${params.topic}',
              nodes: [{
                sketchId: 'research',
                goal: 'Research \${params.topic}',
                input_needs: [],
                expected_outputs: ['report'],
                acceptance: 'complete',
                risk_gate: false,
                unknowns: [],
              }],
            },
            specStatus: 'current',
            dagTemplate,
            safety: {
              gateDigest: computeSavedWorkflowGateDigest(dagTemplate),
              sideEffects: [],
            },
          },
          replacements: [
            {
              path: '/dagTemplate/nodes/0/goal',
              startUtf8: 9,
              endUtf8: 16,
              literalSha256: sha('f'),
              replacement: '\${params.topic}',
              paramName: 'topic',
              fieldCategory: 'goal',
            },
            {
              path: '/specTemplate/requirement',
              startUtf8: 9,
              endUtf8: 16,
              literalSha256: sha('f'),
              replacement: '\${params.topic}',
              paramName: 'topic',
              fieldCategory: 'spec',
            },
          ],
          safeSummary: {
            parameters: [{
              name: 'topic',
              type: 'string',
              required: true,
              hasDefault: false,
              replacementCount: 2,
              fields: [{ nodeOrdinal: 1, field: 'goal' }],
            }],
            roundTripVerified: true,
            structuralFieldsUnchanged: true,
          },
        };

        for (let round = 0; round < 3; round++) {
          const reqKey = 'om_conc_' + workerId + '_' + round;
          const prepared = prepareProposal(dataDir, {
            requestKey: reqKey,
            compilerVersion: V3_DISTILLATION_COMPILER_VERSION,
            displayName: 'Concurrent worker ' + workerId + ' round ' + round,
            replyTarget: { kind: 'thread', rootMessageId: reqKey },
            sourceIdentity: {
              runId: 'conc-' + workerId + '-260716-120000-abcd1234',
              runEnvelopeSha256: sha('a'),
              dagSha256: sha('b'),
              specSha256: sha('c'),
              botSnapshotsSha256: sha('d'),
              baselineRevisionSha256: sha('e'),
              ownerOpenId: 'ou_owner_' + workerId,
              larkAppId: 'cli_app',
              chatId: 'oc_chat_' + workerId,
            },
            now: new Date('2026-07-16T01:00:00.000Z'),
          });
          const published = publishProposal(dataDir, prepared.prepared.proposalId, {
            compiled,
            now: new Date('2026-07-16T01:01:00.000Z'),
          });
          const loaded = loadProposal(dataDir, prepared.prepared.proposalId);
          if (loaded.state.state !== 'proposed') throw new Error('unexpected state: ' + loaded.state.state);
          if (round === 2) {
            const accepted = acceptProposal(dataDir, prepared.prepared.proposalId, {
              proposalHash: published.proposal.proposalHash,
              operatorOpenId: 'ou_owner_' + workerId,
              larkAppId: 'cli_app',
              chatId: 'oc_chat_' + workerId,
              now: new Date('2026-07-16T01:02:00.000Z'),
            });
            if (accepted.state.state !== 'accepted') throw new Error('expected accepted');
          }
          listActiveV3DistillationProposals(dataDir);
        }
        process.stdout.write('OK\\n');
      `, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }));

      const results = await Promise.all(workers.map(waitChild));
      for (const result of results) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe('OK');
      }
      const active = listActiveV3DistillationProposals(freshDataDir);
      expect(active).toHaveLength(4);
      expect(active.every((item) => item.state.state === 'accepted')).toBe(true);
    }, 30_000);
  });
});
