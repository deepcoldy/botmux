import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverAttachments } from '../src/services/takeover-attachments.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'takeover-bytes-'));
  roots.push(root);
  const clock = { now: 1000 };
  const cache = new TakeoverAttachments(root, () => clock.now);
  const request = { appId: 'cli_test', sessionKey: 'root', messageId: 'om_input', expiresAtMs: 2000,
    resources: [{ type: 'file' as const, key: '../../untrusted', name: '../../untrusted' }] };
  return { root, clock, cache, request };
}

describe('takeover attachment window', () => {
  it('cleans an empty pre-marker crash directory and still expires later valid attachments', async () => {
    const { root, clock, cache, request } = setup();
    mkdirSync(join(root, '0'.repeat(64)));
    await cache.retain(request, async (_resource, path) => { writeFileSync(path, 'bytes'); });
    clock.now = 2000;
    cache.expire();
    expect(readdirSync(root)).toEqual([]);
  });

  it('reports corrupt expiry metadata without starving other expired duties', async () => {
    const { root, clock, cache, request } = setup();
    const corrupt = join(root, '0'.repeat(64)); mkdirSync(corrupt);
    writeFileSync(join(corrupt, 'expiry.json'), 'incomplete');
    await cache.retain(request, async (_resource, path) => { writeFileSync(path, 'bytes'); });
    clock.now = 2000;
    expect(() => cache.expire()).toThrow();
    expect(readdirSync(root)).toEqual(['0'.repeat(64)]);
  });

  it('keeps real bytes independently of main-session attachments and deletes only after expiry', async () => {
    const { root, clock, cache, request } = setup();
    await cache.retain(request, async (_resource, path) => { writeFileSync(path, Buffer.from([0, 1, 255])); });
    const reopened = new TakeoverAttachments(root, () => clock.now);
    expect(reopened.complete(request)).toBe(true);
    const directory = join(root, readdirSync(root)[0]);
    expect(readFileSync(join(directory, '0.bin'))).toEqual(Buffer.from([0, 1, 255]));
    clock.now = 1999;
    reopened.expire();
    expect(reopened.complete(request)).toBe(true);
    clock.now = 2000;
    reopened.expire();
    expect(readdirSync(root)).toEqual([]);
    expect(reopened.complete(request)).toBe(false);
  });

  it('unlinks completed and partial bytes at expiry without waiting for a blocked downloader', async () => {
    const { root, clock, cache, request } = setup();
    const next = { ...request, expiresAtMs: 60_000, resources: [...request.resources, request.resources[0]] };
    let entered!: (value: { path: string; signal: AbortSignal }) => void;
    const second = new Promise<{ path: string; signal: AbortSignal }>(resolve => { entered = resolve; });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const retain = cache.retain(next, async (_resource, path, signal) => {
      writeFileSync(path, 'original bytes');
      if (++calls === 2) {
        entered({ path, signal });
        await barrier; // Deliberately ignores the cancellation until the test releases it.
      }
    });
    try {
      const { path, signal } = await second;
      const completed = join(root, readdirSync(root)[0], '0.bin');
      clock.now = next.expiresAtMs - 1;
      cache.expire();
      expect(readFileSync(completed, 'utf8')).toBe('original bytes');
      expect(readFileSync(path, 'utf8')).toBe('original bytes');
      expect(signal.aborted).toBe(false);
      clock.now = next.expiresAtMs;
      cache.expire();
      expect(signal.aborted).toBe(true);
      expect(existsSync(completed)).toBe(false);
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      release();
      await retain;
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it('does not publish bytes whose download completes after expiration', async () => {
    const { root, clock, cache, request } = setup();
    await cache.retain(request, async (_resource, path) => {
      writeFileSync(path, 'late'); clock.now = 2001;
    });
    expect(readdirSync(root)).toEqual([]);
    expect(cache.complete(request)).toBe(false);
  });

  it('keeps incomplete downloads explicit and can retry after a fresh owner opens', async () => {
    const { root, clock, cache, request } = setup();
    await expect(cache.retain(request, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(cache.complete(request)).toBe(false);
    const reopened = new TakeoverAttachments(root, () => clock.now);
    await reopened.retain(request, async (_resource, path) => { writeFileSync(path, 'retry'); });
    expect(reopened.complete(request)).toBe(true);
  });
});
