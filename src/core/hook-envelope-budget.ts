/**
 * 单条 UserPromptSubmit additionalContext 的大小上限（#794）。
 *
 * - codex：对单条 hook 输出按约 2500 token、每 token 4 字节折算，超过 10,000 **字节**
 *   就从中间截断且不报错（0.177.4 / 0.180.0 实测 10,000 完整、10,001 截断）。只按字节
 *   判断：首轮固定规则英文约 7k 字符，再叠加字符上限会让它永远放不下。
 * - 其余 CLI：Claude Code 对超过 10k 字符的 additionalContext 落文件传路径，模型得
 *   额外调一次工具才读得到；8k 留余量。
 */
const HOOK_ENVELOPE_MAX_CHARS = 8_000;
const HOOK_ENVELOPE_MAX_BYTES: Readonly<Record<string, number>> = { codex: 10_000 };

/** 信封能否经该 CLI 的 hook 完整送达；不能时调用方必须回退完整 inline。 */
export function hookEnvelopeFits(envelope: string, cliId: string | undefined): boolean {
  const maxBytes = cliId ? HOOK_ENVELOPE_MAX_BYTES[cliId] : undefined;
  return maxBytes === undefined
    ? envelope.length <= HOOK_ENVELOPE_MAX_CHARS
    : Buffer.byteLength(envelope, 'utf8') <= maxBytes;
}
