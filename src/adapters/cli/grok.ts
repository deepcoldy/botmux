import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readGrokModelCapabilities } from './grok-model-catalog.js';
import { capabilitySlugs } from './model-catalog-json.js';
import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommand } from './registry.js';
import { buildBotmuxSystemPromptText } from './shared-hints.js';
import { GOAL_ENV } from '../../workflows/v3/contract.js';
import { wrapBracketedPaste } from './tui-input.js';
import { GROK_TMUX_INITIAL_PROMPT_ARG_BUDGET, type CliAdapter, type PtyHandle, type StructuredBridgeSpec } from './types.js';
import { sessionReadyHookCommand } from '../hook-command.js';
import { delay, scaleMs } from '../../utils/timing.js';
import {
  grokHome,
  grokHooksDir,
  grokModelsCachePaths,
  grokPromptHistoryPath,
  grokSkillsDir,
  grokUnifiedLogPath,
} from '../../services/grok-paths.js';
import {
  discoverGrokSessions,
  drainGrokTranscript,
  findGrokSessionByPid,
  findGrokUpdatesBySessionId,
  grokFileSize,
  grokSessionDirExists,
  grokSessionExists,
  grokSessionIdFromPath,
  matchGrokPromptAppend,
  matchGrokPromptEnqueue,
} from '../../services/grok-transcript.js';
import { ensureGrokFolderTrust } from '../../services/grok-folder-trust.js';
import {
  baselineGrokUnifiedTranscript,
  isGrokUnifiedTranscriptPath,
} from '../../services/grok-unified-transcript.js';
import { checkCliAvailabilityAsync } from '../../setup/cli-availability.js';
import { builtinSkillBlockForInjectsSessionContext } from '../../skills/injection-mode.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';

