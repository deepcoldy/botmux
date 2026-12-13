import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { readSecureHostFileSync } from '../../platform/secure-host-file.js';
import { isObject, matchesSchema, type InvocationRequest, type InvocationResult } from './contract.js';
import { isolatedModelEnv, NativeInvocationError, type ModelOnlyRuntime, type NativeInvocationOutput } from './runtime.js';
import { collectNativePrint } from './print-process.js';
import { stripAtomcodeRefreshToken } from '../atomcode-isolated-home.js';

const MAX_ATOMCODE_CONFIG_BYTES = 256 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const FORBIDDEN_HELPER_KEYS = new Set([
  'command',
  'cmd',
  'api_key_cmd',
  'api_key_helper',
  'token_cmd',
  'helper',
  'exec',
  'hooks',
  'mcp',
  'mcp_servers',
  'plugins',
  'skills',
  'lsp',
]);
const CREDENTIAL_VALUE_KEYS = new Set([
  'api_key',
  'access_token',
  'refresh_token',
  'token',
  'key',
]);
// AtomCode 5.2.9 的 Config/逻辑模型只接受 off|high|max（见
// services/atomcode-models.ts 的 5.2.9 实测结论；ACP 对 low/medium/xhigh
// 返回 -32602）。无头 jsonl 路径共用同一份 reasoning_effort 配置，未取得
// 该路径放宽的真机反证前按同一矩阵 fail-closed，避免把原生必拒的值发出去。
const ALLOWED_REASONING_EFFORTS: Readonly<Record<string, string>> = {
  none: 'off',
  high: 'high',
  max: 'max',
};

function stripBom(raw: string): string {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

/** AtomCode reports prompt_tokens inclusive of cached_tokens (OpenAI convention).
 * Never fabricate missing cache-write counts. */
export function atomCodeUsage(raw: unknown): InvocationResult['usage'] {
  if (!isObject(raw)) return null;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!count(raw.prompt_tokens) || !count(raw.completion_tokens)) return null;
  if (raw.cached_tokens !== undefined && raw.cached_tokens !== null && (!count(raw.cached_tokens) || raw.cached_tokens > raw.prompt_tokens)) return null;
  if (raw.cache_creation_tokens !== undefined && raw.cache_creation_tokens !== null && !count(raw.cache_creation_tokens)) return null;
  return {
    inputTokens: raw.prompt_tokens,
    outputTokens: raw.completion_tokens,
    cachedInputTokens: raw.cached_tokens ?? null,
    cacheWriteInputTokens: raw.cache_creation_tokens ?? null,
  };
}

export function isolatedAtomCodeEnv(
  home: string,
  atomCodeHome: string,
  source: NodeJS.ProcessEnv,
  owner?: string,
): NodeJS.ProcessEnv {
  const env = isolatedModelEnv(home, source, owner);
  env.ATOMCODE_HOME = atomCodeHome;
  return env;
}

export function resolveAtomCodeReasoningEffort(
  effort?: InvocationRequest['reasoningEffort'],
): string | undefined {
  if (effort === undefined) return undefined;
  const mapped = ALLOWED_REASONING_EFFORTS[effort];
  if (!mapped) throw new Error('native_reasoning_effort_unsupported');
  return mapped;
}

function assertNoExecutableHelpers(value: unknown, depth = 0): void {
  if (depth > 16) throw new Error('native_auth_invalid');
  if (Array.isArray(value)) {
    for (const item of value) assertNoExecutableHelpers(item, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const normalized = key.trim().toLowerCase();
    if (FORBIDDEN_HELPER_KEYS.has(normalized)) throw new Error('native_auth_helper_unsupported');
    if (CREDENTIAL_VALUE_KEYS.has(normalized) && typeof entry === 'string' && entry.trimStart().startsWith('!')) {
      throw new Error('native_auth_helper_unsupported');
    }
    assertNoExecutableHelpers(entry, depth + 1);
  }
}

function cloneSafeTomlValue(value: unknown, depth = 0): unknown {
  if (depth > 16) throw new Error('native_auth_invalid');
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(item => cloneSafeTomlValue(item, depth + 1));
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    copy[key] = cloneSafeTomlValue(entry, depth + 1);
  }
  return copy;
}

