/**
 * Zellij adopt discovery — find CLIs running in a user's zellij sessions and
 * resolve the (paneId, pid, cwd, cliSessionId) needed to adopt them.
 *
 * The per-pid resolution (CLI detection, cwd, CLI-native session id) is shared
 * with the tmux path (session-discovery.ts) — multiplexer-agnostic. What's
 * zellij-specific is pane enumeration (`dump-layout` for command/cwd +
 * `list-panes` for the drive id) and the pane→pid join.
 *
 * pane→pid join: zellij exposes no pid in list-panes, so we enumerate the
 * session server's descendant CLI processes and match each dump-layout pane by
 * (cliId, cwd). cwd is a strong discriminator (each CLI usually in its own
 * project dir). If a pane matches zero or >1 process, we REFUSE it (skip) —
 * better no-adopt than adopting the wrong pane (Codex's guidance).
 */
import { realpathSync } from 'node:fs';
import { basename } from 'node:path';
import type { CliId } from '../adapters/cli/types.js';
import {
  readComm, readCwd, getChildPids, cliIdFromCommArgv, readCmdline,
  readProcessStartTime, traexLiveTitle, readLoadedExecutableBasename,
} from './session-discovery.js';
import { readClaudeSessionMeta } from '../services/claude-transcript.js';
import { findCodexRolloutByPid } from '../services/codex-transcript.js';
import { findCocoSessionByPid } from '../services/coco-transcript.js';
import { findTraexRolloutByPid } from '../services/traex-transcript.js';
import { findServerPid, ZellijBackend } from '../adapters/backend/zellij-backend.js';
import {
  listLiveSessions, parseListPanesJson, type ListedPane,
} from './zellij-session-discovery.js';
import { zellijEnv } from '../setup/ensure-zellij.js';
import { logger } from '../utils/logger.js';
import { execFileSync } from 'node:child_process';

export { cliIdFromCommArgv } from './session-discovery.js';

export interface ZellijAdoptableSession {
  zellijSession: string;   // e.g. "mywork"
  zellijPaneId: string;    // e.g. "terminal_1" — the action/dump-screen target
  cliPid: number;          // resolved CLI process pid
  cliId: CliId;
  sessionId?: string;      // CLI-native session id (claude/codex/coco)
  /** CLI-native display name (TraeX only, see traexLiveTitle). Absent →
   *  callers show the cwd basename. */
  title?: string;
  cwd: string;             // CLI working directory
  startedAt?: number;      // epoch ms (claude only)
  paneCols: number;
  paneRows: number;
}

/** Normalise a path for comparison (resolve symlinks + strip trailing slash). */
function canonPath(p: string | undefined): string | undefined {
  if (!p) return undefined;
  let out = p;
  try { out = realpathSync(p); } catch { /* keep raw */ }
  return out.length > 1 && out.endsWith('/') ? out.slice(0, -1) : out;
}

/** Shell/runtime interpreter basenames that identify a process running a
 *  script. A wrapper script whose FILE is named `traex` makes the shebang
 *  process report comm `traex` on Linux (the kernel names it after the script
 *  basename — reproduced on kernel 5.15 with a `#!/bin/sh` launcher), while
 *  its leading argv slot is the interpreter (`/bin/sh`, `/usr/bin/dash`,
 *  `node`, …). Versioned names such as `python3.11` match the regex below. */
const INTERPRETER_LAUNCHER_NAMES = new Set([
  'sh', 'bash', 'dash', 'ash', 'ksh', 'mksh', 'zsh', 'fish', 'tcsh', 'csh',
  'node', 'nodejs', 'node.exe', 'bun', 'deno', 'python', 'python2', 'python3',
  'ruby', 'npx', 'tsx',
]);
const VERSIONED_INTERPRETER_RE = /^(?:node|nodejs|bun|deno|python|python2|python3|ruby|sh|bash|dash|ash|ksh|mksh|zsh|fish|tcsh|csh)(?:[-_.]?v?\d+(?:\.\d+)*)?(?:\.exe)?$/;

/** True when the leading argv slots prove this comm-`traex` process is an
 *  interpreter running a same-named wrapper script (e.g.
 *  `['/bin/sh', '/opt/wrappers/traex']` or `['/usr/bin/env', 'bash', 'traex']`).
 *  Only the interpreter position is inspected — never later program arguments. */
