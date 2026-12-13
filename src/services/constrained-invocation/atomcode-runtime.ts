import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { readSecureHostFileSync } from '../../platform/secure-host-file.js';
import { isObject, matchesSchema, type InvocationRequest, type InvocationResult } from './contract.js';
import { isolatedModelEnv, NativeInvocationError, type ModelOnlyRuntime, type NativeInvocationOutput } from './runtime.js';
import { collectNativePrint } from './print-process.js';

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

/** Retain only allowlisted provider/account/model routing tables from config.toml,
 * stripping hooks, MCP, plugins, skills, LSP, integrations, UI, telemetry, and updates. */
export function sanitizeAtomCodeConfig(
  rawToml: string,
  options?: { selectedModel?: string; reasoningEffort?: InvocationRequest['reasoningEffort'] },
): { configToml: string; matchedProvider: string | null; hasRoutingEntries: boolean } {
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
  const providers = cloneSafeTableMap(parsed.providers);
  const accounts = cloneSafeTableMap(parsed.accounts);
  const models = cloneSafeTableMap(parsed.models);
  if (providers) sanitized.providers = providers;
  if (accounts) sanitized.accounts = accounts;
  if (models) sanitized.models = models;

  const selectedModel = options?.selectedModel;
  let matchedProvider: string | null = null;
  let effortTarget: Record<string, unknown> | undefined;

  if (selectedModel && providers && Object.hasOwn(providers, selectedModel)) {
    matchedProvider = selectedModel;
    effortTarget = providers[selectedModel];
  } else if (selectedModel && models && Object.hasOwn(models, selectedModel)) {
    sanitized.default_model = selectedModel;
    effortTarget = models[selectedModel];
  } else if (providers) {
    const defaultProvider = typeof sanitized.default_provider === 'string' ? sanitized.default_provider : undefined;
    if (defaultProvider && Object.hasOwn(providers, defaultProvider)) {
      effortTarget = providers[defaultProvider];
    } else if (Object.keys(providers).length === 1) {
      effortTarget = Object.values(providers)[0];
    }
  } else if (models) {
    const defaultModel = typeof sanitized.default_model === 'string' ? sanitized.default_model : undefined;
    if (defaultModel && Object.hasOwn(models, defaultModel)) {
      effortTarget = models[defaultModel];
    } else if (Object.keys(models).length === 1) {
      effortTarget = Object.values(models)[0];
    }
  }

  if (mappedEffort && effortTarget) {
    effortTarget.reasoning_effort = mappedEffort;
  }

  const hasRoutingEntries = Boolean(providers || accounts || models);
  return {
    configToml: stringifyToml(sanitized),
    matchedProvider,
    hasRoutingEntries,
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

  const startedAt = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'botmux-invocation-'));
  try {
    const home = join(root, 'home');
    const atomCodeHome = join(root, 'atomcode');
    const work = join(root, 'work');
    for (const dir of [home, atomCodeHome, work]) mkdirSync(dir, { mode: 0o700 });
    if (authRaw !== null) {
      writeFileSync(join(atomCodeHome, 'auth.toml'), authRaw, { mode: 0o600 });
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
        const type = event.type;
        if (isForbiddenHostEvent(event, type)) throw new Error('native_host_request_forbidden');

        if (type === 'run.started') {
          if (started) throw new Error('native_multiple_responses');
          if (event.schema_version !== undefined && event.schema_version !== 1) {
            throw new Error('native_protocol_invalid');
          }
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
          if (event.tool_calls !== undefined && event.tool_calls !== 0) {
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
