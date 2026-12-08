import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CARD_ACTION_PROVENANCE_TTL_MS,
  MemoryCardActionProvenanceStore,
  SqliteCardActionProvenanceStore,
} from '../src/core/plugins/card-action-provenance.js';

describe('card action provenance store (memory)', () => {
  it('records, reads, upserts and prunes by TTL', () => {
    const store = new MemoryCardActionProvenanceStore();
    const now = Date.now();
    store.record({ messageId: 'om_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send', createdAt: now });
    expect(store.get('om_1')).toMatchObject({ messageId: 'om_1', pluginId: 'demo', larkAppId: 'cli_a' });

    // Upsert by message id refreshes the owner/source.
    store.record({ messageId: 'om_1', larkAppId: 'cli_a', pluginId: 'victim', source: 'plugin-card-response', createdAt: now + 1 });
    expect(store.get('om_1')?.pluginId).toBe('victim');

    // Missing/blank keys are ignored.
    store.record({ messageId: '  ', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
    expect(store.get('  ')).toBeUndefined();
    expect(store.get('om_missing')).toBeUndefined();

    // TTL prune removes only records older than the window.
    store.record({ messageId: 'om_old', larkAppId: 'cli_a', pluginId: 'demo', source: 'plugin-command', createdAt: now - CARD_ACTION_PROVENANCE_TTL_MS - 1000 });
    expect(store.prune(now, CARD_ACTION_PROVENANCE_TTL_MS)).toBe(1);
    expect(store.get('om_old')).toBeUndefined();
    expect(store.get('om_1')).toBeDefined();
  });
});

describe('card action provenance store (sqlite)', () => {
  let dir: string | undefined;
  let store: SqliteCardActionProvenanceStore | undefined;

  afterEach(() => {
    try { store?.close(); } catch { /* already closed */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('persists records across reopen and enforces the message-id primary key', () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-card-provenance-'));
    const dbPath = join(dir, 'nested', 'provenance.sqlite');
    store = SqliteCardActionProvenanceStore.open(dbPath);
    store.record({ messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'demo', source: 'cli-send' });
    store.record({ messageId: 'om_card_2', larkAppId: 'cli_a', pluginId: 'plugin-cmd', source: 'plugin-command' });
    expect(store.get('om_card_1')?.pluginId).toBe('demo');
    store.close();

    // Reopen the same file: records survive and the schema is reused.
    store = SqliteCardActionProvenanceStore.open(dbPath);
    expect(store.get('om_card_1')).toMatchObject({ pluginId: 'demo', source: 'cli-send' });
    expect(store.get('om_card_2')?.source).toBe('plugin-command');

    // Upsert updates the same row instead of duplicating the primary key.
    store.record({ messageId: 'om_card_1', larkAppId: 'cli_a', pluginId: 'victim', source: 'plugin-card-response' });
    expect(store.get('om_card_1')?.pluginId).toBe('victim');

    // A TTL prune with a far-future reference removes all (recent) rows.
    expect(store.prune(Number.MAX_SAFE_INTEGER, 1)).toBeGreaterThanOrEqual(2);
    expect(store.get('om_card_1')).toBeUndefined();
    expect(store.get('om_card_2')).toBeUndefined();
  });
});
