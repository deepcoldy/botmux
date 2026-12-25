/**
 * argv parsing for the dsh runner, in a side-effect-free module so the parse
 * contract is unit-testable without spawning the runner process.
 */
import { parseRunnerFlags, type RunnerFlag } from './runner-common.js';

// Node's setTimeout delay is a 32-bit signed int of ms; a larger value wraps to
// ~1ms and warns. Upstream config/IPC/UI already clamp to this bound, but the
// runner re-validates its own argv so a hand-crafted invocation can't arm an
// overflowing (effectively ~1ms) turn timeout. Mirrors MAX_TURN_TIMEOUT_MS in
// bot-registry.ts.
export const MAX_TURN_TIMEOUT_MS = 2_147_483_647;

export interface Args {
  sessionId: string;
  dshBin: string;
  webGateway?: string;
  webTokenFile?: string;
  /** Cold start must restore this exact native conversation before accepting input. */
  resume?: boolean;
  resumeSessionId?: string;
  cwd?: string;
  botName?: string;
  botOpenId?: string;
  locale?: string;
  model?: string;
  dshProfile?: string;
  bridgePatch?: string;
  /** Opt-in idle watchdog in ms. Absent (the default) means no turn timer is
   *  armed at all — the turn runs until dsh reports idle. */
  turnTimeoutMs?: number;
  /** Set by the adapter only in a native IM gateway's core (the runner, a CLI
   *  child, never sees that marker): the preamble describes the channel gateway. */
  nativeGateway?: boolean;
}

/** Value-less flag; see {@link Args.nativeGateway}. */
const NATIVE_GATEWAY_FLAG = '--native-gateway';

const VALUE_FLAGS: Readonly<Record<string, RunnerFlag<Args>>> = {
  '--session-id': 'sessionId',
  '--dsh-bin': 'dshBin',
  '--web-gateway': 'webGateway',
  '--web-token-file': 'webTokenFile',
  '--resume-session-id': 'resumeSessionId',
  '--cwd': 'cwd',
  '--bot-name': 'botName',
  '--bot-open-id': 'botOpenId',
  '--locale': 'locale',
  '--model': 'model',
  '--dsh-profile': 'dshProfile',
  '--bridge-patch': 'bridgePatch',
  '--turn-timeout-ms': (target, val) => {
    const n = Number(val);
    // The watchdog is opt-in. An invalid value is ignored (stays disabled)
    // rather than arming a negative timer or an overflowing ~1ms one.
    if (Number.isInteger(n) && n > 0 && n <= MAX_TURN_TIMEOUT_MS) target.turnTimeoutMs = n;
  },
};

export function parseArgs(argv: string[]): Args {
  // No turnTimeoutMs in the initial object: the watchdog is opt-in, so the
  // absence of --turn-timeout-ms must parse to undefined (a test pins this).
  const out: Args = { sessionId: '', dshBin: '' };
  parseRunnerFlags(argv, out, VALUE_FLAGS);
  // parseRunnerFlags skips the value-less flag as unknown. Look for it only where
  // a flag can stand — the walk consumes a value exactly as parseRunnerFlags does —
  // so another flag's value (a bot named "--native-gateway") never sets it.
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === NATIVE_GATEWAY_FLAG) out.nativeGateway = true;
    else if (argv[i] === '--resume') out.resume = true;
    else if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, argv[i]!) && argv[i + 1] !== undefined) i++;
  }
  if (!out.sessionId) throw new Error('--session-id is required');
  if (!out.dshBin && !out.webGateway) throw new Error('--dsh-bin or --web-gateway is required');
  if (out.dshBin && out.webGateway) throw new Error('Choose one DSH transport');
  if (Boolean(out.webGateway) !== Boolean(out.webTokenFile)) throw new Error('--web-gateway and --web-token-file must be used together');
  if (out.webGateway && !/^[A-Za-z0-9_-]{1,152}$/.test(out.sessionId)) {
    throw new Error('Invalid BotMux session ID for DSH Web');
  }
  return out;
}