function argvProvesInterpreterWrapper(argv: string[]): boolean {
  if (argv.length === 0) return false;
  const leading = [basename(argv[0] ?? '')];
  if (leading[0] === 'env') {
    // /usr/bin/env bash script  -> interpreter at argv[1]
    // /usr/bin/env -S bash script -> interpreter at argv[2]
    const interpreterIndex = argv[1] === '-S' ? 2 : 1;
    leading.push(basename(argv[interpreterIndex] ?? ''));
  }
  return leading.some(name => name !== ''
    && (INTERPRETER_LAUNCHER_NAMES.has(name) || VERSIONED_INTERPRETER_RE.test(name)));
}

/** Identity tier for a comm-`traex` candidate, loaded image first and argv
 *  evidence second. `native` = the loaded TRAE binary is verified; `wrapper`
 *  = the loaded image is another executable (interpreter) or argv proves an
 *  interpreter wrapper despite the image being unreadable; `unknown` = neither
 *  signal is available (degraded inspection), where the caller keeps the
 *  comm-based shallow-root trust. */
type TraeRootIdentity = 'native' | 'wrapper' | 'unknown';

function classifyTraeRoot(pid: number, argv: string[]): TraeRootIdentity {
  const exeName = readLoadedExecutableBasename(pid);
  if (exeName === 'traex' || exeName === '.traex') return 'native';
  if (exeName !== undefined) return 'wrapper';
  return argvProvesInterpreterWrapper(argv) ? 'wrapper' : 'unknown';
}

/** BFS the process tree under rootPid collecting every known CLI process with
 *  its cwd, for matching against dump-layout panes. Interpreter-wrapper chains
 *  (e.g. an fnm shim `node …/bin/codex` whose child is the native `codex`
 *  binary) are collapsed to ONE entry — the deepest match — so a single CLI
 *  doesn't look like two same-cwd candidates (which would trip the ambiguity
 *  guard). The deepest process is also the one holding the transcript fds,
 *  matching tmux's findCliProcess. */
