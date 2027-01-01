import { describe, expect, it } from 'vitest';
import { inheritSessionLaunchConfiguration, sessionRuntimeAnchorForVisibleTarget } from '../src/core/session-launch-inheritance.js';
import type { Session } from '../src/types.js';

describe('readonly launch inheritance', () => {
  it('derives target occupancy keys from the recorded lane', () => {
    expect(sessionRuntimeAnchorForVisibleTarget({ readOnlySessionLane: 'read-only' }, 'om_target'))
      .toBe('om_target::bot-readonly:read-only');
    expect(sessionRuntimeAnchorForVisibleTarget({ readOnlySessionLane: 'unrestricted' }, 'om_target'))
      .toBe('om_target::bot-readonly:unrestricted');
    expect(sessionRuntimeAnchorForVisibleTarget({}, 'om_target')).toBe('om_target');
  });

  it('copies the exact restricted marker and detached tool snapshots', () => {
    const source = {
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
      readOnlyTools: { workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false },
      readOnlyExtensions: [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup'] } }],
    } as Session;
    const target = {} as Session;
    inheritSessionLaunchConfiguration(source, target);
    expect(target).toMatchObject(source);
    expect(target.readOnlyTools).not.toBe(source.readOnlyTools);
    expect(target.readOnlyExtensions).not.toBe(source.readOnlyExtensions);
    source.readOnlyTools!.workspaceCode = true;
    source.readOnlyExtensions![0]!.commands.lookup = ['rewritten'];
    expect(target.readOnlyTools!.workspaceCode).toBe(false);
    expect(target.readOnlyExtensions![0]!.commands.lookup).toEqual(['lookup']);
  });

  it('does not let an absent source lane wipe a birth-normalized child lane', () => {
    // Legacy rows may carry only the marker; child birth normalizes the Bot
    // lane to read-only. The launch-config copy must not erase it with undefined.
    const source = {
      substituteReadOnly: { schemaVersion: 1 as const, external: true, trust: 'unknown' as const },
      substituteTranscriptDelivery: true,
    } as Session;
    const target = { readOnlySessionLane: 'read-only' } as Session;
    inheritSessionLaunchConfiguration(source, target);
    expect(target.readOnlySessionLane).toBe('read-only');
    expect(target.substituteReadOnly).toMatchObject({ external: true, trust: 'unknown' });
  });

  it('carries the personal-substitute lane into a fork child anchor', () => {
    const source = {
      personalSubstituteSessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1 as const, external: false, trust: 'internal' as const },
    } as Session;
    const target = {} as Session;
    inheritSessionLaunchConfiguration(source, target);
    expect(target.personalSubstituteSessionLane).toBe('read-only');
    expect(sessionRuntimeAnchorForVisibleTarget(target, 'om_child'))
      .toBe('om_child::personal-substitute:read-only');
  });
});
