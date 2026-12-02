/**
 * Unit tests for chat-first-seen-store's `markSeenBulkDetailed` — the
 * provenance signal that defaultOncall's auto-bind judge relies on to
 * distinguish "we already knew about this chat" from "we're stamping it
 * right now".
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/services/chat-first-seen-store.js';

describe('chat-first-seen-store.markSeenBulkDetailed', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-fs-store-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports preexisting=false on first stamp, then preexisting=true on subsequent reads', () => {
    store.init('app_x');

    const first = store.markSeenBulkDetailed(['chat_a']);
    expect(first.get('chat_a')?.preexisting).toBe(false);
    const firstStamp = first.get('chat_a')!.firstSeenAt;
    expect(firstStamp).toBeGreaterThan(0);

    const again = store.markSeenBulkDetailed(['chat_a']);
    expect(again.get('chat_a')?.preexisting).toBe(true);
    expect(again.get('chat_a')?.firstSeenAt).toBe(firstStamp);
  });

  it('mixed call: each id reports its own preexisting flag', () => {
    store.init('app_x');
    store.markSeenBulkDetailed(['chat_old']); // seed

    const r = store.markSeenBulkDetailed(['chat_old', 'chat_new']);
    expect(r.get('chat_old')?.preexisting).toBe(true);
    expect(r.get('chat_new')?.preexisting).toBe(false);
  });

  it('back-compat markSeenBulk still returns plain timestamps', () => {
    store.init('app_x');
    const r = store.markSeenBulk(['chat_a', 'chat_b']);
    expect(r.get('chat_a')).toBeTypeOf('number');
    expect(r.get('chat_b')).toBeTypeOf('number');
  });
});
