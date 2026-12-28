import type { ReadOnlyToolOptions } from '../../read-only-tool-options.js';

/** Default host-wide ceiling. Kept at the former fixed value for compatibility. */
export const DEFAULT_MCP_GATEWAY_MAX_TOOL_TIMEOUT_MS = 10 * 60 * 1_000;
/** Largest delay supported by Node timers without overflow/coercion. */
export const ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS = 2_147_483_647;

export interface PluginMcpRuntimeOptions {
  env?: Record<string, string>;
  toolTimeoutMs?: number;
}

export function normalizeMcpGatewayMaxToolTimeoutMs(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value > 0
    && value <= ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS
    ? value
    : undefined;
}

export function effectiveMcpGatewayMaxToolTimeoutMs(value: unknown): number {
  return normalizeMcpGatewayMaxToolTimeoutMs(value) ?? DEFAULT_MCP_GATEWAY_MAX_TOOL_TIMEOUT_MS;
}

export function pluginMcpToolTimeoutOptions(toolTimeoutMs?: number): {
  timeout?: number;
  maxTotalTimeout?: number;
} {
  return toolTimeoutMs === undefined
    ? {}
    : { timeout: toolTimeoutMs, maxTotalTimeout: toolTimeoutMs };
}

export const HOST_GIT_READ_TOOL = 'botmux_git_read';
export const HOST_LARK_READ_TOOL = 'botmux_lark_read';
export const HOST_GH_READ_TOOL = 'botmux_gh_read';
export const HOST_EXTENSION_READ_TOOL = 'botmux_extension_read';

export const HOST_READ_ONLY_EXEC_TOOL_NAMES = [
  HOST_GIT_READ_TOOL,
  HOST_LARK_READ_TOOL,
  HOST_GH_READ_TOOL,
  HOST_EXTENSION_READ_TOOL,
] as const;
export type HostReadOnlyExecToolName = typeof HOST_READ_ONLY_EXEC_TOOL_NAMES[number];

export function isHostReadOnlyExecToolName(name: string): name is HostReadOnlyExecToolName {
  return (HOST_READ_ONLY_EXEC_TOOL_NAMES as readonly string[]).includes(name);
}

export function readOnlyExecToolEnabled(name: HostReadOnlyExecToolName, options: ReadOnlyToolOptions): boolean {
  switch (name) {
    case HOST_GIT_READ_TOOL: return options.workspaceCode;
    case HOST_LARK_READ_TOOL: return options.larkRead;
    case HOST_GH_READ_TOOL: return options.ghRead;
    case HOST_EXTENSION_READ_TOOL: return options.extensionsRead;
  }
}

const READ_ARGS_SCHEMA = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 8192 },
  minItems: 1,
  maxItems: 48,
} as const;

/** Closed public schemas. The gateway repeats every structural check and the
 * host executor repeats its command-specific authorization before execution. */
export const HOST_READ_ONLY_EXEC_TOOL_SCHEMAS = [
  {
    name: HOST_GIT_READ_TOOL,
    description: 'Run an allowlisted read-only Git query in a repository selected relative to the trusted session workspace. No home, cwd, executable, config, write or output-path selector is accepted.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', minLength: 1, maxLength: 4096 },
        args: READ_ARGS_SCHEMA,
      },
      required: ['repo', 'args'],
      additionalProperties: false,
    },
  },
  {
    name: HOST_LARK_READ_TOOL,
    description: 'Run an allowlisted read-only lark-cli query as the host-pinned bot identity. No profile, identity, raw API, write or output selector is accepted.',
    inputSchema: {
      type: 'object',
      properties: { args: READ_ARGS_SCHEMA },
      required: ['args'],
      additionalProperties: false,
    },
  },
  {
    name: HOST_GH_READ_TOOL,
    description: 'Run an allowlisted read-only gh query with the trusted session environment. No executable, write, credential or formatter escape is accepted.',
    inputSchema: {
      type: 'object',
      properties: { args: READ_ARGS_SCHEMA },
      required: ['args'],
      additionalProperties: false,
    },
  },
  {
    name: HOST_EXTENSION_READ_TOOL,
    description: 'Run one administrator-registered read-only extension operation with safe positional IDs. The executable and argv prefix come only from the frozen session snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        extension: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
        operation: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$' },
        args: {
          type: 'array',
          items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._/@:=+-]{0,255}$' },
          maxItems: 8,
        },
      },
      required: ['extension', 'operation'],
      additionalProperties: false,
    },
  },
] as const;
