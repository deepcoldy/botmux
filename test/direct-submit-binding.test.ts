import { describe, expect, it } from 'vitest';
import { DirectSubmitBindingTracker } from '../src/services/direct-submit-binding.js';

describe('DirectSubmitBindingTracker', () => {
  it('binds one preceding submission to one local terminal and consumes it once', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-1', 100);
    tracker.bindLocalTurn('local-1', 101, true);
    expect(tracker.takeForTerminal('local-1')).toBe('submit-1');
    expect(tracker.takeForTerminal('local-1')).toBeUndefined();
  });

  it('does not let replayed older history consume a newer pending submission', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-live', 200);
    tracker.bindLocalTurn('local-history', 100, false);
    expect(tracker.takeForTerminal('local-history')).toBeUndefined();
    tracker.bindLocalTurn('local-live', 201, true);
    expect(tracker.takeForTerminal('local-live')).toBe('submit-live');
  });

  it('equal-millisecond delayed history cannot consume a pending submission', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-live', 200);
    tracker.bindLocalTurn('local-history-same-ms', 200, false);
    expect(tracker.takeForTerminal('local-history-same-ms')).toBeUndefined();
    tracker.bindLocalTurn('local-live-same-ms', 200, true);
    expect(tracker.takeForTerminal('local-live-same-ms')).toBe('submit-live');
  });

  it('fails closed when multiple submissions overlap before local attribution', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-1', 100);
    tracker.noteSubmission('submit-2', 101);
    tracker.bindLocalTurn('local-1', 102, true);
    expect(tracker.takeForTerminal('local-1')).toBeUndefined();
  });

  it('a managed turn clears pending direct-turn attribution', () => {
    const tracker = new DirectSubmitBindingTracker();
    tracker.noteSubmission('submit-managed', 100);
    tracker.noteManagedTurn();
    tracker.bindLocalTurn('local-later', 101, true);
    expect(tracker.takeForTerminal('local-later')).toBeUndefined();
  });
});