function findAllClisUnder(
  rootPid: number,
  maxDepth: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): Array<{ pid: number; cliId: CliId; cwd?: string }> {
  const found: Array<{ pid: number; cliId: CliId; cwd?: string }> = [];
  // Pids treated as TRAE root candidates for subagent pruning: verified-native
  // roots plus unverified comm-trusted nodes (degraded inspection). Wrapper
  // evidence (non-TRAE loaded image or interpreter argv) excludes a pid.
  const traeRootPids = new Set<number>();
  const verifiedNativeTrae = new Set<number>();
  const unknownTraePids = new Set<number>();
  const unresolvedTraeTitles: number[] = [];
  const parentOf = new Map<number, number>();
  let current = [rootPid];
  for (let depth = 0; depth <= maxDepth && current.length > 0; depth++) {
    const next: number[] = [];
    for (const pid of current) {
      const comm = readComm(pid);
      const argv = readCmdline(pid);
      const cliId = cliIdFromCommArgv(comm, argv, filterCliId, filterExecutable);
      if (cliId) found.push({ pid, cliId, cwd: canonPath(readCwd(pid)) });
      if (cliId === 'traex' && (comm === 'traex' || comm === '.traex')) {
        const identity = classifyTraeRoot(pid, argv);
        if (identity === 'native') {
          verifiedNativeTrae.add(pid);
          traeRootPids.add(pid);
        } else if (identity === 'unknown') {
          // No image/argv evidence contradicting the comm. An unknown-only
          // chain keeps its shallowest candidate; a verified-native descendant
          // makes the chain ambiguous and is handled fail closed below.
          traeRootPids.add(pid);
          unknownTraePids.add(pid);
        }
        // identity === 'wrapper': a same-named script/interpreter launcher —
        // not a root candidate; the final same-cliId collapse folds it onto
        // the real native process below.
      }
      // readComm resolves this CoCo/TRAE alias using the loaded executable when possible.
      if (comm === 'traecli' || comm === '.traecli') unresolvedTraeTitles.push(pid);
      for (const ch of getChildPids(pid)) { parentOf.set(ch, pid); next.push(ch); }
    }
    current = next;
  }
  // Drop a match that is an ancestor of another same-cliId match (the wrapper);
  // keep the deepest (native) process.
  const isAncestor = (anc: number, desc: number): boolean => {
    let p: number | undefined = desc;
    while (p !== undefined && parentOf.has(p)) { p = parentOf.get(p); if (p === anc) return true; }
    return false;
  };
  // A TRAE root owns the pane; its nested TRAE instances are subagents.
  // Pruning is identity-aware: a VERIFIED-native candidate is only a subagent
  // of a VERIFIED-native ancestor. Unknown-only chains retain the shallow-root
  // fallback, but an unknown ancestor above a verified-native descendant is
  // ambiguous: it can be either a launcher above the real root or the real root
  // above a subagent. Refuse that whole subtree instead of guessing either way.
  const hasRootCandidateAncestor = (m: { pid: number }): boolean =>
    found.some(n => n.pid !== m.pid && traeRootPids.has(n.pid) && isAncestor(n.pid, m.pid));
  const hasVerifiedNativeAncestor = (m: { pid: number }): boolean =>
    found.some(n => n.pid !== m.pid && verifiedNativeTrae.has(n.pid) && isAncestor(n.pid, m.pid));
  const ambiguousUnknownRoots = [...unknownTraePids].filter(pid =>
    !hasVerifiedNativeAncestor({ pid })
    && found.some(n => verifiedNativeTrae.has(n.pid) && isAncestor(pid, n.pid)));
  const inAmbiguousUnknownSubtree = (m: { pid: number }): boolean =>
    ambiguousUnknownRoots.some(pid => pid === m.pid || isAncestor(pid, m.pid));
  // An unresolved traecli title is ambiguous between CoCo and TRAE; a TRAE
  // candidate on that chain is refused (fail closed), except a root candidate
  // whose own identity is sure and which merely has an unresolved title as a
  // descendant (the verified-native-parent case).
  const onUnresolvedAliasChain = (m: { pid: number }): boolean =>
    unresolvedTraeTitles.some(pid =>
      isAncestor(pid, m.pid)
      || (!traeRootPids.has(m.pid) && isAncestor(m.pid, pid)));
  const roots = found.filter(m => {
    if (m.cliId !== 'traex') return true;
    if (inAmbiguousUnknownSubtree(m)) return false;
    if (verifiedNativeTrae.has(m.pid)) {
      if (hasVerifiedNativeAncestor(m)) return false;
    } else if (hasRootCandidateAncestor(m)) {
      return false;
    }
    if (onUnresolvedAliasChain(m)) return false;
    return true;
  });
  // Do not let a generic/same-named launcher above a refused ambiguity resurface
  // merely because every candidate below it was removed. An ancestor with an
  // independent surviving TRAE descendant is left for the normal final fold.
  const withoutResurfacingLaunchers = roots.filter(m => {
    if (m.cliId !== 'traex' || verifiedNativeTrae.has(m.pid)) return true;
    if (!ambiguousUnknownRoots.some(pid => isAncestor(m.pid, pid))) return true;
    return roots.some(n => n.pid !== m.pid && n.cliId === 'traex' && isAncestor(m.pid, n.pid));
  });
  return withoutResurfacingLaunchers.filter(m =>
    !withoutResurfacingLaunchers.some(n => n.cliId === m.cliId && isAncestor(m.pid, n.pid)));
}

/** comm values that are never a pane process — transient scan/client tooling
 *  that `ps`-based discovery and `zellij action` calls spawn under the server. */
const TRANSIENT_COMMS = new Set(['zellij', 'ps', 'pgrep', 'sh-from-ps', '']);

/**
 * Persistent pane-shell children of a zellij server, robust against the
 * transient processes that briefly parent to the server during discovery.
 *
 * Two failure modes are filtered: (1) `getChildPids` snapshots the whole `ps`
 * table, so any `ps`/`zellij`-client process alive at that instant with
 * ppid==server leaks in (comm denylist removes these); (2) anything else
 * transient — caught by taking TWO snapshots and intersecting, since a
 * short-lived process is gone by the second read while real pane shells persist.
 * Without this the children count flaps vs the terminal count → the count guard
 * intermittently refuses → discovery returns nothing on the unlucky call → the
 * card shows panes but the click's re-discovery finds none → "目标 CLI 会话已退出".
 */
