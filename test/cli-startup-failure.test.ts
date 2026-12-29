import { describe, expect, it } from 'vitest';
import { isCliStartupFailure, startupExitHint } from '../src/core/cli-startup-failure.js';
const waiting = { code: 1, fresh: true, ready: false, argvTurnUnstarted: false,
  structuredInputWaiting: true, nativeInputSeen: false, elapsedMs: 2_000 };
describe('observed CLI startup exit classification', () => {
  it('counts actual unready nonzero exits even after slow initialization', () => {
    expect(isCliStartupFailure(waiting)).toBe(true);
    expect(isCliStartupFailure({ ...waiting, elapsedMs: 5 * 60_000 })).toBe(true);
  });
  it('does not let a dead quiet pane claim readiness without its first native input', () => {
    expect(isCliStartupFailure({ ...waiting, ready: true })).toBe(true);
    expect(isCliStartupFailure({ ...waiting, ready: true, nativeInputSeen: true })).toBe(false);
  });
  it.each([0, null])('never treats a clean/signal exit (%s) as a startup failure', code => {
    expect(isCliStartupFailure({ ...waiting, code })).toBe(false);
  });
  it('leaves warm reattach/adopt/outage/intentional replacement to their existing owners', () => {
    expect(isCliStartupFailure({ ...waiting, fresh: false })).toBe(false);
  });
  it('does not treat a healthy ready idle CLI or a long-running turn as a fast startup failure', () => {
    expect(isCliStartupFailure({ ...waiting, ready: true, structuredInputWaiting: false })).toBe(false);
    expect(isCliStartupFailure({ ...waiting, ready: true, elapsedMs: 120_000 })).toBe(false);
  });
  it('retains argv opening failure evidence after a heuristic ready edge', () => {
    expect(isCliStartupFailure({ ...waiting, ready: true, elapsedMs: 120_000, argvTurnUnstarted: true })).toBe(true);
  });
});

describe('startup exit log categories', () => {
  it.each([
    [undefined, 'no_output'], ['SQLITE_BUSY', 'database_busy'],
    ['pool timed out while waiting for an open connection', 'database_busy'],
    ['no space left on device', 'storage_full'], ['Too many open files', 'open_file_limit'],
    ['permission denied', 'permission_denied'], ['Operation not permitted', 'permission_denied'],
    ['bwrap: No permissions to creating new namespace', 'sandbox_namespace'],
    ["bwrap: Can't mount proc on /newroot/proc: Operation not permitted", 'sandbox_namespace'],
    ["bwrap: Can't bind mount /oldroot/x on /newroot/x: Unable to apply mount flags", 'sandbox_bwrap'],
    ['unexpected argument', 'invalid_argument'],
    ['connection timed out', 'timeout'], ['prompt text', 'unclassified'],
  ])('emits only a fixed label for %s', (line, expected) => {
    expect(startupExitHint(line && line + ' private-value')).toBe(expected);
  });
  it('falls back to the stderr ring only when the tail is blank, and honours a probed bwrap namespace failure', () => {
    expect(startupExitHint('  ', 'x: no space left on device')).toBe('storage_full');
    expect(startupExitHint(undefined, 'database is locked')).toBe('database_busy');
    expect(startupExitHint('', '  ')).toBe('no_output');
    expect(startupExitHint('', '  ', 'user')).toBe('sandbox_namespace');
    expect(startupExitHint('prompt text', '  ', 'pid')).toBe('sandbox_namespace');
    expect(startupExitHint('prompt text', 'database is locked')).toBe('unclassified');
  });
});
