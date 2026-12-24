import { isAbsolute } from 'node:path';
import { LEGACY_TMATES_PROFILE_ENV_KEY, sanitizePerBotEnv, isReservedPerBotEnvKey } from './per-bot-env.js';
import { resolveTmuxSocketRoot } from '../adapters/backend/tmux-socket-root.js';
import {
  BOTMUX_INJECTED_ENV_KEYS,
  CORE_ONLY_SERVICE_ENV_KEYS,
  WORKFLOW_WORKER_ENV_KEYS,
  redactChildEnv,
} from '../utils/child-env.js';
import { applySessionEnvUnset } from './session-env.js';
import {
  protectedMcpRedactedEnvKeys,
  type ProtectedMcpWorkerPolicy,
} from './protected-mcp-capabilities.js';

/** Secret-free per-bot inheritance policy. Missing means historical inheritance. */
export interface EnvPolicy {
  mode: 'inherit' | 'strict';
  inherit?: string[];
}

// No auth, proxy, CA, loader or shell-profile variables are implicit. Operators
// may authorize those individually via inherit, or configure this bot's env.
export const STRICT_ENV_BASELINE = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES',
  'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME', 'TERM', 'COLORTERM', 'TERMINFO_DIRS',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
] as const;
// scripts/fenced-run.ts marks its whole process tree; a strict boundary that
// dropped the mark would let scope code derive the real user bus again
// (session-scope.ts userSystemdBusEnv). BOTMUX* names cannot be granted via inherit.
// The application-scoped mention policy is another non-secret host control:
// a strict shell boundary must not silently turn notifications back on.
const HOST_MARKER_KEYS = ['BOTMUX_FENCED_RUN', 'BOTMUX_LARK_MENTION_POLICY', 'BOTMUX_LARK_MENTION_APP_ID'] as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROCESS_HOME_KEYS = new Set(['GROK_HOME', 'DSH_HOME', 'LARKSUITE_CLI_DATA_DIR', 'CODEBUDDY_CONFIG_DIR']);

export function normalizeEnvPolicy(raw: unknown): EnvPolicy | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('envPolicy must be an object');
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).some(k => k !== 'mode' && k !== 'inherit')) throw new Error('envPolicy has unknown fields');
  if (obj.mode !== 'inherit' && obj.mode !== 'strict') throw new Error('envPolicy.mode must be inherit or strict');
  if (obj.inherit !== undefined && (!Array.isArray(obj.inherit) || obj.inherit.some(k =>
    typeof k !== 'string' || !ENV_NAME.test(k) || (isReservedPerBotEnvKey(k) && !PROCESS_HOME_KEYS.has(k))
    || ['GITHUB_TOKEN', 'GH_TOKEN'].includes(k)))) {
    // Never interpolate invalid input: it may accidentally contain a secret.
    throw new Error('envPolicy.inherit must contain permitted environment variable names');
  }
  if (obj.mode === 'inherit' && (obj.inherit as unknown[] | undefined)?.length) throw new Error('envPolicy.inherit requires strict mode');
  const inherit = [...new Set(obj.inherit as string[] | undefined)].sort();
  return { mode: obj.mode, ...(inherit.length ? { inherit } : {}) };
}

/** Inherited user environment, before config env and trusted session injection. */
export function inheritBotEnv(base: NodeJS.ProcessEnv, policy?: EnvPolicy): NodeJS.ProcessEnv {
  const normalized = normalizeEnvPolicy(policy);
  const out: NodeJS.ProcessEnv = {};
  if (normalized?.mode !== 'strict') Object.assign(out, base);
  else {
    // Revalidate at IPC boundaries: malformed strict config must never widen it.
    for (const key of [...STRICT_ENV_BASELINE, ...HOST_MARKER_KEYS, ...(normalized.inherit ?? [])]) {
      if (base[key] !== undefined) out[key] = base[key];
    }
  }
  // The retired integration's credential locator must not cross into any new
  // worker/CLI/backend generation, even when explicitly allowlisted above.
  delete out[LEGACY_TMATES_PROFILE_ENV_KEY];
  return out;
}

/**
 * CLI boundary. Keep only the fixed host-owned session/workflow contract.
 * `unset` is the composed session-env overlay's removal list
 * (core/session-env.ts): applied here, BEFORE every trusted botmux injection,
 * so it can only ever remove inherited user variables.
 */
export function buildSessionChildEnv(
  base: NodeJS.ProcessEnv,
  policy?: EnvPolicy,
  unset?: readonly string[],
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy,
): NodeJS.ProcessEnv {
  const inherited = inheritBotEnv(base, policy);
  if (policy?.mode === 'strict') {
    for (const key of [...BOTMUX_INJECTED_ENV_KEYS, ...WORKFLOW_WORKER_ENV_KEYS]) {
      // Non-reserved adapter/pane keys may be arbitrary user exports.
      // Trusted wrappers inject their values later, after this boundary.
      if (!isReservedPerBotEnvKey(key)) continue;
      if (base[key] !== undefined) inherited[key] = base[key];
    }
  }
  const env = redactChildEnv(inherited, protectedMcpRedactedEnvKeys(protectedMcpPolicy));
  applySessionEnvUnset(env, unset);
  return env;
}

