import { isAbsolute, normalize } from 'node:path';
import type { NativeStatusRelayWitness } from '../../types.js';

export const EXACT_TMUX_PANE_ACCEPTED = 'botmux-exact-pane-accepted';
export const EXACT_TMUX_PANE_REFUSED = 'botmux-exact-pane-refused';

export type ExactTmuxPaneInputOperation = 'enable' | 'disable';

/** Quote a value for tmux's command parser, never the shell. Octal protects
 * parser metacharacters and control bytes even in a nested if-shell branch. */
function tmuxArgument(value: string): string {
  let encoded = '"';
  for (const byte of Buffer.from(value)) {
    const character = String.fromCharCode(byte);
    encoded += /[a-zA-Z0-9 _./%:+,-]/.test(character)
      ? character
      : `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return encoded + '"';
}

/** Build one guarded tmux 3.2+ queue from separate argv lists. The caller
 * supplies command names/options and independently validates the Linux proof.
 * An empty or missing receipt does not prove any operation took effect. */
function guardedTmuxPaneArgsAtLife(
  witness: NativeStatusRelayWitness,
  commands: readonly (readonly string[])[],
  life: 'live' | 'retired-corpse',
): string[] | undefined {
  const { socketPath, sessionId, paneId, serverPid } = witness.route;
  const { pid: panePid } = witness.relay;
  if (!isAbsolute(socketPath) || socketPath !== normalize(socketPath) || /[\u0000-\u001f\u007f]/.test(socketPath)
    || !/^\$\d{1,10}$/.test(sessionId) || !/^%\d{1,10}$/.test(paneId)
    || !Number.isSafeInteger(serverPid) || serverPid <= 1
    || !Number.isSafeInteger(panePid) || panePid <= 1
    || !commands.length || commands.some(command => !command.length || command.some(arg => arg.includes('\0')))) return undefined;

  const processProof = life === 'live'
    ? `#{==:#{pane_pid},${panePid}}`
    // tmux may zero the PID of a retained corpse. A positive PID still has
    // to name the original relay, so a dead respawn replacement is not ours.
    : `#{||:#{==:#{pane_pid},0},#{||:#{==:#{pane_pid},},#{==:#{pane_pid},${panePid}}}}`;
  const readIdentity = [
    `#{==:#{pid},${serverPid}}`,
    `#{==:#{session_id},${sessionId}}`,
    `#{==:#{pane_id},${paneId}}`,
    processProof,
    `#{==:#{pane_dead},${life === 'live' ? 0 : 1}}`,
  ].reduceRight((next, check) => `#{&&:${check},${next}}`);
  const branch = commands.map(command => command.map(tmuxArgument).join(' ')).join(' ; ');
  return ['-S', socketPath, '-N', 'if-shell', '-F', '-t', paneId, readIdentity,
    `display-message -p ${EXACT_TMUX_PANE_ACCEPTED} ; ${branch}`,
    `display-message -p ${EXACT_TMUX_PANE_REFUSED}`,
  ];
}

/** Build one guarded tmux 3.2+ queue from separate argv lists. The caller
 * supplies command names/options and independently validates the Linux proof.
 * An empty or missing receipt does not prove any operation took effect. */
export function guardedTmuxPaneArgs(
  witness: NativeStatusRelayWitness,
  commands: readonly (readonly string[])[],
): string[] | undefined {
  return guardedTmuxPaneArgsAtLife(witness, commands, 'live');
}

/** The only operation permitted after the recorded relay has retired: remove
 * its retained corpse. The server queue rejects a live respawn replacement,
 * even if an intervening client changed the selected pane or session. */
export function guardedRetiredTmuxPaneKillArgs(witness: NativeStatusRelayWitness): string[] | undefined {
  return guardedTmuxPaneArgsAtLife(witness, [['kill-session', '-t', witness.route.sessionId]], 'retired-corpse');
}

export function guardedTmuxPaneInputArgs(
  witness: NativeStatusRelayWitness,
  operation: ExactTmuxPaneInputOperation,
): string[] | undefined {
  if (operation !== 'enable' && operation !== 'disable') return undefined;
  const flag = operation === 'enable' ? '-e' : '-d';
  return guardedTmuxPaneArgs(witness, [['select-pane', flag, '-t', witness.route.paneId]]);
}

/** The server writes the first line before any captured pane data. */
export function readGuardedTmuxPaneOutput(output: string): string {
  const prefix = `${EXACT_TMUX_PANE_ACCEPTED}\n`;
  if (!output.startsWith(prefix)) throw new Error('tmux pane identity could not be confirmed');
  return output.slice(prefix.length);
}
