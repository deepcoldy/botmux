import { describe, expect, it, vi } from 'vitest';
import { normalizeSubstituteMode } from '../src/services/substitute-mode-normalize.js';
import {
  freezeSubstituteSessionPolicy,
  substituteReadOnlyMcpTools,
  substituteReadOnlySessionAdmission,
  substituteReadOnlySupportReason,
  substituteReadOnlyToolOptions,
} from '../src/core/substitute-mode-policy.js';
import { createSubstituteChatTrustResolver } from '../src/services/substitute-chat-trust.js';
import { assertSubstituteReadOnlyExecutionPolicy, resolveSubstituteReadOnlyLaunchPolicy } from '../src/core/substitute-read-only-runtime.js';
import type { PluginRegistryFile } from '../src/core/plugins/types.js';

const base = { enabled: true, targets: [{ openId: 'ou_owner' }] };

describe('substitute mode security configuration', () => {
  it('keeps default disclosure and persists only explicit opt-ins', () => {
    expect(normalizeSubstituteMode(base)).toEqual({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
      disclosure: 'prefix',
    });
    expect(normalizeSubstituteMode({ ...base, topicGroups: false, topicActiveSessionTrigger: false }))
      .toEqual(normalizeSubstituteMode(base));
    expect(normalizeSubstituteMode({
      ...base,
      replyAsOwner: true,
      readOnlyTools: true,
      ownerSendSignature: '  — owner\r\n',
    })).toMatchObject({ replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner' });
    expect(normalizeSubstituteMode({ ...base, ownerSendSignature: 'x'.repeat(501) })).not.toHaveProperty('ownerSendSignature');
  });

  it('freezes the full read-only and owner contract for a cold-start session', () => {
    const session: Parameters<typeof freezeSubstituteSessionPolicy>[0] = {};
    freezeSubstituteSessionPolicy(session, {
      readOnly: { external: false, trust: 'internal' }, replyAsOwner: true,
    });
    expect(session).toEqual({
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
      substituteOwnerSession: true,
    });

    const readOnlyOnly: typeof session = {};
    freezeSubstituteSessionPolicy(readOnlyOnly, { readOnly: { external: true, trust: 'unknown' } });
    expect(readOnlyOnly).toEqual({
      substituteReadOnly: { schemaVersion: 1, external: true, trust: 'unknown' },
      substituteTranscriptDelivery: true,
    });
  });

  it('rejects runtimes that cannot hard-enforce read-only tools', () => {
    expect(substituteReadOnlySupportReason({ cliId: 'claude-code', backendType: 'tmux' })).toBeUndefined();
    expect(substituteReadOnlySupportReason({ cliId: 'codex', backendType: 'tmux' })).toBe('cli_unsupported');
    expect(substituteReadOnlySupportReason({ cliId: 'codex-app', backendType: 'tmux' })).toBeUndefined();
    expect(substituteReadOnlySupportReason({ cliId: 'codex', backendType: 'pty', codexRpcInput: false })).toBe('cli_unsupported');
    expect(substituteReadOnlySupportReason({ cliId: 'opencode' })).toBe('cli_unsupported');
    expect(substituteReadOnlySupportReason({ cliId: 'codex', codexRpcInput: true })).toBe('cli_unsupported');
    expect(substituteReadOnlySupportReason({ cliId: 'claude-code', sandbox: 'scratch' })).toBe('sandbox_unsupported');
    expect(substituteReadOnlySupportReason({ cliId: 'claude-code', wrapperCli: 'aiden x claude' })).toBe('launcher_unsupported');
  });

  it('never retroactively marks an unrestricted session read-only', () => {
    const internal = { external: false, trust: 'internal' as const };
    expect(substituteReadOnlySessionAdmission(undefined, internal)).toEqual({ ok: false, reason: 'existing_unrestricted_session' });
    expect(substituteReadOnlySessionAdmission({ schemaVersion: 1, ...internal }, { external: true, trust: 'unknown' }))
      .toEqual({ ok: false, reason: 'chat_trust_changed' });
    expect(substituteReadOnlySessionAdmission({ schemaVersion: 1, external: true, trust: 'unknown' }, internal))
      .toMatchObject({ ok: true });
  });
});

describe('substitute read-only MCP policy', () => {
  const registry = {
    plugins: {
      lark_bridge: {
        id: 'lark_bridge',
        contributions: {
          imUserBridge: {
            schemaVersion: 1,
            platforms: ['lark'],
            capabilities: ['status', 'send'],
            endpoints: { status: '/status', send: '/send' },
          },
        },
      },
      reader: { id: 'reader', contributions: {} },
    },
  } as unknown as PluginRegistryFile;
  const grants = {
    lark_bridge: ['open_lark_search_messages', 'open_lark_read_document'],
    reader: ['fixture_read'],
  };

  it('uses exactly the administrator-approved reads internally', () => {
    expect(substituteReadOnlyMcpTools(grants, { external: false, trust: 'internal' }, registry)).toEqual(grants);
  });

  it.each([{ external: true, trust: 'external' as const }, { external: true, trust: 'unknown' as const }])(
    'crops cross-session Lark reads for $trust chats', turn => {
      expect(substituteReadOnlyMcpTools(grants, turn, registry)).toEqual({ reader: ['fixture_read'] });
    },
  );
  it.each([{ external: true, trust: 'external' as const }, { external: true, trust: 'unknown' as const }])(
    'crops host Lark, GitHub and extension reads for $trust chats even when legacy config enables them', turn => {
      expect(substituteReadOnlyToolOptions({
        workspaceCode: true, chatHistory: true, larkRead: true, ghRead: true, extensionsRead: true, webRead: true,
      }, turn)).toEqual({
        workspaceCode: true, chatHistory: true, larkRead: false, ghRead: false, extensionsRead: false, webRead: true,
      });
    },
  );

  it('keeps the administrator-selected host categories for internal chats', () => {
    expect(substituteReadOnlyToolOptions(undefined, { external: false, trust: 'internal' })).toEqual({
      workspaceCode: true, chatHistory: true, larkRead: true, ghRead: true, extensionsRead: true, webRead: true,
    });
  });
});

describe('substitute read-only execution and restart lifecycle', () => {
  it('revalidates an ordinary queued turn and downgrades stale internal proof before a cold launch', async () => {
    let now = 0;
    const fetchFacts = vi.fn().mockResolvedValue({ external: false, mode: 'group' });
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => now, warn: vi.fn() });
    const marker = { schemaVersion: 1 as const, external: false, trust: 'internal' as const };
    const resolveTrust = () => resolve('cli_app', 'oc_chat');
    await assertSubstituteReadOnlyExecutionPolicy(marker, resolveTrust);
    now = 61_001;
    fetchFacts.mockResolvedValue({ external: true, mode: 'group' });
    // No substitute trigger is involved: this is the same check used for an
    // ordinary turn dequeued after the TTL.
    await expect(assertSubstituteReadOnlyExecutionPolicy(marker, resolveTrust))
      .rejects.toThrow('substitute_read_only_chat_trust_changed');
    await expect(resolveSubstituteReadOnlyLaunchPolicy(marker, resolveTrust)).resolves.toEqual({
      marker: { schemaVersion: 1, external: true, trust: 'external' }, downgraded: true,
    });
  });

  it('does not require network for an already external launch or execution', async () => {
    const marker = { schemaVersion: 1 as const, external: true, trust: 'unknown' as const };
    const resolveTrust = vi.fn();
    await expect(resolveSubstituteReadOnlyLaunchPolicy(marker, resolveTrust)).resolves.toEqual({ marker, downgraded: false });
    await expect(assertSubstituteReadOnlyExecutionPolicy(marker, resolveTrust)).resolves.toBeUndefined();
    expect(resolveTrust).not.toHaveBeenCalled();
  });

  it('uses authenticated bridge evidence instead of a Bot chat lookup at worker boundaries', async () => {
    const marker = {
      schemaVersion: 1 as const, external: false, trust: 'internal' as const, source: 'im-user-bridge' as const,
    };
    const resolveTrust = vi.fn();
    await expect(resolveSubstituteReadOnlyLaunchPolicy(marker, resolveTrust)).resolves.toEqual({ marker, downgraded: false });
    await expect(assertSubstituteReadOnlyExecutionPolicy(marker, resolveTrust)).resolves.toBeUndefined();
    expect(resolveTrust).not.toHaveBeenCalled();
  });
});