/**
 * Adapter for xAI Grok Build TUI (`grok`).
 *
 *  Binary: `grok` (install: curl -fsSL https://x.ai/cli/install.sh | bash).
 *  State:  `$GROK_HOME` (default `~/.grok`) — auth, legacy sessions/<cwd>/<uuid>/,
 *          unified agent-host/sessions/<uuid>/, skills, hooks and SQLite stores.
 *          All paths below go through grok-paths helpers so a custom GROK_HOME
 *          stays consistent between the CLI and the worker's watchers.
 *
 *  ## Session model (verified on grok 0.2.93)
 *  - botmux `sessionId` is already a UUID (`randomUUID()`), valid for
 *    `grok --session-id` on fresh spawns.
 *  - The session dir (summary.json + updates.jsonl) is created at TUI
 *    STARTUP, before any prompt. `--session-id <id>` REFUSES an id whose dir
 *    already exists ("Session ID is already in use", exit 1), so a fresh
 *    spawn probes the dir and omits the flag when present (otherwise the
 *    worker's tier-2 resume→fresh fallback would crash-loop on the same
 *    UUID). Grok then mints its own id; writeInput's submit verify
 *    recaptures it as cliSessionId.
 *  - Resume: `--resume <cliSessionId|sessionId>`; preflight accepts both the
 *    legacy summary.json and unified meta.json + session.sqlite. A positional
 *    initial prompt IS honored on resume spawns (verified), so no
 *    `initialPromptArgsIgnoredOnResume`.
 *
 *  ## Type-ahead
 *  Grok's interactive TUI accepts mid-turn Enter as a follow-up. Although its
 *  UI describes this as queued, 0.2.99 transcripts can contain multiple
 *  `user_message_chunk`s before one `turn_completed` (active-turn merge).
 *  `supportsTypeAhead: true` remains useful for ordinary IM turns and
 *  CodexBridgeQueue's HOL-block-drop attributes the one merged final to the
 *  newest matching turn. Durable deliveries are explicitly excluded from
 *  type-ahead on both sides by the worker's queue policy, so an exact receipt
 *  can never be merged away.
 *
 *  ## Input delivery: bracketed paste
 *  The body is delivered via BRACKETED PASTE (tmux load-buffer +
 *  paste-buffer -p), NOT per-byte `send-keys -l`. Verified on grok 1.0.5:
 *  the TUI needs seconds to ingest a multi-KB `send-keys -l` burst, and an
 *  Enter sent 200ms after the burst is consumed as a soft newline INSIDE the
 *  burst instead of submitting — the composer then sits idle holding the
 *  full un-submitted text until a human presses Enter (a ~4KB Lark alert
 *  card reproduced this deterministically; worker flush retries then stack
 *  more copies into the composer). With bracketed paste the same payload
 *  lands atomically and 200ms + Enter submits reliably (measured on 1.0.5:
 *  8KB multi-line payloads, idle 12/12 and mid-turn 6/6, zero swallowed
 *  Enters). Literal `\n` stays a soft newline either way, so multi-line
 *  bodies never self-submit.
 *  There is deliberately NO Enter-only retry for an unconfirmed submit:
 *  `submitted:false` does not prove the body is parked in the composer.
 *  A mid-turn submit leaves the composer EMPTY (grok queues it — see below),
 *  so an Enter-only path would fire a bare Enter at it, which with
 *  a queued follow-up is send-now (cancels the running turn — the exact
 *  hazard #865 removed the second Enter for), and would swallow a genuine
 *  identical resend (Enter without ever pasting the new message). An
 *  unconfirmed submit is re-delivered by a full re-paste, whose swallow
 *  hazard bracketed paste already removed.
 *
 *  ## Status / bridge
 *  Bridge source of truth: legacy per-session `updates.jsonl`, or unified
 *  `session.sqlite` turn projections + model-context DAG. Both distill to
 *  user / assistant_final with authoritative terminal outcomes. Submit VERIFY
 *  still uses the bucket-level `prompt_history.jsonl`: an idle-composer submit appends at submit time
 *  (0.5–1s on 1.0.5). A mid-turn submit parks in grok's own queue and
 *  appends — like its `user_message_chunk` — only at DEQUEUE, the instant
 *  the previous turn completes, which no poll window can wait out. Its
 *  receipt is instead the `prompt.enqueue` line `$GROK_HOME/logs/unified.jsonl`
 *  gets when Enter lands, idle or mid-turn (measured on 1.0.5 / 1.0.13 /
 *  1.0.67 / 1.0.70): bound to this process by `pid` and to this body by its
 *  UTF-8 byte length (see matchGrokPromptEnqueue). That confirms the submit
 *  like any type-ahead CLI's; the structured bridge then owns the dequeue —
 *  the hand-off lease starts when the predecessor's turn completes, and a
 *  user event that never follows is reported as an uncollected turn. Without
 *  the line (no cliPid, a PID-namespaced sandbox) the deferred recheck still
 *  falls back to prompt_history.
 *  Ready gate: Do NOT arm ready-gate (no `injectsReadyHook`).
 *  Measured on Grok 1.0.46 / 1.0.50: a bare spawn DOES create a session and
 *  DOES fire the SessionStart hook pre-prompt (~1.2s on a light GROK_HOME).
 *  The failure this removes is different: on a heavy production `~/.grok`
 *  (marketplace + MCP servers such as lynx-devtool) session creation can run
 *  past the gate's whole window, so the signal arrives after the 45s fallback
 *  — the gate then holds the first prompt for 45s for no benefit. Readiness is
 *  driven by `readyPattern: /❯/` and quiescence, the same shape as Hermes.
 *
 *  ## Session context / system prompt
 *  Grok's append flag is `--rules` (docs: alias of Claude's
 *  `--append-system-prompt`). Full replace is `--system-prompt-override` —
 *  too aggressive for botmux (would drop Grok's default agent prompt). We
 *  set `injectsSessionContext` and push `buildBotmuxSystemPromptText` via
 *  `--rules`, same contract as Claude's `--append-system-prompt` path
 *  (session-manager then omits inline <botmux_routing>/<identity>/<session_id>).
 *
 *  ## Skills
 *  Interactive TUI does **not** accept `--plugin-dir` (agent-only / headless).
 *  Built-ins use global `$GROK_HOME/skills` with global|prompt|off modes.
 *  With injectsSessionContext, prompt/off catalogs ride on `--rules`
 *  (genius pattern) rather than the per-message envelope.
 *
 *  ## Plan mode
 *  Claude disallows EnterPlanMode/ExitPlanMode for Feishu UX (blocking
 *  approval). Grok's TUI equivalent is `--no-plan`.
 *
 *  ## Folder trust (≥1.0.64)
 *  While any user-level hook exists (Botmux installs its own under
 *  `$GROK_HOME/hooks/`), Grok opens on "Do you trust the contents of this
 *  directory?" in every untrusted folder, before the composer — the argv
 *  prompt never starts. `ensureWorkspaceTrust` pre-writes the workspace root
 *  into `$GROK_HOME/trusted_folders.toml` under Grok's own flock, never
 *  overriding an explicit `trusted = false` (see grok-folder-trust.ts).
 *
 *  ## Sandbox
 *  `authPaths: [$GROK_HOME]` (directory) — grok keeps SQLite DBs there
 *  (session_search.sqlite, worktrees.db); under the deny-by-default file sandbox
 *  a path not in authPaths doesn't exist, so they'd be unreachable / lack fcntl
 *  locks.
 */
