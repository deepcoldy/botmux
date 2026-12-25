/**
 * Regression: the fingerprint fallback's "pinned transcript already holds the
 * anchor" guard refuses a cross-bucket switch and relies on the normal primary
 * drain to attribute the turn. In the expiry-rescue loop the head is pruned
 * before the tail drain, so the authoritative primary pipeline must run once
 * before expiry settles a refused scan. Otherwise an expired mark is dropped
 * (and its user event later surfaces as a local turn) even though the pinned
 * transcript already contains the answer.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import {
  BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
  BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
  BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  BridgeTurnQueue,
  makeFingerprint,
  normaliseForFingerprint,
} from '../src/services/bridge-turn-queue.js';
import { decideFingerprintSwitch, foreignNativeSessionIds } from '../src/services/bridge-rotation-policy.js';
import {
  drainTranscript,
  findJsonlContainingFingerprint,
  findJsonlsContainingExactContent,
  findJsonlsContainingFingerprintAcrossProjects,
} from '../src/services/claude-transcript.js';

const TTL = 120_000;
const OWN = '11111111-1111-4111-8111-111111111111';
const TEXT = '<user_message>continue the task in this topic expiry-anchor</user_message>';
const roots: string[] = [];

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function anchorEvent(markAtMs: number): string {
  return JSON.stringify({
    type: 'user',
    uuid: 'u1',
    timestamp: new Date(markAtMs + 1_000).toISOString(),
    message: { role: 'user', content: TEXT },
  }) + '\n';
}

function setup(options: { ageMs: number; pinned: 'anchor' | 'frozen'; sibling: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-anchor-expiry-'));
  roots.push(root);
  const currentDir = join(root, 'projects', 'current');
  const currentPath = join(currentDir, `${OWN}.jsonl`);
  const siblingDir = join(root, 'projects', 'worktree');
  const siblingPath = join(siblingDir, `${OWN}.jsonl`);
  const now = Date.now();
  const markAtMs = now - options.ageMs;

  mkdirSync(currentDir, { recursive: true });
  mkdirSync(siblingDir, { recursive: true });
  if (options.pinned === 'anchor') {
    writeFileSync(currentPath, anchorEvent(markAtMs));
  } else {
    writeFileSync(currentPath, JSON.stringify({
      type: 'worktree-state',
      worktreeSession: { originalCwd: '/repo', worktreePath: '/repo-wt' },
    }) + '\n');
    utimesSync(currentPath, new Date(now - 60_000), new Date(now - 60_000));
  }
  if (options.sibling) writeFileSync(siblingPath, anchorEvent(markAtMs));

  const queue = new BridgeTurnQueue();
  queue.mark('t1', makeFingerprint(TEXT), markAtMs, normaliseForFingerprint(TEXT));
  const send = vi.fn();
  const switches: string[] = [];

  const scope: Record<string, unknown> = {
    bridgeJsonlDir: currentDir,
    bridgeJsonlPath: currentPath,
    bridgeBaselineDone: true,
    bridgeOffset: 0,
    existsSyncSafe: () => true,
    bridgeQueue: queue,
    drainTranscript,
    BRIDGE_PENDING_TURN_TTL_MS: TTL,
    bridgeFingerprintScanLastMs: new Map<string, number>(),
    bridgeFingerprintLastFullScanMs: new Map<string, number>(),
    bridgeFingerprintLastAbstain: new Map<string, unknown>(),
    BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
    BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
    BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
    BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
    isHeldPendingMark: () => false,
    bridgeKnownSessionIds: new Set([OWN]),
    bridgeCliProvenSessionIds: new Set([OWN]),
    lastInitConfig: { sessionId: OWN, larkAppId: 'cli_app' },
    sessionStore: { loadAllSessionsSnapshot: () => new Map([[OWN, { sessionId: OWN, status: 'active' }]]) },
    decideFingerprintSwitch,
    foreignNativeSessionIds,
    findJsonlContainingFingerprint,
    findJsonlsContainingExactContent,
    findJsonlsContainingFingerprintAcrossProjects,
    statSafe: (path: string) => {
      try {
        const st = statSync(path);
        return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
      } catch {
        return null;
      }
    },
    bridgeApplyFingerprintSwitch: (path: string) => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      const events = drainTranscript(path, 0).events;
      queue.ingest(events, path, () => {}, undefined, () => {}, { directSubmitLive: true });
    },
    journalBridgeTurnClear: vi.fn(),
    drainSecondaryPaths: () => {},
    bridgeProbeOpenSessionIds: () => {},
    maybeFollowSessionRotationViaPid: () => 'unavailable',
    shouldRunQuietRotation: () => false,
    noteFoldReadOffsets: () => {},
    updateProvisionalExitWatch: () => {},
    observeClaudeBackgroundTasks: () => {},
    modelRequestClock: { observe: () => {} },
    maybeEmitStructuredRateLimit: () => {},
    maybeFailWorkflowOnGoalAbort: () => {},
    observeModelFallbackEvents: () => {},
    observeCurrentCliRecap: () => undefined,
    claudeTranscriptTurnEnd: { observe: () => {}, endedForMs: () => undefined },
    emitReadyTurns: () => {},
    reconcileClaudeOpenTurnWatchdogAfterIngest: () => {},
    send,
    log: vi.fn(),
  };
  scope.bridgeForeignSessionIds = loadWorkerFunction('bridgeForeignSessionIds', scope);
  scope.maybeSwitchBridgeJsonl = loadWorkerFunction('maybeSwitchBridgeJsonl', scope);
  const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
  return { queue, send, switches, ingest, currentPath, siblingPath };
}

describe('bridgeIngest expiry rescue vs pinned-transcript anchor guard', () => {
  it('drains the pinned transcript before expiring an answered head', () => {
    const h = setup({ ageMs: TTL + 10_000, pinned: 'anchor', sibling: true });
    h.ingest();
    expect(h.queue.peek().some(turn => turn.turnId === 't1' && turn.started)).toBe(true);
    expect(h.switches).toEqual([]);
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_superseded' }));
  });

  it('still cross-project recovers an expired head when the pinned bucket is frozen', () => {
    const h = setup({ ageMs: TTL + 10_000, pinned: 'frozen', sibling: true });
    h.ingest();
    expect(h.queue.peek().some(turn => turn.turnId === 't1' && turn.started)).toBe(true);
    expect(h.switches).toEqual([h.siblingPath]);
  });

  it('attributes a non-expired head through the normal tail drain', () => {
    const h = setup({ ageMs: 5_000, pinned: 'anchor', sibling: true });
    h.ingest();
    expect(h.queue.peek().some(turn => turn.turnId === 't1' && turn.started)).toBe(true);
  });
});
