export const probe = { result: 'exists' as 'exists' | 'missing' | 'unknown' };
export const zmxSnapshot = {
  ok: true,
  sessions: [] as string[],
  unhealthySessions: [] as string[],
};
export const herdrProbe = { result: 'exists' as 'exists' | 'missing' | 'unknown' };
// Per-host `agent list` rows for HerdrBackend.listAgents; null = every listing
// fails, so restore falls back to the per-row probeAgent (herdrProbe.result).
export const herdrListing = { byHost: null as Record<string, Array<{ name: string; running?: boolean }>> | null };
export const zellijRestore = { resolution: { status: 'alive' } as any };

// Mutable bot-side wrapperCli for the wrapper-axis mismatch tests.
export const bot = {
  cliId: 'claude-code' as import('../../src/adapters/cli/types.js').CliId,
  cliRuntime: undefined as import('../../src/adapters/cli/runtime.js').CliRuntimeConfig | undefined,
  cliPathOverride: undefined as string | undefined,
  wrapperCli: undefined as string | undefined,
  cliLaunchMode: undefined as import('../../src/core/cli-launch-mode.js').CliLaunchMode | undefined,
};

// Shared holder so the mocked worker-pool's closeSession evicts from the SAME
// Map the test passes into restoreActiveSessions — production's closeSession
// evicts from activeSessionsRegistry, which IS that Map.
export const wp = { registry: null as Map<string, any> | null };
export const transferState = {
  active: new WeakSet<object>(),
  callbacks: new WeakMap<object, Set<() => void>>(),
};