/** Grok updates.jsonl. botmux passes `--session-id`, so the adapter id is a valid first
 *  lookup key; a collision-fallback spawn (grok mints its own id) is recovered through
 *  writeInput's prompt_history verify. */
export const grokBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset, ctx) => drainGrokTranscript(path, offset, {
    includePublicActivity: true,
    adoptMode: ctx.adoptMode,
    state: ctx.state,
  }),
  stateCommit: 'drain',
  // SQLite byte size is not a transcript cursor. The worker uses this only for
  // unified paths; legacy keeps its existing JSONL tail/restart behavior.
  baselineExisting: path => isGrokUnifiedTranscriptPath(path)
    ? baselineGrokUnifiedTranscript(path)
    : undefined,
  locate: {
    bySessionId: (sessionId, cwd) => findGrokUpdatesBySessionId(sessionId, cwd),
    byPid: pid => {
      const probed = findGrokSessionByPid(pid);
      return probed && existsSync(probed.updatesPath) ? probed.updatesPath : undefined;
    },
    byPidInWorkspace: (pid, cwd) => {
      const probed = findGrokSessionByPid(pid, cwd);
      return probed && existsSync(probed.updatesPath) ? probed.updatesPath : undefined;
    },
  },
  spawn: { sessionId: 'cli-or-adapter', baseline: 'resume-aware' },
  adopt: { attach: 'split-live', pidProbedSessionId: grokSessionIdFromPath },
};

