import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scheduleIpcErrorMessage } from '../src/core/schedule-ipc-errors.js';

describe('schedule IPC error text for sandboxed sessions', () => {
  it.each([
    'schedule_working_dir_forbidden',
    'schedule_mutation_scope_forbidden',
    'schedule_mutation_operator_denied',
    'schedule_mutation_current_human_required',
    'schedule_direct_task_limit',
    'schedule_run_as_invalid',
    'schedule_run_as_unresolved',
    'schedule_run_as_not_allowed',
    'schedule_child_one_shot_disabled',
    'schedule_child_one_shot_parent_ineligible',
    'schedule_child_one_shot_descendant_denied',
    'schedule_child_one_shot_scope_invalid',
    'schedule_child_one_shot_requires_once',
    'schedule_child_one_shot_in_past',
    'schedule_child_one_shot_horizon_exceeded',
    'schedule_child_one_shot_identity_isolation_required',
    'schedule_child_one_shot_authority_changed',
    'schedule_child_one_shot_task_limit',
    'schedule_delegation_disabled',
    'schedule_delegation_missing',
    'schedule_delegation_target_identity_isolation_required',
    'schedule_bot_turn_follow_up_disabled',
    'schedule_bot_turn_follow_up_scope_invalid',
    'schedule_bot_turn_follow_up_requires_once',
    'schedule_bot_turn_follow_up_in_past',
    'schedule_bot_turn_follow_up_horizon_exceeded',
    'schedule_bot_turn_follow_up_identity_unresolved',
    'schedule_bot_turn_follow_up_managed_only',
    'schedule_bot_turn_follow_up_controller_denied',
    'schedule_bot_turn_follow_up_revoked',
    'schedule_bot_turn_follow_up_task_limit',
  ])('maps %s to an actionable Chinese message', code => {
    const text = scheduleIpcErrorMessage(code);
    expect(text).toMatch(/[一-鿿]/);
    expect(text).not.toContain(code);
  });

  it('names the topic a card-answer turn may use', () => {
    expect(scheduleIpcErrorMessage('schedule_ask_answer_scope_invalid', 'om_card')).toContain('--topic --root-msg-id om_card');
    expect(scheduleIpcErrorMessage('schedule_ask_answer_scope_invalid')).not.toContain('--root-msg-id');
  });

  it('leaves unknown codes to the caller', () => {
    expect(scheduleIpcErrorMessage('schedule_delegation_origin_unproven')).toBeUndefined();
    expect(scheduleIpcErrorMessage(undefined)).toBeUndefined();
  });

  // 源码结构护栏(K4)：机器可校验的跨文件一致性——映射表里的错误码必须恰好是 daemon
  // 实际发出的码，否则 daemon 改名后 CLI 会静默退回裸码；daemon handler 没有可导出的
  // 码表 seam，只能读源码比对。CLI 两处响应点的接线由 schedule-cli-update.test.ts 的
  // 行为用例覆盖。
  it('names exactly the codes the daemon emits', () => {
    const daemon = readFileSync('src/daemon.ts', 'utf8');
    const childPolicy = readFileSync('src/core/schedule-child-one-shot.ts', 'utf8');
    const followUpPolicy = readFileSync('src/core/schedule-bot-turn-follow-up.ts', 'utf8');
    for (const code of ['schedule_working_dir_forbidden', 'schedule_mutation_scope_forbidden',
      'schedule_mutation_operator_denied', 'schedule_mutation_current_human_required',
      'schedule_direct_task_limit', 'schedule_run_as_invalid', 'schedule_run_as_unresolved',
      'schedule_run_as_not_allowed', 'schedule_child_one_shot_disabled',
      'schedule_child_one_shot_parent_ineligible', 'schedule_child_one_shot_descendant_denied',
      'schedule_child_one_shot_scope_invalid', 'schedule_child_one_shot_requires_once',
      'schedule_child_one_shot_in_past', 'schedule_child_one_shot_horizon_exceeded',
      'schedule_child_one_shot_identity_isolation_required', 'schedule_child_one_shot_authority_changed',
      'schedule_child_one_shot_task_limit',
      'schedule_delegation_disabled',
      'schedule_delegation_missing',
      'schedule_delegation_target_identity_isolation_required',
      'schedule_bot_turn_follow_up_disabled',
      'schedule_bot_turn_follow_up_scope_invalid',
      'schedule_bot_turn_follow_up_requires_once',
      'schedule_bot_turn_follow_up_in_past',
      'schedule_bot_turn_follow_up_horizon_exceeded',
      'schedule_bot_turn_follow_up_identity_unresolved',
      'schedule_bot_turn_follow_up_managed_only',
      'schedule_bot_turn_follow_up_controller_denied',
      'schedule_bot_turn_follow_up_revoked',
      'schedule_bot_turn_follow_up_task_limit',
    ]) {
      expect(`${daemon}\n${childPolicy}\n${followUpPolicy}`).toContain(`'${code}'`);
    }
  });
});
