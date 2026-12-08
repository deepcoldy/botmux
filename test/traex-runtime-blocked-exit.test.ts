import { describe, expect, it } from 'vitest';

import {
  WORKER_EXIT_RUNTIME_RETIRED,
  WORKER_EXIT_TRAEX_RPC_VIEWER_BLOCKED,
  WORKER_EXIT_TRAEX_RUNTIME_BLOCKED,
} from '../src/core/retired-runtime-exit.js';
import {
  classifyTraexRuntimeExit,
  forgetTraexRuntimeDeferredNotice,
  shouldPublishTraexRuntimeDeferredNotice,
  traexRuntimeDeferredNoticeKey,
  type TraexRuntimeDeferredNoticeCache,
} from '../src/core/traex-runtime-exit.js';

describe('TRAE runtime blocked exit', () => {
  it('never auto-starts a successor for a bounded gate timeout', () => {
    expect(classifyTraexRuntimeExit(WORKER_EXIT_TRAEX_RUNTIME_BLOCKED)).toEqual({
      deliberate: true,
      blocked: true,
      autoSuccessor: false,
      inputRecovery: 'deferred-journal',
    });
  });

  it('keeps a post-dispatch RPC viewer timeout out of both journal replay and auto-successor', () => {
    expect(classifyTraexRuntimeExit(WORKER_EXIT_TRAEX_RPC_VIEWER_BLOCKED)).toEqual({
      deliberate: true,
      blocked: true,
      autoSuccessor: false,
      inputRecovery: 'rpc-teardown',
    });
  });

  it('keeps runtime retirement as the only auto-successor exit', () => {
    expect(classifyTraexRuntimeExit(WORKER_EXIT_RUNTIME_RETIRED)).toEqual({
      deliberate: true,
      blocked: false,
      autoSuccessor: true,
      inputRecovery: 'successor-journal',
    });
    expect(classifyTraexRuntimeExit(1)).toEqual({
      deliberate: false,
      blocked: false,
      autoSuccessor: false,
      inputRecovery: 'none',
    });
  });

  it('dedupes the terminal notice across worker generations', () => {
    const detail = 'requested content bbbbbbbbbbbb; content aaaaaaaaaaaa (running, pid 1, session s)';
    // No worker generation in the key: a respawn hitting the same blocker
    // reuses the same key and therefore sends no second notice.
    expect(traexRuntimeDeferredNoticeKey(detail)).toBe(traexRuntimeDeferredNoticeKey(detail));
    expect(traexRuntimeDeferredNoticeKey(detail)).not.toBe(traexRuntimeDeferredNoticeKey(`${detail} (released)`));
  });

  it('expires an old notice and bounds the cross-generation cache', () => {
    const cache: TraexRuntimeDeferredNoticeCache = new Map();
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'blocked-a', 1_000)).toBe(true);
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'blocked-a', 1_001)).toBe(false);
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'blocked-b', 1_002)).toBe(true);
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'blocked-b', 1_000 + 24 * 60 * 60_000)).toBe(true);
    for (let index = 0; index < 300; index += 1) {
      expect(shouldPublishTraexRuntimeDeferredNotice(cache, `other-${index}`, 'blocked', 2_000_000)).toBe(true);
    }
    expect(cache.size).toBeLessThan(300);
    expect(cache.has('other-0')).toBe(false);
    expect(cache.has('other-299')).toBe(true);
  });

  it('does not let an old same-millisecond rejection erase a newer send', () => {
    const cache: TraexRuntimeDeferredNoticeCache = new Map();
    const now = 1_000_000;
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'same-key', now)).toBe(true);
    const oldSend = cache.get('session')!;
    // A lifecycle boundary removes the old entry. The next generation then
    // sends the same key in the SAME millisecond and completes successfully.
    cache.delete('session');
    expect(shouldPublishTraexRuntimeDeferredNotice(cache, 'session', 'same-key', now)).toBe(true);
    const newSend = cache.get('session')!;
    expect(newSend).not.toBe(oldSend);
    forgetTraexRuntimeDeferredNotice(cache, 'session', oldSend);
    expect(cache.get('session')).toBe(newSend);
    forgetTraexRuntimeDeferredNotice(cache, 'session', newSend);
    expect(cache.has('session')).toBe(false);
  });
});
