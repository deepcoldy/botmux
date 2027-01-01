import type { CliId } from '../../adapters/cli/types.js';

/**
 * How a CLI can be held to the guarded visitor policy.
 *
 *   hook    — the CLI asks the guard before every tool call: safe reads run,
 *             the rest waits for the owner.
 *   sandbox — the CLI offers no such hook (or we have not verified it), so the
 *             OS file sandbox stands in: read-only workspace, no host
 *             credentials, nothing to approve.
 */
export type GuestGuardEnforcement = 'hook' | 'sandbox';

export type GuestGuardUnsupportedReason = 'remote_backend' | 'shared_server';

export type GuestGuardSupport =
  | { ok: true; enforcement: GuestGuardEnforcement }
  | { ok: false; reason: GuestGuardUnsupportedReason };

/** CLIs whose pre-tool hook was seen to block a call in the shipped version.
 * `delegation`: the calls of their sub-agents were seen to reach it too;
 * without that evidence the guard refuses to start sub-agents. */
const HOOK_CLIS: Partial<Record<CliId, { delegation: boolean }>> = {
  'claude-code': { delegation: true },
  'codex': { delegation: true },
  'codex-app': { delegation: true },
  'traex': { delegation: true },
  'grok': { delegation: false },
  'antigravity': { delegation: true },
  'opencode': { delegation: false },
  'pi': { delegation: false },
  'oh-my-pi': { delegation: false },
};

/** These run the CLI on another machine: neither the hook nor the sandbox would
 * be where the tools run. */
const REMOTE_BACKENDS: ReadonlySet<string> = new Set(['riff', 'mojo', 'remote-runner']);

export interface GuestGuardBot {
  cliId?: string;
  wrapperCli?: string | null;
  cliLaunchMode?: unknown;
  backendType?: string;
  existingAppServer?: unknown;
}

export function guestGuardSupport(bot: GuestGuardBot): GuestGuardSupport {
  if (REMOTE_BACKENDS.has(bot.backendType ?? '') || REMOTE_BACKENDS.has(bot.cliId ?? '')) {
    return { ok: false, reason: 'remote_backend' };
  }
  // A server somebody else started was not launched with the guard.
  if (bot.existingAppServer) return { ok: false, reason: 'shared_server' };
  // A wrapper decides itself which arguments and hooks reach the CLI.
  const hook = !bot.wrapperCli && !bot.cliLaunchMode && Object.hasOwn(HOOK_CLIS, bot.cliId ?? '');
  return { ok: true, enforcement: hook ? 'hook' : 'sandbox' };
}

export function guestGuardDelegation(cliId: string): boolean {
  return HOOK_CLIS[cliId as CliId]?.delegation === true;
}

const UNSUPPORTED_TEXT: Record<GuestGuardUnsupportedReason, string> = {
  remote_backend: 'its tools run on another machine',
  shared_server: 'it attaches to a process that was started without the guard',
};

/** The worker's last word before a guarded process starts or is attached to. */
export function requireGuestGuardLaunch(launch: GuestGuardBot & {
  adoptMode?: boolean;
  existingAppServerEndpoint?: unknown;
  sharedServer?: unknown;
}): GuestGuardEnforcement {
  const support = guestGuardSupport({
    ...launch, existingAppServer: launch.adoptMode || launch.existingAppServerEndpoint || launch.sharedServer,
  });
  if (!support.ok) throw new Error(`Guest guard cannot hold this session: ${UNSUPPORTED_TEXT[support.reason]}`);
  return support.enforcement;
}

/** Visitors of a CLI without a tool hook work in the file sandbox, where the
 * owner's writable directories become readable only: nobody is asked there. */
export function guestSandboxPaths(
  configured: { readWrite?: string[]; readOnly?: string[]; deny?: string[] } | undefined,
  workingDir: string,
): { readOnly: string[]; deny?: string[] } {
  return {
    readOnly: [...new Set([workingDir, ...(configured?.readWrite ?? []), ...(configured?.readOnly ?? [])])],
    ...(configured?.deny?.length ? { deny: configured.deny } : {}),
  };
}
