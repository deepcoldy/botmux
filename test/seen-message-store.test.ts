/**
 * seen-message-store: 按 message_id 的**持久化**去重。
 *
 * 重点验证它相对旧的内存去重 (event_id, 2h, 重启即清空) 补上的两个缺口：
 *  - 跨「daemon 重启」仍去重（_resetCacheForTest 模拟重启从盘重载）；
 *  - 8h TTL 盖住飞书 6h 那一档重推（旧的 2h 盖不住）。
 *
 * Run: pnpm vitest run test/seen-message-store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimMessageOnce, claimTimes, hasClaimedMessage, hasListenerPreflightRejection, hasPendingListenerPreflight, legacyEvidenceMayBeIncomplete, markListenerPreflightPending, markListenerPreflightRejected, releaseMessageClaim, _resetCacheForTest } from '../src/services/seen-message-store.js';

const APP = 'app-test';
const HOUR = 60 * 60_000;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-seen-msg-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  _resetCacheForTest();
});

afterEach(() => {
  _resetCacheForTest();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('seen-message-store', () => {
  it('first claim processes, immediate duplicate is suppressed', () => {
    expect(claimMessageOnce(APP, 'om_1')).toBe(true);
    expect(claimMessageOnce(APP, 'om_1')).toBe(false);
  });

  it('distinct message_ids are independent', () => {
    expect(claimMessageOnce(APP, 'om_a')).toBe(true);
    expect(claimMessageOnce(APP, 'om_b')).toBe(true);
  });

  it('empty message_id can never be deduped (never silently drops)', () => {
    expect(claimMessageOnce(APP, '')).toBe(true);
    expect(claimMessageOnce(APP, '')).toBe(true);
  });

  it('persists the claim to disk under the app-namespaced file', () => {
    claimMessageOnce(APP, 'om_disk');
    expect(existsSync(join(dataDir, 'dedup', `seen-messages-${APP}.json`))).toBe(true);
  });

  it('preserves ordinary delivery retention when recording and settling a screening marker', () => {
    const file = join(dataDir, 'dedup', `seen-messages-${APP}.json`);
    claimMessageOnce(APP, 'om_initial');
    const expires = Date.now() + HOUR;
    writeFileSync(file, JSON.stringify(Object.fromEntries(
      Array.from({ length: 8000 }, (_, index) => [`om_seed_${index}`, expires]),
    )));
    _resetCacheForTest();
    const messageId = 'om_screened';
    claimMessageOnce(APP, messageId);
    const deliveries = Object.keys(JSON.parse(readFileSync(file, 'utf8')));

    markListenerPreflightPending(APP, messageId);
    expect(hasPendingListenerPreflight(APP, messageId)).toBe(true);
    markListenerPreflightRejected(APP, messageId);
    _resetCacheForTest();

    expect(deliveries.every(id => hasClaimedMessage(APP, id))).toBe(true);
    expect(hasPendingListenerPreflight(APP, messageId)).toBe(false);
    expect(hasListenerPreflightRejection(APP, messageId)).toBe(true);
  });

  it('CORE: dedup survives a daemon restart (reloads from disk)', () => {
    expect(claimMessageOnce(APP, 'om_persist')).toBe(true);
    _resetCacheForTest(); // 模拟 daemon 重启 / 崩溃循环：内存表清空，但盘上还在
    expect(claimMessageOnce(APP, 'om_persist')).toBe(false);
  });

  it('CORE: suppresses the 6h re-push tier (beyond the old 2h TTL)', () => {
    const t0 = 1_000_000_000_000;
    expect(claimMessageOnce(APP, 'om_6h', t0)).toBe(true);
    // 旧实现 2h TTL 在这里会漏；新实现 8h TTL 仍挡住。
    expect(claimMessageOnce(APP, 'om_6h', t0 + 6 * HOUR)).toBe(false);
  });

  it('lets a genuinely old (>8h) re-arrival through after TTL expiry', () => {
    const t0 = 1_000_000_000_000;
    expect(claimMessageOnce(APP, 'om_ttl', t0)).toBe(true);
    expect(claimMessageOnce(APP, 'om_ttl', t0 + 8 * HOUR + 1)).toBe(true);
  });

  it('claimTimes bounds retention by the oldest live claim once the entry cap is reached', () => {
    const file = join(dataDir, 'dedup', `seen-messages-${APP}.json`);
    const at = Date.now();
    // Derive the real TTL from one claim instead of copying the constant.
    claimMessageOnce(APP, 'om_ttl_probe', at);
    const ttl = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>)['om_ttl_probe']! - at;
    // 5001 live delivery claims (the cap is 5000), oldest `span` ms before `at`.
    const span = 5000_000;
    const snapshot = Object.fromEntries(
      Array.from({ length: 5001 }, (_, index) => [`om_cap_${index}`, at - span + index * 1000 + ttl]),
    );
    writeFileSync(file, JSON.stringify(snapshot));
    _resetCacheForTest();
    const times = claimTimes(APP, at);
    // The oldest surviving claim is om_cap_0; cap eviction makes that the
    // retention boundary rather than at-TTL (which would be much older).
    expect(times.retainedSince).toBe(at - span);
    expect(times.latestAt).toBe(at);
  });

  it('claimTimes uses the TTL floor below the entry cap', () => {
    const at = Date.now();
    claimMessageOnce(APP, 'om_recent_a', at - HOUR);
    claimMessageOnce(APP, 'om_recent_b', at - 30 * 60_000);
    _resetCacheForTest();
    const times = claimTimes(APP, at);
    expect(times.retainedSince).toBe(at - 8 * HOUR);
    expect(times.latestAt).toBe(at - 30 * 60_000);
  });

  it('recycles expired legacy claims into 24h evidence before rewriting a cap-sized snapshot', () => {
    const file = join(dataDir, 'dedup', `seen-messages-${APP}.json`);
    const evidenceFile = join(dataDir, 'dedup', `seen-message-evidence-${APP}.ndjson`);
    const at = Date.now();
    claimMessageOnce(APP, 'om_ttl_probe', at);
    const ttl = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>)['om_ttl_probe']! - at;
    // 旧版本只写平铺 JSON；5001 条覆盖实际条数上限，且全部已过我方的 8h 去重期。
    writeFileSync(file, JSON.stringify(Object.fromEntries(
      Array.from({ length: 5001 }, (_, index) => [`om_cap_${index}`, at + ttl]),
    )));
    rmSync(evidenceFile, { force: true });
    _resetCacheForTest();

    const later = at + 9 * HOUR;
    expect(claimTimes(APP, later).latestAt).toBe(at);
    expect(hasClaimedMessage(APP, 'om_cap_0', later, { recoveryWindow24h: true })).toBe(true);
    expect(hasClaimedMessage(APP, 'om_cap_5000', later, { recoveryWindow24h: true })).toBe(true);
    // 距存活边界虽不足 8h，达到旧表上限本身也足以让更早证据完整性不可证。
    expect(legacyEvidenceMayBeIncomplete(APP, at - HOUR, at - HOUR + 60_000)).toBe(true);

    // 新认领会裁剪并重写平铺文件；24h 证据必须先已落盘，重启后首尾 ID 都仍在。
    expect(claimMessageOnce(APP, 'om_after_legacy', later)).toBe(true);
    const rewritten = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>;
    expect(rewritten.om_cap_0).toBeUndefined();
    expect(rewritten.om_cap_5000).toBeUndefined();
    _resetCacheForTest();
    expect(hasClaimedMessage(APP, 'om_cap_0', later, { recoveryWindow24h: true })).toBe(true);
    expect(hasClaimedMessage(APP, 'om_cap_5000', later, { recoveryWindow24h: true })).toBe(true);
    // 原有 8h 实时去重口径不被 24h 补收证据改变。
    expect(hasClaimedMessage(APP, 'om_cap_0', later)).toBe(false);
  });

  it('releases 24h recovery evidence even after the 8h live claim has expired', () => {
    const at = Date.now();
    claimMessageOnce(APP, 'om_release_expired', at);
    const later = at + 9 * HOUR;
    _resetCacheForTest();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      releaseMessageClaim(APP, 'om_release_expired');
    } finally {
      clock.mockRestore();
    }
    _resetCacheForTest();
    expect(hasClaimedMessage(APP, 'om_release_expired', later, { recoveryWindow24h: true })).toBe(false);
  });

  it('keeps a same-millisecond reclaim after release through sidecar compaction and reload', () => {
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      claimMessageOnce(APP, 'om_reclaim_same_ms');
      releaseMessageClaim(APP, 'om_reclaim_same_ms');
      expect(claimMessageOnce(APP, 'om_reclaim_same_ms')).toBe(true);
    } finally {
      clock.mockRestore();
    }
    // 第一次读取会压实 sidecar；第二次 reload 验证压实后的记录仍保留重新认领。
    _resetCacheForTest();
    expect(hasClaimedMessage(APP, 'om_reclaim_same_ms', at, { recoveryWindow24h: true })).toBe(true);
    _resetCacheForTest();
    expect(hasClaimedMessage(APP, 'om_reclaim_same_ms', at, { recoveryWindow24h: true })).toBe(true);
  });

  it('expired entries are dropped on reload, not resurrected', () => {
    const t0 = 1_000_000_000_000;
    claimMessageOnce(APP, 'om_exp', t0);
    _resetCacheForTest();
    // 重载时已过期 → 当作没见过 → 放行。
    expect(claimMessageOnce(APP, 'om_exp', t0 + 9 * HOUR)).toBe(true);
  });

  it('different apps with the same message_id do not collide', () => {
    expect(claimMessageOnce('app-x', 'om_same')).toBe(true);
    expect(claimMessageOnce('app-y', 'om_same')).toBe(true);
    expect(claimMessageOnce('app-x', 'om_same')).toBe(false);
  });

  it('a corrupt store file is treated as empty (never throws, never drops)', () => {
    claimMessageOnce(APP, 'om_seed'); // create the file
    _resetCacheForTest();
    // 覆写成损坏内容
    const file = join(dataDir, 'dedup', `seen-messages-${APP}.json`);
    writeFileSync(file, 'not json at all');
    expect(claimMessageOnce(APP, 'om_after_corrupt')).toBe(true);
  });
});
