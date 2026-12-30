import './helpers/require-fenced-data-dir.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import { frozenReadOnlyWorkerInitFields } from '../src/core/bot-read-only-admission.js';
import { inheritSessionLaunchConfiguration } from '../src/core/session-launch-inheritance.js';
import { storedRuntimeSessionAnchorId } from '../src/core/types.js';

const APP_ID = 'local_readonly_birth';
const ALL_OFF = { workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false } as const;
let dataDir = '';
let previousDataDir: string | undefined;
let store: typeof import('../src/services/session-store.js');
let registry: typeof import('../src/bot-registry.js');

function botConfig(): BotConfig {
  return {
    larkAppId: APP_ID, larkAppSecret: 'fixture-only', apiOnly: true, cliId: 'claude-code', sandbox: 'readonly',
    readOnlyTools: { ...ALL_OFF },
    readOnlyExtensions: [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup', '--read-only'] } }],
  };
}

describe('Bot readonly session birth persistence', () => {
  beforeAll(async () => {
    previousDataDir = process.env.SESSION_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-readonly-birth-'));
    process.env.SESSION_DATA_DIR = dataDir;
    store = await import('../src/services/session-store.js');
    registry = await import('../src/bot-registry.js');
  });

  beforeEach(() => {
    store.init(APP_ID);
    registry.registerBot(botConfig());
  });

  afterAll(() => {
    store.init(APP_ID);
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('defaults an unannotated cold start to restricted and persists all-off tools in the initial row', () => {
    const created = store.createSession('oc_chat', 'om_root', 'member task', 'group', 'thread', { source: 'ordinary-feishu' });
    const state = registry.getBot(APP_ID);
    state.config.readOnlyTools!.workspaceCode = true;
    state.config.readOnlyExtensions![0]!.commands.lookup = ['rewritten'];
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId);
    expect(restored).toMatchObject({
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
      readOnlyTools: ALL_OFF,
      readOnlyExtensions: [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup', '--read-only'] } }],
    });
  });

  it('freezes external bare-command trust in the initial read-only row', () => {
    const created = store.createSession('oc_chat', 'om_bare_external', '/status', 'group', 'thread', {
      source: 'ordinary-feishu',
      personalSubstituteSessionLane: 'read-only',
      botReadOnly: { active: true, readOnly: true, lane: 'read-only' },
      personalSubstituteTrust: { external: true, trust: 'external' },
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.readOnlySessionLane).toBe('read-only');
    expect(restored.substituteReadOnly).toMatchObject({
      schemaVersion: 1,
      external: true,
      trust: 'external',
    });
  });

  it('persists a readonly marker and all-off grants when only guestToolPolicy is configured', () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'readonly' });
    const created = store.createSession('oc_chat', 'om_guest_only', 'scheduled task', 'group', 'thread', { source: 'ordinary-feishu' });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored).toMatchObject({
      readOnlySessionLane: 'read-only', substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      readOnlyTools: ALL_OFF,
    });
    expect(frozenReadOnlyWorkerInitFields(restored)).toMatchObject({ readOnlyTools: ALL_OFF });
  });

  it('fails closed for ordinary traffic when tiered policy is not owned by a substitute workflow', () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'tiered' });
    const created = store.createSession('oc_chat', 'om_tiered_ordinary', 'member task', 'group', 'thread', { source: 'ordinary-feishu' });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored).toMatchObject({
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      readOnlyTools: ALL_OFF,
    });
  });

  it('does not freeze an authenticated owner personal lane for slash-command cold start', () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'tiered' });
    const created = store.createSession('oc_chat', 'om_owner_cmd', '/ok', 'group', 'thread', {
      source: 'ordinary-feishu',
      personalSubstituteSessionLane: 'owner',
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.personalSubstituteSessionLane).toBe('owner');
    expect(restored.readOnlySessionLane).toBeUndefined();
    expect(restored.substituteReadOnly).toBeUndefined();
  });

  it('does not derive an ordinary read-only marker for a substitute-triggered session', () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'tiered' });
    const created = store.createSession('oc_chat', 'om_tiered_personal', 'substitute task', 'group', 'thread', {
      source: 'ordinary-feishu',
      substituteTrigger: { personalSubstitute: true, sessionLane: 'read-only' },
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.readOnlySessionLane).toBeUndefined();
    expect(restored.substituteReadOnly).toBeUndefined();
  });

  it('does not revive a legacy readonly sandbox for an explicit off personal lane', () => {
    registry.registerBot({ ...botConfig(), sandbox: 'readonly', guestToolPolicy: 'off' });
    const created = store.createSession('oc_chat', 'om_personal_off', 'personal off task', 'group', 'thread', {
      source: 'ordinary-feishu', personalSubstituteSessionLane: 'unrestricted',
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.personalSubstituteSessionLane).toBe('unrestricted');
    expect(restored.readOnlySessionLane).toBeUndefined();
    expect(restored.substituteReadOnly).toBeUndefined();
  });

  it('keeps the legacy readonly floor for an ordinary session despite explicit off', () => {
    registry.registerBot({ ...botConfig(), sandbox: 'readonly', guestToolPolicy: 'off' });
    const created = store.createSession('oc_chat', 'om_ordinary_off', 'ordinary off task', 'group', 'thread', {
      source: 'ordinary-feishu',
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.readOnlySessionLane).toBe('read-only');
    expect(restored.substituteReadOnly).toMatchObject({ schemaVersion: 1, external: false, trust: 'internal' });
  });

  it('does not revive default grants when readonly shares an oncall sandbox', () => {
    registry.registerBot({ ...botConfig(), sandbox: true, guestToolPolicy: 'readonly' });
    const created = store.createSession('oc_chat', 'om_guest_oncall', 'member task', 'group', 'thread', { source: 'ordinary-feishu' });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored).toMatchObject({ readOnlyTools: ALL_OFF, substituteReadOnly: { schemaVersion: 1 } });
    expect(frozenReadOnlyWorkerInitFields(restored)).toMatchObject({ readOnlyTools: ALL_OFF });
  });

  it('persists configured grants for a substitute-triggered tiered turn at first row', () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'tiered', readOnlyTools: { ...ALL_OFF } });
    const created = store.createSession('oc_chat', 'om_tiered_substitute', 'substitute task', 'group', 'thread', {
      source: 'ordinary-feishu',
      botReadOnly: { active: true, readOnly: true, lane: 'read-only' },
      substituteTrigger: { readOnly: true },
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId)!;
    expect(restored.substituteReadOnly).toMatchObject({ schemaVersion: 1 });
    expect(restored.readOnlyTools).toEqual(ALL_OFF);
  });

  it('does not revive a legacy readonly marker under an explicit off Bot policy', () => {
    registry.registerBot({ ...botConfig(), sandbox: 'readonly', guestToolPolicy: 'off' });
    const unrestricted = store.createSession('oc_chat', 'om_personal_unrestricted', 'owner task', 'group', 'thread', {
      source: 'ordinary-feishu', personalSubstituteSessionLane: 'unrestricted',
    });
    expect(unrestricted.personalSubstituteSessionLane).toBe('unrestricted');
    expect(unrestricted).not.toHaveProperty('substituteReadOnly');
    expect(unrestricted).not.toHaveProperty('readOnlySessionLane');
    expect(unrestricted).not.toHaveProperty('readOnlyTools');

    // A read-only personal lane under an explicit policy has no Bot decision, but
    // the worker still needs a frozen marker. Missing trust evidence fails
    // closed to unknown/external instead of reviving the legacy internal floor.
    const external = store.createSession('oc_chat', 'om_personal_external', 'external task', 'group', 'thread', {
      source: 'ordinary-feishu', personalSubstituteSessionLane: 'read-only',
    });
    expect(external.personalSubstituteSessionLane).toBe('read-only');
    expect(external).not.toHaveProperty('readOnlySessionLane');
    expect(external.substituteReadOnly).toMatchObject({
      schemaVersion: 1, external: true, trust: 'unknown',
    });
    expect(external.readOnlyTools).toEqual(ALL_OFF);
    expect(frozenReadOnlyWorkerInitFields(external)).toBeDefined();
  });

  it('freezes bare personal-lane trust under an explicit guestToolPolicy without a Bot lane', () => {
    for (const policy of ['readonly', 'tiered'] as const) {
      registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: policy });
      const created = store.createSession('oc_chat', `om_bare_${policy}`, '/status', 'group', 'thread', {
        source: 'ordinary-feishu',
        personalSubstituteSessionLane: 'read-only',
        personalSubstituteTrust: { external: false, trust: 'internal' },
      });
      store.init(APP_ID);
      const restored = store.getSessionFresh(created.sessionId)!;
      expect(restored.personalSubstituteSessionLane).toBe('read-only');
      expect(restored.readOnlySessionLane).toBeUndefined();
      expect(restored.substituteReadOnly).toMatchObject({
        schemaVersion: 1, external: false, trust: 'internal',
      });
      expect(restored.readOnlyTools).toEqual(ALL_OFF);
      expect(frozenReadOnlyWorkerInitFields(restored)).toMatchObject({ readOnlyTools: ALL_OFF });
    }
  });

  it('inherits the personal lane and marker through fork birth and launch-config copy', async () => {
    registry.registerBot({ ...botConfig(), sandbox: false, guestToolPolicy: 'readonly' });
    const source = store.createSession('oc_chat', 'om_personal_source', 'personal source', 'group', 'thread', {
      source: 'ordinary-feishu',
      personalSubstituteSessionLane: 'read-only',
      personalSubstituteTrust: { external: false, trust: 'internal' },
    });
    store.init(APP_ID);
    const fresh = store.getSessionFresh(source.sessionId)!;
    const child = store.createSession('oc_chat', 'om_personal_child', 'fork child', 'group', 'thread', {
      source: 'fork', inherit: fresh,
    });
    // The first row already carries the lane (crash window before launch copy).
    expect(child.personalSubstituteSessionLane).toBe('read-only');
    expect(child.readOnlySessionLane).toBeUndefined();
    expect(child.substituteReadOnly).toMatchObject({ schemaVersion: 1, trust: 'internal' });

    inheritSessionLaunchConfiguration(fresh, child);
    expect(child.personalSubstituteSessionLane).toBe('read-only');
    expect(child.readOnlySessionLane).toBeUndefined();
    expect(storedRuntimeSessionAnchorId(child)).toContain('personal-substitute:read-only');
  });

  it('does not re-freeze a lane-only personal row when fork or fresh recovery inherits it', () => {
    // The owner/unrestricted incident shape: explicit guestToolPolicy plus
    // sandbox readonly. The parent carries only the personal lane; inheritance
    // births (fork and failed-turn fresh recovery pass only `inherit`) must not
    // synthesize the legacy Bot read-only floor or an internal marker.
    for (const parentShape of ['bare', 'trigger'] as const) {
      for (const lane of ['unrestricted', 'owner'] as const) {
        registry.registerBot({ ...botConfig(), sandbox: 'readonly', guestToolPolicy: 'readonly' });
        const parent = store.createSession(
          `oc_${parentShape}_${lane}`, `om_parent_${parentShape}_${lane}`, 'owner task', 'p2p', 'chat',
          parentShape === 'bare'
            ? { source: 'ordinary-feishu', personalSubstituteSessionLane: lane }
            : { source: 'ordinary-feishu', substituteTrigger: { personalSubstitute: true, sessionLane: lane } },
        );
        store.init(APP_ID);
        const fresh = store.getSessionFresh(parent.sessionId)!;
        expect(fresh.personalSubstituteSessionLane).toBe(lane);
        expect(fresh.readOnlySessionLane).toBeUndefined();
        expect(fresh.substituteReadOnly).toBeUndefined();

        for (const birthSource of ['fork', 'other'] as const) {
          const child = store.createSession(
            `oc_${parentShape}_${lane}`,
            `om_child_${birthSource}_${parentShape}_${lane}`,
            'inherited child', 'p2p', 'chat',
            { source: birthSource, inherit: fresh },
          );
          inheritSessionLaunchConfiguration(fresh, child);
          // Reopen the durable row: the first transaction must already carry
          // the right shape (a launch-copy crash window is not covered).
          store.init(APP_ID);
          const restored = store.getSessionFresh(child.sessionId)!;
          expect(restored.personalSubstituteSessionLane).toBe(lane);
          expect(restored.readOnlySessionLane).toBeUndefined();
          expect(restored.substituteReadOnly).toBeUndefined();
          expect(storedRuntimeSessionAnchorId(restored)).toContain(`personal-substitute:${lane}`);
        }
      }
    }
  });

  it('persists an explicitly proven owner lane without a restricted marker', () => {
    const created = store.createSession('oc_chat', 'om_owner', 'owner task', 'group', 'thread', {
      source: 'ordinary-feishu',
      botReadOnly: { active: true, readOnly: false, lane: 'unrestricted', ownerOpenId: 'ou_owner' },
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(created.sessionId);
    expect(restored).toMatchObject({ readOnlySessionLane: 'unrestricted', readOnlyTools: ALL_OFF });
    expect(restored).not.toHaveProperty('substituteReadOnly');
    expect(restored).not.toHaveProperty('substituteTranscriptDelivery');
  });

  it('freezes an empty extension grant instead of inheriting later live additions', () => {
    const withoutExtensions = botConfig();
    delete withoutExtensions.readOnlyExtensions;
    registry.registerBot(withoutExtensions);
    const created = store.createSession('oc_chat', 'om_empty_extensions', 'member task', 'group', 'thread', { source: 'ordinary-feishu' });
    registry.getBot(APP_ID).config.readOnlyExtensions = [
      { name: 'later', executable: '/opt/later', commands: { lookup: ['lookup'] } },
    ];
    store.init(APP_ID);
    expect(store.getSessionFresh(created.sessionId)?.readOnlyExtensions).toEqual([]);
  });

  it('persists the source lane and exact snapshots in a fork child’s first row', () => {
    const source = store.createSession('oc_chat', 'om_source', 'owner source', 'group', 'thread', {
      source: 'ordinary-feishu',
      botReadOnly: { active: true, readOnly: false, lane: 'unrestricted', ownerOpenId: 'ou_owner' },
    });
    const child = store.createSession('oc_chat', 'om_child', 'fork child', 'group', 'thread', {
      source: 'fork', inherit: source,
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(child.sessionId);
    expect(restored).toMatchObject({ readOnlySessionLane: 'unrestricted', readOnlyTools: ALL_OFF });
    expect(restored).not.toHaveProperty('substituteReadOnly');
    expect(restored.readOnlyExtensions).toEqual(source.readOnlyExtensions);
  });

  it('persists a legacy marker-only source’s complete policy in the child’s first row', () => {
    const legacy = store.createSession('oc_chat', 'om_legacy_marker', 'legacy restricted', 'group', 'thread', {
      source: 'ordinary-feishu',
      botReadOnly: { active: true, readOnly: true, lane: 'read-only' },
    });
    delete legacy.readOnlySessionLane;
    const child = store.createSession('oc_other', 'om_legacy_child', 'legacy child', 'group', 'thread', {
      source: 'fork', inherit: legacy,
    });
    store.init(APP_ID);
    const restored = store.getSessionFresh(child.sessionId)!;
    expect(restored).toMatchObject({
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
      readOnlyTools: ALL_OFF,
    });
    expect(restored.readOnlyExtensions).toEqual(legacy.readOnlyExtensions);
    expect(frozenReadOnlyWorkerInitFields(restored)).toBeDefined();
  });
});
