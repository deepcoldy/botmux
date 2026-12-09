import * as Lark from '@larksuiteoapi/node-sdk';

export type LarkClientAssertionConfig = {
  /** Built-in TSP provider config. Preferred for ByteDance deployments. */
  tsp?: {
    psm: string;
    /**
     * Provider execution mode:
     * - auto: Node uses in-process TSP provider; Bun uses external Node helper to
     *   avoid loading zti-helper NAPI into the Bun process.
     * - in-process: always load @byted/tsp-creds-provider in the current process.
     * - external-node: always spawn a Node helper process.
     */
    mode?: 'auto' | 'in-process' | 'external-node';
    /** TSP_ENV passed to the provider/helper (for example BOE or I18N-TT). */
    env?: string;
    /** TSP_RUNTIME_ENV passed to the provider/helper (for example ByteDance). */
    runtimeEnv?: string;
    /** Optional doas wrapper for external-node mode. */
    doas?: {
      psm?: string;
      env?: string;
      type?: string;
      bin?: string;
      extraArgs?: string[];
    };
    /** Node executable for external-node mode. Defaults to `node`. */
    nodeBin?: string;
    /** Override helper path for tests or custom deployments. */
    helperPath?: string;
    /** Working directory for the external helper. Defaults to the botmux process cwd. */
    helperCwd?: string;
    /** External helper timeout in milliseconds. Defaults to 15s. */
    timeoutMs?: number;
    tokenExchangeEndpoint?: string;
    tspEndpoint?: string;
    tspHeaders?: Record<string, string>;
    logLevel?: string;
    refreshIntervalMs?: number;
  };
  /** Shell command that prints either a raw assertion string or JSON containing an assertion. */
  command?: string;
  /** Optional command arguments. Prefer this over embedding quoting into command. */
  args?: string[];
  /** Optional working directory for the provider command. */
  cwd?: string;
  /** Additional environment variables for the provider command. */
  env?: Record<string, string>;
  /** Optional proxy target service returned to the Lark SDK. */
  targetService?: string;
  /** Optional proxy target prefix returned to the Lark SDK. */
  targetPrefix?: string;
  /** Command timeout in milliseconds. Defaults to 10s. */
  timeoutMs?: number;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') return undefined;
    out[key] = raw;
  }
  return out;
}

function tspMode(value: unknown): 'auto' | 'in-process' | 'external-node' | undefined {
  if (value === undefined) return undefined;
  return value === 'auto' || value === 'in-process' || value === 'external-node' ? value : undefined;
}

type TspDoasConfig = NonNullable<NonNullable<LarkClientAssertionConfig['tsp']>['doas']>;

function normalizeDoasConfig(value: unknown): TspDoasConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const extraArgs = entry.extraArgs === undefined ? undefined : stringArray(entry.extraArgs);
  if (entry.extraArgs !== undefined && !extraArgs) return undefined;
  return {
    ...(nonEmptyString(entry.psm) ? { psm: nonEmptyString(entry.psm) } : {}),
    ...(nonEmptyString(entry.env) ? { env: nonEmptyString(entry.env) } : {}),
    ...(nonEmptyString(entry.type) ? { type: nonEmptyString(entry.type) } : {}),
    ...(nonEmptyString(entry.bin) ? { bin: nonEmptyString(entry.bin) } : {}),
    ...(extraArgs ? { extraArgs } : {}),
  };
}