function paneShellChildren(serverPid: number): number[] {
  const snap = (): Set<number> => new Set(
    getChildPids(serverPid).filter(pid => {
      const c = readComm(pid) ?? '';
      return c.length > 0 && !TRANSIENT_COMMS.has(c);
    }),
  );
  const first = snap();
  const second = snap();
  return [...first].filter(pid => second.has(pid)).sort((a, b) => a - b);
}

/** Run a read-only `zellij --session S action …`, returning stdout or null. */
function zellijRead(session: string, args: string[]): string | null {
  try {
    return execFileSync('zellij', ['--session', session, 'action', ...args], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, env: zellijEnv(),
    });
  } catch {
    return null;
  }
}

/** Trailing integer of a "terminal_<n>" id, for stable sorting. */
function paneNum(paneId: string): number {
  const m = paneId.match(/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

/**
 * The pane set used for the positional pane↔pid alignment: every terminal pane
 * that has a LIVE process behind it, sorted by pane id (= creation order).
 *
 * This must mirror exactly what `paneShellChildren` counts on the process side,
 * or the count guard refuses the whole session. Two states used to break that
 * invariant (both reproduced live — the "/adopt finds nothing" bug):
 *  - FLOATING terminal panes have a pane shell like any tiled pane, so they
 *    MUST be included (they were filtered out, leaving an extra child).
 *  - EXITED held panes (`zellij run` command finished, pane kept for re-run)
 *    have NO process left, so they must be excluded (they added a terminal
 *    with no matching child).
 * Floating panes are also perfectly adoptable — every drive/dump action takes
 * an explicit --pane-id — so they stay in the results too.
 */
export function alignmentPanes(listed: ListedPane[]): ListedPane[] {
  return listed
    .filter(p => !p.isPlugin && !p.exited)
    .sort((a, b) => paneNum(a.paneId) - paneNum(b.paneId));
}

/** Live pane dimensions (content area) for a paneId in a session. */
function paneDimensions(session: string, paneId: string): { cols: number; rows: number } | undefined {
  try {
    const out = execFileSync('zellij', ['--session', session, 'action', 'list-panes', '--json'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: zellijEnv(),
    });
    const arr = JSON.parse(out);
    if (!Array.isArray(arr)) return undefined;
    const pane = arr.find((p: any) => !p.is_plugin && `terminal_${p.id}` === paneId);
    if (!pane) return undefined;
    const cols = Number(pane.pane_content_columns ?? pane.pane_columns);
    const rows = Number(pane.pane_content_rows ?? pane.pane_rows);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return undefined;
    return { cols, rows };
  } catch {
    return undefined;
  }
}

function resolveSessionId(cliId: CliId, pid: number): { sessionId?: string; title?: string; startedAt?: number } {
  if (cliId === 'claude-code') {
    const meta = readClaudeSessionMeta(pid);
    return { sessionId: meta?.sessionId, startedAt: meta?.startedAt };
  }
  if (cliId === 'codex') {
    const rollout = findCodexRolloutByPid(pid);
    return { sessionId: rollout?.cliSessionId };
  }
  if (cliId === 'coco') {
    const coco = findCocoSessionByPid(pid);
    return { sessionId: coco?.sessionId };
  }
  if (cliId === 'traex') {
    const rollout = findTraexRolloutByPid(pid);
    return {
      sessionId: rollout?.cliSessionId,
      title: traexLiveTitle(rollout?.cliSessionId),
    };
  }
  return {};
}

function makeAdoptableSession(
  session: string,
  paneId: string,
  cli: { pid: number; cliId: CliId; cwd?: string },
  dims: { cols: number; rows: number },
): ZellijAdoptableSession {
  const { sessionId, title, startedAt } = resolveSessionId(cli.cliId, cli.pid);
  return {
    zellijSession: session,
    zellijPaneId: paneId,
    cliPid: cli.pid,
    cliId: cli.cliId,
    sessionId,
    ...(title ? { title } : {}),
    cwd: cli.cwd ?? '',
    startedAt: startedAt ?? readProcessStartTime(cli.pid),
    paneCols: dims.cols,
    paneRows: dims.rows,
  };
}

/**
 * Scan all live zellij sessions for adoptable CLIs. Skips bmx-* (botmux's own).
 * @param filterCliId only return sessions matching this CLI type.
 * @param filterExecutable for a custom Codex runtime, require this executable's basename exactly.
 */
export function discoverAdoptableZellijSessions(
  filterCliId?: CliId,
  filterExecutable?: string,
): ZellijAdoptableSession[] {
  const results: ZellijAdoptableSession[] = [];

  for (const session of listLiveSessions()) {
    if (session.startsWith('bmx-')) continue;

    const panesOut = zellijRead(session, ['list-panes', '--json']);
    if (!panesOut) continue;
    const terminals = alignmentPanes(parseListPanesJson(panesOut));
    if (terminals.length === 0) continue;

    const serverPid = findServerPid(session);
    if (!serverPid) continue;

    // Bind each pane to its OWN process subtree. The zellij server forks one
    // shell per terminal pane, so its direct children sorted by pid (= process
    // creation order) align positionally with the terminals sorted by id (=
    // pane creation order) — both strictly monotonic. This gives each pane its
    // specific CLI pid WITHOUT a cwd match, which is essential when several
    // panes/tabs run the SAME cli from the SAME dir (e.g. multiple `codex` in
    // ~): a cwd match is then ambiguous and silently drops them all (the bug
    // reported issue). Counts must match or the alignment is unreliable → refuse.
    // paneShellChildren filters the transient ps/zellij-client processes that
    // briefly parent to the server during discovery (see its doc) — only
    // persistent pane shells/commands remain, so the count guard is stable.
    const children = paneShellChildren(serverPid);
    if (children.length !== terminals.length) {
      // warn (not debug): this refusal makes every CLI in the session invisible
      // to /adopt, so it must be diagnosable from live daemon logs.
      logger.warn(`[zellij-adopt] ${session}: pane processes(${children.length}) != live terminals(${terminals.length}) — can't align, refusing`);
      continue;
    }

    for (let i = 0; i < terminals.length; i++) {
      // findAllClisUnder collapses the node-wrapper chain to the native CLI;
      // a bare shell pane yields none and is skipped.
      const clis = findAllClisUnder(children[i]!, 4, filterCliId, filterExecutable);
      if (clis.length === 0) continue;
      const cli = clis[0]!;

      const dims = paneDimensions(session, terminals[i]!.paneId);
      if (!dims) continue;

      results.push(makeAdoptableSession(session, terminals[i]!.paneId, cli, dims));
    }
  }

  return results;
}

/** Re-confirm a zellij pane still runs the expected CLI pid (pre-adopt guard).
 *  `filterCliId` MUST mirror discovery's filter: a generic-named `agent` (Cursor)
 *  is only recognized as a CLI under the 'cursor' filter, so without it the
 *  expected pid is never re-identified and a live session looks exited. */
export function validateZellijAdoptTarget(
  session: string,
  paneId: string,
  expectedPid: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): boolean {
  const serverPid = findServerPid(session);
  if (!serverPid) return false;
  const clis = findAllClisUnder(serverPid, 4, filterCliId, filterExecutable);
  if (!clis.some(c => c.pid === expectedPid)) return false;
  // And the pane must still exist.
  return paneDimensions(session, paneId) !== undefined;
}

/** Restore-only pane alignment with an explicit inconclusive state. A valid
 *  list-panes answer without the target proves the pane is gone; IPC/parse or
 *  positional-alignment failures do not. */
type RestorePaneProbe =
  | { status: 'ok'; rootPid: number; dims: { cols: number; rows: number } }
  | { status: 'missing' }
  | { status: 'unknown' };

function probeRestorePane(session: string, paneId: string, serverPid: number): RestorePaneProbe {
  let out: string;
  let raw: any;
  try {
    out = execFileSync('zellij', ['--session', session, 'action', 'list-panes', '--json'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: zellijEnv(),
    });
    raw = JSON.parse(out);
  } catch {
    return { status: 'unknown' };
  }
  if (!Array.isArray(raw) || raw.some(p => typeof p?.id !== 'number')) return { status: 'unknown' };
  const listed = parseListPanesJson(out);
  const target = listed.find(p => !p.isPlugin && p.paneId === paneId);
  if (!target || target.exited) return { status: 'missing' };
  const terminals = alignmentPanes(listed);
  const index = terminals.findIndex(p => p.paneId === paneId);
  const pane = raw.find(p => !p.is_plugin && `terminal_${p.id}` === paneId);
  if (index < 0 || !pane) return { status: 'unknown' };
  const cols = Number(pane.pane_content_columns ?? pane.pane_columns);
  const rows = Number(pane.pane_content_rows ?? pane.pane_rows);
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return { status: 'unknown' };
  const children = paneShellChildren(serverPid);
  const rootPid = children[index];
  if (children.length !== terminals.length || rootPid === undefined) return { status: 'unknown' };
  return { status: 'ok', rootPid, dims: { cols, rows } };
}

function pidDefinitelyGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: any) {
    return err?.code === 'ESRCH';
  }
}

