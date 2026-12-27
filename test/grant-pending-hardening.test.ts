/**
 * grant-pending 安全与可靠性加固行为单测：
 *  1. 过期 pending 强制校验与非法限额参数拦截
 *  2. 同步开卡失败回滚、重启旧卡代次栅栏与 superseded 链生命周期
 *  3. 多目标去重、restore 幂等与全目标消息保序归并
 *  4. 跨会话/跨用户/跨 Bot 复合键隔离与 ownerDmSent 主动回收
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HELD_GRANT_MESSAGES,
  OWNER_DM_MAX_PER_WINDOW,
  _filePathForTest,
  _ownerDmKeyCountForTest,
  _resetForTest,
  _simulateRestartForTest,
  _tableSizeForTest,
  beginGrantRequestPreparation,
  checkNonce,
  claimPendingGrant,
  claimThrottleNotice,
  clearPending,
  denyPending,
  finishGrantRequestPreparation,
  getPendingGrantLimits,
  getPendingMessage,
  hasNewerActiveGrantRequestPreparation,
  holdPendingMessage,
  isGrantRequestPreparationCurrent,
  isThrottled,
  markDenied,
  markPendingDelivered,
  openPending,
  openPendingMulti,
  openPendingMultiIfCurrent,
  releaseOwnerDmSlot,
  throttleReason,
  tryReserveOwnerDmSlot,
  updatePendingGrantLimits,
  waitForGrantRequestPreparationChange,
} from '../src/im/lark/grant-pending.js';
import { logger } from '../src/utils/logger.js';

const HOUR = 60 * 60 * 1000;
const STALE_PENDING_MS = 24 * HOUR;

const ev = (id: string, text = `msg ${id}`) => ({
  message: { message_id: id, chat_id: 'oc_1', content: JSON.stringify({ text }) },
  sender: { sender_id: { open_id: 'ou_u' }, sender_type: 'user' },
});

function replayIds(claim: { ok: boolean; messageData?: any; heldMessages?: any[] }): string[] {
  if (!claim.ok) return [];
  return [claim.messageData, ...(claim.heldMessages ?? [])]
    .filter(Boolean)
    .map(m => m.message.message_id);
}

beforeEach(() => {
  _resetForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('grant-pending hardening — expiry enforcement', () => {
  it.each([
    ['at exact STALE_PENDING_MS boundary', STALE_PENDING_MS],
    ['past STALE_PENDING_MS', STALE_PENDING_MS + 1],
  ])('rejects all hot-path operations on expired pending without cross-key prune (%s)', (_label, advanceMs) => {
    const nonce = openPending('a1', 'oc_1', 'ou_u1', 3, ev('om_1'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_u1'], nonce);
    expect(holdPendingMessage('a1', 'oc_1', 'ou_u1', ev('om_2'))).toBe('held');

    // 未过期边界（STALE_PENDING_MS - 1）仍有效
    vi.advanceTimersByTime(STALE_PENDING_MS - 1);
    expect(checkNonce('a1', 'oc_1', 'ou_u1', nonce)).toBe(true);

    // 推进至过期边界（不调用任何会触发 pruneStale 的写操作）
    vi.advanceTimersByTime(advanceMs - (STALE_PENDING_MS - 1));
    expect(checkNonce('a1', 'oc_1', 'ou_u1', nonce)).toBe(false);
    expect(_tableSizeForTest()).toBe(0);
  });

  it('rejects updatePendingGrantLimits, claimPendingGrant, holdPendingMessage, getters, and markPendingDelivered on expired cards', () => {
    // 1. updatePendingGrantLimits 拒绝已过期未送达卡，且不会将其强置 delivered 写盘
    const nLimit = openPending('a1', 'oc_1', 'ou_limit', 3, ev('om_l'), HOUR);
    vi.advanceTimersByTime(STALE_PENDING_MS + 1);
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_limit'], nLimit, { quota: 10 })).toBe('stale');
    expect(existsSync(_filePathForTest('a1'))).toBe(false);

    // 2. claimPendingGrant 拒绝已过期已送达卡
    const nClaim = openPending('a1', 'oc_1', 'ou_claim', 3, ev('om_c'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_claim'], nClaim);
    vi.advanceTimersByTime(STALE_PENDING_MS + 1);
    expect(claimPendingGrant('a1', 'oc_1', ['ou_claim'], nClaim)).toEqual({ ok: false, reason: 'stale' });

    // 3. holdPendingMessage / getPendingGrantLimits / getPendingMessage 均拒绝已过期卡
    const nHold = openPending('a1', 'oc_1', 'ou_hold', 5, ev('om_h'), HOUR);
    const nGet = openPending('a1', 'oc_1', 'ou_get', 5, ev('om_g'), HOUR);
    const nMsg = openPending('a1', 'oc_1', 'ou_msg', 5, ev('om_m'), HOUR);
    vi.advanceTimersByTime(STALE_PENDING_MS + 1);
    expect(holdPendingMessage('a1', 'oc_1', 'ou_hold', ev('om_h2'))).toBe('not_pending');
    expect(getPendingGrantLimits('a1', 'oc_1', 'ou_get')).toBeUndefined();
    expect(getPendingMessage('a1', 'oc_1', 'ou_msg')).toBeUndefined();
    expect(checkNonce('a1', 'oc_1', 'ou_hold', nHold)).toBe(false);
    expect(checkNonce('a1', 'oc_1', 'ou_get', nGet)).toBe(false);
    expect(checkNonce('a1', 'oc_1', 'ou_msg', nMsg)).toBe(false);

    // 4. markPendingDelivered 跳过已过期未送达卡，不写盘
    _resetForTest();
    const nDeliv = openPending('a1', 'oc_1', 'ou_deliv', 3, ev('om_d'), HOUR);
    vi.advanceTimersByTime(STALE_PENDING_MS + 1);
    markPendingDelivered('a1', 'oc_1', ['ou_deliv'], nDeliv);
    expect(existsSync(_filePathForTest('a1'))).toBe(false);
    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_deliv', nDeliv)).toBe(false);
  });

  it('restore() from claimPendingGrant refuses to resurrect a card that expired while grant save was in flight', () => {
    const nonce = openPending('a1', 'oc_1', 'ou_r', 3, ev('om_r1'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_r'], nonce);
    holdPendingMessage('a1', 'oc_1', 'ou_r', ev('om_r2'));

    const claim = claimPendingGrant('a1', 'oc_1', ['ou_r'], nonce);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;

    vi.advanceTimersByTime(STALE_PENDING_MS + 1);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    claim.restore();

    expect(checkNonce('a1', 'oc_1', 'ou_r', nonce)).toBe(false);
    expect(_tableSizeForTest()).toBe(0);
    expect(info.mock.calls.some(c => String(c[0]).includes('om_r2') && String(c[0]).includes('expired'))).toBe(true);
    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_r', nonce)).toBe(false);
  });
});

describe('grant-pending hardening — limit patch & empty-target validation', () => {
  it('rejects empty targets and invalid quota/durationMs values without mutating memory or disk', () => {
    const nonce = openPending('a1', 'oc_1', 'ou_v', 4, ev('om_v'), 2 * HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_v'], nonce);

    expect(updatePendingGrantLimits('a1', 'oc_1', [], nonce, { quota: 10 })).toBe('stale');

    for (const badQuota of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_v'], nonce, { quota: badQuota })).toBe('stale');
    }
    for (const badDuration of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_v'], nonce, { durationMs: badDuration })).toBe('stale');
    }
    // 组合 patch 中一合法一非法也必须整批拒绝（无部分写入）
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_v'], nonce, { quota: 9, durationMs: 0 })).toBe('stale');

    expect(getPendingGrantLimits('a1', 'oc_1', 'ou_v')).toEqual({ quota: 4, durationMs: 2 * HOUR });
    _simulateRestartForTest();
    expect(getPendingGrantLimits('a1', 'oc_1', 'ou_v')).toEqual({ quota: 4, durationMs: 2 * HOUR });

    // 合法最小值与清空（null）仍然正常生效
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_v'], nonce, { quota: 1, durationMs: 1 })).toBe('ok');
    expect(getPendingGrantLimits('a1', 'oc_1', 'ou_v')).toEqual({ quota: 1, durationMs: 1 });
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_v'], nonce, { quota: null, durationMs: null })).toBe('ok');
    expect(getPendingGrantLimits('a1', 'oc_1', 'ou_v')).toEqual({ quota: undefined, durationMs: undefined });
  });
});

describe('grant-pending hardening — rollback fences & superseded lifecycle', () => {
  it('sync openPending failure rollback restores delivered superseded card, preserves in-flight held messages, and avoids false withdrawn logs', () => {
    const oldNonce = openPending('a1', 'oc_1', 'ou_s', 3, ev('om_1'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_s'], oldNonce);
    expect(holdPendingMessage('a1', 'oc_1', 'ou_s', ev('om_2'))).toBe('held');

    // 同步 openPending（finally 内清理空的 grantGenerations）顶替已送达旧卡
    const newNonce = openPending('a1', 'oc_1', 'ou_s', 5, ev('om_3'), 2 * HOUR);
    // 发卡途中又到达新消息
    expect(holdPendingMessage('a1', 'oc_1', 'ou_s', ev('om_4'))).toBe('held');

    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    // 新卡发送失败按 expectedNonce 回滚
    expect(clearPending('a1', 'oc_1', 'ou_s', newNonce)).toBe(true);

    // 恢复旧卡、未丢消息、且未误报 withdrawn
    expect(checkNonce('a1', 'oc_1', 'ou_s', oldNonce)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_s', newNonce)).toBe(false);
    expect(info.mock.calls.some(c => String(c[0]).includes('withdrawn'))).toBe(false);

    // 重启后旧卡与发卡期间新增消息均健在
    _simulateRestartForTest();
    const claim = claimPendingGrant('a1', 'oc_1', ['ou_s'], oldNonce);
    expect(claim.ok).toBe(true);
    expect(replayIds(claim)).toEqual(['om_1', 'om_2', 'om_3', 'om_4']);
  });

  it('rollback never resurrects an expired superseded card', () => {
    const oldNonce = openPending('a1', 'oc_1', 'ou_exp', 3, ev('om_old'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_exp'], oldNonce);

    // 推进至旧卡接近过期，再用同步新卡顶替，再推进使旧卡彻底过期
    vi.advanceTimersByTime(STALE_PENDING_MS - 1000);
    const newNonce = openPending('a1', 'oc_1', 'ou_exp', 3, ev('om_new'), HOUR);
    vi.advanceTimersByTime(2000);

    expect(clearPending('a1', 'oc_1', 'ou_exp', newNonce)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_exp', oldNonce)).toBe(false);
    expect(isThrottled('a1', 'oc_1', 'ou_exp')).toBe(false);
    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_exp', oldNonce)).toBe(false);
  });

  it('restoring a restarted (no requestGeneration) delivered card retires the failed preparation and blocks older recoverable preparations', async () => {
    const restartedNonce = openPending('a1', 'oc_1', 'ou_rst', 3, ev('om_rst'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_rst'], restartedNonce);
    // 重启后从磁盘加载的旧卡不带内存 requestGeneration
    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_rst', restartedNonce)).toBe(true);

    // 较老的 recoverable /grant 准备先进入等待，随后较新准备顶替旧卡并发送失败
    const olderPrep = beginGrantRequestPreparation('a1', 'oc_1', ['ou_rst'], { recoverable: true });
    const newerPrep = beginGrantRequestPreparation('a1', 'oc_1', ['ou_rst'], { recoverable: true });
    const waiter = waitForGrantRequestPreparationChange(olderPrep);

    const newerNonce = openPendingMultiIfCurrent(newerPrep, 10, undefined, 2 * HOUR);
    expect(typeof newerNonce).toBe('string');

    // 新卡发送失败回滚（仍在 newerPrep 生命周期内）
    expect(clearPending('a1', 'oc_1', 'ou_rst', newerNonce!)).toBe(true);
    await waiter;

    // 1. 重启旧卡已恢复并落盘
    expect(checkNonce('a1', 'oc_1', 'ou_rst', restartedNonce)).toBe(true);
    // 2. 已失败的新准备绝不能继续满足 isGrantRequestPreparationCurrent
    expect(isGrantRequestPreparationCurrent(newerPrep)).toBe(false);
    // 3. 更老的 recoverable 准备也不能越过已恢复的送达旧卡复活
    expect(isGrantRequestPreparationCurrent(olderPrep)).toBe(false);
    expect(hasNewerActiveGrantRequestPreparation(olderPrep)).toBe(false);

    finishGrantRequestPreparation(newerPrep);
    finishGrantRequestPreparation(olderPrep);
    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_rst', restartedNonce)).toBe(true);
  });

  it('clears superseded reference chain once the replacement card is delivered or confirmed via limits update', () => {
    // 路径 A：markPendingDelivered 切断 superseded 链
    const prep1 = beginGrantRequestPreparation('a1', 'oc_1', ['ou_chain'], { recoverable: true });
    const n1 = openPendingMultiIfCurrent(prep1, 3, ev('om_x1'), HOUR)!;
    const prep2 = beginGrantRequestPreparation('a1', 'oc_1', ['ou_chain'], { recoverable: true });
    const n2 = openPendingMultiIfCurrent(prep2, 3, ev('om_x2'), HOUR)!;
    // n2 确认送达 → 断开对 n1 的 superseded 引用
    markPendingDelivered('a1', 'oc_1', ['ou_chain'], n2);
    // 迟到的 n1 送达确认落在已切断的链上，不会把 n1 标为 delivered
    markPendingDelivered('a1', 'oc_1', ['ou_chain'], n1);
    finishGrantRequestPreparation(prep2);
    finishGrantRequestPreparation(prep1);
    // 再开一张 n3 顶替 n2（n3 只持有对 n2 的引用），即使 n2 未送达也不会沿旧链找到 n1
    const n3 = openPending('a1', 'oc_1', 'ou_chain', 3, ev('om_x3'), HOUR);
    expect(clearPending('a1', 'oc_1', 'ou_chain', n3)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_chain', n2)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_chain', n1)).toBe(false);

    // 路径 B：updatePendingGrantLimits 确认送达同样切断 superseded 链
    const pA = beginGrantRequestPreparation('a1', 'oc_1', ['ou_chain_lim'], { recoverable: true });
    const nA = openPendingMultiIfCurrent(pA, 3, ev('om_la'), HOUR)!;
    const pB = beginGrantRequestPreparation('a1', 'oc_1', ['ou_chain_lim'], { recoverable: true });
    const nB = openPendingMultiIfCurrent(pB, 3, ev('om_lb'), HOUR)!;
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_chain_lim'], nB, { quota: 6 })).toBe('ok');
    markPendingDelivered('a1', 'oc_1', ['ou_chain_lim'], nA);
    finishGrantRequestPreparation(pB);
    finishGrantRequestPreparation(pA);
    expect(checkNonce('a1', 'oc_1', 'ou_chain_lim', nB)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_chain_lim', nA)).toBe(false);
  });

  it('merges overflow held messages up to MAX_HELD_GRANT_MESSAGES on rollback and logs only dropped ones', () => {
    const baseNonce = openPending('a1', 'oc_1', 'ou_ovf', 3, ev('om_base'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_ovf'], baseNonce);
    for (let i = 1; i <= MAX_HELD_GRANT_MESSAGES; i++) {
      expect(holdPendingMessage('a1', 'oc_1', 'ou_ovf', ev(`om_h_${i}`))).toBe('held');
    }
    // 新卡带 trigger，retained 取前 20 条 + trigger -> firstMessage=om_base, held=om_h_1..19 + om_ovf_new
    const ovfNonce = openPending('a1', 'oc_1', 'ou_ovf', 3, ev('om_ovf_new'), HOUR);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    expect(clearPending('a1', 'oc_1', 'ou_ovf', ovfNonce)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_ovf', baseNonce)).toBe(true);
    // 只有真正装不下的 om_ovf_new 被记入 withdrawn 日志，已有 om_h_1..20 均未误报
    const withdrawnLogs = info.mock.calls.map(c => String(c[0])).filter(s => s.includes('withdrawn'));
    expect(withdrawnLogs).toHaveLength(1);
    expect(withdrawnLogs[0]).toContain('om_ovf_new');
    expect(withdrawnLogs[0]).not.toContain('om_h_1,');
  });
});

describe('grant-pending hardening — multi-target dedup & full message merge', () => {
  it('dedupes duplicate targets across openPendingMulti, claimPendingGrant, restore, and denyPending', () => {
    const nonce = openPendingMulti('a1', 'oc_1', ['ou_u1', 'ou_u1'], 3, ev('om_t1'), HOUR);
    markPendingDelivered('a1', 'oc_1', ['ou_u1', 'ou_u1'], nonce);
    expect(holdPendingMessage('a1', 'oc_1', 'ou_u1', ev('om_t2'))).toBe('held');
    expect(updatePendingGrantLimits('a1', 'oc_1', ['ou_u1', 'ou_u1'], nonce, { quota: 8 })).toBe('ok');

    const claim = claimPendingGrant('a1', 'oc_1', ['ou_u1', 'ou_u1'], nonce);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    // 不双倍重放
    expect(replayIds(claim)).toEqual(['om_t1', 'om_t2']);

    // restore 不自踩误报 superseded，且多次调用幂等
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    claim.restore();
    claim.restore();
    expect(info.mock.calls.some(c => String(c[0]).includes('superseded'))).toBe(false);

    _simulateRestartForTest();
    expect(checkNonce('a1', 'oc_1', 'ou_u1', nonce)).toBe(true);

    // 重复目标 denyPending 只记录一次丢弃日志；空数组无副作用
    expect(denyPending('a1', 'oc_1', [])).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_u1', nonce)).toBe(true);
    expect(denyPending('a1', 'oc_1', ['ou_u1', 'ou_u1'])).toBe(true);
    const deniedLogs = info.mock.calls.map(c => String(c[0])).filter(s => s.includes('denied'));
    expect(deniedLogs).toHaveLength(1);
  });

  it('duplicate targets in openPendingMulti do not self-supersede on send-failure rollback', () => {
    const nonce = openPendingMulti('a1', 'oc_1', ['ou_dup', 'ou_dup'], 3, ev('om_dup'), HOUR);
    expect(clearPending('a1', 'oc_1', 'ou_dup', nonce)).toBe(true);
    expect(checkNonce('a1', 'oc_1', 'ou_dup', nonce)).toBe(false);
    expect(isThrottled('a1', 'oc_1', 'ou_dup')).toBe(false);
  });

  it('merges messageData from ALL targets in global arrival order and deduplicates shared trigger across targets', () => {
    // 目标 B 先触发，目标 A 后触发（刻意与目标数组 ['ou_a', 'ou_b'] 反序）
    const nB = openPending('a1', 'oc_m', 'ou_b', 3, ev('om_b1'), HOUR);
    const nA = openPending('a1', 'oc_m', 'ou_a', 3, ev('om_a1'), HOUR);
    markPendingDelivered('a1', 'oc_m', ['ou_b'], nB);
    markPendingDelivered('a1', 'oc_m', ['ou_a'], nA);
    expect(holdPendingMessage('a1', 'oc_m', 'ou_b', ev('om_b2'))).toBe('held');

    // 带共同 trigger 的多目标卡覆盖 A 和 B
    const nMulti = openPendingMulti('a1', 'oc_m', ['ou_a', 'ou_b'], 5, ev('om_shared_trigger'), HOUR);
    markPendingDelivered('a1', 'oc_m', ['ou_a', 'ou_b'], nMulti);
    expect(holdPendingMessage('a1', 'oc_m', 'ou_a', ev('om_a2'))).toBe('held');

    _simulateRestartForTest();
    const claim = claimPendingGrant('a1', 'oc_m', ['ou_a', 'ou_b'], nMulti);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;

    // A、B 各自原 trigger + held + 去重后的单份共同 trigger，全部按全局到达序排列，零丢失、零重复
    expect(claim.messageData?.message?.message_id).toBe('om_b1');
    expect(replayIds(claim)).toEqual(['om_b1', 'om_a1', 'om_b2', 'om_shared_trigger', 'om_a2']);
    expect(JSON.stringify(claim)).not.toContain('__botmuxHoldSeq');
  });

  it('deduplicates a shared trigger without message_id across targets even after restart', () => {
    openPending('a1', 'oc_m', 'ou_a', 3, { custom: 'a_first' }, HOUR);
    openPending('a1', 'oc_m', 'ou_b', 3, { custom: 'b_second' }, HOUR);
    const nMulti = openPendingMulti('a1', 'oc_m', ['ou_a', 'ou_b'], 3, { custom: 'shared_no_id' }, HOUR);
    markPendingDelivered('a1', 'oc_m', ['ou_a', 'ou_b'], nMulti);

    _simulateRestartForTest();
    const claim = claimPendingGrant('a1', 'oc_m', ['ou_a', 'ou_b'], nMulti);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;

    const payloads = [claim.messageData, ...(claim.heldMessages ?? [])].filter(Boolean).map(m => m.custom);
    expect(payloads).toEqual(['a_first', 'b_second', 'shared_no_id']);
  });
});

describe('grant-pending hardening — composite key isolation & ownerDmSent self-pruning', () => {
  it('isolates colon-containing and bracket-prefixed (chatId, target) keys across memory, throttle notice, and restart', () => {
    const n1 = openPending('a1', 'a:b', 'c', 3, ev('om_1'), HOUR);
    const n2 = openPending('a1', 'a', 'b:c', 7, ev('om_2'), 2 * HOUR);
    const n3 = openPending('a1', '[a', 'b', 9, ev('om_3'), 3 * HOUR);
    const nStd = openPending('a1', 'oc_std', 'ou_std', 4, ev('om_std'), HOUR);

    markPendingDelivered('a1', 'a:b', ['c'], n1);
    markPendingDelivered('a1', 'a', ['b:c'], n2);
    markPendingDelivered('a1', '[a', ['b'], n3);
    markPendingDelivered('a1', 'oc_std', ['ou_std'], nStd);

    expect(checkNonce('a1', 'a:b', 'c', n1)).toBe(true);
    expect(checkNonce('a1', 'a:b', 'c', n2)).toBe(false);
    expect(checkNonce('a1', 'a', 'b:c', n2)).toBe(true);
    expect(checkNonce('a1', 'a', 'b:c', n1)).toBe(false);
    expect(checkNonce('a1', '[a', 'b', n3)).toBe(true);

    // 磁盘标准键保持向后兼容格式
    const persisted = JSON.parse(readFileSync(_filePathForTest('a1'), 'utf-8'));
    expect('oc_std:ou_std' in persisted.entries).toBe(true);

    // 重启后仍严格隔离
    _simulateRestartForTest();
    expect(getPendingGrantLimits('a1', 'a:b', 'c')).toEqual({ quota: 3, durationMs: HOUR });
    expect(getPendingGrantLimits('a1', 'a', 'b:c')).toEqual({ quota: 7, durationMs: 2 * HOUR });
    expect(getPendingGrantLimits('a1', '[a', 'b')).toEqual({ quota: 9, durationMs: 3 * HOUR });

    // throttleNotice 在含 `:` 的 (bot, chat, target) 组合间互不串号
    const notice1 = claimThrottleNotice('a1', 'a:b', 'c');
    const notice2 = claimThrottleNotice('a1', 'a', 'b:c');
    expect(notice1?.reason).toBe('pending');
    expect(notice2?.reason).toBe('pending');
    expect(claimThrottleNotice('a1', 'a:b', 'c')).toBeNull();
    notice1?.release();
    expect(claimThrottleNotice('a1', 'a:b', 'c')?.reason).toBe('pending');
    expect(claimThrottleNotice('a1', 'a', 'b:c')).toBeNull();

    // 拒绝其一不影响另一方
    expect(markDenied('a1', 'a:b', 'c')).toBe(true);
    expect(throttleReason('a1', 'a:b', 'c')).toBe('denied');
    expect(throttleReason('a1', 'a', 'b:c')).toBe('pending');
    expect(checkNonce('a1', 'a', 'b:c', n2)).toBe(true);
  });

  it('isolates colon-containing (bot, owner) keys in owner DM slots and throttle notice', () => {
    const t0 = Date.now();
    for (let i = 0; i < OWNER_DM_MAX_PER_WINDOW; i++) {
      expect(tryReserveOwnerDmSlot('app:1', 'ou', t0 + i)).toBe(true);
    }
    expect(tryReserveOwnerDmSlot('app:1', 'ou', t0 + 100)).toBe(false);
    // 不同拆分 `(app, 1:ou)` 必须完全独立
    expect(tryReserveOwnerDmSlot('app', '1:ou', t0 + 100)).toBe(true);
    // 退还 `(app, 1:ou)` 不能误释放 `(app:1, ou)` 的名额
    releaseOwnerDmSlot('app', '1:ou', t0);
    expect(tryReserveOwnerDmSlot('app:1', 'ou', t0 + 100)).toBe(false);

    // throttleNotice 跨 bot 含 `:` 隔离
    const n1 = openPending('app:1', 'oc', 'ou', 3, ev('om_b1'), HOUR);
    const n2 = openPending('app', '1:oc', 'ou', 3, ev('om_b2'), HOUR);
    markPendingDelivered('app:1', 'oc', ['ou'], n1);
    markPendingDelivered('app', '1:oc', ['ou'], n2);
    expect(claimThrottleNotice('app:1', 'oc', 'ou')?.reason).toBe('pending');
    expect(claimThrottleNotice('app', '1:oc', 'ou')?.reason).toBe('pending');
  });

  it('self-prunes expired ownerDmSent entries during tryReserveOwnerDmSlot without needing openPending/denyPending', () => {
    for (let i = 0; i < 50; i++) {
      expect(tryReserveOwnerDmSlot('a1', `ou_owner_${i}`)).toBe(true);
    }
    expect(_ownerDmKeyCountForTest()).toBe(50);

    // 推进超过 1h 滑动窗口，不触发任何 openPending / denyPending
    vi.advanceTimersByTime(HOUR + 1);
    expect(tryReserveOwnerDmSlot('a1', 'ou_fresh')).toBe(true);
    expect(_ownerDmKeyCountForTest()).toBe(1);
  });
});