export function normalizeLarkClientAssertionConfig(value: unknown): LarkClientAssertionConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const tsp = entry.tsp;
  if (tsp !== undefined) {
    if (!tsp || typeof tsp !== 'object' || Array.isArray(tsp)) return undefined;
    const rawTsp = tsp as Record<string, unknown>;
    const psm = nonEmptyString(rawTsp.psm);
    if (!psm) return undefined;
    const mode = tspMode(rawTsp.mode);
    if (rawTsp.mode !== undefined && !mode) return undefined;
    const doas = normalizeDoasConfig(rawTsp.doas);
    if (rawTsp.doas !== undefined && !doas) return undefined;
    const tspHeaders = rawTsp.tspHeaders === undefined ? undefined : stringRecord(rawTsp.tspHeaders);
    if (rawTsp.tspHeaders !== undefined && !tspHeaders) return undefined;
    const refreshIntervalMs = rawTsp.refreshIntervalMs;
    if (refreshIntervalMs !== undefined && (!Number.isInteger(refreshIntervalMs) || (refreshIntervalMs as number) <= 0)) return undefined;
    const timeoutMs = rawTsp.timeoutMs;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0)) return undefined;
    return {
      tsp: {
        psm,
        ...(mode ? { mode } : {}),
        ...(nonEmptyString(rawTsp.env) ? { env: nonEmptyString(rawTsp.env) } : {}),
        ...(nonEmptyString(rawTsp.runtimeEnv) ? { runtimeEnv: nonEmptyString(rawTsp.runtimeEnv) } : {}),
        ...(doas ? { doas } : {}),
        ...(nonEmptyString(rawTsp.nodeBin) ? { nodeBin: nonEmptyString(rawTsp.nodeBin) } : {}),
        ...(nonEmptyString(rawTsp.helperPath) ? { helperPath: nonEmptyString(rawTsp.helperPath) } : {}),
        ...(nonEmptyString(rawTsp.helperCwd) ? { helperCwd: nonEmptyString(rawTsp.helperCwd) } : {}),
        ...(timeoutMs ? { timeoutMs: timeoutMs as number } : {}),
        ...(nonEmptyString(rawTsp.tokenExchangeEndpoint) ? { tokenExchangeEndpoint: nonEmptyString(rawTsp.tokenExchangeEndpoint) } : {}),
        ...(nonEmptyString(rawTsp.tspEndpoint) ? { tspEndpoint: nonEmptyString(rawTsp.tspEndpoint) } : {}),
        ...(tspHeaders ? { tspHeaders } : {}),
        ...(nonEmptyString(rawTsp.logLevel) ? { logLevel: nonEmptyString(rawTsp.logLevel) } : {}),
        ...(refreshIntervalMs ? { refreshIntervalMs: refreshIntervalMs as number } : {}),
      },
    };
  }
  const command = nonEmptyString(entry.command);
  if (!command) return undefined;
  const args = entry.args === undefined ? undefined : stringArray(entry.args);
  if (entry.args !== undefined && !args) return undefined;
  const env = entry.env === undefined ? undefined : stringRecord(entry.env);
  if (entry.env !== undefined && !env) return undefined;
  const timeoutMs = entry.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0)) return undefined;
  return {
    command,
    ...(args ? { args } : {}),
    ...(nonEmptyString(entry.cwd) ? { cwd: nonEmptyString(entry.cwd) } : {}),
    ...(env ? { env } : {}),
    ...(nonEmptyString(entry.targetService) ? { targetService: nonEmptyString(entry.targetService) } : {}),
    ...(nonEmptyString(entry.targetPrefix) ? { targetPrefix: nonEmptyString(entry.targetPrefix) } : {}),
    ...(timeoutMs ? { timeoutMs: timeoutMs as number } : {}),
  };
}

export function assertLarkClientAssertionConfig(value: unknown, label: string): LarkClientAssertionConfig | undefined {
  if (value === undefined || value === null) return undefined;
  const normalized = normalizeLarkClientAssertionConfig(value);
  if (!normalized) {
    throw new Error(`${label} must be either {tsp:{psm:string,...}} or {command:string,...}`);
  }
  return normalized;
}

function parseAssertion(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('client assertion provider returned empty output');
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const value = nonEmptyString(parsed.value)
      ?? nonEmptyString(parsed.client_assertion)
      ?? nonEmptyString(parsed.clientAssertion)
      ?? nonEmptyString(parsed.assertion)
      ?? nonEmptyString(parsed.token);
    if (value) return value;
  } catch {
    // Raw assertion string output is also accepted.
  }
  return trimmed;
}