/** Worker control process retains Botmux control knobs, never business env. */
export function buildBotWorkerEnv(
  base: NodeJS.ProcessEnv,
  policy?: EnvPolicy,
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy,
  controlCwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  const env = inheritBotEnv(base, policy);
  if (policy?.mode === 'strict') {
    // CORE_ONLY_SERVICE_ENV_KEYS: a core-only worker re-synthesizes the same
    // apiOnly bot as its daemon (bot-registry), so it needs the whole family.
    for (const key of [...BOTMUX_INJECTED_ENV_KEYS, ...WORKFLOW_WORKER_ENV_KEYS,
      ...CORE_ONLY_SERVICE_ENV_KEYS,
      'BOTMUX_SANDBOX', 'BOTMUX_HOME', 'BOTMUX_CONFIG_DIR',
      'BOTMUX_DATA_DIR', 'BOTMUX_NO_CLAIM', 'BOTMUX_BOT_INDEX',
      'BOTMUX_WORKFLOW_ENABLED', 'BOTMUX_REQUIRE_MENTION_DECISION',
      'BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION', 'BOTMUX_LANG',
      'BOTMUX_WORKER_HTTP_HOST', 'BOTMUX_WORKER_HOST', 'LARK_APP_ID', 'LARK_APP_SECRET',
      'BOTMUX_PROGRAM_STATUS_RELAY', 'BOTMUX_RUNTIME_PLUGIN',
      // hc (herdr-core) discovery/provisioning is resolved by the worker control
      // process (ensureHc/prepareHc), so these knobs must cross the strict worker
      // boundary. They are deliberately NOT in BOTMUX_INJECTED_ENV_KEYS: the CLI
      // inside a tmux/hc pane never consumes them.
      'BOTMUX_HC_BIN', 'BOTMUX_HC_OFFLINE',
      // Lark/Feishu OpenAPI 基址是 worker 控制面解析（截图上传、受保护读的
      // 用户 token）所需的 botmux 自身配置；strict 下不随继承进入 worker，
      // 但也不应放宽到 CLI 子进程业务环境（不在 BOTMUX_INJECTED_ENV_KEYS）。
      'BOTMUX_FEISHU_OPEN_API_BASE_URL', 'BOTMUX_LARK_OPEN_API_BASE_URL',
    ]) {
      if (isReservedPerBotEnvKey(key) && base[key] !== undefined) env[key] = base[key];
    }
  }
  if (policy?.mode === 'strict') {
    // Host-owned worker HTTP/watchdog settings are control-plane only. The
    // CLI boundary does not retain them without an explicit user grant.
    // BOTMUX_TMUX_SOCKET/TMUX_TMPDIR: the label and root of the worker's tmux
    // server. Dropping either retargets strict workers to a different server.
    for (const key of ['WEB_HOST', 'WEB_EXTERNAL_HOST', 'WEB_EXTERNAL_PORT',
      'STUCK_DETECTOR_ENABLED', 'STUCK_DETECTOR_TIMEOUT_MS', 'BOTMUX_TMUX_SOCKET', 'TMUX_TMPDIR']) {
      if (base[key] !== undefined) env[key] = base[key];
    }
  }
  // Apply dynamic capability redaction before final path normalization: a
  // protected source may share a name with a normally retained worker control
  // key (for example under a strict policy), and the protected boundary must
  // win that collision.
  for (const key of protectedMcpRedactedEnvKeys(protectedMcpPolicy)) delete env[key];
  // Pin only the strict worker control plane to the daemon's OWN resolution of
  // a relative root. The daemon's workerless probes use that same cwd, while
  // the worker receives an absolute value and can no longer retarget creation,
  // reattachment or cleanup by changing cwd. Inherit and absolute values keep
  // their historical spelling; protected redaction above still wins.
  if (policy?.mode === 'strict' && env.TMUX_TMPDIR !== undefined && !isAbsolute(env.TMUX_TMPDIR)) {
    env.TMUX_TMPDIR = resolveTmuxSocketRoot(env, controlCwd);
  }
  return env;
}

/**
 * Explicit values still obey the mandatory CLI secret/session scrub.
 *
 * This does NOT filter the git command-line config channel: a configured
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` passes
 * through. Spawn paths that reach git must neutralize it afterwards —
 * pane/PTY/strict do it in their own env builder, the identity-wrapped spawns
 * and the RPC app-server via prepareTurnGitConfigEnv. Callers that hand this
 * env to a direct git-running process without that step are known uncovered
 * one-shot/probe paths (follow-up after #2203).
 */
export function botInjectedEnv(
  raw: unknown,
  policy?: EnvPolicy,
  protectedMcpPolicy?: ProtectedMcpWorkerPolicy,
): Record<string, string> {
  const protectedKeys = protectedMcpRedactedEnvKeys(protectedMcpPolicy);
  const env = sanitizePerBotEnv(raw, protectedKeys);
  return (policy?.mode === 'strict' ? redactChildEnv(env) : env) as Record<string, string>;
}