type UnprunedCliInspection =
  | { status: 'alive'; parentOf: Map<number, number> }
  | { status: 'missing' }
  | { status: 'unknown' };

/** Inspect the expected pid inside ONE pane subtree. Existence elsewhere in the
 *  server, a denied comm read, or an incomplete process-table snapshot is not
 *  proof that this pane's old target exited. */
function inspectUnprunedCliUnder(
  rootPid: number,
  expectedPid: number,
  maxDepth: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): UnprunedCliInspection {
  let frontier = [rootPid];
  const seen = new Set<number>();
  const parentOf = new Map<number, number>();
  let foundExpected = false;
  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      if (pid === expectedPid) {
        foundExpected = true;
        const comm = readComm(pid);
        if (comm === undefined
          || cliIdFromCommArgv(comm, readCmdline(pid), filterCliId, filterExecutable) === undefined) {
          return { status: 'unknown' };
        }
      }
      for (const child of getChildPids(pid)) {
        parentOf.set(child, pid);
        next.push(child);
      }
    }
    frontier = next;
  }
  if (foundExpected) return { status: 'alive', parentOf };
  // A live pid elsewhere (including another pane) can never authorize migration
  // to this pane. Only an ESRCH existence check authorizes restore to close.
  if (readComm(expectedPid) !== undefined || !pidDefinitelyGone(expectedPid)) return { status: 'unknown' };
  return { status: 'missing' };
}

