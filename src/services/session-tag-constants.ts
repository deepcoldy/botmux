/**
 * sessionTag 功能的纯常量。
 *
 * 单独成文件且不依赖 logger / 任何 Node 专用模块：Dashboard 浏览器包
 * （src/dashboard/web/bot-defaults.ts）只需要超时常量，若从
 * session-tag-config.ts 导入会把它顶层的 logger 图（含 node:fs / process）
 * 拉进浏览器 bundle，导致 dashboard:bundle 解析失败与浏览器入口白屏（#4519）。
 * 服务端的 session-tag-config.ts 重新导出这些常量，既有导入路径不变。
 */

/** 一级下拉里「不选 / 清空」那一项的值；provider 的选项值不得与它相同（解析时已滤掉）。 */
export const SESSION_TAG_CLEAR_VALUE = '__session_tag_clear__';
export const SESSION_TAG_PICK_ACTION = 'session_tag_pick';
export const SESSION_TAG_CHILD_ACTION = 'session_tag_child';
export const SESSION_TAG_TOGGLE_ACTION = 'session_tag_toggle';

export const SESSION_TAG_DEFAULT_TIMEOUT_MS = 5_000;
/** 超时上限：options 命令卡在会话开头，等太久卡片就失去意义。 */
export const SESSION_TAG_MAX_TIMEOUT_MS = 60_000;