const TSP_CREDS_PROVIDER_MODULE = '@byted/tsp-creds-provider';

function isBunRuntime(): boolean {
  return typeof process.versions.bun === 'string';
}

function tspProviderOptions(tsp: NonNullable<LarkClientAssertionConfig['tsp']>) {
  return {
    psm: tsp.psm,
    ...(tsp.env ? { env: tsp.env } : {}),
    ...(tsp.runtimeEnv ? { runtimeEnv: tsp.runtimeEnv } : {}),
    ...(tsp.tokenExchangeEndpoint ? { tokenExchangeEndpoint: tsp.tokenExchangeEndpoint } : {}),
    ...(tsp.tspEndpoint ? { tspEndpoint: tsp.tspEndpoint } : {}),
    ...(tsp.tspHeaders ? { tspHeaders: tsp.tspHeaders } : {}),
    ...(tsp.logLevel ? { logLevel: tsp.logLevel } : {}),
    ...(tsp.refreshIntervalMs ? { refreshIntervalMs: tsp.refreshIntervalMs } : {}),
  };
}

function shouldUseExternalTspProvider(tsp: NonNullable<LarkClientAssertionConfig['tsp']>): boolean {
  if (tsp.mode === 'external-node') return true;
  if (tsp.mode === 'in-process') return false;
  return isBunRuntime();
}

const EXTERNAL_TSP_HELPER_EVAL = `
const realStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
try {
  const { LarkCredentialsProvider } = await import('@byted/tsp-creds-provider');
  const psm = process.env.TSP_PSM;
  if (!psm) throw new Error('TSP_PSM is required');
  const aud = process.env.BOTMUX_LARK_CLIENT_ASSERTION_AUD || 'accounts.feishu.cn';
  const provider = await LarkCredentialsProvider.createWithSD({ psm });
  try {
    const token = await provider.retrieveToken(aud);
    const value = typeof token === 'string' ? token : token?.value;
    if (!value) throw new Error('empty client assertion');
    process.stdout.write = realStdoutWrite;
    console.log(JSON.stringify({ value }));
  } finally {
    await provider.close?.();
  }
} catch (error) {
  process.stdout.write = realStdoutWrite;
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
setTimeout(() => process.exit(0), 10);
`;

function shellQuoteDouble(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`')}"`;
}

function externalTspCommand(tsp: NonNullable<LarkClientAssertionConfig['tsp']>): { command: string; args: string[]; cwd?: string; env: Record<string, string>; timeoutMs: number } {
  const helperPath = tsp.helperPath;
  const nodeBin = tsp.nodeBin ?? (isBunRuntime() ? 'node' : process.execPath);
  const env: Record<string, string> = {
    ...(tsp.env ? { TSP_ENV: tsp.env } : {}),
    ...(tsp.runtimeEnv ? { TSP_RUNTIME_ENV: tsp.runtimeEnv } : {}),
    TSP_PSM: tsp.psm,
  };
  const nodeCommand = [
    'cd "$BOTMUX_TSP_HELPER_CWD"',
    helperPath
      ? `${shellQuoteDouble(nodeBin)} "$BOTMUX_TSP_HELPER_PATH"`
      : `${shellQuoteDouble(nodeBin)} --input-type=module --eval "$BOTMUX_TSP_HELPER_EVAL"`,
  ].join(' && ');
  if (tsp.doas) {
    return {
      command: tsp.doas.bin ?? 'doas',
      args: [
        '--psm', tsp.doas.psm ?? tsp.psm,
        '--type', tsp.doas.type ?? 'zti',
        ...(tsp.doas.env ? ['--env', tsp.doas.env] : []),
        ...(tsp.doas.extraArgs ?? []),
        '--shell-execute',
        nodeCommand,
      ],
      env: {
        ...env,
        BOTMUX_TSP_HELPER_CWD: tsp.helperCwd ?? process.cwd(),
        ...(helperPath ? { BOTMUX_TSP_HELPER_PATH: helperPath } : { BOTMUX_TSP_HELPER_EVAL: EXTERNAL_TSP_HELPER_EVAL }),
      },
      timeoutMs: tsp.timeoutMs ?? 15_000,
    };
  }
  return {
    command: nodeBin,
    args: helperPath ? [helperPath] : ['--input-type=module', '--eval', EXTERNAL_TSP_HELPER_EVAL],
    cwd: tsp.helperCwd ?? process.cwd(),
    env,
    timeoutMs: tsp.timeoutMs ?? 15_000,
  };
}

