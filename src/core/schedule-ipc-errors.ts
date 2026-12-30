/** Actionable CLI text for the schedule IPC refusals a sandboxed (capability-only)
 *  session can hit. Unknown codes fall through unchanged so existing callers keep
 *  their raw-code behavior. */
const SCHEDULE_IPC_ERROR_TEXT: Record<string, string> = {
  schedule_working_dir_forbidden:
    '沙盒会话只能把定时任务钉在当前工作目录（含其子目录）或本 bot 角色库 ~/botmux-roles/<appId>/ 子树内；'
    + '请改用这些目录下的 --workdir，或到宿主终端操作。',
  schedule_mutation_scope_forbidden:
    '沙盒会话只能管理本会话所在群、且工作目录在当前目录或本 bot 角色库内的定时任务；'
    + '请到任务所在的群里操作，或到宿主终端操作。',
  schedule_mutation_operator_denied:
    '当前发起人不是本 bot 管理员（或无权管理这个定时任务），不能修改、暂停、恢复、运行或删除该定时任务；'
    + '请由本 bot 管理员操作（非管理员仅可管理自己在原群创建的定时任务），或到 Dashboard / 宿主终端处理。未执行任何修改。',
  schedule_mutation_current_human_required:
    '本轮不是由本 bot 管理员（真人）直接发起的（例如机器人消息或定时任务自动执行回合），不能管理该定时任务；'
    + '请由本 bot 管理员在会话中直接发起，或到 Dashboard / 宿主终端处理。未执行任何修改。',
  schedule_direct_task_limit:
    '本轮对话创建的定时任务已达上限（删除任务不会退回额度）；请在下一条消息里继续创建。',
  schedule_child_one_shot_disabled:
    '当前宿主未开启“定时任务创建一次性子任务”；请由管理员在 Dashboard 实验性设置中开启。定时任务未创建。',
  schedule_child_one_shot_parent_ineligible:
    '当前定时轮缺少可复核的真人控制人，或控制人已失去管理员/群成员资格；定时任务未创建。',
  schedule_child_one_shot_descendant_denied:
    '一次性子任务不能继续创建孙任务；定时任务未创建。',
  schedule_child_one_shot_scope_invalid:
    '定时子任务只能使用当前 Bot、当前群、当前话题和完全相同的工作目录；不支持跨群、顶层、新话题、跟随话题、日历或 until-done。定时任务未创建。',
  schedule_child_one_shot_requires_once:
    '定时子任务只接受未来一次性时间，不接受 cron 或 interval。定时任务未创建。',
  schedule_child_one_shot_in_past:
    '定时子任务的执行时间已经过去；请换一个将来的时间。定时任务未创建。',
  schedule_child_one_shot_horizon_exceeded:
    '定时子任务超出宿主允许的最远时间窗；请缩短延迟，或由管理员调整 childOneShotMaxDelayMinutes。定时任务未创建。',
  schedule_child_one_shot_identity_isolation_required:
    '当前 Bot 未启用完整的 triggerUserAuth 身份隔离，无法保证子任务不继承旧会话凭据；定时任务未创建。',
  schedule_child_one_shot_authority_changed:
    '创建期间父任务的授权发生变化；本次没有创建任务，请重新执行。',
  schedule_child_one_shot_task_limit:
    '当前定时轮创建的一次性子任务已达上限（删除任务不会退回额度）；定时任务未创建。',
  schedule_message_trigger_identity_required:
    '这个任务没有创建人身份（宿主终端或机器人创建的任务），消息触发后无人可代为执行，不能设置；'
    + '请由需要以自己身份执行的人在会话里重新创建任务后再设置。未执行任何修改。',
  schedule_message_trigger_delegated_unsupported: '委托创建的任务暂不支持消息触发；未执行任何修改。',
  schedule_message_trigger_chat_mismatch: '--trigger-chat-id 必须是任务自己执行的群；未执行任何修改。',
  schedule_message_trigger_group_only: '消息触发只支持群聊任务；未执行任何修改。',
  schedule_message_trigger_lifecycle_unsupported:
    '消息触发只支持长期重复执行的任务；一次性、限定执行次数和直到完成（--until-done）的任务不能设置，'
    + '因为每次执行都会计入它们的定时次数或计划。请改用重复任务（如 "每天9点" 后暂停）再设置；未执行任何修改。',
  invalid_message_trigger_senders: '--on-message-from 需要 1–20 个机器人 id（ou_ / on_ / cli_ 开头）；未执行任何修改。',
  invalid_message_trigger_chat: '--trigger-chat-id 需要一个群 id（oc_ 开头）；未执行任何修改。',
  invalid_message_trigger_max_per_hour: '--max-per-hour 超出允许范围；未执行任何修改。',
  invalid_message_trigger_max_per_day: '--max-per-day 超出允许范围；未执行任何修改。',
  invalid_message_trigger_keywords: '--trigger-include / --trigger-exclude 需要 1–20 个非空关键词（每个最多 100 字）；未执行任何修改。',
  schedule_run_in_flight: '任务这次执行还没结束，频率暂时不能改；等这次执行完再改。未执行任何修改。',
  schedule_in_past: '新的一次性执行时间已经过去；请换一个将来的时间。未执行任何修改。',
  delegated_schedule_reauthorization_required: '这是委托创建的任务，修改需要重新授权；未执行任何修改。',
  calendar_once_unsupported:
    '绑定了工作日历的任务不能改成一次性执行；请改用循环频率，或同时加 --calendar none 解绑日历。未执行任何修改。',
  schedule_precondition_update_failed:
    '保存修改时出错，已全部回滚，未执行任何修改；请稍后重试，仍失败请查看 daemon 日志。',
  schedule_run_as_invalid: '--run-as 需要本 bot 应用下的 open_id（ou_ 开头）或飞书邮箱。',
  schedule_run_as_unresolved: '无法解析 --run-as 用户的 union_id；确认 open_id 属于本 bot 应用，或邮箱对本 bot 可见。',
  schedule_run_as_not_allowed: '--run-as 用户当前不能操作本 bot（不在允许名单内），定时任务未创建。',
  schedule_delegation_operator_denied:
    '当前发起人不是本 bot 管理员（或不是目标群成员），不能在对话里创建定时任务；'
    + '管理员可在 Dashboard「授权与额度」开启「允许能对话的用户为自己创建定时任务」。定时任务未创建。',
  schedule_talker_create_disabled:
    '创建期间本 bot 关闭了「允许能对话的用户为自己创建定时任务」；定时任务未创建。',
  schedule_talker_identity_unresolved:
    '无法确认发起人的飞书身份（union_id），不能为非管理员创建定时任务；请稍后重试。定时任务未创建。',
  schedule_talker_scope_invalid:
    '非管理员创建的定时任务只能投到当前会话（顶层或当前话题），不支持跨群、新话题、跟随话题、本地投递、'
    + 'until-done 或通知设置。定时任务未创建。',
  schedule_ask_answer_scope_invalid:
    '由点卡作答接续的回合只能把定时任务建在那张卡所在的话题（卡不在话题里时为会话顶层），不支持跨群、换话题、新话题、'
    + '跟随话题、本地投递、个人投递、until-done 或通知设置。定时任务未创建。',
  schedule_talker_root_mismatch:
    '非管理员创建的定时任务只能绑定当前话题；请在目标话题里创建。定时任务未创建。',
  schedule_talker_root_forbidden:
    '顶层执行的定时任务不能再指定话题根消息。定时任务未创建。',
  schedule_talker_operator_denied:
    '发起人当前不能在目标群对话或已不是群成员，不能创建定时任务。定时任务未创建。',
  schedule_talker_manage_denied:
    '发起人当前不能在目标群对话或已不是群成员，不能管理这个定时任务；如需继续管理，请先恢复在该群的对话权限或重新入群。',
  schedule_talker_task_limit:
    '你在本 bot 的定时任务已达上限（启用或暂停中的都算）；请先删除不再需要的任务。定时任务未创建。',
  schedule_assistant_owner_only:
    '这是个人助理模式的会话，只有助理的主人（或 bot 管理员）能在这里创建定时任务。定时任务未创建。',
  schedule_delegation_disabled:
    '本轮不是由本 bot 管理员（真人）直接发起的（例如由其他机器人的消息触发），这类回合需要宿主授权才能创建定时任务，'
    + '而宿主没有开启可用的授权；定时任务未创建。可由管理员本人在会话里创建；或由宿主管理员配置 '
    + 'scheduleDelegation.botTurnFollowUpGrants（让本 bot 在机器人触发的回合里给自己建一次性跟进），'
    + '或开启跨 Bot 委托（createEnabled，只对携带委托的那次派单回合有效）。',
  schedule_delegation_missing:
    '本轮不是由本 bot 管理员（真人）直接发起的，也没有携带可用的 schedule:create 委托'
    + '（委托只对携带它的那次派单回合有效，普通 @ 消息、回报和后续回合都不带）；定时任务未创建。'
    + '需要在这类回合给自己建跟进时，请宿主管理员配置 scheduleDelegation.botTurnFollowUpGrants。',
  schedule_delegation_target_identity_isolation_required:
    '本 bot 没有启用完整的 triggerUserAuth 身份隔离（也不是完整原生模式），无法保证委托或跟进任务不继承旧会话的个人凭据；'
    + '定时任务未创建。',
  schedule_bot_turn_follow_up_disabled:
    '创建期间宿主撤销或关闭了本 bot 的机器人回合跟进授权；定时任务未创建。',
  schedule_bot_turn_follow_up_scope_invalid:
    '机器人触发的回合只能给本 bot 建一次性跟进：当前群、当前话题（或群顶层）、与会话完全相同的工作目录；'
    + '不支持跨群、新话题、跟随话题、本地投递、个人投递、日历、until-done 或通知设置。定时任务未创建。',
  schedule_bot_turn_follow_up_requires_once:
    '机器人触发的回合只能建一次性跟进（例如 "in 2h" 或具体时间），不接受 cron 或 interval。定时任务未创建。',
  schedule_bot_turn_follow_up_in_past:
    '跟进的执行时间已经过去；请换一个将来的时间。定时任务未创建。',
  schedule_bot_turn_follow_up_horizon_exceeded:
    '跟进超出宿主允许的最远时间（默认 24 小时，宿主可用 botTurnFollowUpMaxDelayMinutes 调整，最多 7 天）；'
    + '请缩短延迟。定时任务未创建。',
  schedule_bot_turn_follow_up_identity_unresolved:
    '无法在本 bot 应用下解析跟进授权登记的控制人身份；定时任务未创建，请稍后重试或请宿主管理员核对授权配置。',
  schedule_bot_turn_follow_up_managed_only:
    '本 bot 处于完整原生模式；机器人回合跟进只在受管模式（完整 triggerUserAuth 身份隔离）下可用，'
    + '因为原生模式会把控制人发布为执行人，而跟进必须匿名执行。定时任务未创建。',
  schedule_bot_turn_follow_up_controller_denied:
    '跟进授权登记的控制人已不是本 bot 管理员，或不在当前群里；定时任务未创建。',
  schedule_bot_turn_follow_up_revoked:
    '创建期间跟进授权被修改（换了授权或控制人）；本次没有创建任务，请重新执行。',
  schedule_bot_turn_follow_up_task_limit:
    '本轮创建的跟进已达上限（默认每轮 1 个，删除任务不会退回额度）；定时任务未创建。',
  silent_message_listener:
    '来源群已设置静默执行，不能把定时任务投到来源群；任务需要定时发往其他群时请显式指定 --chat-id。定时任务未创建。',
};

/** `cardRootMessageId`: only with schedule_ask_answer_scope_invalid, the topic the caller may use. */
export function scheduleIpcErrorMessage(code: string | undefined, cardRootMessageId?: string): string | undefined {
  const text = code ? SCHEDULE_IPC_ERROR_TEXT[code] : undefined;
  return text && cardRootMessageId ? `${text}可加 --topic --root-msg-id ${cardRootMessageId} 建在那张卡的话题。` : text;
}
