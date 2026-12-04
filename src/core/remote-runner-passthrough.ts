/**
 * CLI slash commands that a Remote Runner session cannot pass through.
 *
 * The router hands commands like `/model` and `/compact` to local CLIs as raw
 * keystrokes. A Remote Runner provider takes turns only as whole prompts; its
 * terminal channel accepts nothing but Ctrl-C. Writing a raw slash command
 * would fail while the worker counted it as a running turn and blocked follow-
 * ups. The Host answers these commands directly instead, pointing at supported
 * alternatives.
 */
export type RemoteRunnerPassthroughReplyKey =
  | 'daemon.remote_passthrough_model'
  | 'daemon.remote_passthrough_effort'
  | 'daemon.remote_passthrough_reset'
  | 'daemon.remote_passthrough_usage'
  | 'daemon.remote_passthrough_generic';

export function isRemoteRunnerSessionCli(input: {
  cliId?: string;
  backendType?: string;
}): boolean {
  return input.backendType === 'remote-runner' || input.cliId === 'remote-runner';
}

/** The reply for a passthrough command typed into a Remote Runner session. */
export function remoteRunnerPassthroughReplyKey(cmd: string): RemoteRunnerPassthroughReplyKey {
  switch (cmd.toLowerCase()) {
    case '/model':
      return 'daemon.remote_passthrough_model';
    case '/effort':
      return 'daemon.remote_passthrough_effort';
    case '/compact':
    case '/clear':
    case '/new':
      return 'daemon.remote_passthrough_reset';
    case '/usage':
    case '/cost':
    case '/context':
      return 'daemon.remote_passthrough_usage';
    default:
      return 'daemon.remote_passthrough_generic';
  }
}
