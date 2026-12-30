import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({ getBotClient: () => ({}) }));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: vi.fn(),
  getMessageDetail: vi.fn(),
  getLarkErrorCode: vi.fn(),
}));

import { config } from '../src/config.js';
import {
  flushIdentityCacheSync,
  recordIdentity,
  searchIdentityCache,
  type IdentityRecord,
} from '../src/im/lark/identity-cache.js';

function identity(openId: string, name: string, updatedAt: number, email?: string): IdentityRecord {
  return { openId, type: 'user', name, ...(email ? { email } : {}), source: 'contact_api', updatedAt };
}

describe('searchIdentityCache', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-identity-search-'));
    config.session.dataDir = dataDir;
  });

  afterEach(() => {
    flushIdentityCacheSync();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('matches cached names and emails case-insensitively without crossing app boundaries', () => {
    recordIdentity('cli_search_a', {
      openId: 'ou_shared', type: 'user', name: 'Alice Zhang', avatarUrl: 'https://example.com/alice.png', source: 'contact_api',
    });
    recordIdentity('cli_search_a', {
      openId: 'ou_email', type: 'user', name: 'Someone Else', email: 'Alias@Example.COM', source: 'contact_api',
    });
    recordIdentity('cli_search_b', {
      openId: 'ou_shared', type: 'user', name: 'Bob', source: 'contact_api',
    });
    recordIdentity('cli_search_b', {
      openId: 'ou_other', type: 'user', name: 'Alice Other', source: 'contact_api',
    });
    // A later sender event must not discard an already-cached avatar.
    recordIdentity('cli_search_a', { openId: 'ou_shared', type: 'user', source: 'sender' });

    expect(searchIdentityCache('cli_search_a', 'ALICE').map(rec => rec.openId)).toEqual(['ou_shared']);
    expect(searchIdentityCache('cli_search_a', 'alias@').map(rec => rec.openId)).toEqual(['ou_email']);
    expect(searchIdentityCache('cli_search_b', 'alice').map(rec => rec.openId)).toEqual(['ou_other']);
    expect(searchIdentityCache('cli_search_a', 'alice')[0]?.avatarUrl).toBe('https://example.com/alice.png');
  });

  it('dedupes hydrated open_ids, orders deterministically, and honors the result limit', () => {
    writeFileSync(join(dataDir, 'identities-cli_search_dedupe.json'), JSON.stringify([
      identity('ou_old', 'Alice Old', 10),
      identity('ou_b', 'Alice B', 20),
      identity('ou_new', 'Stale duplicate', 30),
      identity('ou_a', 'Alice A', 20),
      identity('ou_new', 'Alice New', 30, 'alice.new@example.com'),
    ]));

    const all = searchIdentityCache('cli_search_dedupe', 'alice');
    expect(all.map(rec => rec.openId)).toEqual(['ou_new', 'ou_a', 'ou_b', 'ou_old']);
    expect(all[0]?.name).toBe('Alice New');
    expect(searchIdentityCache('cli_search_dedupe', 'alice', 2).map(rec => rec.openId))
      .toEqual(['ou_new', 'ou_a']);
    expect(searchIdentityCache('cli_search_dedupe', 'alice', 0)).toEqual([]);
  });

  it('does not treat a blank keyword as a match-all query', () => {
    recordIdentity('cli_search_blank', { openId: 'ou_alice', name: 'Alice', source: 'mention' });
    expect(searchIdentityCache('cli_search_blank', '   ')).toEqual([]);
  });
});