export function createGrokAdapter(pathOverride?: string): CliAdapter {
  // resolvedBin is lazy: setup constructs adapters only to read static
  // modelChoices and must not shell out (see resolveCommand).
  const rawBin = pathOverride ?? 'grok';
  let cachedBin: string | undefined;
  const detectModelCapabilities: NonNullable<CliAdapter['detectModelCapabilities']> = async options => {
    const cachePaths = grokModelsCachePaths(options?.env);
    if (cachePaths.length === 0) return null;
    const availability = await checkCliAvailabilityAsync({ cliId: 'grok', cliPathOverride: rawBin }, {
      env: options?.env ?? process.env,
    });
    if (availability.status !== 'available') return null;
    for (const cachePath of cachePaths) {
      const capabilities = await readGrokModelCapabilities(cachePath);
      if (capabilities) return capabilities;
    }
    return null;
  };
  return {
    id: 'grok',
    bridgeSpec: grokBridgeSpec,
    // Absolute runtime paths (not `~/…` literals): GROK_HOME can override the
    // data root, and sandbox/auth carve-outs must track the same resolved dir
    // the spawned CLI uses (split-brain bug if we freezed `~/.grok` at build).
    // Same pattern as codex's lazy skillsDir getter under CODEX_HOME.
    get authPaths(): readonly string[] { return [grokHome()]; },
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },

    supportsTypeAhead: true,
    // updates.jsonl provides a session-scoped, explicit `turn_completed`
    // boundary. The bridge preserves empty finals and maps error/cancelled
    // stop reasons, so meeting delivery never relies on prompt-looking screen
    // idle. Crash/submit failures are reconciled by the worker's exact-attempt
    // terminal path.
    reliableTurnTerminal: true,
    // Do NOT arm Botmux's ready-gate for Grok. The gate exists to hold the
    // first prompt until a SessionStart hook proves an outer startup selector
    // has been passed. Grok has no such selector, and its SessionStart fires
    // pre-prompt only after the TUI has finished bringing the session up
    // (measured ~1.2s on a light GROK_HOME; the production `~/.grok` with
    // marketplace + MCP servers can take far longer, and a hook pointing at a
    // stale checkout path never signals at all). Arming it therefore buys no
    // safety and only adds a 45s hold whenever the signal is late or absent.
    // Instead, like Hermes, Grok relies on `readyPattern: /❯/` and
    // `deferFirstPromptTimeoutUntilReady: true` to detect composer readiness.
    injectsSessionContext: true,
    deferFirstPromptTimeoutUntilReady: true,
    ensureWorkspaceTrust: workingDir => ensureGrokFolderTrust(workingDir),

    buildArgs({
      sessionId,
      resume,
      resumeSessionId,
      onResumeTarget,
      forkSession,
      workingDir,
      model,
      reasoningEffort,
      initialPrompt,
      disableCliBypass,
      botName,
      botOpenId,
      locale,
      larkAppId,
      noTransport,
      attentionSendSupported,
      triggerUserAuth,
      larkToolAppId,
      promptInjection,
      replyDelivery,
      solo,
      readIsolation,
      guestGuard,
    }) {
      const args: string[] = [];
      // With `[cli] use_leader = true` the tools run in a process another session
      // started, where the guest guard hook takes itself for an ordinary session's.
      if (guestGuard) args.push('--no-leader');
      if (!disableCliBypass) {
        // Claude: --dangerously-skip-permissions. Grok: --always-approve (YOLO).
        args.push('--always-approve');
      }
      // Align Claude's EnterPlanMode/ExitPlanMode deny — Feishu can't drive
      // the plan-approval TUI cleanly. `--no-plan` is a top-level TUI flag.
      args.push('--no-plan');
      if (model && model.trim()) {
        args.push('--model', model.trim());
      }
      if (reasoningEffort && reasoningEffort.trim()) {
        args.push('--reasoning-effort', reasoningEffort.trim());
      }

      if (resume) {
        const sid = resumeSessionId || sessionId;
        if (sid) {
          // `--resume <botmux-sessionId>` is precise: grok's fresh spawn pins
          // `--session-id <botmux-uuid>` (below), so the botmux id IS the
          // grok session id.
          args.push('--resume', sid);
          onResumeTarget?.(sid);
        }
        // No --continue fallback (#927): it would resume the globally most
        // recent grok session, which is shared across every botmux session of
        // this bot (same GROK_HOME) — a worker restart with no id would then
        // load a SIBLING session's conversation (topic-group context leaking
        // into a private chat). Start fresh instead, matching
        // reasonix/antigravity.
        // Branch the source transcript into the child's Botmux UUID (#931).
        // The explicit child id preserves exact ownership on restart.
        if (forkSession) {
          args.push('--fork-session');
          if (sessionId) args.push('--session-id', sessionId);
        }
      } else if (sessionId && !grokSessionDirExists(sessionId, workingDir)) {
        // Pin grok's id to the botmux UUID so resume can reuse it. Skipped
        // when the dir already exists: grok exits 1 on a reused --session-id
        // (see header), which would turn the worker's crash-restart fresh
        // fallback into a spawn loop. Without the flag grok mints a new id
        // and writeInput's verify recaptures it.
        args.push('--session-id', sessionId);
      }

      // Claude: --append-system-prompt. Grok: --rules (append; docs alias).
      // Do NOT use --system-prompt-override — that replaces Grok's agent prompt.
      if (promptInjection !== 'none') args.push(
        '--rules',
        buildBotmuxSystemPromptText({
          locale,
          botName,
          botOpenId,
          larkAppId,
          noTransport,
          attentionSendSupported,
          triggerUserAuth,
          larkToolAppId,
          builtinSkillBlock: builtinSkillBlockForInjectsSessionContext(larkAppId, locale, {
            asksViaHook: false,
            whiteboardEnabled: whiteboardEnabled(),
            launch: { cliId: 'grok', redirected: readIsolation === true },
          }),
          // replyDelivery / solo frozen by the daemon for this session, like the
          // claude / pi / omp system prompts: without them a transcript-default
          // grok session would be told to `botmux send` every answer while the
          // daemon also forwards its final. v3 workflow nodes keep send wording.
          replyDelivery: process.env[GOAL_ENV.V3_MARKER] === '1' ? 'send' : replyDelivery,
          solo,
          cliId: 'grok',
        }),
      );

      // Positional initial prompt — processed after TUI startup (works for
      // fresh AND resume spawns, verified on 0.2.93). With injectsSessionContext
      // this is the user's first turn only (no inline routing envelope).
      if (initialPrompt) args.push(initialPrompt);
      return args;
    },

    passesInitialPromptViaArgs: true,
    // prompt_history.jsonl is shared by every Grok session in one cwd bucket.
    // Only PID/native-session-bound matches may become durable catalog proof.
    sharedHistorySubmitEvidence: true,
    // Tighter than TMUX_INITIAL_PROMPT_ARG_BUDGET: `--rules` is already in this
    // command. See GROK_TMUX_INITIAL_PROMPT_ARG_BUDGET.
    maxInitialPromptArgBytes: GROK_TMUX_INITIAL_PROMPT_ARG_BUDGET,

    buildResumeCommand({ sessionId, cliSessionId }) {
      const sid = cliSessionId || sessionId;
      if (!sid) return null;
      return `grok --resume ${sid}`;
    },
    buildSessionRenameCommand: (title) => `/rename ${title}`,

    checkResumeTargetExists({ sessionId, cliSessionId, workingDir }) {
      const sid = cliSessionId || sessionId;
      if (!sid) return false;
      return grokSessionExists(sid, workingDir);
    },

    listResumableSessions({ limit, exclude }) {
      return discoverGrokSessions(limit, exclude);
    },

    async writeInput(pty: PtyHandle, content: string) {
      // Submit verify against the bucket-level prompt_history.jsonl (one
      // {timestamp, session_id, prompt} line per submit; idle-composer
      // submits append at submit time, mid-turn queued submits only at
      // dequeue, so those confirm via the unified log's enqueue line — see
      // header). Requires cliCwd: without
      // it we cannot safely pick a bucket (scanning every cwd's history
      // would risk cross-session false matches + persist wrong cliSessionId).
      // Production always sets cliCwd (spawn + adopt); missing cwd → fail
      // closed and let the structured bridge recover.
      //
      // Concurrent workers share the cwd bucket's prompt_history. Bind each
      // match to THIS process's active Grok session via cliPid → open fds
      // (re-probed every poll so /new|/clear|/resume rotation is picked up).
      //
      // TmuxPipeBackend (adopt) returns false on failed writes instead of
      // throwing — treat false as definite failure.
      const trySendEnter = (): boolean => {
        try {
          if (pty.sendSpecialKeys) {
            return pty.sendSpecialKeys('Enter') !== false;
          }
          pty.write('\r');
          return true;
        } catch {
          // tmux session gone mid-write — bail cleanly.
          return false;
        }
      };

      // Bracketed paste, not per-byte send-keys — see header. paste-buffer -p
      // only emits the markers when the pane requested bracketed paste (grok
      // does), so it degrades to today's raw byte stream on builds that don't.
      const deliverBody = (): boolean => {
        try {
          if (pty.pasteText) {
            return (pty.pasteText(content) as unknown) !== false;
          }
          if (pty.sendText) {
            return pty.sendText(content) !== false;
          }
          // Raw PTY: wrap the markers ourselves (codex parity).
          pty.write(wrapBracketedPaste(content));
          return true;
        } catch {
          return false;
        }
      };

      const cwd = pty.cliCwd;
      if (!cwd) {
        if (!deliverBody()) return { submitted: false };
        await delay(scaleMs(200));
        trySendEnter();
        return { submitted: false };
      }

      const historyPath = grokPromptHistoryPath(cwd);
      const baseByte = grokFileSize(historyPath);
      const unifiedLogPath = grokUnifiedLogPath();
      const unifiedLogBaseByte = grokFileSize(unifiedLogPath);
      const writeStartedAtMs = Date.now();

      if (!deliverBody()) return { submitted: false };
      await delay(scaleMs(200));
      // One paste + one Enter per call, and NEVER an Enter without a paste
      // in the same call: `submitted:false` is not proof the body is parked
      // in the composer (a queued mid-turn submit empties it — see header),
      // and a bare Enter on an empty composer with a queued follow-up is
      // send-now (cancels the running turn). An unconfirmed submit is
      // recovered by the worker's flush retry (full re-paste) and the
      // deferred recheck, never by extra in-band Enters.
      if (!trySendEnter()) return { submitted: false };

      // First submit in a fresh bucket creates the file after our snapshot —
      // re-stat base as 0 when the path appears mid-poll. Re-resolve prefer
      // sid each probe so a mid-wait /new rotation still binds correctly.
      const probe = (): { found: boolean; cliSessionId?: string; ownershipProven?: boolean } => {
        const base = existsSync(historyPath) ? baseByte : 0;
        const preferSessionId = pty.cliPid
          ? findGrokSessionByPid(pty.cliPid, cwd)?.sessionId
          : undefined;
        const hit = matchGrokPromptAppend(historyPath, base, content, { preferSessionId });
        return hit.found && preferSessionId && hit.cliSessionId === preferSessionId
          ? { ...hit, ownershipProven: true }
          : hit;
      };
      // Busy-turn receipt: the composer logged accepting this body into its
      // queue (see header). prompt_history follows only at dequeue, so the
      // turn's start is then owned by the structured bridge's hand-off lease.
      const probeQueued = (): { found: boolean; cliSessionId?: string; ownershipProven?: boolean } => {
        const pid = pty.cliPid;
        if (!pid || !matchGrokPromptEnqueue(unifiedLogPath, unifiedLogBaseByte, content, {
          pid,
          sinceMs: writeStartedAtMs,
        })) return { found: false };
        const sessionId = findGrokSessionByPid(pid, cwd)?.sessionId;
        // The unified-log line is bound to this exact PID even when session
        // discovery has not exposed the lazily-created transcript yet.
        return sessionId
          ? { found: true, cliSessionId: sessionId, ownershipProven: true }
          : { found: true, ownershipProven: true };
      };

      // Keep polling for a late history append: an idle submit records it
      // within ~1s and carries the owning session id. An unconfirmed submit is
      // recovered by the worker's flush retry and the deferred recheck —
      // never by a second in-band Enter.
      const confirm = (hit: { found: boolean; cliSessionId?: string; ownershipProven?: boolean }) => ({
        submitted: true,
        ...(hit.cliSessionId ? { cliSessionId: hit.cliSessionId } : {}),
        ...(hit.ownershipProven === true ? { ownershipProven: true as const } : {}),
      });
      const deadline = Date.now() + scaleMs(4_000);
      while (Date.now() < deadline) {
        const hit = probe();
        if (hit.found) return confirm(hit);
        await delay(scaleMs(100));
      }

      const late = probe();
      if (late.found) return confirm(late);
      const queued = probeQueued();
      if (queued.found) return confirm(queued);

      const recheck = () => {
        const history = probe();
        const hit = history.found ? history : probeQueued();
        if (!hit.found) return false;
        return hit.cliSessionId || hit.ownershipProven === true
          ? {
              submitted: true as const,
              ...(hit.cliSessionId ? { cliSessionId: hit.cliSessionId } : {}),
              ...(hit.ownershipProven === true ? { ownershipProven: true as const } : {}),
            }
          : true;
      };
      return { submitted: false, recheck };
    },

    completionPattern: undefined,
    // Composer box `❯` renders once the TUI is interactive. This is Grok's
    // ONLY readiness signal (no ready-gate): pairs with
    // deferFirstPromptTimeoutUntilReady to keep the first prompt held past
    // the soft timeout until the composer actually exists.
    readyPattern: /❯/,
    // Busy markers verified on 0.2.93: "⠧ Waiting for response…" spinner
    // during the model phase, and the "Ctrl+c:cancel" shortcut-bar entry
    // through model AND tool phases (idle bar shows Shift+Tab:mode /
    // Ctrl+x:shortcuts only). Kept for reattach / first-prompt-timeout
    // probes — post-submit busy-absent probing is disabled for
    // reliableTurnTerminal CLIs (worker) because these markers often lag
    // several seconds after submit and were flipping card-off DONE early.
    busyPattern: /Waiting for response|Ctrl\+c:\s*cancel/i,
    // Routing/identity ride on --rules (injectsSessionContext); no inline hints.
    systemHints: [],
    altScreen: true,
    // Global skill root under $GROK_HOME (TUI has no --plugin-dir); layout is
    // `skills/<name>/SKILL.md`, same operational model as Codex.
    get skillsDir(): string { return grokSkillsDir(); },
    // Installed for historical / diagnostic parity only: the worker no longer
    // arms a ready-gate for Grok, so no `session_ready` IPC is consumed.
    // Deliberately kept rather than deleted: dropping this block does NOT
    // uninstall the already-written `$GROK_HOME/hooks/botmux-session-ready.json`
    // (installHook only ever writes, there is no uninstall path), so the hook
    // would keep firing either way — while removing it here would also discard
    // the only code that can rewrite that file. The hook itself is fail-open
    // (`botmux session-ready` exits 0 without a matching session), so the cost
    // is one no-op subprocess per session. Revisit together with the gate.
    hookInstall: {
      get configPath(): string { return join(grokHooksDir(), 'botmux-session-ready.json'); },
      format: 'grok-hooks',
      sessionStartCommand: sessionReadyHookCommand(),
    },
    modelChoices: CLI_MODEL_CHOICES['grok'],
    detectModelCapabilities,

    async detectModels(options): Promise<readonly string[] | null> {
      return capabilitySlugs(await detectModelCapabilities(options));
    },
  };
}
