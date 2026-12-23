/**
 * open_id 形状校验（零依赖叶子模块）。
 *
 * 从 `utils/user-token.ts` 抽出，用于切断一条 Bun 链接器无法处理的模块循环：
 * user-token → lark-app-version → im/lark/lark-runtime-hosts → global-config
 * → core/bytedcli-broker-credentials → services/bytedcli-auth → user-token。
 * 该循环在 Vitest 下可正常求值，但 Bun 在测试图的求值顺序下会报
 * `Export named 'isUsableOpenId' not found in .../user-token.ts`。
 * 纯守卫放到本叶子后，回边落在本文件，循环断开。`user-token.ts` 仍 re-export
 * 本函数，既有 `from '../utils/user-token.js'` 导入路径保持不变。
 *
 * 用于文件名拼接前过滤路径分隔符等字符 —— 一个 `../` 的 openId 会让
 * token 文件写到数据目录之外。
 */
const OPEN_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

export function isUsableOpenId(openId: string | undefined): openId is string {
  return typeof openId === 'string' && OPEN_ID_RE.test(openId);
}
