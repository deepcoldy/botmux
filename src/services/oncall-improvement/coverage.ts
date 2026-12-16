const gapReasons: Record<string, [zh: string, en: string]> = {
  expansion_selection_limit: ['AI 选中，超出扩展群名额', 'Selected by AI, beyond the expansion group limit'],
  directory_sample_limit: ['目录抽样达到每群读取上限', 'Directory sample reached its per-group read limit'],
  directory_read_budget: ['共享读取预算不足，目录未读全', 'Directory incomplete within the shared read budget'],
  history_read_budget: ['共享读取预算不足，群历史未读全', 'Group history incomplete within the shared read budget'],
  not_selected: ['AI 未选中', 'Not selected by AI'],
  selection_unavailable: ['未取得 AI 挑选结果', 'AI selection unavailable'],
  directory_budget: ['目录输入放不下，AI 未看到', 'Outside the directory input budget'],
  directory_scan_limit: ['群目录分页未扫完', 'Group directory pagination incomplete'],
  expansion_list_unavailable: ['无法列出可扩展的群', 'Could not list additional groups'],
  expansion_selection_unavailable: ['AI 没有返回有效的挑选结果', 'AI did not return a valid selection'],
  history_permission_denied: ['飞书拒绝读取群或话题历史', 'Feishu denied access to group or thread history'],
  bot_not_in_chat: ['机器人不在群内，已跳过该群', 'The bot is not in this group, so it was skipped'],
  history_unavailable: ['群历史读取失败', 'Group history unavailable'],
  history_scan_limit: ['历史或话题未扫完', 'History or threads only partly scanned'],
  thread_unavailable: ['话题回复读取失败', 'Thread replies unavailable'],
  thread_root_unavailable: ['话题根消息读取失败', 'Thread root unavailable'],
  evidence_budget: ['证据超出模型输入预算，部分或全部未纳入', 'Some or all evidence fell outside the model input budget'],
};

export function improvementCoverageGapReason(reason: string, english: boolean): string {
  return gapReasons[reason]?.[english ? 1 : 0] ?? reason;
}