async function retrieveFromCommand(config: {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}, aud: string): Promise<Lark.ClientAssertionToken> {
  const { spawn } = await import('node:child_process');
  const timeoutMs = config.timeoutMs ?? 10_000;
  const child = spawn(config.command, config.args ?? [], {
    cwd: config.cwd,
    env: {
      ...process.env,
      ...config.env,
      BOTMUX_LARK_CLIENT_ASSERTION_AUD: aud,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`client assertion provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  if (exit.code !== 0) {
    const detail = stderr.trim().split('\n').slice(-1)[0] || `signal=${exit.signal ?? 'none'}`;
    throw new Error(`client assertion provider exited with code ${exit.code ?? 'null'}: ${detail}`);
  }
  return { value: parseAssertion(stdout) };
}

export function createLarkClientAssertionProvider(config: LarkClientAssertionConfig): Lark.ClientAssertionProvider {
  if (config.tsp) {
    if (shouldUseExternalTspProvider(config.tsp)) {
      return {
        async retrieveToken(aud: string): Promise<Lark.ClientAssertionToken> {
          return await retrieveFromCommand(externalTspCommand(config.tsp!), aud);
        },
      };
    }
    let providerPromise: Promise<Lark.ClientAssertionProvider & { close?: () => Promise<void> }> | undefined;
    const loadProvider = async () => {
      if (!providerPromise) {
        providerPromise = import(TSP_CREDS_PROVIDER_MODULE)
          .then(mod => mod.LarkCredentialsProvider.createWithSD(tspProviderOptions(config.tsp!)) as Promise<Lark.ClientAssertionProvider & { close?: () => Promise<void> }>);
      }
      return providerPromise;
    };
    return {
      async retrieveToken(aud: string): Promise<Lark.ClientAssertionToken> {
        const provider = await loadProvider();
        return await provider.retrieveToken(aud);
      },
    };
  }
  return {
    async retrieveToken(aud: string): Promise<Lark.ClientAssertionToken> {
      const token = await retrieveFromCommand(config as {
        command: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        timeoutMs?: number;
      }, aud);
      if (config.targetService) {
        token.targetInfo = {
          targetService: config.targetService,
          ...(config.targetPrefix ? { targetPrefix: config.targetPrefix } : {}),
        };
      }
      return token;
    },
  };
}

export function larkCredentialParams(config: {
  larkAppSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  larkTransport?: { mode?: 'direct' | 'hosted' };
}): {
  appSecret?: string;
  clientAssertionProvider?: Lark.ClientAssertionProvider;
} {
  // Defence in depth for in-memory/direct callers that bypass the hosted config
  // parser: a residual direct credential must never cross into a hosted SDK or
  // WS constructor. The hosted factory supplies its own synthetic provider.
  if (config.larkTransport?.mode === 'hosted') return {};
  if (config.clientAssertion) {
    return { clientAssertionProvider: createLarkClientAssertionProvider(config.clientAssertion) };
  }
  return { appSecret: config.larkAppSecret ?? '' };
}

/**
 * Bound a token-manager call that accepts no AbortSignal (the Lark SDK's
 * `tokenManager.getTenantAccessToken()`). The caller stops waiting after
 * `timeoutMs`; the underlying provider subprocess and SDK HTTP exchange keep
 * their own timeouts (provider `timeoutMs`, the SDK client HTTP timeout), so
 * an abandoned call cannot wedge the request path indefinitely.
 */
export function raceDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} 超过 ${timeoutMs}ms 未返回`));
    }, timeoutMs);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
