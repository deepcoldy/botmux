import { describe, expect, it } from 'vitest';
import { attachSessionTaskStatus, includesSessionTaskStatus } from '../src/dashboard/session-task-status-include.js';

describe('session taskStatus include helper', () => {
  it('recognizes comma-separated include values', () => {
    expect(includesSessionTaskStatus(new URLSearchParams('include=taskStatus'))).toBe(true);
    expect(includesSessionTaskStatus(new URLSearchParams('include=usage,taskStatus'))).toBe(true);
    expect(includesSessionTaskStatus(new URLSearchParams('include=usage&include=taskStatus'))).toBe(true);
    expect(includesSessionTaskStatus(new URLSearchParams('include=usage'))).toBe(false);
  });

  it('attaches taskStatus only when requested without mutating rows', () => {
    const row = { sessionId: 's1', status: 'dormant', lastTurn: { turnId: 't1', outcome: 'delivered', at: 1_800_000_000_000 } };
    expect(attachSessionTaskStatus([row], false)[0]).toBe(row);
    const [included] = attachSessionTaskStatus([row], true);
    expect(included).not.toBe(row);
    expect(included.taskStatus).toEqual({ kind: 'delivered', at: 1_800_000_000_000 });
    expect(row).not.toHaveProperty('taskStatus');
  });
});