function sharesProcessLineage(parentOf: Map<number, number>, a: number, b: number): boolean {
  if (a === b) return true;
  const isAncestor = (ancestor: number, descendant: number): boolean => {
    const seen = new Set<number>();
    let p = parentOf.get(descendant);
    while (p !== undefined && !seen.has(p)) {
      if (p === ancestor) return true;
      seen.add(p);
      p = parentOf.get(p);
    }
    return false;
  };
  return isAncestor(a, b) || isAncestor(b, a);
}

export type ZellijAdoptRestoreResolution =
  | { status: 'alive' }
  | { status: 'migrated'; target: ZellijAdoptableSession }
  | { status: 'missing' }
  | { status: 'unknown' };

/** Restore a previously adopted target without weakening the strict pre-adopt
 *  guard. All liveness and migration evidence is scoped to the persisted pane,
 *  and the old/new pids must share a process lineage. Any inconclusive probe
 *  keeps the row quarantined rather than misreporting a live target as exited. */
export function resolveZellijAdoptTargetForRestore(
  session: string,
  paneId: string,
  expectedPid: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): ZellijAdoptRestoreResolution {
  const sessionState = ZellijBackend.probeSession(session);
  if (sessionState !== 'exists') return { status: sessionState };
  const serverPid = findServerPid(session);
  if (!serverPid) return { status: 'unknown' };
  const pane = probeRestorePane(session, paneId, serverPid);
  if (pane.status !== 'ok') return { status: pane.status };
  const selected = findAllClisUnder(pane.rootPid, 4, filterCliId, filterExecutable);
  if (selected.some(c => c.pid === expectedPid)) return { status: 'alive' };
  const previous = inspectUnprunedCliUnder(pane.rootPid, expectedPid, 4, filterCliId, filterExecutable);
  if (previous.status !== 'alive') return { status: previous.status };
  const cli = selected.find(candidate =>
    sharesProcessLineage(previous.parentOf, expectedPid, candidate.pid));
  if (!cli) return { status: 'unknown' };
  return { status: 'migrated', target: makeAdoptableSession(session, paneId, cli, pane.dims) };
}
