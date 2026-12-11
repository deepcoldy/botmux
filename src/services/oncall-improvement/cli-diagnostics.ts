/** Public reason codes and copy shared by Dashboard and failure cards. */
export const currentBotCliFailureMessages = {
  analyzer_tool_call: ['CLI 在复盘中报告了工具调用，结果已丢弃。', 'The CLI reported a tool call during review. The result was discarded.'],
  isolated_cli_platform: ['当前 Bot 的 CLI 复盘仅支持 Linux。', 'Current Bot CLI reviews require Linux.'],
  isolated_cli_adapter: ['当前 Bot 的 CLI 没有已验证的无工具复盘驱动。', 'This Bot’s CLI has no verified no-tool review driver.'],
  isolated_cli_backend: ['当前 Bot 的 CLI 后端不支持隔离复盘。', 'This Bot’s CLI backend does not support isolated reviews.'],
  isolated_cli_launch_config: ['当前 Bot 的启动配置或 CLI 登录目录无法在隔离复盘中复用。', 'The Bot’s launch configuration or CLI login directory cannot be reused in an isolated review.'],
  isolated_cli_sandbox: ['当前 Bot 的沙箱或宿主凭据隔离要求不支持此分析器。', 'This analyzer cannot run under the Bot’s sandbox or the host’s credential isolation requirements.'],
  isolated_cli_proxy: ['当前 Bot 的有效环境设置了 HTTP、HTTPS 或 ALL 代理，隔离复盘无法复用。', 'The Bot’s effective environment sets an HTTP, HTTPS, or ALL proxy that isolated reviews cannot reuse.'],
  isolated_cli_environment: ['当前 Bot 的有效环境设置了自定义证书或 CLI 启动参数，隔离复盘无法复用。', 'Isolated reviews cannot reuse the Bot’s custom certificates or CLI launch options.'],
  isolated_cli_native_required: ['当前 Bot 使用了隔离复盘无法复用的启动模式。可检查 CLI 路径或选择 OpenAI-compatible HTTP。', 'This Bot uses a launch mode that isolated reviews cannot reuse. Check the CLI path or choose OpenAI-compatible HTTP.'],
  isolated_cli_custom_login: ['当前 Bot 配置了隔离复盘无法复用的自定义登录、API 端点或密钥。', 'Isolated reviews cannot reuse the Bot’s custom login, API endpoint, or keys.'],
  isolated_cli_model_provider: ['当前 Bot 的 Codex 配置了自定义模型提供方。请在高级设置中选择 OpenAI-compatible HTTP。', 'This Bot’s Codex config uses a custom model provider. Choose OpenAI-compatible HTTP in Advanced settings.'],
  isolated_cli_profile_unreadable: ['无法读取或解析当前 Bot 的 CLI 配置，请检查登录目录、权限和配置文件。', 'Could not read or parse the Bot’s CLI configuration. Check the login directory, permissions, and config file.'],
  isolated_cli_login_conflict: ['Codex 登录文件有多个登录来源或认证模式不匹配，请检查当前 Bot 的登录。', 'The Codex login file has multiple login sources or a conflicting auth mode. Check this Bot’s login.'],
  isolated_cli_isolated_login_required: ['找不到可用的隔离 Codex 登录。请在当前 Bot 自己的 CODEX_HOME 中完成登录。', 'No usable isolated Codex login was found. Sign in with this Bot’s own CODEX_HOME.'],
} as const;

export type CurrentBotCliFailure = keyof typeof currentBotCliFailureMessages;

export function isCurrentBotCliFailure(code: string): code is CurrentBotCliFailure {
  return Object.hasOwn(currentBotCliFailureMessages, code);
}
