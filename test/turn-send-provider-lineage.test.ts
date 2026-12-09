/**
 * Option B end-to-end semantics for the provider-UUID lineage registry
 * (PR #4872 R22, Kimi R21 review 6251740721):
 *
 *  P2 — a logical upgrade retry whose ledger final/publication record was
 *       entirely deleted and whose serialization drifted to the legacy
 *       identity shape still reuses the ORIGINAL provider UUID (the durable
 *       lineage registry survives the ledger record and a new ledger instance
 *       / process reopening the same SQLite file).
 *  P1 — two plugin attributions A/B that differ only in pluginCardActionId
 *       mint DISTINCT provider UUIDs (the R19 A/B collision stays closed).
 *
 * These drive the real `TurnSendLedger` + real registry (SQLite by default;
 * Memory injected for the concurrency/ordering cases) with real dispatch
 * callbacks capturing the UUID handed to the provider effect.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnSendLedger, type TurnSendLedgerKey } from '../src/services/turn-send-ledger.js';
import {
  MemoryProviderUuidRegistry,
  SqliteProviderUuidRegistry,
  buildProviderLineageKey,
  lineageKeyForRenderedContent,
} from '../src/services/provider-uuid-registry.js';
import {
  buildLegacyTurnRequestIdentity,
  buildTurnRequestIdentity,
  type TurnRequestIdentityInput,
} from '../src/core/turn-request-identity.js';

const KEY: TurnSendLedgerKey = { larkAppId: 'cli_a', sessionId: 'sess-lineage', turnId: 'turn-lineage' };

const identityA: TurnRequestIdentityInput = {
  content: 'final answer from plugin A',
  destination: { mode: 'lark-im', larkAppId: 'cli_a', sessionId: 'sess-lineage', chatId: 'oc_lineage' },
  addressing: { mentions: [], replyTargetSenderOpenId: 'ou_owner' },
  presentation: { voice: false, slash: false },
  controls: { followThreadMode: 'off' },
  attachments: [],
  pluginCardActionId: 'plugin-a',
};
const identityB: TurnRequestIdentityInput = { ...identityA, pluginCardActionId: 'plugin-b' };

describe('TurnSendLedger provider UUID lineage (Option B)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr4872-lineage-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reuses the original UUID after the ledger record is deleted and the identity drifts to v1', async () => {
    // Phase 1: original accepted final through the real ledger with the
    // default SQLite lineage registry next to the ledger root.
    const ledger1 = new TurnSendLedger(dir);
    const uuidsPhase1: string[] = [];
    const dispatch1 = vi.fn(async (uuid?: string) => {
      uuidsPhase1.push(uuid ?? '');
      return 'om_original_final';
    });
    const result1 = await ledger1.execute(
      KEY, 'final', buildTurnRequestIdentity(identityA), dispatch1,
      { identityInput: identityA },
    );
    expect(result1.messageId).toBe('om_original_final');
    const uuid1 = uuidsPhase1[0]!;
    expect(uuid1).toMatch(/^bts_[0-9a-f]{32}$/);
    expect(dispatch1).toHaveBeenCalledOnce();

    // Simulate total ledger-record loss (receipt loss + cleanup): delete the
    // ledger JSON; the separate registry SQLite file must remain.
    rmSync(ledger1.recordPath(KEY), { force: true });

    // Phase 2: a retry in a NEW ledger instance (new process) reopens the same
    // registry DB. The retry presents the legacy v1 serialization (schema
    // drift, plugin dimension stripped) but the cli still supplies the same
    // structured identity input for the version-independent lineage key.
    const ledger2 = new TurnSendLedger(dir);
    const uuidsPhase2: string[] = [];
    const dispatch2 = vi.fn(async (uuid?: string) => {
      uuidsPhase2.push(uuid ?? '');
      return 'om_retry_final';
    });
    const result2 = await ledger2.execute(
      KEY, 'final', buildLegacyTurnRequestIdentity(identityA), dispatch2,
      { identityInput: identityA },
    );
    expect(result2.messageId).toBe('om_retry_final');
    expect(dispatch2).toHaveBeenCalledOnce();
    // The provider effect receives the ORIGINAL UUID -> Feishu dedupes.
    expect(uuidsPhase2[0]).toBe(uuid1);

    // The registry row is keyed by the structured (plugin-aware) lineage and
    // is readable from a freshly opened registry handle (new process).
    const key = buildProviderLineageKey({ ledgerId: ledger1.id(KEY), identity: identityA });
    const reopened = SqliteProviderUuidRegistry.open(join(dir, 'provider-uuid-registry.sqlite'));
    try {
      expect(reopened.get(key)?.providerUuid).toBe(uuid1);
    } finally {
      reopened.close();
    }
  });

  it('mints distinct UUIDs for plugin A/B lineages that differ only in plugin dimension', async () => {
    const registry = new MemoryProviderUuidRegistry();
    const ledgerA = new TurnSendLedger(dir, { providerUuidRegistry: registry });
    const uuidA: string[] = [];
    await ledgerA.execute(
      KEY, 'final', buildTurnRequestIdentity(identityA),
      async uuid => { uuidA.push(uuid ?? ''); return 'om_a'; },
      { identityInput: identityA },
    );
    expect(uuidA[0]).toMatch(/^bts_[0-9a-f]{32}$/);

    // The completed A record fences a same-key distinct final; remove it to
    // model the record-loss collision window in which B mints.
    rmSync(ledgerA.recordPath(KEY), { force: true });

    const ledgerB = new TurnSendLedger(dir, { providerUuidRegistry: registry });
    const uuidB: string[] = [];
    await ledgerB.execute(
      KEY, 'final', buildTurnRequestIdentity(identityB),
      async uuid => { uuidB.push(uuid ?? ''); return 'om_b'; },
      { identityInput: identityB },
    );
    expect(uuidB[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    expect(uuidB[0]).not.toBe(uuidA[0]);

    const keyA = buildProviderLineageKey({ ledgerId: ledgerA.id(KEY), identity: identityA });
    const keyB = buildProviderLineageKey({ ledgerId: ledgerB.id(KEY), identity: identityB });
    expect(keyA).not.toBe(keyB);
    expect(registry.get(keyA)?.providerUuid).toBe(uuidA[0]);
    expect(registry.get(keyB)?.providerUuid).toBe(uuidB[0]);
  });

  it('persists the lineage binding BEFORE the provider dispatch runs', async () => {
    const registry = new MemoryProviderUuidRegistry();
    const ledger = new TurnSendLedger(dir, { providerUuidRegistry: registry });
    let observedInsideDispatch: string | undefined;
    const key = buildProviderLineageKey({ ledgerId: ledger.id(KEY), identity: identityA });
    await ledger.execute(
      KEY, 'final', buildTurnRequestIdentity(identityA),
      async uuid => {
        // The registry must already hold the binding when the effect starts.
        observedInsideDispatch = registry.get(key)?.providerUuid;
        return 'om_pre_effect';
      },
      { identityInput: identityA },
    );
    expect(observedInsideDispatch).toMatch(/^bts_[0-9a-f]{32}$/);
  });

  it('keeps an explicit caller provider UUID (worker bridge/handoff) authoritative and binds it', async () => {
    const registry = new MemoryProviderUuidRegistry();
    const ledger = new TurnSendLedger(dir, { providerUuidRegistry: registry });
    const seen: string[] = [];
    await ledger.execute(
      KEY, 'final', JSON.stringify(['target', 'interactive', 'card-body']),
      async uuid => { seen.push(uuid ?? ''); return 'om_bridge'; },
      { providerUuid: 'ca_dispatch_abc123' },
    );
    expect(seen[0]).toBe('ca_dispatch_abc123');
    const lineageKey = buildProviderLineageKey({
      ledgerId: ledger.id(KEY),
      content: JSON.stringify(['target', 'interactive', 'card-body']),
    });
    expect(registry.get(lineageKey)?.providerUuid).toBe('ca_dispatch_abc123');
  });

  it('reuses the persisted publication UUID and associates it with the lineage', async () => {
    const registry = new MemoryProviderUuidRegistry();
    const ledger = new TurnSendLedger(dir, { providerUuidRegistry: registry });
    const content = 'publication-recovery-content';
    const fingerprint = createHash('sha256').update(content).digest('hex');
    // Hand-craft an in-flight publication checkpoint (no final yet).
    const record = {
      ...KEY,
      version: 1 as const,
      publication: { fingerprint, providerUuid: 'bts_pub0000000000000000000000000000001', startedAtMs: Date.now() },
    };
    const { atomicWriteFileSync } = await import('../src/utils/atomic-write.js');
    mkdirSync(join(dir, 'turn-send-ledger', KEY.sessionId), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(ledger.recordPath(KEY), JSON.stringify(record), { mode: 0o600 });

    const seen: string[] = [];
    await ledger.execute(
      KEY, 'final', content,
      async uuid => { seen.push(uuid ?? ''); return 'om_recovered'; },
    );
    expect(seen[0]).toBe('bts_pub0000000000000000000000000000001');
    // The string-content lineage key (no identityInput) learned the UUID.
    const lineageKey = lineageKeyForRenderedContent(ledger.id(KEY), content);
    expect(registry.get(lineageKey)?.providerUuid).toBe('bts_pub0000000000000000000000000000001');
  });
});
