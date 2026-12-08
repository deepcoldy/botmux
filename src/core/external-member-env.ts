/** External services may opt out of ambient application configuration while
 * retaining OS/toolchain discovery. This is not a sandbox or a secret scanner:
 * explicit service env is still its own configuration. Legacy members inherit
 * unchanged unless they select the system-only parent policy. */
export type ExternalEnvInheritance = 'all' | 'system';

const SYSTEM_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  // Test fences must reach real descendants, including their process reaper.
  'BOTMUX_FENCED_RUN', 'BOTMUX_TMUX_FENCE_LOG', 'BOTMUX_HC_FENCE_LOG',
  'BOTMUX_SYSTEMD_FENCE_LOG', 'TMUX_TMPDIR', 'DBUS_SESSION_BUS_ADDRESS',
]);

export function externalEnvInheritance(value: unknown): ExternalEnvInheritance {
  if (value === undefined || value === 'all') return 'all';
  if (value === 'system') return 'system';
  throw new Error('plugin_service_env_inheritance_invalid');
}

export function externalParentEnv(
  parent: NodeJS.ProcessEnv,
  policy: ExternalEnvInheritance | undefined,
): NodeJS.ProcessEnv {
  if (externalEnvInheritance(policy) === 'all') return { ...parent };
  return Object.fromEntries(Object.entries(parent).filter(([key]) =>
    SYSTEM_KEYS.has(key.toUpperCase()) || /^LC_[A-Z_]+$/.test(key)
    || parent.BOTMUX_FENCED_RUN === '1' && /^BOTMUX_(?:TMUX_FENCE_|HC_FENCE_|SYSTEMD_FENCE_|HC_BIN$|HC_TEST_BIN$|DAEMON_IPC_BASE_PORT$)/.test(key)));
}