function cloneSafeTableMap(section: unknown): Record<string, Record<string, unknown>> | undefined {
  if (section === undefined) return undefined;
  if (!isObject(section)) throw new Error('native_auth_invalid');
  assertNoExecutableHelpers(section);
  const out: Record<string, Record<string, unknown>> = {};
  for (const [id, entry] of Object.entries(section)) {
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    if (!isObject(entry)) throw new Error('native_auth_invalid');
    out[id] = cloneSafeTomlValue(entry) as Record<string, unknown>;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate isolated auth.toml without propagating TOML parser lines (which may contain tokens). */
export function assertAtomCodeAuth(rawToml: string): void {
  let parsed: unknown;
  try {
    parsed = parseToml(stripBom(rawToml), { integersAsBigInt: 'asNeeded' });
  } catch {
    throw new Error('native_auth_invalid');
  }
  if (!isObject(parsed) || Object.keys(parsed).length === 0) throw new Error('native_auth_invalid');
  assertNoExecutableHelpers(parsed);
}

/** Retain only allowlisted provider/account/model routing tables and proxy
 * policy from config.toml, stripping hooks, MCP, plugins, skills, LSP,
 * integrations, UI, telemetry, and updates. */
export function sanitizeAtomCodeConfig(
  rawToml: string,
  options?: { selectedModel?: string; reasoningEffort?: InvocationRequest['reasoningEffort'] },
): { configToml: string; matchedProvider: string | null; hasRoutingEntries: boolean; effortApplied: boolean } {
  const mappedEffort = resolveAtomCodeReasoningEffort(options?.reasoningEffort);
  let parsed: unknown;
  try {
    parsed = parseToml(stripBom(rawToml), { integersAsBigInt: 'asNeeded' });
  } catch {
    throw new Error('native_auth_invalid');
  }
  if (!isObject(parsed)) throw new Error('native_auth_invalid');

  const sanitized: Record<string, unknown> = {};
  if (typeof parsed.default_provider === 'string' && parsed.default_provider.trim()) {
    sanitized.default_provider = parsed.default_provider;
  }
  if (typeof parsed.default_model === 'string' && parsed.default_model.trim()) {
    sanitized.default_model = parsed.default_model;
  }
  // Modern AtomCode schema is [provider_accounts.<id>] + [models.<id>.account];
  // the oncall isolated launcher keeps the same two tables. Dropping
  // provider_accounts leaves [models.*].account dangling with no endpoint/key.
  const providerAccounts = cloneSafeTableMap(parsed.provider_accounts);
  const accounts = cloneSafeTableMap(parsed.accounts);
  const providers = cloneSafeTableMap(parsed.providers);
  const models = cloneSafeTableMap(parsed.models);
  if (providerAccounts) sanitized.provider_accounts = providerAccounts;
  if (accounts) sanitized.accounts = accounts;
  if (providers) sanitized.providers = providers;
  if (models) sanitized.models = models;
  // Proxy policy is connectivity configuration, not an agent execution surface.
  // Keep an explicit choice (e.g. network.proxy mode/no_proxy) so ambient
  // HTTP(S)_PROXY env cannot silently rewrite the operator's routing decision;
  // it still passes the executable-helper scan.
  if (parsed.network !== undefined) {
    assertNoExecutableHelpers(parsed.network);
    const network = cloneSafeTomlValue(parsed.network);
    if (isObject(network) && Object.keys(network).length > 0) sanitized.network = network;
  }

  const selectedModel = options?.selectedModel;
  const defaultModel = typeof sanitized.default_model === 'string' ? sanitized.default_model : undefined;
  const defaultProvider = typeof sanitized.default_provider === 'string' ? sanitized.default_provider : undefined;
  let matchedProvider: string | null = null;
  let effortTarget: Record<string, unknown> | undefined;

  // AtomCode's logical-model catalog merges [models.*] over legacy
  // [providers.*] on duplicate keys (new schema wins); mirror that precedence.
  if (selectedModel && models && Object.hasOwn(models, selectedModel)) {
    sanitized.default_model = selectedModel;
    effortTarget = models[selectedModel];
  } else if (selectedModel && providers && Object.hasOwn(providers, selectedModel)) {
    matchedProvider = selectedModel;
    effortTarget = providers[selectedModel];
  } else if (defaultModel && models && Object.hasOwn(models, defaultModel)) {
    effortTarget = models[defaultModel];
  } else if (defaultProvider && providers && Object.hasOwn(providers, defaultProvider)) {
    effortTarget = providers[defaultProvider];
  } else if (models && Object.keys(models).length === 1) {
    effortTarget = Object.values(models)[0];
  } else if (providers && Object.keys(providers).length === 1) {
    effortTarget = Object.values(providers)[0];
  }

  let effortApplied = true;
  if (mappedEffort) {
    if (effortTarget) {
      effortTarget.reasoning_effort = mappedEffort;
    } else {
      // The caller explicitly requested an effort but the resolved routing has
      // no table that can carry it (auth-only config or an ambiguous
      // multi-table setup). Do not report an effort that never reached the CLI.
      effortApplied = false;
    }
  }

  const hasRoutingEntries = Boolean(providerAccounts || accounts || providers || models);
  return {
    configToml: stringifyToml(sanitized),
    matchedProvider,
    hasRoutingEntries,
    effortApplied,
  };
}

function isForbiddenHostEvent(event: Record<string, unknown>, type: string): boolean {
  if (
    type.startsWith('tool.')
    || type === 'tool_use'
    || type === 'tool_call'
    || type === 'tool_result'
    || type.startsWith('approval.')
    || type.startsWith('permission.')
    || type.startsWith('subagent.')
    || type.startsWith('agent.')
    || type.startsWith('mcp.')
    || type.startsWith('hook.')
  ) {
    return true;
  }
  return event.tool_name !== undefined || event.tool_use !== undefined;
}

const TOOL_TAG_RE = /^(?:server_)?tool(?:[._-]|call|$)/i;
const FUNCTION_CALL_TAG_RE = /function[._-]?calls?/i;

/** Any protocol entry other than the explicit empty form (0 / null /
 * undefined / empty string / empty array / empty object) is non-empty
 * evidence. tool_calls, tools and mcp_servers all arrive as arrays in the
 * common case but some streams encode them as a name→definition object map or
 * a bare string; those must fail closed too. */
function hasNonEmptyProtocolValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return Boolean(value);
}

/** Recursively detect any tool/function-call evidence inside a protocol
 * object. Mirrors the real-AtomCode JSONL guard in
 * oncall-improvement/bot-cli-drivers.reviewEvents, widened for the direct
 * function_call event type and non-array tool_calls shapes: only protocol
 * objects and keys are inspected, so tool names spelled inside model text are
 * never flagged. A stream that advertises function calls or a non-empty tool
 * catalog in any position is not a zero-tool model-only result. */
function assertNoToolEvidence(value: unknown, depth = 0): void {
  if (depth > 20) throw new Error('native_host_request_forbidden');
  if (Array.isArray(value)) {
    for (const item of value) assertNoToolEvidence(item, depth + 1);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (
      (lower === 'type' || lower === 'kind' || lower === 'stop_reason'
        || lower === 'finish_reason' || lower === 'stopreason')
      && typeof entry === 'string'
      && (TOOL_TAG_RE.test(entry) || FUNCTION_CALL_TAG_RE.test(entry))
    ) {
      throw new Error('native_host_request_forbidden');
    }
    if (lower === 'tool_calls') {
      if (hasNonEmptyProtocolValue(entry)) throw new Error('native_host_request_forbidden');
    } else if (
      (lower === 'tool_call' || lower === 'function_call' || lower === 'function_calls'
        || lower === 'tool_use' || lower === 'tool_name')
      && entry !== null && entry !== undefined && entry !== ''
      && !(Array.isArray(entry) && entry.length === 0)
    ) {
      throw new Error('native_host_request_forbidden');
    } else if (lower === 'role' && entry === 'tool') {
      throw new Error('native_host_request_forbidden');
    }
    assertNoToolEvidence(entry, depth + 1);
  }
  // A non-empty advertised tool/MCP catalog is exposure regardless of the
  // event's subtype or encoding (AtomCode emits it on run.started; MCP config
  // is often a name→definition object map). Empty array/object/string are the
  // allowed zero-tool forms.
  if (hasNonEmptyProtocolValue(value.tools) || hasNonEmptyProtocolValue(value.mcp_servers)) {
    throw new Error('native_host_request_forbidden');
  }
}

export async function runAtomCodeInvocation(
  request: InvocationRequest,
  runtime: ModelOnlyRuntime,
  signal: AbortSignal,
): Promise<NativeInvocationOutput> {
  signal.throwIfAborted();
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('constrained_capability_unsupported');
  resolveAtomCodeReasoningEffort(request.reasoningEffort);

  const authRaw = readSecureHostFileSync(join(runtime.authHome, 'auth.toml'));
  const configRaw = readSecureHostFileSync(join(runtime.authHome, 'config.toml'), MAX_ATOMCODE_CONFIG_BYTES);
  if (authRaw === null && configRaw === null) throw new Error('native_auth_missing');
  if (authRaw !== null) assertAtomCodeAuth(authRaw);
  const sanitizedConfig = configRaw !== null
    ? sanitizeAtomCodeConfig(configRaw, { selectedModel: request.model, reasoningEffort: request.reasoningEffort })
    : null;
  if (authRaw === null && (!sanitizedConfig || !sanitizedConfig.hasRoutingEntries)) {
    throw new Error('native_auth_missing');
  }
  // Explicit effort must be transmitted to the resolved model. An auth-only
  // config or an ambiguous multi-table config has no table to carry it; fail
  // closed instead of returning a telemetry effort the CLI never received.
  if (request.reasoningEffort !== undefined && (!sanitizedConfig || !sanitizedConfig.effortApplied)) {
    throw new Error('native_reasoning_effort_unsupported');
  }

  const startedAt = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'botmux-invocation-'));
  try {
    const home = join(root, 'home');
    const atomCodeHome = join(root, 'atomcode');
    const work = join(root, 'work');
    for (const dir of [home, atomCodeHome, work]) mkdirSync(dir, { mode: 0o700 });
    if (authRaw !== null) {
      // Never hand the ephemeral copy a live OAuth refresh token: a rotation
      // writes the new token into this throwaway home and would be discarded,
      // leaving the source login with a stale (possibly invalidated) token.
      // Replace it with the same sentinel the isolated launcher/oncall path
      // uses; an expired access token then fails visibly and asks for re-login.
      let safeAuth: string;
      try {
        safeAuth = stripAtomcodeRefreshToken(authRaw);
      } catch {
        throw new Error('native_auth_invalid');
      }
      writeFileSync(join(atomCodeHome, 'auth.toml'), safeAuth, { mode: 0o600 });
    }
    let configPath: string | undefined;
    if (sanitizedConfig !== null) {
      configPath = join(atomCodeHome, 'config.toml');
      writeFileSync(configPath, sanitizedConfig.configToml, { mode: 0o600 });
    }
    const env = isolatedAtomCodeEnv(home, atomCodeHome, runtime.env ?? process.env, runtime.ownerOpenId);
    return await runIsolatedAtomCode(request, {
      executable: runtime.executable,
      cwd: work,
      env,
      configPath,
      provider: sanitizedConfig?.matchedProvider ?? undefined,
      startedAt,
    }, signal);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Native headless JSONL protocol (`--prompt-file`, `--ephemeral`, `--no-tools`,
 * `--no-review`, `--no-telemetry`, `--dev`, `--output-format=jsonl`).
 * Exported for isolated/real-CLI tests; callers must provision an isolated home/config first. */
export async function runIsolatedAtomCode(
  request: InvocationRequest,
  runtime: {
    executable: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    configPath?: string;
    provider?: string;
    startedAt?: number;
  },
  signal: AbortSignal,
): Promise<NativeInvocationOutput> {
  signal.throwIfAborted();
  resolveAtomCodeReasoningEffort(request.reasoningEffort);
  if (CONTROL_CHAR_RE.test(request.model) || (runtime.provider && CONTROL_CHAR_RE.test(runtime.provider))) {
    throw new Error('native_protocol_invalid');
  }

  const startedAt = runtime.startedAt ?? Date.now();
  const telemetry: NativeInvocationOutput = {
    output: null,
    configuredModel: request.model,
    actualModel: null,
    reasoningEffort: request.reasoningEffort ?? null,
    usage: null,
    usageSource: null,
    startupMs: null,
  };

  const promptRoot = mkdtempSync(join(tmpdir(), 'botmux-atomcode-prompt-'));
  const promptPath = join(promptRoot, 'prompt.txt');
  const systemPromptPath = join(promptRoot, 'system-prompt.txt');
  let started = false;
  let completed = false;
  let firstEvent = true;
  const chunks: string[] = [];

  try {
    writeFileSync(promptPath, request.prompt, { mode: 0o600 });
    writeFileSync(
      systemPromptPath,
      `Return only JSON matching this schema: ${JSON.stringify(request.outputSchema)}. Tool proposals are data for the caller, not executable actions.`,
      { mode: 0o600 },
    );

    const args = [
      ...(runtime.configPath ? [`--config=${runtime.configPath}`] : []),
      `--dir=${runtime.cwd}`,
      `--prompt-file=${promptPath}`,
      `--system-prompt-file=${systemPromptPath}`,
      '--ephemeral',
      '--no-tools',
      '--no-review',
      '--no-telemetry',
      '--dev',
      '--output-format=jsonl',
      runtime.provider ? `--provider=${runtime.provider}` : `--model=${request.model}`,
    ];

    await collectNativePrint(runtime.executable, args, {
      cwd: runtime.cwd,
      env: runtime.env,
      input: '',
      onLine: line => {
        let event: unknown;
        try { event = JSON.parse(line); } catch { throw new Error('native_protocol_invalid'); }
        if (!isObject(event) || typeof event.type !== 'string' || !event.type) {
          throw new Error('native_protocol_invalid');
        }
        // The v1 JSONL contract is anchored by run.started/schema_version=1 as
        // the first event; an unversioned or reordered stream cannot be
        // interpreted with v1 output/usage semantics.
        if (firstEvent) {
          firstEvent = false;
          if (event.type !== 'run.started' || event.schema_version !== 1) {
            throw new Error('native_protocol_invalid');
          }
        }
        const type = event.type;
        if (isForbiddenHostEvent(event, type)) throw new Error('native_host_request_forbidden');
        assertNoToolEvidence(event);

        if (type === 'run.started') {
          if (started) throw new Error('native_multiple_responses');
          if (event.session_id !== null && event.session_id !== undefined) {
            throw new Error('native_isolation_unproven');
          }
          started = true;
          telemetry.startupMs = Date.now() - startedAt;
          if (typeof event.model === 'string' && event.model.trim()) {
            telemetry.actualModel = event.model;
          }
          return;
        }

        if (type === 'error') throw new Error('native_inference_failed');

        if (type === 'retry') {
          if (event.kind === 'output_truncation') throw new Error('native_inference_incomplete');
          return;
        }

        if (type === 'message.delta') {
          if (!started) throw new Error('native_protocol_invalid');
          if (completed) throw new Error('native_multiple_responses');
          if (typeof event.text !== 'string') throw new Error('native_protocol_invalid');
          chunks.push(event.text);
          return;
        }

        if (type === 'reasoning.delta') {
          if (!started || typeof event.text !== 'string') throw new Error('native_protocol_invalid');
          return;
        }

        if (type === 'usage') {
          if (typeof event.round === 'number' && event.round > 1) {
            throw new Error('native_multiple_responses');
          }
          const usage = atomCodeUsage(event);
          if (usage) {
            telemetry.usage = usage;
            telemetry.usageSource = 'native_result';
          }
          return;
        }

        if (type === 'turn.completed') {
          if (!started) throw new Error('native_protocol_invalid');
          if (completed) throw new Error('native_multiple_responses');
          completed = true;
          const usage = atomCodeUsage(event);
          if (usage) {
            telemetry.usage = usage;
            telemetry.usageSource = 'native_result';
          }
          // Require the explicit zero count: a missing/non-zero final count
          // cannot certify the run exposed no tools (mirrors atomcodeResult).
          if (event.tool_calls !== 0) {
            throw new Error('native_host_request_forbidden');
          }
          if (event.stop_reason !== 'Stopped' || event.exit_code !== 0) {
            throw new Error(event.stop_reason === 'ProviderError' ? 'native_inference_failed' : 'native_inference_incomplete');
          }
          if (event.rounds !== undefined && event.rounds !== 1) {
            throw new Error(event.rounds === 0 ? 'native_inference_failed' : 'native_multiple_responses');
          }
        }
      },
    }, signal);

    if (!started || !completed) throw new Error('native_inference_incomplete');
    let output: unknown;
    try { output = JSON.parse(chunks.join('')); } catch { throw new Error('output_schema_mismatch'); }
    if (!matchesSchema(output, request.outputSchema)) throw new Error('output_schema_mismatch');
    return { ...telemetry, output };
  } catch (error) {
    throw new NativeInvocationError(error instanceof Error ? error.message : 'native_inference_failed', telemetry);
  } finally {
    rmSync(promptRoot, { recursive: true, force: true });
  }
}
