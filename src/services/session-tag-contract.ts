/**
 * Browser-safe protocol shared by the dashboard and the Node bot registry.
 *
 * This module deliberately imports nothing. Keep the configuration contract and
 * constants free of Node-only logging/process imports; runtime normalization
 * lives in session-tag-config-validation.ts, where daemon-side warnings are allowed.
 */

export interface SessionTagConfig {
  /** Explicit opt-in. Missing or false keeps the feature completely off. */
  enabled?: boolean;
  /** 新会话开始时运行，stdout 回一份选项 JSON。无 shell，按参数切分。 */
  optionsCommand: string;
  /** 用户每次改动选择后运行，stdin 带完整的当前选择。 */
  submitCommand: string;
  /** 两条命令各自的超时；缺省 5000ms。 */
  timeoutMs?: number;
  /** Opt-in compact catalog of related tagged topics injected into the prompt; independent of the attribution card. */
  relatedTopicsHint?: boolean;
}

export const SESSION_TAG_DEFAULT_TIMEOUT_MS = 5_000;
