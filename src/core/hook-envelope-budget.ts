/**
 * 单条 UserPromptSubmit additionalContext 的大小上限（#794）。
 *
 * - 字符上限（所有 CLI）：Claude Code 对超过 10k 字符的 additionalContext 落文件传
 *   路径，模型得额外调一次工具才读得到；8k 留余量。
 * - 字节上限（codex）：codex 对单条 hook 输出按约 2500 token、每 token 4 字节折算，
 *   超过 10,000 **字节**就从中间截断（0.180.0 实测 10,000 完整、10,001 截断）。
 *   中文每字 3 字节，只看字符数会把约 3.3k 字以上的信封放过去，提醒/白板被挖掉
 *   一段且没有任何报错。
 */
const HOOK_ENVELOPE_MAX_CHARS = 8_000;
const HOOK_ENVELOPE_MAX_BYTES: Readonly<Record<string, number>> = { codex: 10_000 };

/** 信封能否经该 CLI 的 hook 完整送达；不能时调用方必须回退完整 inline。 */
export function hookEnvelopeFits(envelope: string, cliId: string | undefined): boolean {
  if (envelope.length > HOOK_ENVELOPE_MAX_CHARS) return false;
  const maxBytes = cliId ? HOOK_ENVELOPE_MAX_BYTES[cliId] : undefined;
  return maxBytes === undefined || Buffer.byteLength(envelope, 'utf8') <= maxBytes;
}
