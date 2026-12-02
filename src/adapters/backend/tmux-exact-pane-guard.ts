import { isAbsolute, normalize } from 'node:path';
import type { NativeStatusRelayWitness } from '../../types.js';

export const EXACT_TMUX_PANE_ACCEPTED = 'botmux-exact-pane-accepted';
export const EXACT_TMUX_PANE_REFUSED = 'botmux-exact-pane-refused';

export type ExactTmuxPaneInputOperation = 'enable' | 'disable';

/** Build a single tmux 3.2+ server-queue operation on a verified witness.
 * The caller still owns boot, kernel birth and mapped-image validation. The
 * operation accepts no raw tmux commands, input text or session option target.
 * The footer markers only apply to successful tmux invocations. A missing
 * target or transport failure can stop execution before the condition runs.
 */
export function guardedTmuxPaneInputArgs(
  witness: NativeStatusRelayWitness,
  operation: ExactTmuxPaneInputOperation,
): string[] | undefined {
  const { socketPath, sessionId, paneId, serverPid } = witness.route;
  const { pid: panePid } = witness.relay;
  if (!isAbsolute(socketPath) || socketPath !== normalize(socketPath) || /[\u0000-\u001f\u007f]/.test(socketPath)
    || !/^\$\d{1,10}$/.test(sessionId) || !/^%\d{1,10}$/.test(paneId)
    || !Number.isSafeInteger(serverPid) || serverPid <= 1
    || !Number.isSafeInteger(panePid) || panePid <= 1
    || (operation !== 'enable' && operation !== 'disable')) return undefined;

  const readIdentity = [
    `#{==:#{pid},${serverPid}}`,
    `#{==:#{session_id},${sessionId}}`,
    `#{==:#{pane_id},${paneId}}`,
    `#{==:#{pane_pid},${panePid}}`,
    '#{==:#{pane_dead},0}',
  ].reduceRight((next, check) => `#{&&:${check},${next}}`);
  const flag = operation === 'enable' ? '-e' : '-d';
  return ['-S', socketPath, '-N', 'if-shell', '-F', '-t', paneId, readIdentity,
    `select-pane ${flag} -t ${paneId} ; display-message -p ${EXACT_TMUX_PANE_ACCEPTED}`,
    `display-message -p ${EXACT_TMUX_PANE_REFUSED}`,
  ];
}
