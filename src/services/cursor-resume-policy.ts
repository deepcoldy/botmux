import { execFile } from 'node:child_process';
import type { CliId } from '../adapters/cli/types.js';

// --new-session-id is hidden from --help. This published build was verified
// with a real TUI on Linux and Darwin; leave unverified builds on PID discovery.
const CURSOR_PINNED_ID_BUILDS = new Set(['2026.11.22-e9042b2']);

/** Query the exact executable we will launch, rather than a cached fleet
 * version or help text. The version request never opens a conversation. */
export function probeCursorFreshSessionId(executable: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = execFile(executable, ['--version'], {
      encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
    }, (error, stdout) => {
      resolve(!error && CURSOR_PINNED_ID_BUILDS.has(stdout.trim()));
    });
    child.stdin?.end();
  });
}

export function shouldObserveCursorChatId(opts: {
  cliId?: CliId | string;
  effectiveResume: boolean;
  effectiveCliSessionId?: string;
}): boolean {
  if (opts.cliId !== 'cursor') return false;
  // cursor's buildArgs never emits `--continue` (removed as a cross-session
  // leak hazard — it resumed the globally most recent chat, which is shared
  // across botmux sessions of this bot). So every launch is either fresh or a
  // precise `--resume <id>` — both safe to observe. In particular,
  // resume=true WITHOUT a cliSessionId now falls back to a FRESH launch, and
  // observing there captures the new chat id that would otherwise stay
  // uncaptured (the old policy blocked it for the --continue era, leaving the
  // session permanently without a persisted id).
  return true;
}

/** Delay before the spawn observer's next pid → store.db probe, given how many
 *  probes have already come up empty. Cursor opens the chat's store.db only
 *  when the opening prompt is submitted, which for a typed prompt can be well
 *  past 30 s, so the observer never gives up while its spawn is current. After
 *  the first ~30 s it backs off: a session that never submits costs one fd
 *  scan every few seconds. */
export function cursorChatIdObserveDelayMs(emptyProbes: number): number {
  if (emptyProbes < 60) return 500;
  if (emptyProbes < 90) return 2_000;
  return 5_000;
}

export function shouldPersistObservedCursorChatId(opts: {
  effectiveResume: boolean;
  effectiveCliSessionId?: string;
  observedChatId: string;
}): boolean {
  if (!opts.observedChatId) return false;
  if (!opts.effectiveResume) return true;
  // resume=true without a cliSessionId: the adapter started FRESH (no
  // --continue fallback), so the observed id is this session's own new chat
  // id — persist it. Previously blocked because --continue resumed a foreign
  // session whose id must not be captured; that hazard is gone.
  if (!opts.effectiveCliSessionId) return true;
  return opts.effectiveCliSessionId === opts.observedChatId;
}
