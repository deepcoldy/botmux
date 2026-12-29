import { readFileSync, statSync } from 'node:fs';

import { normalizeSessionHandoff, SESSION_HANDOFF_MAX_BYTES } from '../core/session-rotate.js';

export const SESSION_ROTATE_USAGE = `用法: botmux session rotate --handoff-file <文件>

为当前话题会话登记交接内容并发出确认卡。会话发起人或管理员点击「换新会话」后，
当前会话在本轮结束后关闭；话题里的下一条消息开启新会话并载入交接内容。
会话自动识别，不接受指定其他会话的参数。文件须为 UTF-8 文本，最多 ${SESSION_HANDOFF_MAX_BYTES / 1024} KiB。`;

/** The content is read once here, so later edits to the file cannot change what
 * the person confirmed. */
export function readSessionRotateHandoff(argv: readonly string[]): { ok: true; handoff: string } | { ok: false; error: string } {
  const inline = argv.length === 1 && argv[0]!.startsWith('--handoff-file=') ? argv[0]!.slice('--handoff-file='.length) : undefined;
  const path = inline ?? (argv.length === 2 && argv[0] === '--handoff-file' ? argv[1] : undefined);
  if (!path) return { ok: false, error: '参数错误，只接受 --handoff-file <文件>' };
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return { ok: false, error: '交接文件不是普通文件' };
    if (stat.size > SESSION_HANDOFF_MAX_BYTES) return { ok: false, error: '交接文件过大' };
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch {
    return { ok: false, error: '交接文件无法读取或不是 UTF-8 文本' };
  }
  const handoff = normalizeSessionHandoff(text);
  return handoff.ok ? handoff : { ok: false, error: handoff.error === 'handoff_empty' ? '交接文件为空' : '交接文件过大' };
}
