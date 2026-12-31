import { GUEST_GUARD_HOOK_TIMEOUT_SECONDS } from '../../services/guest-guard-command.js';
import { guestGuardHookCommand } from '../hook-command.js';

/**
 * Config overrides that put the guest guard in front of every tool call.
 * `memories` runs a background agent over the conversation whose tool calls
 * reach no hook (seen in TraeX), so it is off for these sessions.
 */
export function codexFamilyGuestGuardArgs(extraHookGroup?: string): string[] {
  const guard = `{hooks=[{type="command",command=${JSON.stringify(guestGuardHookCommand('pre-tool-use', 'session'))},timeout=${GUEST_GUARD_HOOK_TIMEOUT_SECONDS}}]}`;
  return [
    '-c', 'features.hooks=true',
    '-c', 'features.memories=false',
    '-c', `hooks.PreToolUse=[${[guard, ...(extraHookGroup ? [extraHookGroup] : [])].join(',')}]`,
  ];
}

/** Codex keeps interactive shells open and types into them with a tool that no
 * hook sees; without a terminal there is nothing to type into. */
export const CODEX_NO_INTERACTIVE_SHELL_ARGS = ['-c', 'features.unified_exec_tty=false'];

/**
 * The app-server runs a hook from its command line only after a thread trusts
 * its hash. Returns the thread config that does so, or throws when the server
 * did not load the hook, because every tool call would then go unchecked.
 */
export async function trustGuestGuardHook(
  request: (method: string, params: unknown) => Promise<unknown>, cwd: string,
): Promise<Record<string, unknown>> {
  const command = guestGuardHookCommand('pre-tool-use', 'session');
  const listed = await request('hooks/list', { cwds: [cwd] }) as { data?: Array<{ hooks?: Array<Record<string, unknown>> }> } | undefined;
  const hooks = (listed?.data ?? []).flatMap(entry => entry.hooks ?? []);
  const guard = hooks.find(hook => hook.command === command && hook.source === 'sessionFlags');
  if (typeof guard?.key !== 'string' || typeof guard.currentHash !== 'string') {
    throw new Error('Codex app-server did not load the guest guard; upgrade Codex to use it for guests');
  }
  const trusted = [guard, ...hooks.filter(hook => hook !== guard && hook.enabled === true && hook.trustStatus === 'trusted')];
  return { 'hooks.state': Object.fromEntries(trusted.map(hook => [hook.key, { enabled: true, trusted_hash: hook.currentHash }])) };
}
