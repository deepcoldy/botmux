import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_TERMINAL_GRACE_MS,
  clearMessageListenerRunPreviewStore,
  createMessageListenerRunPreview,
  getMessageListenerRunPreview,
  markMessageListenerRunPreviewCompleted,
  markMessageListenerRunPreviewRunning,
  markMessageListenerRunPreviewTriggered,
} from '../src/services/message-listener-run-preview-store.js';

const TTL_MS = 60 * 60 * 1000;
const NOW = new Date('2026-12-02T00:00:00.000Z');

describe('message-listener run preview store retention', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearMessageListenerRunPreviewStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearMessageListenerRunPreviewStore();
  });

  it('keeps a still-running batch past the TTL so a late completion can be recorded', () => {
    const run = createMessageListenerRunPreview('cli_app', 'oc_chat', ['om_long']);
    markMessageListenerRunPreviewTriggered(run.runId, 'om_long', { triggerId: 'turn_long' });
    markMessageListenerRunPreviewRunning('turn_long');

    // The dashboard polls the status endpoint every 1.5s; each read runs prune().
    vi.advanceTimersByTime(TTL_MS + 1);
    const polled = getMessageListenerRunPreview(run.runId);
    expect(polled?.results[0]?.state).toBe('running');

    // The worker's terminal event arrives after the TTL window.
    const completed = markMessageListenerRunPreviewCompleted('turn_long');
    expect(completed?.state).toBe('completed');
    expect(getMessageListenerRunPreview(run.runId)?.results[0]?.state).toBe('completed');
  });

  it('still expires a fully terminal batch after the TTL and drops its turn index', () => {
    const run = createMessageListenerRunPreview('cli_app', 'oc_chat', ['om_done']);
    markMessageListenerRunPreviewTriggered(run.runId, 'om_done', { triggerId: 'turn_done' });
    markMessageListenerRunPreviewCompleted('turn_done');

    vi.advanceTimersByTime(TTL_MS + 1);
    expect(getMessageListenerRunPreview(run.runId)).toBeNull();
    // turnIndex was removed together with the record.
    expect(markMessageListenerRunPreviewCompleted('turn_done')).toBeNull();
  });

  it('capacity eviction reclaims the oldest terminal run even when an active run is older', () => {
    // The oldest insertion is an active batch that must be protected.
    const activeOld = createMessageListenerRunPreview('cli_app', 'oc_chat', ['om_active_old']);
    markMessageListenerRunPreviewTriggered(activeOld.runId, 'om_active_old', { triggerId: 'turn_active_old' });

    const terminalRunIds: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      const run = createMessageListenerRunPreview('cli_app', 'oc_chat', [`om_terminal_${i}`]);
      markMessageListenerRunPreviewTriggered(run.runId, `om_terminal_${i}`, { triggerId: `turn_terminal_${i}` });
      markMessageListenerRunPreviewCompleted(`turn_terminal_${i}`);
      terminalRunIds.push(run.runId);
    }

    // The finished runs are older than the terminal-visibility grace, so the
    // capacity loop is allowed to reclaim them; the active run stays protected.
    vi.advanceTimersByTime(CAPACITY_TERMINAL_GRACE_MS + 1);

    // A status read runs prune() under capacity pressure (201 records > MAX_RUNS).
    const polledActive = getMessageListenerRunPreview(activeOld.runId);
    expect(polledActive?.results[0]?.state).toBe('triggered');
    expect(markMessageListenerRunPreviewRunning('turn_active_old')?.state).toBe('running');

    // The oldest terminal run (not the older active one) is reclaimed.
    expect(getMessageListenerRunPreview(terminalRunIds[0])).toBeNull();
    expect(getMessageListenerRunPreview(terminalRunIds[1])).not.toBeNull();
    expect(getMessageListenerRunPreview(activeOld.runId)?.results[0]?.state).toBe('running');
  });

  it('does not evict active batches when the cap is reached with no terminal run', () => {
    const activeRunIds: string[] = [];
    for (let i = 0; i < 201; i += 1) {
      const run = createMessageListenerRunPreview('cli_app', 'oc_chat', [`om_active_${i}`]);
      markMessageListenerRunPreviewTriggered(run.runId, `om_active_${i}`, { triggerId: `turn_active_${i}` });
      activeRunIds.push(run.runId);
    }

    // This creation runs the capacity loop with 201 active records present.
    const extra = createMessageListenerRunPreview('cli_app', 'oc_chat', ['om_extra']);
    markMessageListenerRunPreviewTriggered(extra.runId, 'om_extra', { triggerId: 'turn_extra' });

    for (const runId of activeRunIds) {
      expect(getMessageListenerRunPreview(runId)).not.toBeNull();
    }

    // R3 overlap: the oldest active batch turns terminal while the store is
    // over cap. Its final snapshot must survive the next global prune, even
    // when that prune is triggered by ANOTHER run's status read or by a new
    // batch creation (prune() is global, not scoped to the GET's runId).
    expect(markMessageListenerRunPreviewCompleted('turn_active_0')?.state).toBe('completed');
    expect(getMessageListenerRunPreview(extra.runId)?.runId).toBe(extra.runId);
    const pruneTrigger = createMessageListenerRunPreview('cli_app', 'oc_chat', ['om_prune_trigger']);
    markMessageListenerRunPreviewTriggered(pruneTrigger.runId, 'om_prune_trigger', { triggerId: 'turn_prune_trigger' });
    expect(getMessageListenerRunPreview(activeRunIds[0])?.results[0]?.state).toBe('completed');
  });

  it('reclaims a just-finished over-cap run only after the terminal visibility grace', () => {
    const activeRunIds: string[] = [];
    for (let i = 0; i < 201; i += 1) {
      const run = createMessageListenerRunPreview('cli_app', 'oc_chat', [`om_grace_${i}`]);
      markMessageListenerRunPreviewTriggered(run.runId, `om_grace_${i}`, { triggerId: `turn_grace_${i}` });
      activeRunIds.push(run.runId);
    }
    expect(markMessageListenerRunPreviewCompleted('turn_grace_0')?.state).toBe('completed');

    // Immediately after the terminal transition, a global prune from another
    // run's read must keep the fresh final snapshot.
    expect(getMessageListenerRunPreview(activeRunIds[1])).not.toBeNull();
    expect(getMessageListenerRunPreview(activeRunIds[0])?.results[0]?.state).toBe('completed');

    // Once the grace window elapses, capacity reclamation removes the aged
    // terminal run on the next prune.
    vi.advanceTimersByTime(CAPACITY_TERMINAL_GRACE_MS + 1);
    expect(getMessageListenerRunPreview(activeRunIds[1])).not.toBeNull();
    expect(getMessageListenerRunPreview(activeRunIds[0])).toBeNull();
  });
});
