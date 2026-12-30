import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import {
  assertSubstituteReadOnlyExecutionPolicy,
  resolveSubstituteReadOnlyLaunchPolicy,
} from '../src/core/substitute-read-only-runtime.js';

interface InitConfig {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  substituteReadOnly?: {
    schemaVersion: 1;
    external: boolean;
    trust: 'internal' | 'external' | 'unknown';
    source?: 'im-user-bridge';
  };
  [key: string]: unknown;
}

const INTERNAL_MARKER = {
  schemaVersion: 1 as const,
  external: false as const,
  trust: 'internal' as const,
};

function loadTrustFunctions(
  initialMarker: InitConfig['substituteReadOnly'],
  trust: () => Promise<{ external: boolean; trust: 'internal' | 'external' | 'unknown' }>,
) {
  const lastInitConfig: InitConfig = {
    sessionId: 'sess-launch',
    larkAppId: 'cli_trust_sync',
    chatId: 'oc_human_dm',
    substituteReadOnly: initialMarker,
  };
  const scope: Record<string, unknown> = {
    lastInitConfig,
    log: vi.fn(),
    resolveSubstituteReadOnlyLaunchPolicy,
    resolveSubstituteChatTrust: trust,
    assertSubstituteReadOnlyExecutionPolicy,
    readGlobalConfig: () => ({ personalSubstitute: undefined }),
    loadBotConfigs: () => [],
    applyGuestToolPolicyToPersonalSubstitute: (raw: unknown) => raw,
  };
  const refresh = loadWorkerFunction<(cfg: InitConfig) => Promise<void>>(
    'refreshSubstituteReadOnlyTrustForLaunch',
    scope,
  );
  const assertTrust = loadWorkerFunction<() => Promise<void>>(
    'assertSubstituteReadOnlyExecutionTrust',
    scope,
  );
  return { lastInitConfig, refresh, assertTrust };
}

describe('substitute read-only launch trust syncs the stored init config', () => {
  it('mirrors a cold-launch internal→unknown downgrade before the first input gate', async () => {
    // The detached worker resolver fails closed to unknown when the Bot cannot
    // see a human P2P/chat (chat_facts_unknown), exactly as in the incident.
    const trust = vi.fn(async () => ({ external: true, trust: 'unknown' as const }));
    const { lastInitConfig, refresh, assertTrust } = loadTrustFunctions(INTERNAL_MARKER, trust);

    // spawnCliBody normalizes backendType on a shallow clone of the init object.
    const cfg: InitConfig = { ...lastInitConfig, backendType: 'hc' };
    await refresh(cfg);

    const downgraded = { schemaVersion: 1, external: true, trust: 'unknown' as const };
    expect(cfg.substituteReadOnly).toEqual(downgraded);
    // startAndRecordSessionMcpGatewayHost and the dequeue assertion read
    // lastInitConfig, not the spawn clone.
    expect(lastInitConfig.substituteReadOnly).toEqual(downgraded);

    // The first queued input must now be admitted against the downgraded marker
    // instead of comparing it with the stale internal snapshot.
    await expect(assertTrust()).resolves.toBeUndefined();
  });

  it('keeps rejecting a still-internal snapshot when chat trust turns external at dequeue', async () => {
    let current = { external: false, trust: 'internal' as const };
    const trust = vi.fn(async () => current);
    const { lastInitConfig, refresh, assertTrust } = loadTrustFunctions(INTERNAL_MARKER, trust);

    // Launch reproves the chat and keeps the internal snapshot.
    const cfg: InitConfig = { ...lastInitConfig };
    await refresh(cfg);
    expect(lastInitConfig.substituteReadOnly).toEqual(INTERNAL_MARKER);

    // Runtime transition after launch must still block writes to the internal
    // snapshot: its grants include private-chat/document reads.
    current = { external: true, trust: 'unknown' as const };
    await expect(assertTrust()).rejects.toThrow('substitute_read_only_chat_trust_changed');
  });

  it('does not sync the resolved marker into a different session init config', async () => {
    const trust = vi.fn(async () => ({ external: true, trust: 'unknown' as const }));
    const { lastInitConfig, refresh } = loadTrustFunctions(INTERNAL_MARKER, trust);

    const otherSessionCfg: InitConfig = { ...lastInitConfig, sessionId: 'sess-other' };
    await refresh(otherSessionCfg);

    expect(otherSessionCfg.substituteReadOnly).toMatchObject({ external: true, trust: 'unknown' });
    expect(lastInitConfig.sessionId).toBe('sess-launch');
    expect(lastInitConfig.substituteReadOnly).toEqual(INTERNAL_MARKER);
  });
});