describe('substitute chat trust cache', () => {
  it('fails closed after internal proof expires and never reuses it on lookup failure', async () => {
    let now = 0;
    const fetchFacts = vi.fn().mockResolvedValue({ external: false, mode: 'group' });
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => now, warn: vi.fn() });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: false, trust: 'internal' });
    now = 1_000;
    await resolve('cli_app', 'oc_chat');
    expect(fetchFacts).toHaveBeenCalledTimes(1);
    fetchFacts.mockRejectedValueOnce(new Error('network down'));
    now = 61_001;
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: true, trust: 'unknown' });
    expect(fetchFacts).toHaveBeenCalledTimes(2);
  });

  it('treats explicit external chats as restricted', async () => {
    const resolve = createSubstituteChatTrustResolver({
      fetchFacts: vi.fn().mockResolvedValue({ external: true, mode: 'group' }),
    });
    await expect(resolve('cli_app', 'oc_external')).resolves.toEqual({ external: true, trust: 'external' });
  });

  it('forceRefresh bypasses fresh internal proof and publishes the newer result', async () => {
    const fetchFacts = vi.fn()
      .mockResolvedValueOnce({ external: false, mode: 'group' })
      .mockResolvedValueOnce({ external: true, mode: 'group' });
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: false, trust: 'internal' });
    await expect(resolve('cli_app', 'oc_chat', { forceRefresh: true })).resolves.toEqual({ external: true, trust: 'external' });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: true, trust: 'external' });
    expect(fetchFacts).toHaveBeenCalledTimes(2);
  });

  it('ordinary callers wait for an in-flight forced refresh instead of using older cached proof', async () => {
    let releaseForced!: (facts: { external: boolean; mode: 'group' }) => void;
    const fetchFacts = vi.fn()
      .mockResolvedValueOnce({ external: false, mode: 'group' })
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseForced = resolve; }));
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: false, trust: 'internal' });
    const forced = resolve('cli_app', 'oc_chat', { forceRefresh: true });
    const ordinary = resolve('cli_app', 'oc_chat');
    releaseForced({ external: true, mode: 'group' });
    await expect(forced).resolves.toEqual({ external: true, trust: 'external' });
    await expect(ordinary).resolves.toEqual({ external: true, trust: 'external' });
  });

  it('returns the latest forced result to ordinary callers on both sides of the refresh', async () => {
    let releaseEarly!: (facts: { external: boolean; mode: 'group' }) => void;
    let releaseForced!: (facts: { external: boolean; mode: 'group' }) => void;
    const fetchFacts = vi.fn()
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseEarly = resolve; }))
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseForced = resolve; }));
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });
    const early = resolve('cli_app', 'oc_chat');
    const fresh = resolve('cli_app', 'oc_chat', { forceRefresh: true });
    const afterForce = resolve('cli_app', 'oc_chat');
    expect(fetchFacts).toHaveBeenCalledTimes(2);
    releaseForced({ external: true, mode: 'group' });
    await expect(fresh).resolves.toEqual({ external: true, trust: 'external' });
    releaseEarly({ external: false, mode: 'group' });
    await expect(early).resolves.toEqual({ external: true, trust: 'external' });
    await expect(afterForce).resolves.toEqual({ external: true, trust: 'external' });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: true, trust: 'external' });
    expect(fetchFacts).toHaveBeenCalledTimes(2);
  });

  it('returns the newer result to an older forced caller when requests finish out of order', async () => {
    let releaseOlder!: (facts: { external: boolean; mode: 'group' }) => void;
    let releaseNewer!: (facts: { external: boolean; mode: 'group' }) => void;
    const fetchFacts = vi.fn()
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseOlder = resolve; }))
      .mockImplementationOnce(() => new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseNewer = resolve; }));
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });
    const older = resolve('cli_app', 'oc_chat', { forceRefresh: true });
    const newer = resolve('cli_app', 'oc_chat', { forceRefresh: true });
    releaseNewer({ external: true, mode: 'group' });
    await expect(newer).resolves.toEqual({ external: true, trust: 'external' });
    releaseOlder({ external: false, mode: 'group' });
    await expect(older).resolves.toEqual({ external: true, trust: 'external' });
    await expect(resolve('cli_app', 'oc_chat')).resolves.toEqual({ external: true, trust: 'external' });
  });

  it('evicts cache and request together across the old-request/new-cache capacity interleaving', async () => {
    const target = 'oc_capacity_target';
    let targetCalls = 0;
    let releaseEarly!: (facts: { external: boolean; mode: 'group' }) => void;
    let releaseForced!: (facts: { external: boolean; mode: 'group' }) => void;
    const fetchFacts = vi.fn((_appId: string, chatId: string) => {
      if (chatId !== target) return Promise.resolve({ external: false, mode: 'group' as const });
      targetCalls += 1;
      if (targetCalls === 1) {
        return new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseEarly = resolve; });
      }
      if (targetCalls === 2) {
        return new Promise<{ external: boolean; mode: 'group' }>(resolve => { releaseForced = resolve; });
      }
      return Promise.resolve({ external: true, mode: 'group' as const });
    });
    const resolve = createSubstituteChatTrustResolver({ fetchFacts, now: () => 0, warn: vi.fn() });

    const early = resolve('cli_app', target);
    for (let index = 0; index < 999; index += 1) {
      await resolve('cli_app', `oc_other_${index}`);
    }
    releaseEarly({ external: false, mode: 'group' });
    await expect(early).resolves.toEqual({ external: false, trust: 'internal' });

    const forced = resolve('cli_app', target, { forceRefresh: true });
    await resolve('cli_app', 'oc_capacity_overflow');
    const duringForced = resolve('cli_app', target);
    await expect(duringForced).resolves.toEqual({ external: true, trust: 'external' });
    releaseForced({ external: true, mode: 'group' });
    await expect(forced).resolves.toEqual({ external: true, trust: 'external' });
    await expect(resolve('cli_app', target)).resolves.toEqual({ external: true, trust: 'external' });
  });
});
