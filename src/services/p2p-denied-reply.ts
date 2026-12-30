/** 私聊被权限闸挡住时回的那句话（`p2pDeniedReply`）：取值归一化。 */

export const P2P_DENIED_REPLY_MAX_CHARS = 500;

/** 非字符串、空白、超长都按没配处理（保持静默）。 */
export function normalizeP2pDeniedReply(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  return text && text.length <= P2P_DENIED_REPLY_MAX_CHARS ? text : undefined;
}
