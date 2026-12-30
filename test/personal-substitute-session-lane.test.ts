import { describe, expect, it } from 'vitest';
import {
  legacyPersonalSubstituteOwnerOnlyForScene,
  personalSubstituteSessionLaneForReadOnly,
  personalSubstituteSessionLaneMatches,
  personalSubstituteSessionRoutingAnchor,
} from '../src/core/personal-substitute-session-lane.js';
import { normalizePersonalSubstituteConfig } from '../src/core/personal-substitute-config.js';
import { personalSubstituteTrustAdmission } from '../src/core/personal-substitute-runtime.js';
import { freezeSubstituteSessionPolicy } from '../src/core/substitute-mode-policy.js';
import { activeSessionKey, sessionAnchorId, sessionKey, type DaemonSession } from '../src/core/types.js';
import { findLatestClosedTopicSession } from '../src/core/topic-session-continuity.js';
import type { Session, SubstituteTrigger } from '../src/types.js';

const policy = {
  enabled: true,
  targetBotAppId: 'cli_owner',
  targets: [{ openId: 'ou_owner' }],
  readOnlyTools: true,
};

function openSession(
  active: Map<string, DaemonSession>,
  visibleAnchor: string,
  ownerSender: boolean,
  sequence: { value: number },
): DaemonSession {
  const admission = personalSubstituteTrustAdmission(policy, { external: false }, { ownerSender });
  if (!admission.allow) throw new Error('internal admission unexpectedly denied');
  const sessionLane = personalSubstituteSessionLaneForReadOnly(admission.readOnly);
  const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(visibleAnchor, sessionLane);
  const key = sessionKey(runtimeRoutingAnchor, 'cli_owner');
  const existing = active.get(key);
  if (existing) return existing;

  const session = {
    sessionId: `session-${++sequence.value}`,
    chatId: 'oc_group',
    rootMessageId: visibleAnchor,
    scope: 'thread',
  } as Session;
  const trigger: SubstituteTrigger = {
    target: { openId: 'ou_owner' },
    personalSubstitute: true,
    sessionLane,
    replyAsOwner: true,
    ...(admission.readOnly ? { readOnly: { external: false, trust: 'internal' } } : {}),
  };
  freezeSubstituteSessionPolicy(session, trigger);
  // Deliberately omit runtimeRoutingAnchor: restored sessions must derive the
  // same isolated registry key from their persisted lane alone.
  const ds = { session, scope: 'thread', chatId: 'oc_group', larkAppId: 'cli_owner' } as DaemonSession;
  expect(activeSessionKey(ds)).toBe(key);
  active.set(key, ds);
  return ds;
}

