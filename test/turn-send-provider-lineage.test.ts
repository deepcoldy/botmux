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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

  it('closes Kimi exact v1-primary -> deleted -> v2-retry direction on the structured identity contract', async () => {
    // Kimi's R17-R21 drift sequence, but through the production cli contract:
    // every real cmdSend execute passes the STRUCTURED identityInput (the
    // version-independent lineage key retains pluginCardActionId even when the
    // serialized primary content is the legacy v1 shape). Phase 1 mints with
    // the v1 serialization as renderedContent plus identityInput; the ledger
    // record is then entirely deleted; phase 2 retries with the v2 string and
    // legacyRenderedContent plus the SAME structured input. The lineage key
    // is identical, so the original UUID is recovered.
    const ledger1 = new TurnSendLedger(dir);
    const uuid1: string[] = [];
    await ledger1.execute(
      KEY, 'final', buildLegacyTurnRequestIdentity(identityA),
      async uuid => { uuid1.push(uuid ?? ''); return 'om_struct_dir_phase1'; },
      { identityInput: identityA },
    );
    expect(uuid1[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    rmSync(ledger1.recordPath(KEY), { force: true });
    ledger1.close();

    const ledger2 = new TurnSendLedger(dir);
    const uuid2: string[] = [];
    try {
      await ledger2.execute(
        KEY, 'final', buildTurnRequestIdentity(identityA),
        async uuid => { uuid2.push(uuid ?? ''); return 'om_struct_dir_phase2'; },
        { identityInput: identityA, legacyRenderedContent: buildLegacyTurnRequestIdentity(identityA) },
      );
      expect(uuid2[0]).toBe(uuid1[0]);
    } finally {
      ledger2.close();
    }
  });

  it('keeps plugin A/B distinct in the mixed v1-primary -> other-plugin-v2-retry interleaving on the structured contract', async () => {
    // Independent adversarial S3/S4 attack against the (now removed) automatic
    // lossy-string alias: a v1-PRIMARY mint of plugin-A writes only the
    // plugin-aware STRUCTURED lineage key when identityInput is supplied (the
    // production path), never the plugin-stripped legacy core. After deleting
    // the ledger, plugin-B's v2 retry with its own structured input gets a
    // distinct lineage key and UUID — the R19 collision stays closed even
    // across the v1/v2 serialization drift.
    const ledgerA = new TurnSendLedger(dir);
    const uuidA: string[] = [];
    await ledgerA.execute(
      KEY, 'final', buildLegacyTurnRequestIdentity(identityA),
      async uuid => { uuidA.push(uuid ?? ''); return 'om_s3_a'; },
      { identityInput: identityA },
    );
    rmSync(ledgerA.recordPath(KEY), { force: true });
    ledgerA.close();

    const ledgerB = new TurnSendLedger(dir);
    const uuidB: string[] = [];
    try {
      await ledgerB.execute(
        KEY, 'final', buildTurnRequestIdentity(identityB),
        async uuid => { uuidB.push(uuid ?? ''); return 'om_s3_b'; },
        { identityInput: identityB, legacyRenderedContent: buildLegacyTurnRequestIdentity(identityA) },
      );
      expect(uuidB[0]).toMatch(/^bts_[0-9a-f]{32}$/);
      expect(uuidB[0]).not.toBe(uuidA[0]);

      const keyA = buildProviderLineageKey({ ledgerId: ledgerA.id(KEY), identity: identityA });
      const keyB = buildProviderLineageKey({ ledgerId: ledgerB.id(KEY), identity: identityB });
      expect(keyA).not.toBe(keyB);
    } finally {
      ledgerB.close();
    }
  });

  it('does not cross-correlate the lossy plugin-stripped v1 string for string-only callers (A/B boundary)', async () => {
    // R25 boundary after the independent adversarial S3/S4 finding: without the
    // structured identityInput, the legacy v1 serialization is byte-identical
    // for plugin-A / plugin-B / a plain request (the plugin dimension was
    // stripped), so the registry must NOT auto-reuse a binding written under
    // that lossy legacy core — doing so reopens the R19 A/B collision in the
    // mixed v1-primary -> other-plugin-v2-retry interleaving. No shipped
    // production mint path is string-only (the cli always supplies
    // identityInput; worker paths use explicit UUIDs); these callers keep the
    // deterministic current-fingerprint UUID. This test bites if an automatic
    // legacy-alias read is reintroduced.
    const ledgerA = new TurnSendLedger(dir);
    const uuidA: string[] = [];
    await ledgerA.execute(
      KEY, 'final', buildLegacyTurnRequestIdentity(identityA),
      async uuid => { uuidA.push(uuid ?? ''); return 'om_boundary_a'; },
    );
    expect(uuidA[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    rmSync(ledgerA.recordPath(KEY), { force: true });
    ledgerA.close();

    const ledgerB = new TurnSendLedger(dir);
    const uuidB: string[] = [];
    try {
      await ledgerB.execute(
        KEY, 'final', buildTurnRequestIdentity(identityB),
        async uuid => { uuidB.push(uuid ?? ''); return 'om_boundary_b'; },
        { legacyRenderedContent: buildLegacyTurnRequestIdentity(identityA) },
      );
      expect(uuidB[0]).toMatch(/^bts_[0-9a-f]{32}$/);
      expect(uuidB[0]).not.toBe(uuidA[0]);
    } finally {
      ledgerB.close();
    }
  });

  it('tolerates a corrupt registry DB for authoritative explicit UUID sends and self-heals', async () => {
    // P2-2 hardening: a corrupt lineage registry must not veto a caller-
    // supplied worker bridge UUID; open() quarantines the corrupt file and
    // recreates an empty registry.
    const dbPath = join(dir, 'provider-uuid-registry.sqlite');
    writeFileSync(dbPath, 'this is definitely not a sqlite database '.repeat(64), { mode: 0o600 });

    const ledger = new TurnSendLedger(dir);
    const seen: string[] = [];
    const result = await ledger.execute(
      { ...KEY, turnId: 'turn_corrupt_explicit' }, 'final', 'bridge-payload',
      async uuid => { seen.push(uuid ?? ''); return 'om_corrupt_ok'; },
      { providerUuid: 'ca_corrupt_healthy_1' },
    );
    expect(result.messageId).toBe('om_corrupt_ok');
    expect(seen[0]).toBe('ca_corrupt_healthy_1');
    expect(existsSync(dbPath)).toBe(true);
    const quarantined = readdirSync(dir).some((name: string) =>
      name.startsWith('provider-uuid-registry.sqlite.corrupt-'));
    expect(quarantined).toBe(true);
    ledger.close();

    // A fresh-mint send after self-heal still works and yields a bts_ UUID.
    const ledger2 = new TurnSendLedger(dir);
    const fresh: string[] = [];
    try {
      await ledger2.execute(
        { ...KEY, turnId: 'turn_corrupt_fresh' }, 'final', buildTurnRequestIdentity(identityA),
        async uuid => { fresh.push(uuid ?? ''); return 'om_corrupt_fresh'; },
        { identityInput: identityA },
      );
      expect(fresh[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    } finally {
      ledger2.close();
    }
  });

  it('close() releases the lazy registry and the ledger reopens on later execute', async () => {
    const ledger = new TurnSendLedger(dir);
    const first: string[] = [];
    await ledger.execute(
      KEY, 'final', buildTurnRequestIdentity(identityA),
      async uuid => { first.push(uuid ?? ''); return 'om_close_1'; },
      { identityInput: identityA },
    );
    expect(first[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    expect(() => ledger.close()).not.toThrow();
    expect(() => ledger.close()).not.toThrow(); // idempotent

    const second: string[] = [];
    await ledger.execute(
      { ...KEY, turnId: 'turn_after_close' }, 'final', buildTurnRequestIdentity(identityA),
      async uuid => { second.push(uuid ?? ''); return 'om_close_2'; },
      { identityInput: identityA },
    );
    expect(second[0]).toMatch(/^bts_[0-9a-f]{32}$/);
    ledger.close();
  });
});
