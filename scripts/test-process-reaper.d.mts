export declare const TMUX_SERVER_LOG_BASENAME: string;
export declare const SANDBOX_SCRIPT_LOG_BASENAME: string;
export declare const TMUX_FENCE_ROOTS_BASENAME: string;

export interface RegisteredTmuxServer {
  pid: number;
  identity: string;
  socket: string;
}

export interface TmuxServerDiscovery {
  ok: boolean;
  refs: RegisteredTmuxServer[];
  scanComplete: boolean;
  holderSockets: Set<string>;
  unknownHolderSockets: Set<string>;
  scanErrors?: TmuxScanError[];
  uninspectableHolderPids?: number[];
  listenerSockets?: string[];
  presentSockets?: string[];
}

export interface TmuxScanError {
  op: string;
  code: string;
  message: string;
  pid?: number;
  socket?: string;
  fd?: string;
}

export interface TmuxRegistrationOptions {
  env?: NodeJS.ProcessEnv;
  serverLog?: string;
  registryRoot?: string;
  /** Override the 15s pending-intent startup cap (load-sensitive late-bind tests). */
  startupCapMs?: number;
  /** Shared post-kill inspection settlement budget (default 30000ms). */
  reconcileDeadlineMs?: number;
  /** Bound the writer mutex drain during closing (default 10000ms). */
  writerLockTimeoutMs?: number;
  /** Deterministic scan-failure injection for regression tests. */
  discoverTmuxServers?: (sockets: ReadonlySet<string>) => TmuxServerDiscovery;
}

export interface ReapTestProcessesResult {
  tmuxFailed: RegisteredTmuxServer[];
  rejectedWriters?: Array<{ socket: string; evidence: string }>;
  sandboxPids: number[];
  sandboxFailed: number[];
  scanErrors?: TmuxScanError[];
}

export declare function testProcessIdentity(pid: number): string | null;
export declare function registerTmuxServer(
  tmux: string,
  socket: string,
  options?: TmuxRegistrationOptions,
): RegisteredTmuxServer | null;
export declare function registerSandboxScriptForCleanup(script: string, env?: NodeJS.ProcessEnv): void;
export declare function parseLsofTmuxServers(
  output: string,
  sockets: ReadonlySet<string>,
  identityForPid?: (pid: number) => string | null,
): { ok: boolean; refs: RegisteredTmuxServer[] };
export declare function killPrivateTmuxServer(
  tmux: string,
  socket: string,
  options?: TmuxRegistrationOptions,
): {
  ok: boolean;
  killServerStatus: number | null;
  killServerError?: Error;
  tmuxFailed: RegisteredTmuxServer[];
};
export declare function killPrivateTmuxServerSettled(
  tmux: string,
  socket: string,
  options?: TmuxRegistrationOptions,
): {
  ok: boolean;
  killServerStatus: number | null;
  killServerError?: Error;
  tmuxFailed: RegisteredTmuxServer[];
};
export declare function socketProbeState(
  tmux: string,
  socket: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): 'responding' | 'not-running' | 'unknown';
export interface SocketInspectionResult {
  ok: boolean;
  killServerStatus: number | null;
  killServerError?: Error;
  tmuxFailed: Array<{ pid: number; identity: string; socket: string }>;
}
export declare function reconcileSocketInspection(
  result: SocketInspectionResult,
  tmux: string,
  socket: string,
  env?: NodeJS.ProcessEnv,
  deadlineMs?: number,
  eligibleSockets?: Set<string> | null,
): SocketInspectionResult;
export interface ReapRegisteredProcessesOptions {
  /** Real tmux binary used for socket-probe death corroboration (not the fence shim). */
  tmux?: string | null;
  env?: NodeJS.ProcessEnv;
  /** Shared socket-probe corroboration budget across sockets (default 30000ms). */
  reconcileDeadlineMs?: number;
  /** Bound pending-client wait before reporting startup_unsettled (default 15000ms). */
  startupCapMs?: number;
  /** Deterministic scan-failure injection for root-sweep regression tests. */
  discoverTmuxServers?: (sockets: ReadonlySet<string>) => TmuxServerDiscovery;
}
export declare function reapRegisteredTestProcesses(
  root: string,
  options?: ReapRegisteredProcessesOptions,
): ReapTestProcessesResult;
export declare function parseUnixSocketTable(
  table: string,
  sockets: ReadonlySet<string>,
): {
  inodeToSocket: Map<string, string>;
  listenerInodes: Set<string>;
};
export declare function classifyPresentInodes(
  inodeToSocket: Map<string, string>,
  mappedInodes: Set<string>,
  unknownHolderSockets: Set<string>,
): void;
export declare const TMUX_WRITER_LOCK_BASENAME: string;
export declare function tmuxClosingStateDir(env?: NodeJS.ProcessEnv): string;
export declare function tmuxRegistryClosingKey(registryDir: string): string;
export declare function tmuxSocketClosingKey(registryDir: string, socket: string): string;
export declare function beginRegistryClosing(
  root: string,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; reason?: string };
export declare function beginSocketClosing(
  root: string,
  socket: string,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; reason?: string; lock?: string };
export declare function readRegistryRejections(root: string, env?: NodeJS.ProcessEnv): string[];
export declare function readSocketRejections(
  root: string,
  socket: string,
  env?: NodeJS.ProcessEnv,
): string[];
export declare function drainRegistryWriters(
  root: string,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; reason?: string; rejections: string[] };
export declare function drainSocketWriters(
  root: string,
  socket: string,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; reason?: string; rejections: string[] };
export declare function absenceEligibleSockets(
  intentSockets: Iterable<string>,
  scanComplete: boolean,
  unknownHolderSockets: Set<string>,
): Set<string>;
export declare function resolveTmuxBinary(env?: NodeJS.ProcessEnv): string | null;