describe('personal substitute privilege-separated session slots', () => {
  it('fails closed on either cross-privilege match or missing durable lane proof', () => {
    expect(personalSubstituteSessionLaneMatches('unrestricted', 'read-only')).toBe(false);
    expect(personalSubstituteSessionLaneMatches('read-only', 'unrestricted')).toBe(false);
    expect(personalSubstituteSessionLaneMatches(undefined, 'read-only')).toBe(false);
    expect(personalSubstituteSessionLaneMatches('read-only', undefined)).toBe(false);
    expect(personalSubstituteSessionLaneMatches('unrestricted', 'unrestricted')).toBe(true);
    expect(personalSubstituteSessionLaneMatches('read-only', 'read-only')).toBe(true);
  });

  it.each(['owner-first', 'colleague-first'] as const)(
    'keeps mixed internal turns in separate processes and preserves their visible topic: %s',
    order => {
      const active = new Map<string, DaemonSession>();
      const sequence = { value: 0 };
      const senders = order === 'owner-first' ? [true, false] : [false, true];
      const first = openSession(active, 'om_topic', senders[0]!, sequence);
      const second = openSession(active, 'om_topic', senders[1]!, sequence);

      expect(active.size).toBe(2);
      expect(first).not.toBe(second);
      expect(first.session.sessionId).not.toBe(second.session.sessionId);
      expect(sessionAnchorId(first)).toBe('om_topic');
      expect(sessionAnchorId(second)).toBe('om_topic');
      expect(activeSessionKey(first)).not.toBe(activeSessionKey(second));

      const owner = senders[0] ? first : second;
      const colleague = senders[0] ? second : first;
      expect(owner.session.personalSubstituteSessionLane).toBe('unrestricted');
      expect(owner.session.substituteReadOnly).toBeUndefined();
      expect(colleague.session.personalSubstituteSessionLane).toBe('read-only');
      expect(colleague.session.substituteReadOnly).toMatchObject({ external: false, trust: 'internal' });

      // Later turns of each privilege level reuse only their own process.
      expect(openSession(active, 'om_topic', true, sequence)).toBe(owner);
      expect(openSession(active, 'om_topic', false, sequence)).toBe(colleague);
      expect(active.size).toBe(2);
    },
  );

  it('selects only the matching closed lane for topic continuity', () => {
    const rows = (['unrestricted', 'read-only', undefined] as const).map((lane, index) => ({
      sessionId: `closed-${index}`,
      larkAppId: 'cli_owner', chatId: 'oc_group', rootMessageId: 'om_topic', scope: 'thread',
      status: 'closed', closedAt: `2026-12-25T00:00:0${index}.000Z`, lastUserPrompt: 'prior turn',
      personalSubstituteSessionLane: lane,
    }) as Session);
    const [owner, colleague, legacy] = rows;
    const target = { larkAppId: 'cli_owner', chatId: 'oc_group' };
    expect(findLatestClosedTopicSession(rows, {
      ...target, anchor: personalSubstituteSessionRoutingAnchor('om_topic', 'unrestricted'),
    })?.sessionId).toBe(owner!.sessionId);
    expect(findLatestClosedTopicSession(rows, {
      ...target, anchor: personalSubstituteSessionRoutingAnchor('om_topic', 'read-only'),
    })?.sessionId).toBe(colleague!.sessionId);
    expect(findLatestClosedTopicSession(rows, { ...target, anchor: 'om_topic' })?.sessionId).toBe(legacy!.sessionId);
  });

  it('derives owner-only scenes only from migrated legacy policy', () => {
    const tiered = normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: 'cli_owner', targets: [{ openId: 'ou_owner' }],
      enableDm: false, readOnlyTools: false, tieredAccessEnabled: true,
    }, { strict: true })!;
    expect(tiered.legacyUniqueOwnerRequired).toBe(true);
    expect(legacyPersonalSubstituteOwnerOnlyForScene(tiered, 'group')).toBe(true);
    expect(legacyPersonalSubstituteOwnerOnlyForScene(tiered, 'p2p')).toBe(true);

    const defaultDm = { enableDm: true, readOnlyTools: true } as const;
    expect(legacyPersonalSubstituteOwnerOnlyForScene(defaultDm, 'p2p')).toBe(true);
    expect(legacyPersonalSubstituteOwnerOnlyForScene(defaultDm, 'group')).toBe(false);
    for (const effectiveGuestToolPolicy of ['off', 'readonly'] as const) {
      expect(legacyPersonalSubstituteOwnerOnlyForScene({ ...defaultDm, effectiveGuestToolPolicy }, 'p2p')).toBe(false);
    }
  });

  it('keeps migrated tiered owner cold restore on the owner lane instead of unrestricted history', () => {
    const legacy = normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: 'cli_owner', targets: [{ openId: 'ou_owner' }],
      enableDm: false, readOnlyTools: false, tieredAccessEnabled: true,
    }, { strict: true })!;
    const lane = personalSubstituteSessionLaneForReadOnly(
      false,
      legacyPersonalSubstituteOwnerOnlyForScene(legacy, 'group'),
    );
    expect(lane).toBe('owner');
    const rows = (['owner', 'unrestricted'] as const).map((personalSubstituteSessionLane, index) => ({
      sessionId: `closed-${personalSubstituteSessionLane}`,
      larkAppId: 'cli_owner', chatId: 'oc_group', rootMessageId: 'om_topic', scope: 'thread',
      status: 'closed', closedAt: `2026-12-25T00:00:0${index}.000Z`, lastUserPrompt: 'prior turn',
      personalSubstituteSessionLane,
    } as Session));
    const selected = findLatestClosedTopicSession(rows, {
      larkAppId: 'cli_owner', chatId: 'oc_group',
      anchor: personalSubstituteSessionRoutingAnchor('om_topic', lane),
    });
    expect(selected?.sessionId).toBe('closed-owner');
  });

  it('does not collide with a legacy unlaned session at the same visible anchor', () => {
    const active = new Map<string, DaemonSession>();
    const sequence = { value: 0 };
    const legacy = {
      session: { sessionId: 'legacy', chatId: 'oc_group', rootMessageId: 'om_topic', scope: 'thread' },
      scope: 'thread', chatId: 'oc_group', larkAppId: 'cli_owner',
    } as DaemonSession;
    active.set(activeSessionKey(legacy), legacy);

    const owner = openSession(active, 'om_topic', true, sequence);
    const colleague = openSession(active, 'om_topic', false, sequence);
    expect(active.size).toBe(3);
    expect(activeSessionKey(owner)).not.toBe(activeSessionKey(legacy));
    expect(activeSessionKey(colleague)).not.toBe(activeSessionKey(legacy));
  });
});
