import { bytecloudExportBlocked, forgetBytedcliSessionPolicyReader } from './bytedcli-strict-session.js';
import { ensureBytedcliPrivateDirectory } from './bytedcli-broker-audit.js';
import { bytedcliInvocationRoot } from './bytedcli-invocation-audit.js';
import { bytedcliAuditCommitLockRoot } from './bytedcli-audit-lock.js';
/**
 * Session credential handoff for trigger-user CLI authentication.
 *
 * The daemon knows who sent the current message; the CLI process does not. This
 * module is the channel between them: the daemon writes a small env-format file
 * per session, and a wrapper on `PATH` sources it just before exec'ing the real
 * tool.
 *
 * ## Why a file and not an environment variable
 *
 * A session is one long-lived CLI process (often a tmux pane). Its environment
 * is fixed by the kernel at spawn: the daemon cannot change it later, and a
 * child cannot rewrite its parent's. So env-injected credentials would freeze
 * whoever started the session — every later turn, by anyone, would keep running
 * as that first person.
 *
 * Identity snapshots are prepared per turn. Each invocation reads the worker's
 * active-turn record and selects that turn's snapshot, so queued messages keep
 * their credentials separate from the executing task.
 *
 * ## Trust direction
 *
 * The daemon writes; the wrapper reads. The CLI process must never be able to
 * write these files — that would let an agent choose its own identity. They live
 * under the session's own data dir and are rewritten (not appended) each turn.
 *
 * ## Why `.env` and not JSON
 *
 * The wrapper is `/bin/sh` and runs on every invocation. `.` (source) is a shell
 * builtin; parsing JSON would mean spawning `jq` — measured at ~20ms extra per
 * call for zero benefit, since these files hold exactly a couple of opaque
 * values.
 */
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, type Dirent } from 'node:fs';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';
import type { BytedcliGrantRegion, BytedcliPublishedRegionState, BytedcliPublishedRegionStates } from '../platform/bytedcli-grant-regions.js';
import { clearLarkToolDelegations } from './lark-tool-delegation.js';
import { clearOwnerReadTurnDelegations } from './owner-read-delegation.js';
import { GIT_CONFIG_PAIR_ENV_KEY, isCliIdentityPath, ONCALL_BYTEDCLI_TRACE_BIN_ENV } from '../utils/child-env.js';
import { resolveEntrySpawn, isStandaloneBinary } from './self-spawn.js';
import type { IdentityStorageModel } from './lark-tool-binding.js';
import { capabilityOn, capabilitiesOf, type TriggerUserAuthCapability as Capability, type TriggerUserAuthConfig, type TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { isUsableOpenId } from '../utils/user-token.js';
import { readCliAuthEpoch, captureCliAuthEpochFile, CLI_AUTH_EPOCH_ROOT } from '../services/cli-auth-epoch.js';
import { personOf } from '../services/person-directory.js';
import { logger } from '../utils/logger.js';
import { ensureSessionTempLayout, sessionTempDir, sessionTempDirWithoutAlias } from './session-temp.js';
import { ensureMeegoFileStoreStandIn, meegoFileStoreFn } from '../services/meego-file-store.js';
import { ensureBackgroundJobHome, ensureMeegoStore, MEEGO_ENV_CREDENTIALS, MEEGO_STORE_DIR } from '../services/bytedcli-home.js';
import { sharedLoginConsented } from '../services/shared-login-consent.js';
import { isRunAsTurnId, isUnattendedIdentityTurnId, isWebhookCredentialTurn, WEBHOOK_CREDENTIAL_TURN_PREFIX } from './workflow-event-turn.js';
import { NOT_AUTHORIZED_REASONS, PLATFORM_NOT_AUTHORIZED_REASONS, reasonTag } from './refusal-reasons.js';
import { resolveBotmuxWrapperBinDir } from './botmux-wrapper.js';

export type { IdentityStorageModel };

/** Where a session's identity files live, under its own data dir. */
export function sessionIdentityDir(sessionDataDir: string): string {
  return join(sessionDataDir, 'cli-identity');
}

/**
 * Proven-model identity contents live ONLY here, in daemon memory, keyed by
 * session then turn then tool. The current-execution proof route serves these
 * contents to a wrapper whose process lineage it has verified; nothing holding
 * a token is ever written to disk in that model, so the same-uid CLI process
 * can neither enumerate queued people's credentials nor redirect its own
 * selection at them. Keyed on realpath so data-dir aliases cannot split the
 * store for one session.
 */
/** A new object for every publication, even if the credentials are identical. */
export interface ProvenIdentitySnapshot {
  readonly body: string;
  /** Local revocation fence captured at publication; checked again on every recall. */
  readonly openId?: string;
  readonly authEpoch?: number;
  /** Known person-wide revocation fence, for /logout all's first atomic step. */
  readonly personKey?: string;
  readonly personEpoch?: number;
}

const provenIdentityContents = new Map<
  string,
  Map<string, Partial<Record<IdentityTool, ProvenIdentitySnapshot>>>
>();

function provenSessionKey(sessionDataDir: string, sessionId: string): string {
  let canonical: string;
  try { canonical = realpathSync(sessionDataDir); } catch { canonical = resolve(sessionDataDir); }
  return JSON.stringify([canonical, assertSafeSegment(sessionId)]);
}

function provenSessionMap(key: string, create: boolean) {
  let turns = provenIdentityContents.get(key);
  if (!turns && create) {
    turns = new Map();
    provenIdentityContents.set(key, turns);
  }
  return turns;
}

/** Local/person revocation fence captured once at publication and shared across
 *  a primary identity and all of its companions. */
export interface ProvenRevocationFence {
  readonly openId?: string;
  readonly authEpoch?: number;
  readonly personKey?: string;
  readonly personEpoch?: number;
}

function atomicWritePrivateSync(filePath: string, data: string | Buffer, mode: number): void {
  atomicWriteFileSync(filePath, data, { mode, followTargetSymlink: false });
}

export function captureProvenRevocationFence(
  openId: string | undefined,
  deps: {
    readEpoch?: (key: string) => number;
    lookupPerson?: (id: string) => { unionId: string } | undefined;
  } = {},
): ProvenRevocationFence {
  if (!openId) return Object.freeze({});
  const readEpoch = deps.readEpoch ?? readCliAuthEpoch;
  const lookupPerson = deps.lookupPerson ?? personOf;
  const personBefore = lookupPerson(openId);
  const authBefore = readEpoch(openId);
  const personEpochBefore = personBefore ? readEpoch(personBefore.unionId) : undefined;
  const authAfter = readEpoch(openId);
  const personAfter = lookupPerson(openId);
  const personEpochAfter = personAfter ? readEpoch(personAfter.unionId) : undefined;
  if (
    authAfter !== authBefore
    || personAfter?.unionId !== personBefore?.unionId
    || personEpochAfter !== personEpochBefore
  ) {
    throw new Error('cli_authorization_changed');
  }
  return Object.freeze({
    openId,
    authEpoch: authAfter,
    ...(personAfter ? { personKey: personAfter.unionId, personEpoch: personEpochAfter } : {}),
  });
}

/** Store one proven identity env body. Called at the same publication points
 *  that used to write a per-turn snapshot file. */
export function rememberProvenIdentityContent(
  sessionDataDir: string,
  sessionId: string,
  turnId: string,
  tool: IdentityTool,
  body: string,
  revocationFence?: ProvenRevocationFence,
): void {
  if (tool !== 'lark-cli' && bytecloudExportBlocked(sessionDataDir, sessionId)) return;
  const openId = stampedOpenId(body);
  const denied = body.split('\n').includes(`${MODE_VAR}='denied'`);
  // Denials carry no credential and must remain readable after a revocation;
  // only granted snapshots are fenced by the shared auth epoch.
  const fence: ProvenRevocationFence = !denied
    ? (revocationFence ?? captureProvenRevocationFence(openId))
    : {};
  const key = provenSessionKey(sessionDataDir, sessionId);
  const turns = provenSessionMap(key, true)!;
  const tools = turns.get(turnId) ?? {};
  tools[tool] = {
    body,
    ...(fence.openId !== undefined && fence.authEpoch !== undefined
      ? { openId: fence.openId, authEpoch: fence.authEpoch }
      : {}),
    ...(fence.personKey !== undefined && fence.personEpoch !== undefined
      ? { personKey: fence.personKey, personEpoch: fence.personEpoch }
      : {}),
  };
  turns.set(turnId, tools);
}

/** Recall one proven identity env body, or undefined when that turn/tool was
 *  never published or has since been collected. */
export function recallProvenIdentityContent(
  sessionDataDir: string,
  sessionId: string,
  turnId: string,
  tool: IdentityTool,
): string | undefined {
  return recallProvenIdentitySnapshot(sessionDataDir, sessionId, turnId, tool)?.body;
}

export function recallProvenIdentitySnapshot(
  sessionDataDir: string, sessionId: string, turnId: string, tool: IdentityTool,
): ProvenIdentitySnapshot | undefined {
  if (tool !== 'lark-cli' && bytecloudExportBlocked(sessionDataDir, sessionId)) return undefined;
  const key = provenSessionKey(sessionDataDir, sessionId);
  const turns = provenSessionMap(key, false);
  const tools = turns?.get(turnId);
  const snapshot = tools?.[tool];
  if (!snapshot) return undefined;
  const openIdRevoked = snapshot.openId && snapshot.authEpoch !== undefined
    && readCliAuthEpoch(snapshot.openId) !== snapshot.authEpoch;
  const personRevoked = snapshot.personKey && snapshot.personEpoch !== undefined
    && readCliAuthEpoch(snapshot.personKey) !== snapshot.personEpoch;
  if (openIdRevoked || personRevoked) {
    // Another daemon may have performed /logout all. Its disk epoch is shared
    // even though its in-memory identity map is not, so serving must fail closed.
    delete tools![tool];
    if (tools && Object.keys(tools).length === 0) turns?.delete(turnId);
    if (turns?.size === 0) provenIdentityContents.delete(key);
    return undefined;
  }
  return snapshot;
}

/** Forget one turn/tool, one whole turn, or everything the session holds. */
export function forgetProvenIdentityContent(
  sessionDataDir: string,
  sessionId: string,
  turnId?: string,
  tool?: IdentityTool,
): void {
  const turns = provenSessionMap(provenSessionKey(sessionDataDir, sessionId), false);
  if (!turns) return;
  if (!turnId) { turns.clear(); return; }
  if (!tool) { turns.delete(turnId); return; }
  const tools = turns.get(turnId);
  if (tools) {
    delete tools[tool];
    if (Object.keys(tools).length === 0) turns.delete(turnId);
  }
}

function identityOpenIdLine(openId: string): string {
  return `${OPEN_ID_VAR}=${shellSingleQuote(openId)}`;
}

function stampedOpenId(body: string): string | undefined {
  const prefix = `${OPEN_ID_VAR}=`;
  for (const line of body.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const quoted = line.slice(prefix.length);
    if (quoted.length < 2 || !quoted.startsWith("'") || !quoted.endsWith("'")) return undefined;
    return quoted.slice(1, -1).replaceAll("'\\''", "'");
  }
  return undefined;
}

function identityMatchesOpenId(body: string, openId: string): boolean {
  return body.split('\n').includes(identityOpenIdLine(openId));
}

function dropMatchingEnvFiles(dir: string, openId: string): number {
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let dropped = 0;
  const bytedcliRemoved = new Set<string>();
  for (const ent of entries) {
    // A symlink can point outside this session tree. Never follow one.
    if (ent.isSymbolicLink()) continue;
    const path = join(dir, ent.name);
    if (ent.isDirectory()) {
      dropped += dropMatchingEnvFiles(path, openId);
      continue;
    }
    if (!ent.isFile() || !ent.name.endsWith('.env')) continue;
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    if (!identityMatchesOpenId(text, openId)) continue;
    try {
      rmSync(path, { force: true });
      dropped += 1;
      if (ent.name === 'bytedcli.env') bytedcliRemoved.add(dir);
    } catch { /* best-effort */ }
  }
  for (const parent of bytedcliRemoved) {
    for (const name of COMPANION_TOOLS) {
      const companion = join(parent, `${name}.env`);
      try {
        const stat = lstatSync(companion);
        // Never dereference a symlink when inspecting companion snapshots.
        if (stat.isSymbolicLink()) {
          rmSync(companion, { force: true });
          dropped += 1;
          continue;
        }
        if (!stat.isFile()) continue;
        const text = readFileSync(companion, 'utf8');
        const stamped = stampedOpenId(text);
        if (stamped !== undefined && stamped !== openId) continue;
        rmSync(companion, { force: true });
        dropped += 1;
      } catch { /* already removed, or it names someone else and we kept it */ }
    }
  }
  return dropped;
}

/**
 * Drop published trigger-user identities stamped for `openId`.
 *
 * The same-principal wrapper keeps a credential when `BOTMUX_IDENTITY_OPEN_ID`
 * still matches the live caller, so deleting the token store is not enough
 * until the next publish overwrites the snapshot. Proven bodies live in this
 * process; single-snapshot `.env` files live under the session data dir.
 * Denial files have no open-id line and are left alone, except a codebase
 * companion whose bytedcli body was just removed and which does not name a
 * different person.
 */
export function dropPublishedIdentitiesForOpenId(sessionDataDir: string, openId: string): number {
  if (!isUsableOpenId(openId)) return 0;
  const wanted = new Set<string>();
  try { wanted.add(realpathSync(sessionDataDir)); } catch { /* dir may be missing */ }
  wanted.add(resolve(sessionDataDir));

  let dropped = 0;
  for (const key of [...provenIdentityContents.keys()]) {
    let parsed: unknown;
    try { parsed = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || !wanted.has(parsed[0])) continue;
    const turns = provenIdentityContents.get(key);
    if (!turns) continue;
    for (const turnId of [...turns.keys()]) {
      const tools = turns.get(turnId);
      if (!tools) continue;
      let removedBytedcli = false;
      for (const tool of Object.keys(tools) as IdentityTool[]) {
        const body = tools[tool]?.body;
        if (typeof body !== 'string' || !identityMatchesOpenId(body, openId)) continue;
        delete tools[tool];
        dropped += 1;
        if (tool === 'bytedcli') removedBytedcli = true;
      }
      for (const name of COMPANION_TOOLS) {
        const body = tools[name]?.body;
        if (!removedBytedcli || typeof body !== 'string') continue;
        const stamped = stampedOpenId(body);
        if (stamped === undefined || stamped === openId) {
          delete tools[name];
          dropped += 1;
        }
      }
      if (Object.keys(tools).length === 0) turns.delete(turnId);
    }
    if (turns.size === 0) provenIdentityContents.delete(key);
  }
  dropped += dropMatchingEnvFiles(sessionIdentityDir(sessionDataDir), openId);
  return dropped;
}

function bodyWithRequiredMeegoConsent(body: string, openId: string): string | undefined {
  if (!identityMatchesOpenId(body, openId) || !body.split('\n').some(line => line.startsWith(`${MEEGO_HOME_VAR}=`))) return undefined;
  if (body.split('\n').some(line => line === `${MEEGO_CONSENT_VAR}=required`)) return undefined;
  return `${body}${body.endsWith('\n') ? '' : '\n'}${MEEGO_CONSENT_VAR}=required`;
}

/** A card denial does not revoke ByteCloud/Lark credentials, but an already
 * published bytedcli snapshot must stop bypassing the Meego consent IPC. */
export function requireMeegoConsentForPublishedIdentities(sessionDataDir: string, openId: string): number {
  if (!isUsableOpenId(openId)) return 0;
  const wanted = new Set<string>();
  try { wanted.add(realpathSync(sessionDataDir)); } catch { /* dir may be missing */ }
  wanted.add(resolve(sessionDataDir));
  let changed = 0;
  for (const key of [...provenIdentityContents.keys()]) {
    let parsed: unknown;
    try { parsed = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || !wanted.has(parsed[0])) continue;
    const turns = provenIdentityContents.get(key);
    if (!turns) continue;
    for (const tools of turns.values()) {
      for (const tool of Object.keys(tools) as IdentityTool[]) {
        const snapshot = tools[tool];
        if (!snapshot) continue;
        const body = bodyWithRequiredMeegoConsent(snapshot.body, openId);
        if (!body) continue;
        tools[tool] = { ...snapshot, body };
        changed += 1;
      }
    }
  }
  const updateFiles = (dir: string): void => {
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const path = join(dir, ent.name);
      if (ent.isDirectory()) { updateFiles(path); continue; }
      if (!ent.isFile() || !ent.name.endsWith('.env')) continue;
      let before: string;
      try { before = readFileSync(path, 'utf8'); } catch { continue; }
      const after = bodyWithRequiredMeegoConsent(before, openId);
      if (!after) continue;
      try {
        atomicWritePrivateSync(path, after, 0o600);
        changed += 1;
      } catch {
        // If the old snapshot cannot be fenced, it must not remain executable.
        try { rmSync(path, { force: true }); } catch { /* absence is retried on the next denial/logout */ }
      }
    }
  };
  updateFiles(sessionIdentityDir(sessionDataDir));
  return changed;
}

/**
 * Terminal GC for proven contents: forget every turn outside `retainTurnIds`.
 * The retention set is computed by the daemon from live state (current
 * execution, dispatched queue, schedule/recovery continuations, pending auth
 * requests, delegations), never from CLI-writable files. Returns the removed
 * turn ids. Failures bias toward retention.
 */
export function collectProvenIdentityContents(
  sessionDataDir: string,
  sessionId: string,
  retainTurnIds: Iterable<string>,
): string[] {
  const turns = provenSessionMap(provenSessionKey(sessionDataDir, sessionId), false);
  if (!turns) return [];
  const retain = new Set(retainTurnIds);
  const removed: string[] = [];
  for (const turnId of turns.keys()) {
    if (!retain.has(turnId)) { turns.delete(turnId); removed.push(turnId); }
  }
  return removed;
}

/**
 * Mutable identity data for one session.
 *
 * Keep the env and active-turn files below the existing per-session wrapper
 * directory instead of binding either file into the sandbox directly. Atomic
 * writes replace a file inode; a long-lived bubblewrap single-file bind would
 * otherwise keep reading the inode captured at spawn. Reusing the directory
 * already mounted for wrappers also lets sessions created before an upgrade see
 * this layout without rebuilding their persistent pane.
 */
export function sessionIdentityDataDir(sessionDataDir: string, sessionId: string): string {
  return join(sessionIdentityBinDir(sessionDataDir, sessionId), '.data');
}

/**
 * Records which identity publication model a session's on-disk directory was
 * initialized for. The proven model keeps no token files; the single model
 * keeps one per-tool file. A session must never reuse the other model's
 * leftovers: when the marker is absent or names a different model, identity
 * artifacts are cleared once and the directory recreated for the current one.
 */
const IDENTITY_LAYOUT_FILE = 'identity-layout';

function identityLayoutMarkerPath(sessionDataDir: string, sessionId: string): string {
  return join(sessionIdentityDataDir(sessionDataDir, sessionId), IDENTITY_LAYOUT_FILE);
}

export function readIdentityLayout(sessionDataDir: string, sessionId: string): IdentityStorageModel | undefined {
  try {
    const value = readFileSync(identityLayoutMarkerPath(sessionDataDir, sessionId), 'utf8').trim();
    return value === 'proven-v1' || value === 'single-v1'
      ? (value.slice(0, -3) as IdentityStorageModel)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Remove every identity artifact (files and per-turn dirs), keeping the
 *  wrapper binaries, login-shell shims and the lark-tool binding config. Also
 *  forgets proven in-memory contents for the session: the other model must not
 *  reuse them. */
function resetIdentityArtifacts(sessionDataDir: string, sessionId: string): void {
  forgetProvenIdentityContent(sessionDataDir, sessionId);
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  for (const tool of Object.keys(IDENTITY_ENV_KEYS) as TriggerUserAuthTool[]) {
    try { rmSync(join(dir, `${tool}.env`), { force: true }); }
    catch { /* best-effort: absence is the desired state */ }
  }
  try { rmSync(join(dir, 'turns'), { recursive: true, force: true }); }
  catch { /* best-effort: absence is the desired state */ }
  for (const name of ['turn', 'turn.json']) {
    try { rmSync(join(dir, name), { force: true }); }
    catch { /* best-effort: absence is the desired state */ }
  }
}

/** Remove the R3-era per-turn snapshot directory only. R3 (the pre-marker
 *  layout) left live tokens under turns/<sha>/*.env with no identity-layout
 *  marker. A first SINGLE init must clear those, but must NOT touch the root
 *  <tool>.env files: the daemon publishes the opening turn into the root file
 *  at accept time, BEFORE the worker fork initializes this directory, and
 *  wiping it there made the very first turn 77. */
function resetLegacyTurnSnapshots(sessionDataDir: string, sessionId: string): void {
  try { rmSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), 'turns'), { recursive: true, force: true }); }
  catch { /* best-effort: absence is the desired state */ }
}

/** Remove the single-model root snapshot files (one per governed tool) while
 *  leaving the marker, the live turn marker and proven memory untouched. Used
 *  by the daemon when the worker's report flips the session to proven: any
 *  plaintext the daemon wrote before the report (cold start / restart window)
 *  must leave disk BEFORE the proven body is served from memory. */
export function clearSingleIdentityArtifacts(sessionDataDir: string, sessionId: string): void {
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  for (const tool of Object.keys(IDENTITY_ENV_KEYS) as TriggerUserAuthTool[]) {
    try { rmSync(join(dir, `${tool}.env`), { force: true }); }
    catch { /* best-effort: absence is the desired state */ }
  }
}

/**
 * Identity file for one tool and optional prepared turn in a session.
 */
export function sessionIdentityPath(
  sessionDataDir: string,
  sessionId: string,
  tool: IdentityTool,
  turnId?: string,
): string {
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  return turnId
    ? join(dir, 'turns', identityTurnKey(turnId), `${tool}.env`)
    : join(dir, `${tool}.env`);
}

function identityTurnKey(turnId: string): string {
  return createHash('sha256').update(turnId).digest('hex');
}

/**
 * The turn the CLI is executing RIGHT NOW, as published by the worker.
 *
 * Separate from the identity file because the two have different writers and
 * different lifetimes: the daemon writes the identity when a message is
 * *accepted*, the worker writes this when a turn actually *starts*. The gap
 * between those is the whole problem — see {@link renderIdentityWrapper}.
 *
 * Plain text, four lines: turn, caller, sha256(identity turn), identity turn.
 * The single-model wrapper reads the record once in `/bin/sh` on every
 * invocation (the first two lines plus the file); the proven-model wrapper
 * selects no identity from disk and does not read it. Daemon refresh checks
 * use line 4 as a liveness gate.
 */
export function sessionActiveTurnPath(sessionDataDir: string, sessionId: string): string {
  return join(sessionIdentityDataDir(sessionDataDir, sessionId), 'turn');
}

/**
 * Machine-readable companion to {@link sessionActiveTurnPath}:
 * `{"turnId":…,"dispatchAttempt":…}` (one JSON object, 0600).
 *
 * The shell file stays a bare record because a `/bin/sh` identity wrapper in
 * the single-snapshot model sources it per tool call; this one exists for a
 * JSON consumer that must freeze the (turn, dispatch generation) pair it is
 * reporting on. The dsh-tui wrapper plugin reads it synchronously inside the
 * `agent/status` callback (BOTMUX_TURN_IDLE_COMMAND) and carries the pair
 * end-to-end, because a later read can already name the NEXT dispatch — see
 * src/utils/turn-idle-report.ts. Its path layout is therefore mirrored in the
 * generated snippet (src/adapters/dsh-question-bridge.ts): keep the two in
 * sync.
 */
export function sessionActiveTurnIdentityPath(sessionDataDir: string, sessionId: string): string {
  return join(sessionIdentityDataDir(sessionDataDir, sessionId), 'turn.json');
}

/**
 * Publish the turn now executing. Called by the worker at the point it hands a
 * queued input to the CLI, which is later than the daemon's acceptance of that
 * message and possibly much later.
 *
 * Best-effort for ordinary turns. A runAs turn is different: before its marker
 * changes, synchronously invalidate the previous single-model snapshots. If that
 * invalidation or the marker write fails, throw so the worker cannot hand the
 * turn to the CLI with the previous person's file still executable.
 */
export function publishActiveTurn(
  sessionDataDir: string,
  sessionId: string,
  turnId: string | undefined,
  dispatchAttempt?: number,
  callerOpenId?: string,
  identityTurnId: string | undefined = turnId,
): void {
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  const runAsTurn = isRunAsTurnId(turnId);
  if (runAsTurn) {
    let sameActiveTurn = false;
    try {
      const current = readFileSync(sessionActiveTurnPath(sessionDataDir, sessionId), 'utf8').split('\n');
      sameActiveTurn = current[0] === turnId && current[1] === (callerOpenId ?? '')
        && current[3] === (identityTurnId ?? turnId ?? '');
    } catch { /* no readable old marker means this is a new runAs activation */ }
    if (!sameActiveTurn) {
      // Deliberately strict: a failure must escape before the live marker changes.
      for (const tool of Object.keys(IDENTITY_ENV_KEYS) as TriggerUserAuthTool[]) {
        rmSync(join(dir, `${tool}.env`), { force: true });
      }
    }
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // turn, caller, identity key and identity turn live in ONE file so readers
    // get all four in a single open: separate files cannot be updated
    // atomically together, and a reader landing between writes would see a
    // turn from one generation with a caller from another (a cross-principal
    // misattribution).
    atomicWritePrivateSync(
      sessionActiveTurnPath(sessionDataDir, sessionId),
      `${turnId ?? ''}\n${callerOpenId ?? ''}\n${identityTurnId ? identityTurnKey(identityTurnId) : ''}\n${identityTurnId ?? ''}\n`,
      0o600,
    );
  } catch (error) {
    if (runAsTurn) throw error;
    // Ordinary turns keep the legacy best-effort marker behavior.
  }
  try {
    atomicWritePrivateSync(
      sessionActiveTurnIdentityPath(sessionDataDir, sessionId),
      `${JSON.stringify({
        turnId: turnId ?? null,
        dispatchAttempt: dispatchAttempt ?? null,
        ...(callerOpenId ? { callerOpenId } : {}),
        identityTurnId: identityTurnId ?? null,
      })}\n`,
      0o600,
    );
  } catch { /* best-effort: the reader stays silent without a frozen identity */ }
}

/** Session ids reach here from IPC; they are concatenated into a path, so a
 *  `../` shaped id must not be able to redirect a credential write. */
function assertSafeSegment(value: string): string {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(value) || /^\.+$/.test(value)) {
    throw new Error(`[cli-identity] unsafe session id used as path segment: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Env vars each tool reads to act as a specific person.
 *
 * `lark-cli` needs the app id alongside the token: given only
 * `LARKSUITE_CLI_USER_ACCESS_TOKEN` it refuses outright with `blocked by env:
 * LARKSUITE_CLI_USER_ACCESS_TOKEN is set but LARKSUITE_CLI_APP_ID is missing`.
 *
 * Note we do NOT use `LARKSUITE_CLI_CONFIG_DIR`: lark-cli keeps tokens under
 * `~/Library/Application Support/lark-cli/<appId>_<openId>.enc`, which does not
 * move with that variable — pointing it elsewhere isolates config but not
 * credentials. Injecting the token directly also sidesteps the macOS Keychain
 * (whose master key a sandboxed process cannot read).
 */
/**
 * Tools that get an identity file + wrapper. The policy names `lark-cli` and
 * `bytedcli`; `codebase` (the Codebase CLI) is a COMPANION of bytedcli — its
 * credential is the Codebase JWT bytedcli mints, so it is never authorized on
 * its own: whenever bytedcli's identity is published, codebase's is derived
 * and published alongside, and whenever bytedcli is governed, codebase is
 * wrapped too. Keeping it out of the policy type means no config, schedule
 * scope or dashboard surface has to learn a third name.
 */
export const CODEBASE_COMPANION_TOOL = 'codebase' as const;
/** The Bits CLI is the second bytedcli companion: it reads the same ByteCloud
 *  JWT, from its own variable. */
export const BITSCLI_COMPANION_TOOL = 'bitscli' as const;
export type CompanionTool = typeof CODEBASE_COMPANION_TOOL | typeof BITSCLI_COMPANION_TOOL;
const COMPANION_TOOLS: readonly CompanionTool[] = [CODEBASE_COMPANION_TOOL, BITSCLI_COMPANION_TOOL];
export type IdentityTool = TriggerUserAuthTool | CompanionTool;

export const IDENTITY_ENV_KEYS: Record<IdentityTool, readonly string[]> = {
  // APP_SECRET appears only in bot mode; in user mode it is absent from the
  // file, and `export` on an unset name puts nothing in the child's env.
  'lark-cli': ['LARKSUITE_CLI_APP_ID', 'LARKSUITE_CLI_APP_SECRET', 'LARKSUITE_CLI_USER_ACCESS_TOKEN'],
  // ByteCloud JWT and the Codebase JWT derived from it. The latter is what git
  // pushes authenticate with, so attribution of a commit follows from it.
  bytedcli: ['BYTEDCLI_USER_CLOUD_JWT', 'BYTEDCLI_USER_CODE_JWT'],
  // The Codebase CLI reads the same Codebase JWT from its own variable
  // (`codebase auth login --help`: CI usage without persisting credentials).
  codebase: ['CODEBASE_CLI_USER_JWT'],
  // bitscli dispatches to several packages with their own credential sources:
  // devops reads AIME_USER_CLOUD_JWT, pipeline reads CLOUD_JWT, codebase reads
  // CODEBASE_CLI_USER_JWT. All three are injected, and the exec runs under the
  // person's scratch HOME so no machine config file can supply another one.
  bitscli: ['AIME_USER_CLOUD_JWT', 'CLOUD_JWT', 'CODEBASE_CLI_USER_JWT', 'BYTEDCLI_USER_CLOUD_JWT'],
};

/** Extra command names a tool's wrapper is also installed under (same package, second bin). */
const IDENTITY_WRAPPER_ALIASES: Partial<Record<IdentityTool, readonly string[]>> = { bitscli: ['bits-cli'] };

/** The identity tools a policy actually governs (policy tools + companions).
 *  The companions follow the ByteCloud capability, not Meego. */
export function identityToolsFor(
  tools: readonly TriggerUserAuthTool[],
  capabilities: ReadonlySet<Capability>,
): IdentityTool[] {
  const out = new Set<IdentityTool>(tools);
  if (out.has('bytedcli') && capabilities.has('bytecloud')) {
    out.add(CODEBASE_COMPANION_TOOL);
    out.add(BITSCLI_COMPANION_TOOL);
  }
  return [...out];
}

/** Common to every variant: the turn these credentials were published FOR.
 *  The wrapper refuses to use them during any other turn. Absent ⇒ no binding
 *  (the pre-turn-binding paths, and tests that do not exercise it). */
interface TurnBound {
  turnId?: string;
}

export interface LarkCliIdentity extends TurnBound {
  tool: 'lark-cli';
  appId: string;
  userAccessToken: string;
  /** Open id this token acts for. Lets the wrapper keep a turn-mismatched but
   *  same-principal credential usable — a person's own follow-up turn must not
   *  be denied while their previous turn is still draining. */
  openId?: string;
}

/**
 * Run lark-cli as a person by pointing HOME at their own lark-cli HOME.
 *
 * The device-code (QR) identity: the person scanned once, lark-cli stored their
 * token under this HOME, and the wrapper only exports HOME for the call. No
 * token passes through the environment — unlike {@link LarkCliIdentity}, which
 * injects a token the daemon obtained. The exported HOME is scoped to this one
 * exec, so the parent CLI and every other tool keep the machine's HOME.
 */
export interface LarkCliHomeIdentity extends TurnBound {
  tool: 'lark-cli';
  mode: 'user-home';
  /** Absolute per-person HOME the child lark-cli sees. */
  home: string;
  /** See {@link LarkCliIdentity.openId}. */
  openId?: string;
}

export interface BytedCliIdentity extends TurnBound {
  tool: 'bytedcli';
  cloudJwt: string;
  /** Optional: only present once a Codebase JWT has been minted for this person. */
  codeJwt?: string;
  /** Partition-scoped ByteCloud JWTs selected by `--site`. The default JWT
   *  also serves `cn` when it claims the CN partition. */
  regionalCloudJwts?: Partial<Record<BytedcliRegion, string>>;
  /** Who was asked for {@link regionalCloudJwts}; only shapes the refusal
   *  text for a missing region. See {@link BytedcliRegionalJwtSource}. */
  regionalCloudJwtSource?: BytedcliRegionalJwtSource;
  regionalCloudJwtStates?: BytedcliPublishedRegionStates;
  /** Generic, token-free platform credentials page URL surfaced when a
   *  platform-backed regional call is refused for missing site authorization. */
  platformCredentialsUrl?: string;
  /** This proven publication can ask the platform again within the turn. */
  retryRegionalCloudJwts?: true;
  /** See {@link LarkCliIdentity.openId}. */
  openId?: string;
  /**
   * HOME the wrapper gives this one bytedcli exec. bytedcli keeps its state
   * under `$HOME/.local/share/bytedcli` even when it runs on injected JWTs
   * (measured on 0.76.0: `userinfo.json` with the acting person's profile,
   * per-person Codebase repo caches, command traces). Left on the machine HOME
   * those land in a directory every person's turns share. Filled in by
   * {@link writeSessionIdentity}; see {@link bytedcliTurnHome}.
   */
  home?: string;
  /**
   * This person's Meego login home (services/meego-auth.ts), outside every
   * session. The wrapper links `home`/.meegle to its `.meegle`, so a Meego
   * login made from any session is the one every session uses. Filled in by
   * {@link writeSessionIdentity} for an identity with an open_id.
   */
  meegoHome?: string;
  /** The person has not let this bot use their Meego login yet
   *  (services/shared-login-consent.ts): a Meego call asks botmux first. */
  meegoConsentRequired?: true;
  /** ByteCloud is native for this bot and only Meego is the person's: `cloudJwt`
   *  is empty and no companion identity is published. */
  meegoOnly?: true;
}

/**
 * Run as the bot, explicitly.
 *
 * Publishing *nothing* does not achieve this. Measured on lark-cli 2026-09:
 * with no identity env at all it resolves `identity: user` from the operator's
 * on-disk login (`~/Library/Application Support/lark-cli/<appId>_<openId>.enc`)
 * and acts as that person. Supplying `LARKSUITE_CLI_APP_ID` +
 * `LARKSUITE_CLI_APP_SECRET` instead resolves `identity: bot` even while that
 * login exists, and `--as user` on top of it then fails `token_missing` rather
 * than reaching back to the disk credentials — so the bot identity is a real
 * floor, not a default the agent can step out of.
 */
export interface BotIdentity extends TurnBound {
  tool: 'lark-cli';
  mode: 'bot';
  appId: string;
  appSecret: string;
}

/**
 * No identity, and the command must not run.
 *
 * Carries the text the wrapper prints, so the person reading a failed command
 * learns whose authorization is missing and how to supply it. Composed in TS
 * because that is where the locale lives.
 */
export interface DeniedIdentity extends TurnBound {
  tool: IdentityTool;
  mode: 'denied';
  message: string;
  /** The person the refusal is for, when known: a later grant is only taken up for the same one. */
  openId?: string;
}

/**
 * Codebase CLI as a person: derived from the bytedcli identity's Codebase JWT.
 * Never resolved on its own — see {@link CODEBASE_COMPANION_TOOL}.
 */
export interface CodebaseCliIdentity extends TurnBound {
  tool: typeof CODEBASE_COMPANION_TOOL;
  codeJwt: string;
  home?: string;
  /** See {@link LarkCliIdentity.openId}. */
  openId?: string;
}

/** Bits CLI as a person: the ByteCloud JWT of the bytedcli identity. Never
 *  resolved on its own — a companion like {@link CodebaseCliIdentity}. */
export interface BitscliIdentity extends TurnBound {
  tool: typeof BITSCLI_COMPANION_TOOL;
  cloudJwt: string;
  webhookUsername?: string;
  codeJwt?: string;
  /** The bytedcli identity's per-person HOME: bitscli reads machine config
   *  files from HOME, so it must see the same scratch directory. */
  home?: string;
  /** See {@link LarkCliIdentity.openId}. */
  openId?: string;
}

export type CliIdentity = LarkCliIdentity | LarkCliHomeIdentity | BytedCliIdentity | CodebaseCliIdentity | BitscliIdentity | BotIdentity | DeniedIdentity;

/** Exit code for a command refused for want of authorization. Distinct from the
 *  tool's own failures so callers can tell "not allowed" from "did not work".
 *  77 is the conventional EX_NOPERM. */
export const IDENTITY_DENIED_EXIT_CODE = 77;

/** Marker the wrapper dispatches on. Absent or unrecognized ⇒ denied, so a
 *  truncated, empty, or never-written file can never mean "run unrestricted". */
const MODE_VAR = 'BOTMUX_IDENTITY_MODE';
const DENY_MSG_VAR = 'BOTMUX_IDENTITY_DENY_MSG';
/** The turn these credentials belong to; compared against the worker's live
 *  turn file before they may be used. */
const TURN_VAR = 'BOTMUX_IDENTITY_TURN';
/** Open id these credentials act for. Compared with the worker's live-turn
 *  caller when the turn ids disagree: equal principals keep the credential. */
const OPEN_ID_VAR = 'BOTMUX_IDENTITY_OPEN_ID';
/** Set for turns nobody is attending (see isUnattendedIdentityTurnId): the
 *  wrapper never starts an authorization flow for them. */
const UNATTENDED_VAR = 'BOTMUX_IDENTITY_UNATTENDED';

/** Per-person HOME for the device-code lark-cli identity. Scoped to the child
 *  exec only — the wrapper sets it inline, never inheriting a parent value. */
const HOME_VAR = 'BOTMUX_IDENTITY_HOME';
/** See {@link BytedCliIdentity.meegoHome}. */
const MEEGO_HOME_VAR = 'BOTMUX_MEEGO_HOME';
/** See {@link BytedCliIdentity.meegoConsentRequired}. */
const MEEGO_CONSENT_VAR = 'BOTMUX_MEEGO_CONSENT';

/**
 * ByteCloud JWTs are partition-scoped. The daemon mints one per region and
 * the bytedcli wrapper picks the one matching the call's `--site` (or
 * BYTEDCLI_CLOUD_SITE), so these never reach the child under their own names.
 */
export type BytedcliRegion = BytedcliGrantRegion;
const BYTEDCLI_REGIONAL_JWT_VARS: Record<BytedcliRegion, string> = {
  i18n: 'BOTMUX_IDENTITY_CLOUD_JWT_I18N',
  i18nbd: 'BOTMUX_IDENTITY_CLOUD_JWT_I18NBD',
  tx: 'BOTMUX_IDENTITY_CLOUD_JWT_TX',
  cn: 'BOTMUX_IDENTITY_CLOUD_JWT_CN',
};
/** `--site` values (bytedcli 0.178) grouped by the JWT region each one uses,
 *  measured by minting with every site. Sites not listed keep the default. */
const BYTEDCLI_SITE_REGIONS: Record<BytedcliRegion, readonly string[]> = {
  // The site `i18n` belongs to i18nbd; the i18n region uses i18n-tt.
  i18n: ['i18n-tt', 'eu-ttp', 'eu-ttp-limited', 'eu-ttp-full'],
  // us-ttpbd cannot be minted (auth commands reject it): it is scoped to
  // bmq / apm argos log / cloud-ticket, which all request an i18n-bd JWT.
  i18nbd: ['i18n', 'i18n-bd', 'us-ttpbd'],
  tx: ['us-ttp', 'us-ttp-bdee', 'us-ttp-usts'],
  cn: ['cn'],
};
/** bytedcli's CLOUD_SITE_ALIAS_MAP (identical in 0.173–0.187). Aliases of a
 *  site without a regional token need no entry in the case below. */
const BYTEDCLI_SITE_ALIASES: Readonly<Record<string, string>> = {
  prod: 'cn', online: 'cn', 'sinf-cn': 'cn', boei18n: 'boe', 'boe-i18n': 'boe',
  row: 'i18n-tt', i18ntt: 'i18n-tt', 'tiktok-row': 'i18n-tt',
  usttp: 'us-ttp', 'tx-ttp': 'us-ttp', 'ttp-us': 'us-ttp', 'ttp-us-limited': 'us-ttp',
  usttpbdee: 'us-ttp-bdee', usttpusts: 'us-ttp-usts',
  euttp: 'eu-ttp', 'ttp-eu': 'eu-ttp',
};

/**
 * Who was asked for an identity's regional ByteCloud JWTs. A region with no
 * token means different things depending on that, and the person reading the
 * refusal needs to know which:
 * - `local`: this machine minted from the person's own login and got none
 *   (no access to that partition, or the mint failed this time);
 * - `platform`: the bound platform minted and issued none for that region;
 * - `platform-legacy`: the bound platform does not issue regional tokens at all
 *   (it predates them), so no person can get one there until it is upgraded.
 */
export type BytedcliRegionalJwtSource = 'local' | 'platform' | 'platform-legacy';
const BYTEDCLI_REGIONAL_SOURCE_VAR = 'BOTMUX_IDENTITY_REGIONAL_SOURCE';
const BYTEDCLI_REGIONAL_STATE_VARS: Record<BytedcliRegion, string> = {
  i18n: 'BOTMUX_IDENTITY_REGIONAL_STATE_I18N',
  i18nbd: 'BOTMUX_IDENTITY_REGIONAL_STATE_I18NBD',
  tx: 'BOTMUX_IDENTITY_REGIONAL_STATE_TX',
  cn: 'BOTMUX_IDENTITY_REGIONAL_STATE_CN',
};
const BYTEDCLI_REGIONAL_RETRY_VAR = 'BOTMUX_IDENTITY_REGIONAL_RETRY';
const BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR = 'BOTMUX_IDENTITY_PLATFORM_CREDENTIALS_URL';

/** Accept only a plain http(s) URL without userinfo, query or fragment so a
 *  refusal hint never relays a personal token or one-time OAuth link. */
function safePlatformCredentialsUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}
const BYTEDCLI_REGION_STATE_HINTS: Partial<Record<BytedcliPublishedRegionState, string>> = {
  not_authorized: '发起人尚未授权这个站点，请前往平台凭据页授权后发一条新消息再试。',
  reauth_required: '发起人在这个站点的授权已失效，请前往平台凭据页重新授权后发一条新消息再试。',
  pending: '平台仍在签发这个分区的凭据。',
  failed: '平台本次未能签发这个分区的凭据。',
  retry_exhausted: '本轮这个分区的补票已达上限，请发一条新消息再试；若仍缺票，请检查平台凭据页的站点授权。',
};
const BYTEDCLI_REGIONAL_MISSING_HINTS: Record<BytedcliRegionalJwtSource, string> = {
  local: '本机为发起人签票时没有签到这个分区的票：bytedcli 的登录按站点分开保存，本机的按人授权只登录了默认站点，发起人没在该站点另外登录过就签不出；也可能发起人没有该分区权限，或这次签票失败。可让 bot 改用平台授权（平台凭据页可为海外站点单独授权）。本轮内重试拿不到新票，处理后发一条新消息再试。',
  platform: '平台为发起人签票时没有签出这个分区的票：海外站点要在平台凭据页单独授权，发起人可能还没授权该站点，或该站点授权已失效；也可能这次签票失败。本轮内重试拿不到新票；授权该站点后发一条新消息再试。',
  'platform-legacy': '本机绑定的平台还不签发分区票（需要升级平台），海外分区的 bytedcli 命令暂时无法以发起人身份执行。请联系平台管理员；平台升级后发一条新消息再试。',
};
const BYTEDCLI_REGIONAL_MISSING_DEFAULT_HINT = '请确认发起人有该分区的权限后，发一条新消息再试。';

/** bytedcli's root options that take a value (`ROOT_OPTIONS_WITH_VALUE` in its
 *  root-argv, 0.203), so the command after them can be found. */
const BYTEDCLI_ROOT_OPTIONS_WITH_VALUE = [
  '--jq', '--site', '--network-profile', '--cloud-site', '--auth-site', '--as', '--ai-auth-subject', '--ai-auth-app-key',
  '--bytecloud-user-jwt-file', '--profile', '--vregion', '--vdc', '--socks5-proxy', '--http-proxy',
  '--http-print', '--http-header', '--http-trace-file', '--http-body-limit', '--http-timeout-ms',
  '--http-retry-count', '--http-retry-base-delay-ms', '--http-retry-max-delay-ms',
] as const;
/** Commands that never send the ByteCloud JWT to the site's partition: Codebase
 *  authenticates with the Codebase JWT, Meego with the person's Meego login,
 *  help with nothing. A site set for the whole session (BYTEDCLI_CLOUD_SITE)
 *  must not cost a person without that partition's ticket these commands. */
const BYTEDCLI_REGION_FREE_COMMANDS = ['help', 'codebase', 'meego'] as const;

/**
 * `__botmux_bd_region_free "$@"`: 0 when this invocation does not use the
 * ByteCloud JWT of its site's partition — help or version output, no command
 * at all, or a {@link BYTEDCLI_REGION_FREE_COMMANDS} command. Finds the command
 * the way bytedcli's getFirstCommandArgIndex does. It also marks a Codebase
 * command that was not short-circuited by a help/version flag.
 * Anything it cannot place answers 1, so a missing ticket is refused.
 */
const BYTEDCLI_REGION_FREE_FN: readonly string[] = [
  '__botmux_bd_region_free() {',
  '  __botmux_rf_skip=; __botmux_rf_cmd=; __botmux_rf_codebase=',
  '  for __botmux_rf_a in "$@"; do',
  '    if [ -n "$__botmux_rf_skip" ]; then __botmux_rf_skip=; continue; fi',
  '    case "$__botmux_rf_a" in',
  // Commander reserves --help at every level; past `--` nothing is an option.
  '      --) [ -n "$__botmux_rf_cmd" ] && break; return 1 ;;',
  '      --help|--all-help) return 0 ;;',
  '    esac',
  '    [ -n "$__botmux_rf_cmd" ] && continue',
  '    case "$__botmux_rf_a" in',
  '      -h|--version|-V) return 0 ;;',
  `      ${BYTEDCLI_ROOT_OPTIONS_WITH_VALUE.join('|')}) __botmux_rf_skip=1 ;;`,
  '      --*=*) ;;',
  '      -*) ;;',
  '      *) __botmux_rf_cmd=$__botmux_rf_a ;;',
  '    esac',
  '  done',
  '  [ "$__botmux_rf_cmd" != codebase ] || __botmux_rf_codebase=1',
  '  case "$__botmux_rf_cmd" in',
  `    ''|${BYTEDCLI_REGION_FREE_COMMANDS.join('|')}) return 0 ;;`,
  '  esac',
  '  return 1',
  '}',
];

/** Case pattern matching `site` in any letter case. */
function anyCaseGlob(site: string): string {
  return site.replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
}

/** Shell lines: `case "$<siteVar>"` setting `<jwtVar>` to this identity's
 *  token for that site's region, and `<regionVar>` (when given) to the region. */
function bytedcliSiteRegionCase(siteVar: string, jwtVar?: string, regionVar?: string, stateVar?: string): string[] {
  const cases = (Object.keys(BYTEDCLI_SITE_REGIONS) as BytedcliRegion[]).map(region => {
    const sites = BYTEDCLI_SITE_REGIONS[region];
    const aliases = Object.keys(BYTEDCLI_SITE_ALIASES).filter(alias => sites.includes(BYTEDCLI_SITE_ALIASES[alias]));
    // The `|` alternatives are joined here, as literal text: sh does not read
    // a `|` that comes out of a parameter expansion as a pattern separator.
    const setRegion = regionVar ? `${regionVar}=${region}; ` : '';
    const setJwt = jwtVar ? `${jwtVar}=$${BYTEDCLI_REGIONAL_JWT_VARS[region]}` : ':';
    const setState = stateVar ? ` ${stateVar}=$${BYTEDCLI_REGIONAL_STATE_VARS[region]}` : '';
    return `    ${[...sites, ...aliases].map(anyCaseGlob).join('|')}) ${setRegion}${setJwt}${setState} ;;`;
  });
  return [`  case "$${siteVar}" in`, ...cases, '  esac'];
}

/** Shell lines trimming `$<siteVar>` the way bytedcli does (JS `trim()`, which
 *  also drops Unicode spaces). Stripping every non-site character at either end
 *  covers that trim; a value it over-strips is not a site bytedcli accepts either. */
function bytedcliSiteTrim(siteVar: string): string[] {
  return [
    `  ${siteVar}=\${${siteVar}#"\${${siteVar}%%[[:alnum:]-]*}"}`,
    `  ${siteVar}=\${${siteVar}%"\${${siteVar}##*[[:alnum:]-]}"}`,
  ];
}

/** Resolve the global authentication site from root options, before the first
 * command. A subcommand's own --site is still used for token overrides below. */
function bytedcliGlobalSite(): string[] {
  const rootValueOptions = BYTEDCLI_ROOT_OPTIONS_WITH_VALUE.filter(option => option !== '--site' && option !== '--cloud-site');
  return [
    // The global site: the last --site among the root options, which end at
    // the first command the way bytedcli's getFirstCommandArgIndex finds it.
    '  __botmux_gsite=',
    '  __botmux_next=',
    '  __botmux_skip=',
    '  for __botmux_arg in "$@"; do',
    '    if [ -n "$__botmux_next" ]; then __botmux_gsite=$__botmux_arg; __botmux_next=; continue; fi',
    '    if [ -n "$__botmux_skip" ]; then __botmux_skip=; continue; fi',
    '    case "$__botmux_arg" in',
    '      --) break ;;',
    '      --site|--cloud-site) __botmux_next=1 ;;',
    '      --site=*) __botmux_gsite=${__botmux_arg#--site=} ;;',
    '      --cloud-site=*) __botmux_gsite=${__botmux_arg#--cloud-site=} ;;',
    `      ${rootValueOptions.join('|')}) __botmux_skip=1 ;;`,
    '      -*) ;;',
    '      *) break ;;',
    '    esac',
    '  done',
    '  if [ -z "$__botmux_gsite" ]; then __botmux_gsite=${BYTEDCLI_CLOUD_SITE:-}; fi',
    ...bytedcliSiteTrim('__botmux_gsite'),
  ];
}

/** The last --site anywhere still controls token selection for commands whose
 * subcommand authenticates against its own site. Arguments are only read. */
function bytedcliSelectedSite(): string[] {
  return [
    '  __botmux_site=',
    '  __botmux_next=',
    '  for __botmux_arg in "$@"; do',
    '    if [ -n "$__botmux_next" ]; then __botmux_site=$__botmux_arg; __botmux_next=; continue; fi',
    '    case "$__botmux_arg" in',
    '      --) break ;;',
    '      --site|--cloud-site) __botmux_next=1 ;;',
    '      --site=*) __botmux_site=${__botmux_arg#--site=} ;;',
    '      --cloud-site=*) __botmux_site=${__botmux_arg#--cloud-site=} ;;',
    '    esac',
    '  done',
    '  if [ -z "$__botmux_site" ]; then __botmux_site=${BYTEDCLI_CLOUD_SITE:-}; fi',
    ...bytedcliSiteTrim('__botmux_site'),
  ];
}

/** Refuse a missing global partition and then select the token. */
function bytedcliRegionalSelection(): string[] {
  const hints = (Object.keys(BYTEDCLI_REGIONAL_MISSING_HINTS) as BytedcliRegionalJwtSource[]).map(source =>
    `      ${source}) __botmux_hint=${shellSingleQuote(BYTEDCLI_REGIONAL_MISSING_HINTS[source])} ;;`);
  const stateHints = Object.entries(BYTEDCLI_REGION_STATE_HINTS).map(([state, hint]) =>
    `      ${state}) __botmux_hint=${shellSingleQuote(hint)} ;;`);
  const retryHint = '可稍等后重试本命令。若持续失败，请发一条新消息再试。';
  return [
    '  __botmux_region=',
    '  __botmux_state=',
    '  __botmux_regional=',
    ...bytedcliSiteRegionCase('__botmux_gsite', '__botmux_regional', '__botmux_region', '__botmux_state'),
    '  if [ -n "$__botmux_region" ] && [ -z "$__botmux_regional" ] && ! __botmux_bd_region_free "$@"; then',
    `    case "$${BYTEDCLI_REGIONAL_SOURCE_VAR}" in`,
    ...hints,
    `      *) __botmux_hint=${shellSingleQuote(BYTEDCLI_REGIONAL_MISSING_DEFAULT_HINT)} ;;`,
    '    esac',
    '    case "$__botmux_state" in',
    ...stateHints,
    '    esac',
    '    case "$__botmux_state" in',
    '      not_authorized|reauth_required|retry_exhausted) ;;',
    `      pending|failed) if [ -n "$${BYTEDCLI_REGIONAL_RETRY_VAR}" ] && [ "$__botmux_region" != cn ]; then`,
    `        __botmux_hint="$__botmux_hint"${shellSingleQuote(retryHint)}`,
    '      else',
    `        __botmux_hint="$__botmux_hint"${shellSingleQuote('请稍等后发一条新消息再试。')}`,
    '      fi ;;',
    `      *) if [ -n "$${BYTEDCLI_REGIONAL_RETRY_VAR}" ] && [ "$__botmux_region" != cn ]; then`,
    `        __botmux_hint=${shellSingleQuote('平台本次没有返回该分区的票。' + retryHint + '若仍缺这张票，请在平台凭据页确认该站点授权。')}`,
    '      fi ;;',
    '    esac',
    `    if [ -n "$${BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR}" ]; then`,
    `      case "$__botmux_state:$${BYTEDCLI_REGIONAL_SOURCE_VAR}" in`,
    '        pending:*|failed:*|*:local|*:platform-legacy) ;;',
    `        *) __botmux_hint="$__botmux_hint"${shellSingleQuote(' 平台凭据页：')}"$${BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR}" ;;`,
    '      esac',
    '    fi',
    // printf's format carries no prose: the site is the caller's argument.
    "    printf '%s%s%s%s%s%s%s\\n' "
      + `${shellSingleQuote('botmux: bytedcli 这次调用的站点 ')} "$__botmux_gsite" `
      + `${shellSingleQuote(' 属于 ')} "$__botmux_region" `
      + `${shellSingleQuote(' 分区，需要发起人在该分区的 ByteCloud JWT，但本轮发起人身份里没有这张票，命令未执行。botmux 不会拿默认分区的票去请求 ')} "$__botmux_region" `
      + `${shellSingleQuote(' 分区（那只会被对方以 401 / 未登录拒绝）。')} >&2`,
    `    printf '%s\\n' "$__botmux_hint" '[reason=regional_jwt_missing]' >&2`,
    `    exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '  fi',
    '  __botmux_regional=',
    ...bytedcliSiteRegionCase('__botmux_site', '__botmux_regional'),
    // Once the fallback was selected, a concurrent publication that gains a
    // regional JWT must not replace the default ticket we actually resolved.
    '  if [ -n "$__botmux_regional" ] && [ "$__botmux_followup_region" != default ]; then BYTEDCLI_USER_CLOUD_JWT=$__botmux_regional; fi',
    `  unset __botmux_site __botmux_gsite __botmux_next __botmux_skip __botmux_arg __botmux_region __botmux_regional __botmux_state __botmux_requested_region __botmux_codebase __botmux_global_region __botmux_selected_region __botmux_global_regional __botmux_followup_region ${BYTEDCLI_REGIONAL_SOURCE_VAR} ${BYTEDCLI_REGIONAL_RETRY_VAR} ${BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR} ${Object.values(BYTEDCLI_REGIONAL_JWT_VARS).join(' ')} ${Object.values(BYTEDCLI_REGIONAL_STATE_VARS).join(' ')}`,
  ];
}

/**
 * Values must survive `.` (source) in `/bin/sh` unchanged.
 *
 * A single-quoted shell word is fully literal apart from the quote itself, so
 * escaping `'` is the whole job. Newlines and `$` are safe inside it. We reject
 * rather than sanitize: a credential we had to alter to make safe is a
 * credential that will not work, and a silent truncation would surface much
 * later as a baffling auth failure.
 */
function shellSingleQuote(value: string): string {
  if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
    throw new Error('[cli-identity] credential value contains a line break or NUL');
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Render the `.env` body a wrapper will source. */
export function renderIdentityEnv(identity: CliIdentity): string {
  const pairs: Array<[string, string]> = [];
  if ('mode' in identity && identity.mode === 'denied') {
    pairs.push([MODE_VAR, 'denied'], [DENY_MSG_VAR, identity.message]);
  } else if ('mode' in identity && identity.mode === 'bot') {
    pairs.push(
      [MODE_VAR, 'bot'],
      ['LARKSUITE_CLI_APP_ID', identity.appId],
      ['LARKSUITE_CLI_APP_SECRET', identity.appSecret],
    );
  } else if ('mode' in identity && identity.mode === 'user-home') {
    // Device-code identity: the child lark-cli resolves config/creds from this
    // HOME. HOME is exported (not APP_ID/TOKEN), so no credential text is in the
    // identity file at all.
    pairs.push([MODE_VAR, 'user-home'], [HOME_VAR, identity.home]);
  } else if (identity.tool === 'lark-cli') {
    pairs.push(
      [MODE_VAR, 'user'],
      ['LARKSUITE_CLI_APP_ID', identity.appId],
      ['LARKSUITE_CLI_USER_ACCESS_TOKEN', identity.userAccessToken],
    );
  } else if (identity.tool === CODEBASE_COMPANION_TOOL) {
    pairs.push([MODE_VAR, 'user'], ['CODEBASE_CLI_USER_JWT', identity.codeJwt]);
    if (identity.home) pairs.push([HOME_VAR, identity.home]);
  } else if (identity.tool === BITSCLI_COMPANION_TOOL) {
    pairs.push([MODE_VAR, 'user'], ['AIME_USER_CLOUD_JWT', identity.cloudJwt], ['CLOUD_JWT', identity.cloudJwt],
      ['BYTEDCLI_USER_CLOUD_JWT', identity.cloudJwt]);
    if (identity.codeJwt) pairs.push(['CODEBASE_CLI_USER_JWT', identity.codeJwt]);
    if (identity.webhookUsername) pairs.push(['USER', identity.webhookUsername], ['USERNAME', identity.webhookUsername]);
    if (identity.home) pairs.push([HOME_VAR, identity.home]);
  } else {
    pairs.push([MODE_VAR, 'user']);
    if (identity.cloudJwt) pairs.push(['BYTEDCLI_USER_CLOUD_JWT', identity.cloudJwt]);
    if (identity.codeJwt) pairs.push(['BYTEDCLI_USER_CODE_JWT', identity.codeJwt]);
    if (!identity.regionalCloudJwts?.cn && jwtClaims(identity.cloudJwt)?.region === 'cn') {
      pairs.push([BYTEDCLI_REGIONAL_JWT_VARS.cn, identity.cloudJwt]);
    }
    for (const [region, jwt] of Object.entries(identity.regionalCloudJwts ?? {})) {
      const key = BYTEDCLI_REGIONAL_JWT_VARS[region as BytedcliRegion];
      if (key && jwt) pairs.push([key, jwt]);
    }
    if (identity.regionalCloudJwtSource) pairs.push([BYTEDCLI_REGIONAL_SOURCE_VAR, identity.regionalCloudJwtSource]);
    if (identity.retryRegionalCloudJwts) pairs.push([BYTEDCLI_REGIONAL_RETRY_VAR, '1']);
    for (const [region, state] of Object.entries(identity.regionalCloudJwtStates ?? {})) {
      const key = BYTEDCLI_REGIONAL_STATE_VARS[region as BytedcliRegion];
      if (key && state) pairs.push([key, state]);
    }
    const platformCredentialsUrl = safePlatformCredentialsUrl(identity.platformCredentialsUrl);
    if (platformCredentialsUrl) pairs.push([BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR, platformCredentialsUrl]);
    // Same variable the lark-cli device-code identity uses: the wrapper scopes
    // HOME to this exec only (see renderIdentityWrapper).
    if (identity.home) pairs.push([HOME_VAR, identity.home]);
    if (identity.meegoHome) pairs.push([MEEGO_HOME_VAR, identity.meegoHome]);
    if (identity.meegoHome && identity.meegoConsentRequired) pairs.push([MEEGO_CONSENT_VAR, 'required']);
  }
  if (identity.turnId) pairs.push([TURN_VAR, identity.turnId]);
  if (isUnattendedIdentityTurnId(identity.turnId)) pairs.push([UNATTENDED_VAR, '1']);
  if ('openId' in identity && identity.openId) pairs.push([OPEN_ID_VAR, identity.openId]);
  const header = '# botmux trigger-user identity — rewritten each turn, do not edit\n';
  return header + pairs.map(([k, v]) => `${k}=${quoteFor(k, v)}`).join('\n') + '\n';
}

const SNAPSHOT_EPOCH_KEYS = ['BOTMUX_IDENTITY_AUTH_EPOCH_PATH', 'BOTMUX_IDENTITY_AUTH_EPOCH',
  'BOTMUX_IDENTITY_PERSON_EPOCH_PATH', 'BOTMUX_IDENTITY_PERSON_EPOCH'] as const;

/** Single-file identities carry only revocation metadata in addition to their
 * existing env. Directory binds let another daemon's atomic epoch write retire
 * an old snapshot without needing access to that daemon's session data dir. */
function captureSingleIdentityEpochStamp(identity: CliIdentity): string {
  if (!('openId' in identity) || !isUsableOpenId(identity.openId)
    || ('mode' in identity && identity.mode === 'denied')) return '';
  const keys = [identity.openId, personOf(identity.openId)?.unionId].filter((key): key is string => !!key);
  const before = keys.map(key => readCliAuthEpoch(key));
  const stamps = keys.map(captureCliAuthEpochFile);
  if (stamps.some((stamp, index) => stamp.epoch !== before[index])) throw new Error('cli_authorization_changed');
  return stamps.map((stamp, index) =>
    `${SNAPSHOT_EPOCH_KEYS[index * 2]}=${shellSingleQuote(stamp.path)}\n${SNAPSHOT_EPOCH_KEYS[index * 2 + 1]}=${shellSingleQuote(String(stamp.epoch))}\n`).join('');
}

/** The deny message is prose and legitimately spans lines; a credential never
 *  does, and one containing a newline means something upstream is wrong. */
function quoteFor(key: string, value: string): string {
  return key === DENY_MSG_VAR ? shellSingleQuoteMultiline(value) : shellSingleQuote(value);
}

function shellSingleQuoteMultiline(value: string): string {
  if (value.includes('\0')) throw new Error('[cli-identity] message contains NUL');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Per-person bytedcli HOME for one session: `<session temp>/identity-home/
 * bytedcli/<hash>`. The session temp dir is already the CLI's writable scratch
 * and is removed when the session closes, so nothing outlives the session and
 * no long-lived login is exposed — the daemon-side `bytedcli-home/<open_id>`
 * holding the person's login stays where the sandbox cannot see it.
 *
 * Named by realpath: a sandbox binds the scratch by its canonical path and
 * does not recreate a symlinked home (`/home/u` -> `/data00/home/u`). A lexical
 * path there resolves into the sandbox's private tmpfs root, where `mkdir -p`
 * succeeds and every write silently vanishes with the namespace. Outside a
 * sandbox the canonical form names the same directory.
 *
 * What the per-person split is, and is not: it decides which directory one
 * exec writes into and lets the session's cleanup take it all away. It is NOT
 * a boundary between people within a session — the directories share the
 * session's uid and the CLI can read and write the whole scratch. Keep
 * long-lived or secret credentials out of it.
 *
 * Without an open_id (not expected for a granted identity) the session itself
 * keys the directory, so it stays one stable directory instead of one per turn.
 * Such a directory name no longer says whose it is; that is intended for a
 * fallback that cannot tell people apart anyway, not a bug to "fix" back.
 *
 * Both publication paths (writeSessionIdentity and refreshSessionIdentity,
 * which re-enters it) compute the path here, so they always agree.
 *
 * The path is spelled through the short alias when that layout is in place and
 * through the cache root when it is not; see {@link bytedcliHomeRoot}.
 *
 * This function is a pure path computation on purpose — it is exported and read
 * by callers that must not create directories (tests, the identity readers).
 * Installing the layout and choosing the fallback are the publisher's job.
 */
export function bytedcliTurnHome(
  sessionDataDir: string,
  sessionId: string,
  identity: Pick<BytedCliIdentity, 'openId' | 'turnId'>,
): string {
  return bytedcliHomeFromBase(sessionTempDir(sessionDataDir, sessionId), sessionId, identity);
}

/**
 * The per-person HOME under a given session scratch `base`.
 *
 * The single place the layout `<base>/identity-home/bytedcli/<digest>` is
 * spelled. `base` is the only thing the two callers disagree about —
 * {@link bytedcliTurnHome} passes the plain scratch, {@link publishedIdentityShape}
 * passes whatever {@link bytedcliHomeRoot} settled on — so keeping the join in
 * one function is what stops the published path from drifting away from the one
 * the tests pin. That drift would be a security regression, not a cosmetic one:
 * this is the boundary between the short alias and the cache root.
 */
function bytedcliHomeFromBase(
  base: string,
  sessionId: string,
  identity: Pick<BytedCliIdentity, 'openId' | 'turnId'>,
): string {
  return canonicalPathNearest(join(base, 'identity-home', 'bytedcli', bytedcliHomeDigest(sessionId, identity)));
}

/** Stored authorizations share a per-person HOME. Webhook credentials get a fresh HOME per request. */
function bytedcliHomeDigest(sessionId: string, identity: Pick<BytedCliIdentity, 'openId' | 'turnId'>): string {
  const key = identity.turnId && isWebhookCredentialTurn(identity.turnId) ? `webhook:${identity.turnId}`
    : identity.openId ? `open_id:${identity.openId}` : `session:${sessionId}`;
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * The session-scratch base a published bytedcli HOME is placed under, after
 * putting the short alias in place.
 *
 * Failing to install the layout does NOT fail the publication. The alias is a
 * path-length optimisation, not a prerequisite for the identity being applied;
 * refusing to publish someone's credential because a scratch alias could not be
 * installed would turn a cosmetic problem into "this person cannot run the CLI
 * at all".
 *
 * The fallback is the CACHE-ROOT spelling, never the lexical `<hub>/...` one. A
 * failed layout means an ancestor is a link this code did not create (a hub
 * symlinked at `/tmp/bm<uid>` pointing into a directory someone else controls);
 * the executor then runs `mkdir -p` on whatever is published, and `mkdir -p`
 * follows links. Publishing the lexical hub path would therefore create and fill
 * that foreign tree — measured: the wrapper exited 0 and left 7 entries in it.
 * Going through the cache root cannot lead there: it is under the user's HOME.
 */
function bytedcliHomeRoot(sessionDataDir: string, sessionId: string): string {
  try {
    ensureSessionTempLayout();
    return sessionTempDir(sessionDataDir, sessionId);
  } catch (error) {
    // Only reachable when the hub is not ours to fix (foreign owner, a symlink
    // planted at it); the session's exec reports it on its own terms.
    logger.warn(`[cli-identity] session temp layout unavailable, publishing the cache-root HOME: ${
      error instanceof Error ? error.message : String(error)}`);
    return sessionTempDirWithoutAlias(sessionDataDir, sessionId);
  }
}

/** Path only: the wrapper creates the directory at exec time, inside the
 *  session scratch the worker has already created and the sandbox binds.
 *
 *  This is the enrichment point that touches the filesystem: it installs the
 *  short-alias layout (or falls back to the cache-root spelling) and only then
 *  computes the path, so the published HOME is the short one and the executor is
 *  never the first writer of the layout. See {@link bytedcliHomeRoot}. */
export function publishedIdentityShape(sessionDataDir: string, sessionId: string, identity: BytedCliIdentity): BytedCliIdentity;
export function publishedIdentityShape(sessionDataDir: string, sessionId: string, identity: CliIdentity): CliIdentity;
export function publishedIdentityShape(sessionDataDir: string, sessionId: string, identity: CliIdentity): CliIdentity {
  if (identity.tool !== 'bytedcli' || 'mode' in identity) return identity;
  if (identity.home) return identity;
  if (identity.turnId?.startsWith('background:')) {
    return { ...identity, home: ensureBackgroundJobHome(identity.turnId.slice('background:'.length)) };
  }
  const base = bytedcliHomeRoot(sessionDataDir, sessionId);
  return { ...identity, home: bytedcliHomeFromBase(base, sessionId, identity) };
}

/** Created here, on the host, so a session that can see the directory can use
 *  it and one that cannot (a sandbox masks it) is told so by its absence. A
 *  failure only costs this turn the shared Meego login, never the identity. */
export function meegoStoreShape(openId: string | undefined, appId: string): Pick<BytedCliIdentity, 'meegoHome' | 'meegoConsentRequired'> {
  if (!isUsableOpenId(openId)) return {};
  try {
    const meegoHome = ensureMeegoStore(openId);
    return sharedLoginConsented(appId, openId) ? { meegoHome } : { meegoHome, meegoConsentRequired: true };
  } catch (error) {
    logger.warn(`[cli-identity] Meego store unavailable, publishing without it: ${
      error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

/**
 * Publish the identity in force for a turn.
 *
 * In the proven model the rendered env body stays in daemon memory (see
 * {@link rememberProvenIdentityContent}); no token touches disk. In the
 * single-snapshot model it is written to the one per-tool file and atomically
 * replaces whatever the previous turn left there.
 *
 * 0600 because the file holds a live token, and the containing dir is 0700.
 * Written atomically: a CLI invocation that lands mid-write must read either the
 * previous identity or the new one, never a half-written token that would fail
 * with a confusing error.
 */
export function writeSessionIdentity(
  sessionDataDir: string,
  sessionId: string,
  published: CliIdentity,
  model: IdentityStorageModel,
): string {
  if (published.tool !== 'lark-cli' && bytecloudExportBlocked(sessionDataDir, sessionId)) {
    throw new Error('ByteCloud credential export is unavailable for a strict session');
  }
  const identity = publishedIdentityShape(sessionDataDir, sessionId, published);
  // The primary and its companions carry the SAME authority snapshot. A
  // revocation between their writes must retire all of the old credentials.
  const epochStamp = model === 'proven' ? '' : captureSingleIdentityEpochStamp(identity);
  const body = renderIdentityEnv(identity) + epochStamp;
  const path = sessionIdentityPath(sessionDataDir, sessionId, identity.tool, identity.turnId);
  if (model === 'proven') {
    if (!identity.turnId) throw new Error('[cli-identity] proven identity requires a turn id');
    const revocationFence = isDeniedIdentity(identity)
      ? undefined
      : captureProvenRevocationFence('openId' in identity ? identity.openId : undefined);
    rememberProvenIdentityContent(sessionDataDir, sessionId, identity.turnId, identity.tool, body, revocationFence);
    // Companion mirror for the Codebase and Bits CLIs: keep memory and disk
    // branches in agreement whenever bytedcli publishes, so they never disagree.
    // All companions share the primary's immutable revocation fence so a
    // concurrent /logout all retires every tool of this publication together.
    if (identity.tool === 'bytedcli') {
      for (const companion of companionsOf(identity)) {
        rememberProvenIdentityContent(
          sessionDataDir,
          sessionId,
          identity.turnId,
          companion.tool,
          renderIdentityEnv(companion),
          revocationFence,
        );
      }
    }
    return path;
  }
  const singlePath = join(sessionIdentityDataDir(sessionDataDir, sessionId), `${identity.tool}.env`);
  mkdirSync(dirname(singlePath), { recursive: true, mode: 0o700 });
  atomicWritePrivateSync(singlePath, body, 0o600);
  // Companions: every bytedcli publication (grant OR refusal) is mirrored for
  // the Codebase and Bits CLIs, so they can never disagree about whose turn it
  // is. Files cannot be committed atomically; if a mirror fails, take the
  // bytedcli file and all companion files down with it rather than leave a
  // granted primary or partial companion next to a stale identity (an absent
  // file is a refusal for every wrapper).
  if (identity.tool === 'bytedcli') {
    try {
      for (const companion of companionsOf(identity)) {
        atomicWritePrivateSync(
          sessionIdentityPath(sessionDataDir, sessionId, companion.tool),
          renderIdentityEnv(companion) + epochStamp,
          0o600,
        );
      }
    } catch (e) {
      try { rmSync(singlePath, { force: true }); } catch { /* best-effort */ }
      for (const companionTool of COMPANION_TOOLS) {
        try { rmSync(sessionIdentityPath(sessionDataDir, sessionId, companionTool), { force: true }); }
        catch { /* best-effort */ }
      }
      throw e;
    }
  }
  return singlePath;
}

/** Whether a published identity for the turn/tool still exists, in the model's
 *  store. Distinguishes "material missing" (a terminal condition for an auth
 *  poll) from "live turn not active yet" (which keeps the poll pending). */
export function sessionIdentityMaterialPresent(
  sessionDataDir: string,
  sessionId: string,
  tool: IdentityTool,
  turnId: string,
  model: IdentityStorageModel,
): boolean {
  if (model === 'proven') return recallProvenIdentityContent(sessionDataDir, sessionId, turnId, tool) !== undefined;
  return existsSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), `${tool}.env`));
}

function isDeniedIdentity(identity: CliIdentity): identity is DeniedIdentity {
  return 'mode' in identity && identity.mode === 'denied';
}

/** The codebase identity implied by a bytedcli one. A bytedcli grant without a
 *  Codebase JWT (the mint is best-effort) refuses codebase rather than letting
 *  it fall back to the machine's own Codebase login. */
export function codebaseCompanionOf(identity: BytedCliIdentity | DeniedIdentity): CodebaseCliIdentity | DeniedIdentity {
  const turn = identity.turnId ? { turnId: identity.turnId } : {};
  if (isDeniedIdentity(identity)) {
    return { tool: CODEBASE_COMPANION_TOOL, mode: 'denied', message: identity.message, ...(identity.openId ? { openId: identity.openId } : {}), ...turn };
  }
  if (!identity.codeJwt) {
    return {
      tool: CODEBASE_COMPANION_TOOL,
      mode: 'denied',
      ...turn,
      ...(identity.openId ? { openId: identity.openId } : {}),
      message: 'botmux: ByteCloud 已授权，但本轮未能换取 Codebase 身份（Codebase JWT），codebase 命令未执行；请稍后重试，不会改用机器自己的 Codebase 登录。',
    };
  }
  return {
    tool: CODEBASE_COMPANION_TOOL,
    codeJwt: identity.codeJwt,
    ...(identity.home ? { home: identity.home } : {}),
    ...turn,
    ...(identity.openId ? { openId: identity.openId } : {}),
  };
}

/** Bits CLI identity implied by a bytedcli one: the same ByteCloud JWT. */
export function bitscliCompanionOf(identity: BytedCliIdentity | DeniedIdentity): BitscliIdentity | DeniedIdentity {
  const turn = identity.turnId ? { turnId: identity.turnId } : {};
  if (isDeniedIdentity(identity)) {
    return { tool: BITSCLI_COMPANION_TOOL, mode: 'denied', message: identity.message, ...(identity.openId ? { openId: identity.openId } : {}), ...turn };
  }
  return {
    tool: BITSCLI_COMPANION_TOOL,
    cloudJwt: identity.cloudJwt,
    ...(identity.codeJwt ? { codeJwt: identity.codeJwt } : {}),
    ...(identity.home ? { home: identity.home } : {}),
    ...turn,
    ...(identity.openId ? { openId: identity.openId } : {}),
  };
}

function companionsOf(identity: BytedCliIdentity | DeniedIdentity) {
  if (!isDeniedIdentity(identity) && identity.meegoOnly) return [];
  return [codebaseCompanionOf(identity), bitscliCompanionOf(identity)];
}

export function refreshSessionIdentity(
  sessionDataDir: string,
  sessionId: string,
  identity: CliIdentity & { turnId: string },
  model: IdentityStorageModel,
): boolean {
  const turnLine = `${TURN_VAR}=${quoteFor(TURN_VAR, identity.turnId)}`;
  const openId = 'openId' in identity ? identity.openId : undefined;
  try {
    // Match the TURN line by line, not by suffix: renderIdentityEnv appends the
    // OPEN_ID line after TURN for every principal-stamped identity, so
    // `endsWith(TURN=…)` is false for exactly the files this feature produces.
    const previous = model === 'proven'
      ? recallProvenIdentityContent(sessionDataDir, sessionId, identity.turnId, identity.tool)
      : readFileSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), `${identity.tool}.env`), 'utf8');
    if (previous === undefined) return false;
    const lines = previous.split('\n');
    if (!lines.includes(turnLine)) return false;
    // Incidental consistency: a file already stamped for one principal must not
    // be refreshed into another principal's token. An UNSTAMPED file (the
    // first-authorization denial, or a pre-binding credential) is not evidence
    // of a mismatch and is allowed through — that is the path that just
    // completed the device grant.
    const stamped = lines.find(line => line.startsWith(`${OPEN_ID_VAR}=`));
    if (stamped && stamped !== `${OPEN_ID_VAR}=${quoteFor(OPEN_ID_VAR, openId ?? '')}`) return false;
    // Proven content is addressed by execution proof, so the live turn marker
    // only has to still name this identity turn. The single-snapshot model
    // compares its first line (envelope turn), as before.
    const active = readFileSync(sessionActiveTurnPath(sessionDataDir, sessionId), 'utf8').split('\n');
    if (model === 'proven') {
      if ((active[3] ?? active[0]) !== identity.turnId) return false;
    } else if ((active[0] ?? '').trim() !== identity.turnId) {
      return false;
    }
  } catch {
    return false;
  }
  writeSessionIdentity(sessionDataDir, sessionId, identity, model);
  return true;
}

/**
 * Remove one turn's tool identity, or every snapshot for that tool at teardown.
 */
export function clearSessionIdentity(
  sessionDataDir: string,
  sessionId: string,
  tool: IdentityTool,
  turnId: string | undefined,
  model: IdentityStorageModel,
): void {
  if (model === 'proven') {
    forgetProvenIdentityContent(sessionDataDir, sessionId, turnId, tool);
    // The companions live and die with bytedcli's in-memory identity.
    if (tool === 'bytedcli') {
      forgetProvenIdentityContent(sessionDataDir, sessionId, turnId, CODEBASE_COMPANION_TOOL);
      forgetProvenIdentityContent(sessionDataDir, sessionId, turnId, BITSCLI_COMPANION_TOOL);
    }
    return;
  }
  try { rmSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), `${tool}.env`), { force: true }); }
  catch { /* best-effort: absence is the desired state */ }
  // The companions live and die with bytedcli's on-disk identity.
  if (tool === 'bytedcli') {
    clearSessionIdentity(sessionDataDir, sessionId, CODEBASE_COMPANION_TOOL, turnId, model);
    clearSessionIdentity(sessionDataDir, sessionId, BITSCLI_COMPANION_TOOL, turnId, model);
  }
  if (turnId) return;
  const turnsDir = join(sessionIdentityDataDir(sessionDataDir, sessionId), 'turns');
  try {
    for (const entry of readdirSync(turnsDir)) {
      rmSync(join(turnsDir, entry, `${tool}.env`), { force: true });
    }
  } catch { /* best-effort: absence is the desired state */ }
  // Before #1543 identities lived directly under cli-identity/. Upgraded
  // sessions no longer read or overwrite those files, so remove the exact
  // legacy path as well instead of leaving a live token behind indefinitely.
  try {
    rmSync(
      join(sessionIdentityDir(sessionDataDir), `${assertSafeSegment(sessionId)}.${tool}.env`),
      { force: true },
    );
  } catch { /* best-effort: absence is the desired state */ }
}

/** Capture the exact identity body an asynchronous publication may later retire. */
export function readSessionIdentityBodyForInvalidation(
  sessionDataDir: string,
  sessionId: string,
  tool: IdentityTool,
  turnId: string | undefined,
  model: IdentityStorageModel,
): string | undefined {
  if (model === 'proven') return recallProvenIdentityContent(sessionDataDir, sessionId, turnId ?? '', tool);
  try { return readFileSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), `${tool}.env`), 'utf8'); }
  catch { return undefined; }
}

/** Clear only if no newer publication replaced the captured body. The read and
 * delete are synchronous, so another async publication cannot interleave here. */
export function clearSessionIdentityIfUnchanged(
  sessionDataDir: string,
  sessionId: string,
  tool: IdentityTool,
  turnId: string | undefined,
  model: IdentityStorageModel,
  expectedBody: string | undefined,
): boolean {
  const current = readSessionIdentityBodyForInvalidation(sessionDataDir, sessionId, tool, turnId, model);
  if (current !== expectedBody) return false;
  clearSessionIdentity(sessionDataDir, sessionId, tool, turnId, model);
  return true;
}

/** Drop every identity for a session (teardown). Proven contents are memory
 *  only; single-snapshot files and any on-disk leftovers from an older layout
 *  are removed as well. */
export function clearAllSessionIdentities(sessionDataDir: string, sessionId: string): void {
  forgetBytedcliSessionPolicyReader(sessionDataDir, sessionId);
  clearLarkToolDelegations(sessionDataDir, sessionId);
  clearOwnerReadTurnDelegations(sessionDataDir, sessionId);
  forgetProvenIdentityContent(sessionDataDir, sessionId);
  for (const tool of Object.keys(IDENTITY_ENV_KEYS) as TriggerUserAuthTool[]) {
    try { rmSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), `${tool}.env`), { force: true }); }
    catch { /* best-effort: absence is the desired state */ }
    try {
      rmSync(
        join(sessionIdentityDir(sessionDataDir), `${assertSafeSegment(sessionId)}.${tool}.env`),
        { force: true },
      );
    } catch { /* best-effort: absence is the desired state */ }
  }
  try { rmSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), 'turns'), { recursive: true, force: true }); }
  catch { /* best-effort: absence is the desired state */ }
  for (const name of ['turn', 'turn.json', IDENTITY_LAYOUT_FILE]) {
    try { rmSync(join(sessionIdentityDataDir(sessionDataDir, sessionId), name), { force: true }); }
    catch { /* best-effort: absence is the desired state */ }
  }
  try {
    rmSync(
      join(sessionIdentityDir(sessionDataDir), `${assertSafeSegment(sessionId)}.turn`),
      { force: true },
    );
  } catch { /* best-effort: absence is the desired state */ }
}

/** Second line of every wrapper {@link renderIdentityWrapper} writes. Also what
 *  marks a file in the bin dir as ours to remove. */
const IDENTITY_WRAPPER_MARKER = '# botmux trigger-user identity wrapper — generated, do not edit.';
/** Every identity tool, derived from the exhaustive map so a new tool cannot be
 *  left out of stale-wrapper cleanup. */
const ALL_IDENTITY_TOOLS = Object.keys(IDENTITY_ENV_KEYS) as IdentityTool[];

/**
 * The wrapper script for one tool.
 *
 * Design constraints, each learned the hard way elsewhere in this codebase:
 *
 *  - `exec` so signals and the exit code pass straight through.
 *  - Absolute path to the real binary: the wrapper shadows the tool's own name
 *    on `PATH`, so resolving by name again would re-enter this script forever.
 *  - `BOTMUX_SESSION_ID` / `SESSION_DATA_DIR` come from the session env the
 *    worker already injects; the wrapper is identical for every session, so
 *    nothing needs rewriting when sessions come and go.
 *  - **A missing or unrecognized identity denies the command.** The earlier
 *    version exec'd the tool anyway, on the belief that no env means "run as
 *    the bot". It does not: lark-cli then resolves the operator's on-disk
 *    login and acts as *that person* — the machine account this whole feature
 *    exists to stop. So absence is refusal, and running as the bot is
 *    something the daemon must ask for explicitly (`mode=bot`).
 *
 * Two identity models (see {@link IdentityStorageModel}):
 *
 *  - `proven`: a helper process proves THIS process tree belongs to the turn
 *    now executing over the daemon loopback channel, and prints the identity
 *    env assignments themselves. The wrapper `eval`s them directly — no
 *    identity file is read or selected, so a same-uid agent cannot redirect
 *    the choice at another queued turn and no token rests on disk to read.
 *  - `single` (paths without that channel): the legacy layout — one per-tool
 *    file the daemon overwrites (or removes) on every turn, plus the live
 *    turn marker used for the tail-of-turn mismatch refusal.
 */
/**
 * The one scan of the wrapped CLI's argv, run once at the top of the wrapper.
 * Sets __botmux_sc_w1 / _w2 (first two operands), _login (a `login` operand that
 * is the first operand or comes right after an `auth` or `meego` operand,
 * whatever options sit between them), _help (some argument is a help/version
 * flag that cannot be the value of the option before it) and _unknown (an
 * option whose arity is not known: whether the next word is its value cannot be
 * told, so callers treat the call as governed, and a following `login` still
 * counts as an operand). An unknown option only matters for routing while the
 * first operand is unresolved. The option lists are bytedcli's global options
 * ({@link BYTEDCLI_ROOT_OPTIONS_WITH_VALUE}) plus `--tenant` (meego) and
 * bitscli's `--session-id`; after `--` every word is an operand.
 */
const BYTEDCLI_SCAN_FN: readonly string[] = [
  '__botmux_scan() {',
  '  __botmux_sc_w1=; __botmux_sc_w2=; __botmux_sc_skip=; __botmux_sc_login=; __botmux_sc_websess=; __botmux_sc_help=; __botmux_sc_unknown=; __botmux_sc_end=; __botmux_sc_prev=; __botmux_sc_opt=',
  '  for __botmux_sc_a in "$@"; do',
  '    __botmux_sc_optprev=$__botmux_sc_opt; __botmux_sc_opt=',
  '    if [ -n "$__botmux_sc_skip" ]; then __botmux_sc_skip=; continue; fi',
  '    if [ -z "$__botmux_sc_end" ]; then',
  '      case "$__botmux_sc_a" in',
  '        --) __botmux_sc_end=1; continue ;;',
  `        ${[...BYTEDCLI_ROOT_OPTIONS_WITH_VALUE, '--tenant', '--session-id'].join('|')}) __botmux_sc_skip=1; continue ;;`,
  '        -h|--help|-V|--version) [ -n "$__botmux_sc_optprev" ] || __botmux_sc_help=1; continue ;;',
  '        -d|--debug|-j|--json|-json|-v|--verbose|--nomask|--yes|--color|--no-color|--tls1.2|--http-debug|--no-auto-upgrade|--all-help) continue ;;',
  '        -[dhjvV][dhjvV]*) case "$__botmux_sc_a" in *[hV]*) [ -n "$__botmux_sc_optprev" ] || __botmux_sc_help=1 ;; esac; continue ;;',
  // `--session[=…]` / `--session-method[=…]` make `auth login` the browser-session login, not the ByteCloud one (`--session-id` is another option).
  '        --session-method) __botmux_sc_websess=1; __botmux_sc_skip=1; continue ;;',
  '        --session|--session=*|--session-method=*) __botmux_sc_websess=1; continue ;;',
  '        --*=*) continue ;;',
  '        -?*) [ -n "$__botmux_sc_w1" ] || __botmux_sc_unknown=1; __botmux_sc_opt=1; continue ;;',
  '      esac',
  '    fi',
  '    if [ "$__botmux_sc_a" = login ] && { [ -z "$__botmux_sc_prev" ] || [ "$__botmux_sc_prev" = auth ] || [ "$__botmux_sc_prev" = meego ]; }; then __botmux_sc_login=1; fi',
  '    __botmux_sc_prev=$__botmux_sc_a',
  '    if [ -z "$__botmux_sc_w1" ]; then __botmux_sc_w1=$__botmux_sc_a; elif [ -z "$__botmux_sc_w2" ]; then __botmux_sc_w2=$__botmux_sc_a; fi',
  '  done',
  '}',
];

/**
 * Runs a command with only an allowlist of the environment: the non-credential
 * variables a CLI needs to function, a private HOME with the XDG directories
 * under it, and the named injected identity variables. Every other exported
 * variable is unset in this shell before the command starts, so nothing ambient
 * that could be a credential (or select one) is passed on, and no value is
 * ever put on a command line.
 * $1 = HOME, $2 = names of the injected variables, $3 = exec | run, rest = command.
 */
// USER / USERNAME: `bitscli pipeline <read command>` takes its Username header from them (it fails with "Missing username" otherwise).
const BYTECLOUD_CLEAN_RUN_FN: readonly string[] = [
  '__botmux_run_clean() {',
  '  export HOME="$1" XDG_CONFIG_HOME="$1/.config" XDG_DATA_HOME="$1/.local/share" XDG_CACHE_HOME="$1/.cache" XDG_STATE_HOME="$1/.local/state"',
  '  __bc_keep=" HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME PATH LANG LC_ALL LC_CTYPE LC_MESSAGES LC_COLLATE LC_NUMERIC LC_TIME LC_MONETARY TERM TZ TMPDIR COLUMNS LINES USER USERNAME NO_COLOR FORCE_COLOR http_proxy https_proxy no_proxy all_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR $2 "; __bc_mode=$3; shift 3',
  `  for __bc_v in $(env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do`,
  '    case "$__bc_keep" in *" $__bc_v "*) ;; *) command unset "$__bc_v" 2>/dev/null ;; esac',
  '  done',
  '  if [ "$__bc_mode" = exec ]; then exec "$@"; fi',
  '  "$@"',
  '}',
];

/**
 * Meego (the official meegle CLI under bytedcli) keeps its login in
 * `$HOME/.meegle`. With the per-exec scratch HOME that store used to live and
 * die with one session, so a login finished in the DM never reached the group
 * topic that asked for it. The wrapper links the scratch `.meegle` to the
 * person's store ({@link BytedCliIdentity.meegoHome}) on every exec, and
 * leaves logging in to botmux: `bytedcli meego login` and a Meego command with
 * no login yet ask the daemon, which sends the link to the person privately.
 * The device link never reaches the agent, so it cannot end up in a group.
 */
const BYTEDCLI_MEEGO_FN: readonly string[] = [
  // Prints the Meego subcommand that needs a login (`login` for a meego→login
  // pair), from the argv scan; fails for every other call and for
  // help/status/logout/config, which never need one.
  '__botmux_meego_sub() {',
  '  [ -z "$__botmux_sc_help" ] || return 1',
  '  [ "$__botmux_sc_w1" = meego ] || return 1',
  `  if [ -n "$__botmux_sc_login" ]; then printf '%s' login; return 0; fi`,
  '  case "$__botmux_sc_w2" in ""|status|logout|config|help) return 1 ;; esac',
  `  printf '%s' "$__botmux_sc_w2"`,
  '}',
  // Consent also covers operations that read or mutate an existing shared
  // store without needing a login first (status/logout/config). Keep this
  // separate from the missing-login classifier so e.g. logout with no store
  // does not mint a device link.
  '__botmux_meego_access() {',
  '  [ -z "$__botmux_sc_help" ] || return 1',
  '  [ "$__botmux_sc_w1" = meego ] || return 1',
  '  [ -z "$__botmux_sc_login" ] || return 1',
  '  case "$__botmux_sc_w2" in ""|help) return 1 ;; esac',
  `  printf '%s' "$__botmux_sc_w2"`,
  '}',
  // The Meego tenant this call runs under, in bytedcli's order: the
  // `--tenant` flag, BYTEDCLI_MEEGO_TENANT, the tenant saved in this HOME ($1).
  // Sets __botmux_mg_tenant (`dcar`, or empty for the default) and
  // __botmux_mg_tset when the flag was given; fails on a flag bytedcli rejects.
  '__botmux_meego_tenant() {',
  '  __botmux_mg_tenant=; __botmux_mg_tset=; __botmux_mg_tval=; __botmux_mg_tnext=; __botmux_mg_thome=$1; shift',
  '  for __botmux_mg_a in "$@"; do',
  '    if [ -n "$__botmux_mg_tnext" ]; then __botmux_mg_tval=$__botmux_mg_a; __botmux_mg_tnext=; continue; fi',
  '    case "$__botmux_mg_a" in',
  '      --tenant) __botmux_mg_tset=1; __botmux_mg_tnext=1; __botmux_mg_tval= ;;',
  '      --tenant=*) __botmux_mg_tset=1; __botmux_mg_tval=${__botmux_mg_a#--tenant=} ;;',
  '    esac',
  '  done',
  '  if [ -n "$__botmux_mg_tset" ]; then',
  '    case "$__botmux_mg_tval" in [Dd][Cc][Aa][Rr]) __botmux_mg_tenant=dcar; return 0 ;; esac',
  '    return 1',
  '  fi',
  '  case "$BYTEDCLI_MEEGO_TENANT" in [Dd][Cc][Aa][Rr]) __botmux_mg_tenant=dcar; return 0 ;; esac',
  `  if grep -Eqs '"(tenant|site)"[[:space:]]*:[[:space:]]*"[Dd][Cc][Aa][Rr]"' \\`,
  '    "$__botmux_mg_thome/.local/share/bytedcli/data/meego_config.json"; then __botmux_mg_tenant=dcar; fi',
  '  return 0',
  '}',
];

/** A shell `case` pattern matching a refusal that carries any of `reasons`. */
const reasonCase = (reasons: readonly string[]): string => reasons.map(reason => `*'${reasonTag(reason)}'*`).join('|');

/** Asks botmux to authorize the person, for the ByteCloud refusal and the Meego login alike. */
const BYTEDCLI_AUTH_REQUEST_FN: readonly string[] = [
  // Asks the daemon to authorize the person this turn acts for. Exit status is
  // botmux's: 0 authorized now, 3 not yet (the link went to the person, or
  // could not), 4 provider unavailable, anything else botmux unreachable. Its
  // message lands in __botmux_ar_out for the caller to print.
  '__botmux_auth_request() {',
  '  __botmux_ar_out=',
  '  command -v botmux >/dev/null 2>&1 || return 1',
  '  __botmux_ar_out=$(botmux auth request "$@" 2>/dev/null)',
  '}',
  // The one refusal of a governed command in a run nobody attends: botmux is
  // asked to send the one private notice (its answer never reaches the agent),
  // then the command does not run. $1 = provider, $2 = message, $3 = Meego
  // tenant, $4 = message when botmux answers that the credential is valid.
  '__botmux_unattended_refuse() {',
  '  __botmux_auth_request --provider "$1" --unattended ${3:+--tenant "$3"}',
  '  __botmux_rc=$?',
  `  if [ "$__botmux_rc" -eq 0 ] && [ -n "$4" ]; then printf '%s\\n' "$4" >&2; elif [ "$__botmux_rc" -eq 5 ] && [ -n "$__botmux_ar_out" ]; then printf '%s\\n' "$__botmux_ar_out" >&2; else printf '%s\\n' "$2" >&2; fi`,
  `  exit ${IDENTITY_DENIED_EXIT_CODE}`,
  '}',
];

const UNATTENDED_LOGIN_MSG = 'botmux: 无人值守的运行不会发起 ByteCloud 登录；任务执行人对 ByteCloud 的授权缺失时，命令未执行；授权后，任务下次触发时会正常运行。';
const UNATTENDED_WEBSESSION_MSG = 'botmux: 无人值守的运行无法完成浏览器会话登录（auth login --session）；命令未执行，请在有人值守的对话里由本人执行。';
const UNATTENDED_MEEGO_MSG = 'botmux: 无人值守的运行不会发起 Meego 登录；任务执行人的 Meego 登录缺失时，命令未执行；登录后，任务下次触发时会正常运行。';
const UNATTENDED_LOGIN_READY_MSG = 'botmux: 无人值守的运行不会登录；任务执行人的 ByteCloud 凭据有效，请直接运行要执行的命令，不需要登录。';
const UNATTENDED_MEEGO_READY_MSG = 'botmux: 无人值守的运行不会登录；任务执行人的 Meego 登录有效，请直接运行要执行的命令，不需要登录。';
const BYTECLOUD_LOGIN_UNREACHABLE_MSG = 'botmux: ByteCloud 登录由 botmux 发起，授权链接只私下发给你本人；但现在联系不上 botmux，命令未执行。请稍后重试。';
const MEEGO_LOGIN_UNREACHABLE_MSG = 'botmux: Meego 登录由 botmux 发起，授权链接只私下发给你本人；但现在联系不上 botmux，命令未执行。请稍后重试。';
const MEEGO_SANDBOX_LOGIN_MSG = 'botmux: 这个会话在沙盒里，看不到你在本机器人里的 Meego 登录，也不能在这里登录（授权链接不会经过会话转发）。请在和我的私聊里完成 Meego 操作。';

const MEEGO_CONSENT_UNREACHABLE_MSG = 'botmux: 本轮发起人还没同意这个机器人使用其 Meego 登录，同意卡片由 botmux 私下发给本人；但现在联系不上 botmux，命令未执行。请稍后重试。';
const UNATTENDED_MEEGO_CONSENT_MSG = 'botmux: 任务执行人还没同意这个机器人使用其 Meego 登录（或还没登录 Meego），命令未执行；已私下通知本人，处理后任务下次触发时会正常运行。';

const MEEGO_TENANT_INVALID_MSG = 'botmux: Meego 的 --tenant 只能是 dcar（不写即默认租户），命令未执行。';

/** Runs inside the `[ -n HOME_VAR ]` block, after `__botmux_home` exists. */
function bytedcliMeegoBlock(realBinaryPath: string): string[] {
  return [
    `  if [ -n "$${MEEGO_HOME_VAR}" ]; then`,
    // Inherited from the host, these are the operator's Meego credentials,
    // and bytedcli would use them ahead of this person's login.
    `    unset ${MEEGO_ENV_CREDENTIALS.join(' ')}`,
    // Before anything below runs the real CLI: where the daemon saved the login
    // as a file, this exec must read and refresh that file too.
    `    if [ "$__botmux_sc_w1" = meego ]; then __botmux_meego_file_store "$${MEEGO_HOME_VAR}" || exit ${IDENTITY_DENIED_EXIT_CODE}; fi`,
    `    __botmux_mg_store="$${MEEGO_HOME_VAR}/${MEEGO_STORE_DIR}"`,
    '    __botmux_mg_link="$__botmux_home/.meegle"',
    '    __botmux_mg_sub=$(__botmux_meego_sub) || __botmux_mg_sub=',
    '    __botmux_mg_access=$(__botmux_meego_access) || __botmux_mg_access=',
    // The login is the person's, shared by their bots; this bot may use it only
    // with their consent. botmux checks it (and asks them privately) before any
    // command that would read or mutate an existing shared login. Without one,
    // the missing-login request below sends this bot's link only for commands
    // that actually need authentication; `meego login` asks botmux below.
    '    __botmux_mg_shared=',
    '    __botmux_mg_detached=',
    '    __botmux_mg_consented=',
    `    if [ -z "$${MEEGO_CONSENT_VAR}" ]; then`,
    '      __botmux_mg_consented=1',
    '    fi',
    `    if [ -n "$${MEEGO_CONSENT_VAR}" ] && [ -n "$__botmux_mg_access" ]; then`,
    '      for __botmux_mg_f in "$__botmux_mg_store"/credentials*.enc; do',
    '        if [ -s "$__botmux_mg_f" ]; then __botmux_mg_shared=1; fi',
    '      done',
    '    fi',
    `    if [ -n "$${MEEGO_CONSENT_VAR}" ] && [ -n "$__botmux_mg_access" ] && [ -z "$__botmux_mg_shared" ]; then`,
    // A login arriving after this scan is outside this exec's authority. Keep
    // status/logout/config and the missing-login path on an empty scratch store
    // instead of exposing a shared store that was empty a moment ago.
    '      __botmux_mg_detached=1',
    '    fi',
    '    if [ -n "$__botmux_mg_shared" ]; then',
    '      __botmux_meego_tenant "$__botmux_home" "$@" || __botmux_mg_tenant=',
    `      if [ -n "$${UNATTENDED_VAR}" ]; then`,
    '        __botmux_auth_request --provider meego --unattended ${__botmux_mg_tenant:+--tenant "$__botmux_mg_tenant"}',
    '        if [ $? -ne 0 ]; then',
    '          [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" = "$__botmux_mg_store" ] && rm -f "$__botmux_mg_link"',
    `          printf '%s\\n' ${shellSingleQuote(UNATTENDED_MEEGO_CONSENT_MSG)} >&2`,
    `          exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '        fi',
    '        __botmux_mg_consented=1',
    '      else',
    '        __botmux_auth_request --provider meego ${__botmux_mg_tenant:+--tenant "$__botmux_mg_tenant"}',
    '        case $? in',
    '          0) __botmux_mg_consented=1 ;;',
    '          3|4)',
    '            [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" = "$__botmux_mg_store" ] && rm -f "$__botmux_mg_link"',
    `            printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE} ;;`,
    '          *)',
    '            [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" = "$__botmux_mg_store" ] && rm -f "$__botmux_mg_link"',
    `            printf '%s\\n' ${shellSingleQuote(MEEGO_CONSENT_UNREACHABLE_MSG)} >&2; exit ${IDENTITY_DENIED_EXIT_CODE} ;;`,
    '        esac',
    '      fi',
    '    fi',
    // Without verified consent (non-meego commands, `meego help`/`meego`, or
    // `meego login` before daemon approval), never expose the shared store:
    // detach any stale symlink left by an earlier consented turn immediately.
    '    if [ -z "$__botmux_mg_consented" ] && [ -z "$__botmux_mg_detached" ]; then',
    '      if [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" = "$__botmux_mg_store" ]; then',
    '        rm -f "$__botmux_mg_link"',
    '      fi',
    '    fi',
    // A sandbox masks the store, so `-d` is also the "can this session use
    // it" check. Linking replaces a session-local store (a login made here
    // before this existed) and a link into a revoked epoch. `-n` matters when
    // two calls race here: without it, `ln` onto the other's fresh link to a
    // directory would create a link inside the person's store instead.
    '    if [ -n "$__botmux_mg_detached" ]; then',
    '      rm -rf "$__botmux_mg_link"',
    '      mkdir -p "$__botmux_mg_link"',
    '      __botmux_mg_tok=1',
    '      __botmux_meego_tenant "$__botmux_home" "$@" || __botmux_mg_tok=',
    '      __botmux_mg_has=',
    '      for __botmux_mg_f in "$__botmux_home/.meegle"/credentials*.enc; do',
    '        if [ -s "$__botmux_mg_f" ]; then __botmux_mg_has=1; fi',
    '      done',
    '      if [ -n "$__botmux_mg_sub" ] && [ -n "$__botmux_mg_tok" ] && [ -z "$__botmux_mg_has" ]; then',
    `        if [ -n "$${UNATTENDED_VAR}" ]; then __botmux_unattended_refuse meego ${shellSingleQuote(UNATTENDED_MEEGO_MSG)} "$__botmux_mg_tenant"; fi`,
    '        __botmux_auth_request --provider meego ${__botmux_mg_tenant:+--tenant "$__botmux_mg_tenant"}',
    `        if [ $? -eq 3 ]; then printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE}; fi`,
    '      fi',
    '    elif [ -d "$__botmux_mg_store" ]; then',
    // Never exec the real login, not even when authorized: the store already
    // holds the login every session uses, and the real one would print a
    // device link to the agent. A `--tenant` it would have saved is saved.
    // Authenticate with botmux BEFORE linking the shared store so an
    // unconsented `meego login` never plants a symlink to `$__botmux_mg_store`.
    '      if [ "$__botmux_mg_sub" = login ]; then',
    '        __botmux_mg_tok=1',
    '        __botmux_meego_tenant "$__botmux_home" "$@" || __botmux_mg_tok=',
    '        if [ -z "$__botmux_mg_tok" ]; then',
    `          printf '%s\\n' ${shellSingleQuote(MEEGO_TENANT_INVALID_MSG)} >&2`,
    '          exit 2',
    '        fi',
    `        if [ -n "$${UNATTENDED_VAR}" ]; then __botmux_unattended_refuse meego ${shellSingleQuote(UNATTENDED_MEEGO_MSG)} "$__botmux_mg_tenant" ${shellSingleQuote(UNATTENDED_MEEGO_READY_MSG)}; fi`,
    '        if [ -n "$__botmux_mg_tset" ]; then',
    `          HOME="$__botmux_home" ${shellSingleQuote(realBinaryPath)} meego config --tenant "$__botmux_mg_tenant" >/dev/null 2>&1 || true`,
    '        fi',
    '        __botmux_auth_request --provider meego ${__botmux_mg_tenant:+--tenant "$__botmux_mg_tenant"}',
    '        case $? in',
    '          0)',
    '            if [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" != "$__botmux_mg_store" ]; then',
    '              [ -L "$__botmux_mg_link" ] || rm -rf "$__botmux_mg_link"',
    '              ln -sfn "$__botmux_mg_store" "$__botmux_mg_link" 2>/dev/null || true',
    '            fi',
    `            printf '%s\\n' "$__botmux_ar_out" >&2; exit 0 ;;`,
    `          3|4) printf '%s\\n' "$__botmux_ar_out" >&2 ;;`,
    `          *) printf '%s\\n' ${shellSingleQuote(MEEGO_LOGIN_UNREACHABLE_MSG)} >&2 ;;`,
    '        esac',
    `        exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '      elif [ -n "$__botmux_mg_consented" ]; then',
    '        if [ "$(readlink "$__botmux_mg_link" 2>/dev/null)" != "$__botmux_mg_store" ]; then',
    '          [ -L "$__botmux_mg_link" ] || rm -rf "$__botmux_mg_link"',
    '          ln -sfn "$__botmux_mg_store" "$__botmux_mg_link" 2>/dev/null || true',
    '        fi',
    '        __botmux_mg_tok=1',
    '        __botmux_meego_tenant "$__botmux_home" "$@" || __botmux_mg_tok=',
    // Any login file (meegle keeps one per profile, i.e. per tenant) lets the
    // call run; with only the other tenant's, meegle fails as before and
    // `meego login` above then asks for this one. botmux unreachable or the
    // provider down (4): the command runs and fails as it would have.
    '        __botmux_mg_has=',
    '        for __botmux_mg_f in "$__botmux_home/.meegle"/credentials*.enc; do',
    '          if [ -s "$__botmux_mg_f" ]; then __botmux_mg_has=1; fi',
    '        done',
    '        if [ -n "$__botmux_mg_sub" ] && [ -n "$__botmux_mg_tok" ] && [ -z "$__botmux_mg_has" ]; then',
    `          if [ -n "$${UNATTENDED_VAR}" ]; then __botmux_unattended_refuse meego ${shellSingleQuote(UNATTENDED_MEEGO_MSG)} "$__botmux_mg_tenant"; fi`,
    '          __botmux_auth_request --provider meego ${__botmux_mg_tenant:+--tenant "$__botmux_mg_tenant"}',
    `          if [ $? -eq 3 ]; then printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE}; fi`,
    '        fi',
    '      fi',
    // Store not visible here (sandbox). In the person's own DM the session-
    // local login prints its link where only they can see it, as before.
    '    elif [ "$__botmux_mg_sub" = login ] && [ "$BOTMUX_CHAT_TYPE" != p2p ]; then',
    `      printf '%s\\n' ${shellSingleQuote(MEEGO_SANDBOX_LOGIN_MSG)} >&2`,
    `      exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '    fi',
    '    unset __botmux_mg_store __botmux_mg_sub __botmux_mg_access __botmux_mg_link __botmux_mg_tok __botmux_mg_has __botmux_mg_shared __botmux_mg_detached __botmux_mg_consented __botmux_mg_f __botmux_mg_k __botmux_ar_out',
    '  fi',
  ];
}

/**
 * Native capabilities of the bytedcli wrapper. `bytedcli meego ...` and every
 * other bytedcli command are separate switches: a native one execs the real
 * binary untouched (machine HOME, no injected JWT, no Meego link, no login
 * interception) before any identity is resolved.
 */
export interface NativeBytedcliCapabilities {
  /** The audit supervisor supplies fd 3 for token-free identity observations. */
  auditObserved?: boolean;
  /** Meego calls run natively. */
  meego?: boolean;
  /** Everything except Meego runs natively. */
  bytecloud?: boolean;
  /** Credential-free host broker entry. Never fall through to a native CLI. */
  brokerClient?: readonly string[];
}

const AS_UNAVAILABLE_MSG = 'botmux: 这次调用无法使用 BOTMUX_AS（命令使用本机原生登录，或本会话按单快照模式运行，不逐次向 daemon 取身份），命令未执行；去掉 BOTMUX_AS 重试。';
const GIT_COMMIT_AS_UNAVAILABLE_MSG = 'botmux: gitCommitIdentity 暂不支持 BOTMUX_AS，命令未执行；去掉 BOTMUX_AS 后重试。';
/** Shell line refusing a call that names `BOTMUX_AS` where the wrapper cannot honour it. */
const refuseBotmuxAs = (leave: string, message = AS_UNAVAILABLE_MSG): string =>
  `[ -z "\${BOTMUX_AS:-}" ] || { printf '%s\\n' ${shellSingleQuote(message)} >&2; ${leave} ${IDENTITY_DENIED_EXIT_CODE}; }`;

function bytedcliNativePassthrough(realBinaryPath: string, native: NativeBytedcliCapabilities): string[] {
  if (!native.meego && !native.bytecloud) return [];
  // An option of unknown arity makes the first operand uncertain: the call
  // stays governed rather than running natively on a guess. While Meego is
  // governed, the browser-session login stays governed too: it saves the web
  // session Meego's GoAPI commands read, so it must land in the same HOME.
  const condition = native.meego
    ? '[ -z "$__botmux_sc_unknown" ] && [ "$__botmux_sc_w1" = meego ]'
    : '[ -z "$__botmux_sc_unknown" ] && [ "$__botmux_sc_w1" != meego ] && { [ -z "$__botmux_sc_login" ] || [ -z "$__botmux_sc_websess" ]; }';
  return [`if ${condition}; then ${refuseBotmuxAs('exit')}; ${native.auditObserved ? '__botmux_audit_mode=machine; __botmux_audit_open=; __botmux_audit_turn=; ' : ''}exec ${shellSingleQuote(realBinaryPath)} "$@"; fi`];
}

/** Recognize pure help forms before looking up a caller. Do not
 * search argv for a flag: it could be data, an option value or after `--`.
 * Shifts inside the shell function never change the real invocation. */
function isolatedHelp(tool: IdentityTool, realBinaryPath: string): string[] {
  return [
    '__botmux_help_only() {',
    ...(tool === 'lark-cli' ? [] : [
      '  case "$#:$1" in 0:|1:-h|1:--help|1:-V|1:--version) return 0 ;; esac',
      // Preserve the existing login help rules, including Meego's own handling.
      '  if [ -n "$__botmux_sc_login" ] && [ -n "$__botmux_sc_help" ] && [ "$__botmux_sc_w1" != meego ]; then return 0; fi',
    ]),
    ...(tool === 'bytedcli' || tool === 'lark-cli' ? [
      '  __botmux_help_first=',
      // Meego keeps its own login/store routing and help passthrough; routing
      // `meego ... --help` through the scratch HOME would bypass the shared
      // person store and change the established exec path.
      ...(tool === 'bytedcli' ? ['  if [ "$__botmux_sc_w1" = meego ]; then return 1; fi'] : []),
      '  while [ "$#" -gt 0 ]; do',
      '    case "$1" in',
      '      -h|--help) [ "$#" -eq 1 ]; return ;;',
      '      --as) shift; case "$1" in bot|user|app|auto) ;; *) return 1 ;; esac ;;',
      '      --as=bot|--as=user|--as=app|--as=auto) ;;',
      ...(tool === 'bytedcli' ? [
        '      --no-auto-upgrade|-j|--json) [ -z "$__botmux_help_first" ] || return 1 ;;',
        '      --site|--site=*)',
        '        [ -z "$__botmux_help_first" ] || return 1',
        '        if [ "$1" = --site ]; then shift; __botmux_site_arg=$1; else __botmux_site_arg=${1#--site=}; fi',
        '        case "$__botmux_site_arg" in ""|-*|*[!a-z0-9-]*) return 1 ;; esac ;;',
      ] : []),
      '      ""|-*|*[!a-zA-Z0-9_+-]*) return 1 ;;',
      '      *) [ -n "$__botmux_help_first" ] || __botmux_help_first=$1 ;;',
      '    esac',
      '    shift',
      '  done',
      '  [ "$__botmux_help_first" = help ] && return 0',
    ] : []),
    '  return 1',
    '}',
    'if __botmux_help_only "$@"; then',
    '  __botmux_h=$(mktemp -d 2>/dev/null) || { printf \'%s\\n\' \'botmux: 无法创建临时目录，命令未执行。\' >&2; exit 77; }',
    '  trap \'rm -rf "${__botmux_h:?}"\' EXIT',
    `  __botmux_run_clean "$__botmux_h" "" run ${shellSingleQuote(realBinaryPath)} "$@"`,
    '  exit $?',
    'fi',
  ];
}

export function renderIdentityWrapper(
  tool: IdentityTool,
  realBinaryPath: string,
  model: IdentityStorageModel,
  identityResolver?: readonly string[],
  nativeCapabilities: NativeBytedcliCapabilities = {},
  /** Host wrapper directory whose absolute path may be embedded for the Meego
   * file-store stand-in. Never derived from session environment at exec time. */
  meegoWrapperBinDir?: string,
): string {
  if (nativeCapabilities.brokerClient && tool !== 'lark-cli') {
    return ['#!/bin/sh', IDENTITY_WRAPPER_MARKER, refuseBotmuxAs('exit'),
      tool === 'bytedcli'
        ? `[ "$#" = 1 ] && [ "$1" = --botmux-skill-api-contract ] && { printf '%s\\n' 'botmux.skill-api.v1'; exit 0; }; exec ${nativeCapabilities.brokerClient.map(shellSingleQuote).join(' ')} "$@"`
        : `printf '%s\\n' 'botmux: standalone credential tools are unavailable in broker mode' >&2; exit 77`,
      ''].join('\n');
  }
  const exportKeys = IDENTITY_ENV_KEYS[tool].join(' ');
  // The exp-check keep suffix is generated for bytedcli only: the
  // __botmux_expcheck_keep shell variable is reset by the bytedcli block below.
  // Codebase/bits wrappers share this run_clean line but must never read an
  // ambient variable of the same name, which would extend the clean-env
  // allowlist with an attacker-chosen name.
  const expcheckKeepSuffix = tool === 'bytedcli' ? '"${__botmux_expcheck_keep:-}"' : '';
  const governsByteCloud = !(tool === 'bytedcli' && nativeCapabilities.bytecloud);
  const governsMeego = tool === 'bytedcli' && !nativeCapabilities.meego;
  const isBytecloudFamily = tool === 'bytedcli' || tool === CODEBASE_COMPANION_TOOL || tool === BITSCLI_COMPANION_TOOL;
  const authProvider = tool === 'lark-cli' ? 'lark-cli' : 'bytedcli';
  const requestsBytedcliGrant = tool === 'bytedcli' && model === 'proven' && governsByteCloud;
  const demandArgs = requestsBytedcliGrant ? ' ${1:+--region} ${1:+"$1"} ${2:+--codebase}' : '';
  const resolveInitial = requestsBytedcliGrant ? '__botmux_resolve "$__botmux_requested_region" "$__botmux_codebase"' : '__botmux_resolve';
  const webhookCodebaseArg = isBytecloudFamily ? ' ${__botmux_needs_codebase:+--codebase-jwt}' : '';
  const resolveBlock = model === 'proven' ? [
    // The runner proves this process tree over the daemon loopback channel and
    // prints the identity env ASSIGNMENTS, never a path. eval consumes that
    // body straight from the pipe: nothing in the session directory can select
    // or alter the identity, and no token rests on disk to be read.
    `__botmux_cred_body=$(${[...identityResolver!, tool].map(shellSingleQuote).join(' ')}${webhookCodebaseArg}${demandArgs}) || return ${IDENTITY_DENIED_EXIT_CODE}`,
    // An empty body is a missing/empty response (no mode assignment below),
    // never silent permission to run: deny it like a failed proof.
    `[ -n "$__botmux_cred_body" ] || return ${IDENTITY_DENIED_EXIT_CODE}`,
    `eval "$__botmux_cred_body" || return ${IDENTITY_DENIED_EXIT_CODE}`,
    // Defense in depth: the served body must name the mode we know how to
    // dispatch. The daemon already whitelists these keys, but a wrapper must
    // not eval a body that hands it an unrecognized mode either.
    `case "$BOTMUX_IDENTITY_MODE" in user|bot|user-home|turn-mismatch|denied) ;; *) return ${IDENTITY_DENIED_EXIT_CODE} ;; esac`,
    'unset __botmux_cred_body',
  ] : [
    // The file-based wrapper never asks the daemon, so it cannot run a call as another speaker.
    refuseBotmuxAs('return'),
    'if [ -n "$SESSION_DATA_DIR" ] && [ -n "$BOTMUX_SESSION_ID" ]; then',
    '  __botmux_d="$SESSION_DATA_DIR/cli-identity/$BOTMUX_SESSION_ID.bin/.data"',
    `  __botmux_cred="$__botmux_d/${tool}.env"`,
    '  if [ -f "$__botmux_cred" ]; then',
    '    . "$__botmux_cred"',
    '  fi',
    '  if [ -f "$__botmux_d/turn" ]; then',
    '    { read -r __botmux_live; read -r __botmux_live_caller; read -r __botmux_key; read -r __botmux_live_identity; } < "$__botmux_d/turn" || true',
    '  fi',
    '  unset __botmux_d __botmux_cred',
    'fi',
    ...(isBytecloudFamily ? [
      `case "$__botmux_live:$__botmux_live_identity:$${TURN_VAR}" in`,
      `  ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*:*|*:${WEBHOOK_CREDENTIAL_TURN_PREFIX}*:*|*:${WEBHOOK_CREDENTIAL_TURN_PREFIX}*)`,
      `    printf '%s\\n' 'botmux: 使用 Webhook JWT 需要支持按轮凭据隔离的会话。' >&2; return ${IDENTITY_DENIED_EXIT_CODE} ;;`,
      'esac',
    ] : []),
    // Every identified personal file must carry a readable live revocation
    // stamp. Pre-upgrade snapshots are refreshed by the next personal turn.
    `case "$${MODE_VAR}" in user|user-home)`,
    `  if [ -n "$${OPEN_ID_VAR}" ]; then`,
    '    __botmux_epoch_current "$BOTMUX_IDENTITY_AUTH_EPOCH_PATH" "$BOTMUX_IDENTITY_AUTH_EPOCH" || return 77',
    '    if [ -n "$BOTMUX_IDENTITY_PERSON_EPOCH_PATH" ]; then',
    '      __botmux_epoch_current "$BOTMUX_IDENTITY_PERSON_EPOCH_PATH" "$BOTMUX_IDENTITY_PERSON_EPOCH" || return 77',
    '    fi',
    '  fi ;;',
    'esac',
    // Ordinary legacy snapshots retain the historical both-sides-present check.
    // If either side names runAs, however, a missing turn/marker is itself a
    // refusal: there is no safe legacy identity to fall back to for that turn.
    '  __botmux_turn_mismatch=',
    `  if [ -n "$${TURN_VAR}" ] && [ -n "$__botmux_live" ] \\`,
    `     && [ "$${TURN_VAR}" != "$__botmux_live" ]; then`,
    '    __botmux_turn_mismatch=1',
    '  fi',
    `  case "$__botmux_live:$${TURN_VAR}" in`,
    '    trg_runas_*:*|*:trg_runas_*)',
    `      if [ -z "$${TURN_VAR}" ] || [ -z "$__botmux_live" ]; then`,
    '        __botmux_turn_mismatch=1',
    '      fi',
    '      ;;',
    '  esac',
    '  if [ -n "$__botmux_turn_mismatch" ]; then',
    `  __botmux_published_mode=$${MODE_VAR}`,
    `  ${MODE_VAR}=turn-mismatch`,
    // Same human across consecutive turns (their follow-up was accepted while
    // the previous turn is still draining): the credential acts for exactly the
    // person the worker is now executing, so keep it. Only a NAMED match on both
    // sides relaxes; anything missing stays a refusal. Restore the published
    // mode (user/user-home/bot) so the case dispatch below runs normally.
    `  if [ -n "$${TURN_VAR}" ] && [ -n "$${OPEN_ID_VAR}" ] && [ -n "$__botmux_live_caller" ] \\`,
    `     && [ "$${OPEN_ID_VAR}" = "$__botmux_live_caller" ]; then`,
    `    ${MODE_VAR}=$__botmux_published_mode`,
    '  fi',
    'fi',
    'unset __botmux_live __botmux_live_caller __botmux_key __botmux_live_identity __botmux_published_mode __botmux_turn_mismatch',
  ];
  const lines = [
    '#!/bin/sh',
    IDENTITY_WRAPPER_MARKER,
    '# Loads the identity the daemon holds for the CURRENT turn, then execs the',
    '# real tool. Re-resolved on every invocation, which is what lets the acting',
    '# identity change without restarting the session.',
    '#',
    '# No usable identity => the command does not run. Exec\'ing the tool bare',
    '# would hand it the machine account\'s login, not the bot\'s.',
    // Definitions only. The scan, the auth request and the Meego helpers run at
    // the exec site below, after identity resolution where it applies.
    ...BYTEDCLI_AUTH_REQUEST_FN,
    ...(tool === 'bytedcli' && nativeCapabilities.auditObserved ? [
      '__botmux_audit_mode=none; __botmux_audit_open=; __botmux_audit_turn=',
      '__botmux_audit_exec() {',
      '  printf "%s\\n%s\\n%s\\n" "$__botmux_audit_mode" "$__botmux_audit_open" "$__botmux_audit_turn" >&3',
      '  exec "$@"',
      '}',
    ] : []),
    ...BYTECLOUD_CLEAN_RUN_FN,
    ...(isBytecloudFamily ? BYTEDCLI_SCAN_FN : []),
    ...(tool === 'bytedcli' ? ['__botmux_requested_region=', '__botmux_codebase=', '__botmux_followup_region=', ...BYTEDCLI_REGION_FREE_FN] : []),
    ...(governsMeego ? [...BYTEDCLI_MEEGO_FN, ...meegoFileStoreFn(meegoWrapperBinDir)] : []),
    ...(model !== 'proven' ? [
      '__botmux_epoch_current() {',
      `  case "$2" in ''|*[!0-9]*) return 1 ;; esac`,
      '  [ -f "$1" ] && [ -r "$1" ] || return 1',
      '  __botmux_epoch_value=',
      '  IFS= read -r __botmux_epoch_value < "$1" || [ -n "$__botmux_epoch_value" ] || return 1',
      '  [ "$__botmux_epoch_value" = "$2" ]',
      '}',
    ] : []),
    '__botmux_resolve() {',
    `  ${MODE_VAR}=`,
    `  ${DENY_MSG_VAR}=`,
    // Clear inherited copies before loading: a parent process that exports a
    // forged OPEN_ID/TURN could otherwise flip a cross-principal refusal into
    // the same-principal allowance. The values are re-set below from the
    // daemon-provided identity when it carries them.
    `  ${TURN_VAR}=`,
    `  ${OPEN_ID_VAR}=`,
    ...SNAPSHOT_EPOCH_KEYS.map(key => `  ${key}=`),
    `  ${UNATTENDED_VAR}=`,
    ...(tool === 'bytedcli'
      ? [...Object.values(BYTEDCLI_REGIONAL_JWT_VARS), ...Object.values(BYTEDCLI_REGIONAL_STATE_VARS),
        BYTEDCLI_REGIONAL_SOURCE_VAR, BYTEDCLI_REGIONAL_RETRY_VAR,
        // An inherited credentials-page URL must not be trusted when the
        // daemon-provided identity omits it (legacy snapshot); the body below
        // re-sets it only when the identity carries a validated value.
        BYTEDCLI_PLATFORM_CREDENTIALS_URL_VAR].map(key => `  ${key}=`)
      : []),
    // Same for the per-exec HOME: an inherited value must not redirect an
    // identity that does not carry one.
    `  ${HOME_VAR}=`,
    ...(tool === 'bytedcli' ? [`  ${MEEGO_HOME_VAR}=`, `  ${MEEGO_CONSENT_VAR}=`] : []),
    `  unset ${exportKeys}`,
    '  __botmux_live=',
    '  __botmux_live_caller=',
    '  __botmux_live_identity=',
    ...resolveBlock.map(line => `  ${line}`),
    ...(tool === 'bytedcli' && nativeCapabilities.auditObserved ? [
      `  __botmux_audit_mode=$${MODE_VAR}; __botmux_audit_open=$${OPEN_ID_VAR}; __botmux_audit_turn=$${TURN_VAR}`,
    ] : []),
    '}',
    ...(tool === 'lark-cli' ? isolatedHelp(tool, realBinaryPath) : []),
    ...(isBytecloudFamily ? [
      '__botmux_scan "$@"',
      '__botmux_needs_codebase=',
      ...(tool === 'bytedcli'
        ? ['if [ "$__botmux_sc_w1:$__botmux_sc_w2" = auth:get-codebase-jwt-token ]; then __botmux_needs_codebase=1; fi']
        : tool === BITSCLI_COMPANION_TOOL
          ? ['if [ "$__botmux_sc_w1" = codebase ]; then __botmux_needs_codebase=1; fi'] : []),
      ...(tool === 'bytedcli' ? bytedcliNativePassthrough(realBinaryPath, nativeCapabilities) : []),
      ...(governsByteCloud ? isolatedHelp(tool, realBinaryPath) : []),
      ...(governsByteCloud || governsMeego ? [
        // The browser-session login (the Feishu web session Meego GoAPI needs) is no
        // ByteCloud login: attended, the real command runs below under the person's
        // HOME as upstream does; unattended, nobody can complete it, so it is refused.
        'if [ -n "$__botmux_sc_login" ] && [ -n "$__botmux_sc_websess" ] && [ "$__botmux_sc_w1" != meego ]; then',
        '  __botmux_resolve || :',
        `  if [ -n "$${UNATTENDED_VAR}" ]; then printf '%s\\n' ${shellSingleQuote(UNATTENDED_WEBSESSION_MSG)} >&2; exit ${IDENTITY_DENIED_EXIT_CODE}; fi`,
        'fi',
      ] : []),
      ...(governsByteCloud ? [
        // A login would print a device link to the agent. botmux sends it to the
        // person privately instead, so the real login never runs. (`meego login`
        // belongs to the Meego block.)
        'if [ -n "$__botmux_sc_login" ] && [ -z "$__botmux_sc_websess" ] && { [ "$__botmux_sc_w1" != meego ] || [ -n "$__botmux_sc_unknown" ]; }; then',
        // Whether anyone is attending is a property of the turn: resolve it first.
        // An identity that cannot be resolved is not needed to ask botmux, which
        // then reports itself unreachable if it is.
        '  __botmux_resolve || :',
        `  if [ -n "$${UNATTENDED_VAR}" ]; then __botmux_unattended_refuse bytedcli ${shellSingleQuote(UNATTENDED_LOGIN_MSG)} "" ${shellSingleQuote(UNATTENDED_LOGIN_READY_MSG)}; fi`,
        '  __botmux_auth_request --provider bytedcli',
        '  case $? in',
        `    0) printf '%s\\n' "$__botmux_ar_out" >&2; exit 0 ;;`,
        `    3|4) printf '%s\\n' "$__botmux_ar_out" >&2 ;;`,
        `    *) printf '%s\\n' ${shellSingleQuote(BYTECLOUD_LOGIN_UNREACHABLE_MSG)} >&2 ;;`,
        '  esac',
        `  exit ${IDENTITY_DENIED_EXIT_CODE}`,
        'fi',
      ] : []),
    ] : []),
    ...(tool === 'bytedcli' ? [...bytedcliGlobalSite(), ...bytedcliSelectedSite()] : []),
    ...(requestsBytedcliGrant ? [
      'if ! __botmux_bd_region_free "$@"; then',
      ...bytedcliSiteRegionCase('__botmux_gsite', undefined, '__botmux_requested_region'),
      '  __botmux_global_region=$__botmux_requested_region',
      '  __botmux_selected_region=',
      ...bytedcliSiteRegionCase('__botmux_site', undefined, '__botmux_selected_region'),
      '  case "$__botmux_requested_region" in',
      '    cn|"")',
      // Unlisted sites and BOE aliases use the default JWT too. A subcommand
      // CN site can reuse the default CN ticket, so let the daemon apply its
      // dedicated-CN/default-CN choice rather than bypassing renewal here.
      '      case "$__botmux_requested_region:$__botmux_selected_region" in',
      '        cn:cn) ;;',
      '        :cn) __botmux_requested_region=cn ;;',
      '        *:) __botmux_requested_region=default ;;',
      '        *) __botmux_requested_region= ;;',
      '      esac ;;',
      '  esac',
      'elif [ -n "$__botmux_rf_codebase" ] && [ -z "$__botmux_sc_unknown$__botmux_sc_help" ]; then',
      '  case "$__botmux_sc_w2" in ""|help) ;; *) __botmux_codebase=1 ;; esac',
      'fi',
    ] : []),
    ...(requestsBytedcliGrant ? [
      '__botmux_has_selected_regional() {',
      '  __botmux_regional=',
      ...bytedcliSiteRegionCase('__botmux_site', '__botmux_regional'),
      '  [ -n "$__botmux_regional" ]',
      '}',
      '__botmux_resolve_selected() {',
      '  __botmux_followup_region=',
      `  [ "$${MODE_VAR}" = user ] && ! __botmux_bd_region_free "$@" || return 0`,
      // The global partition remains a prerequisite even when the subcommand
      // selects another token. Keep the original missing-region guidance.
      '  if [ -n "$__botmux_global_region" ]; then',
      '    __botmux_global_regional=',
      ...bytedcliSiteRegionCase('__botmux_gsite', '__botmux_global_regional'),
      '    [ -n "$__botmux_global_regional" ] || return 0',
      '  fi',
      // A subcommand site only selects a regional ticket when the published
      // identity has one. Preserve the default fallback for an absent ticket.
      '  __botmux_followup_region=default',
      '  if __botmux_has_selected_regional; then',
      '    __botmux_followup_region=$__botmux_selected_region',
      '  fi',
      '  [ "$__botmux_followup_region" != "$__botmux_requested_region" ] || return 0',
      `  __botmux_first_turn=$${TURN_VAR}; __botmux_first_open_id=$${OPEN_ID_VAR}`,
      '  __botmux_resolve "$__botmux_followup_region" || return',
      // The second RPC can independently prove a newer turn. Use its result
      // only if it serves the same identity as the first resolution.
      `  if [ -z "$__botmux_first_turn" ] || [ -z "$__botmux_first_open_id" ] || [ "$${TURN_VAR}" != "$__botmux_first_turn" ] || [ "$${OPEN_ID_VAR}" != "$__botmux_first_open_id" ]; then`,
      `    printf '%s\\n' 'botmux: 获取凭据时轮次或发起人已变更，命令未执行。请重试。' '[reason=lineage_unproven]' >&2`,
      `    return ${IDENTITY_DENIED_EXIT_CODE}`,
      '  fi',
      '  unset __botmux_first_turn __botmux_first_open_id',
      // A republish of the same turn could have withdrawn the selected token
      // between lookups. The next command can resolve the default explicitly.
      `  if [ "$${MODE_VAR}" = user ] && [ "$__botmux_followup_region" != default ] && ! __botmux_has_selected_regional; then`,
      `    printf '%s\\n' 'botmux: 当前轮次的所选分区凭据已变更，命令未执行。请重试。' '[reason=regional_jwt_missing]' >&2`,
      `    return ${IDENTITY_DENIED_EXIT_CODE}`,
      '  fi',
      '}',
    ] : []),
    `${resolveInitial} || exit ${IDENTITY_DENIED_EXIT_CODE}`,
    ...(requestsBytedcliGrant ? [`__botmux_resolve_selected "$@" || exit ${IDENTITY_DENIED_EXIT_CODE}`] : []),
    ...(tool === 'bytedcli' ? [
      // A credential helper can run after the session has advanced to another
      // turn. Never let it borrow the next turn's Codebase login.
      'if [ -n "${BOTMUX_MANAGED_CODEBASE_GIT_TURN:-}" ]; then',
      `  [ "$${TURN_VAR}" = "$BOTMUX_MANAGED_CODEBASE_GIT_TURN" ] && [ "$${MODE_VAR}" = user ] || exit ${IDENTITY_DENIED_EXIT_CODE}`,
      'fi',
    ] : []),
    // A refusal of an unattended run (published for exactly the lapse of a
    // credential): the single place that asks botmux for the private notice.
    `if [ "$${MODE_VAR}" = denied ]; then`,
    `  case "$${DENY_MSG_VAR}" in *'[reason=unattended]'*) __botmux_unattended_refuse ${authProvider} "$${DENY_MSG_VAR}" ;; esac`,
    'fi',
    // Not authorized yet, locally or on the platform: botmux hands the entry
    // to the person privately (on a bound host the platform's own card). If the person has
    // meanwhile authorized (answer 0), the identity is resolved once more and
    // the original command goes on, instead of making the agent repeat it.
    // Unreachable botmux leaves the published refusal, which carries no link.
    `if [ "$${MODE_VAR}" = denied ] && [ -z "$${UNATTENDED_VAR}" ]; then`,
    `  case "$${DENY_MSG_VAR}" in ${reasonCase(tool === 'lark-cli' ? PLATFORM_NOT_AUTHORIZED_REASONS : NOT_AUTHORIZED_REASONS)})`,
    '    __botmux_t0=$' + TURN_VAR + '; __botmux_o0=$' + OPEN_ID_VAR,
    `    __botmux_auth_request --provider ${authProvider}`,
    '    __botmux_rc=$?',
    '    if [ "$__botmux_rc" -eq 0 ]; then',
    `      ${resolveInitial} || { printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE}; }`,
    ...(requestsBytedcliGrant ? [`      __botmux_resolve_selected "$@" || { printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE}; }`] : []),
    // Only the same turn and the same person may pick up the new identity;
    // an identity that names neither is never taken for the same one.
    `      if [ "$${MODE_VAR}" != user ] || [ -z "$__botmux_t0" ] || [ -z "$__botmux_o0" ] || [ "$${TURN_VAR}" != "$__botmux_t0" ] || [ "$${OPEN_ID_VAR}" != "$__botmux_o0" ]; then`,
    `        printf '%s\\n' "$__botmux_ar_out" >&2`,
    `        exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '      fi',
    '    elif { [ "$__botmux_rc" -eq 3 ] || [ "$__botmux_rc" -eq 4 ]; } && [ -n "$__botmux_ar_out" ]; then',
    `      printf '%s\\n' "$__botmux_ar_out" >&2; exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '    fi',
    '    ;;',
    '  esac',
    'fi',
    '',
    `case "$${MODE_VAR}" in`,
    '  user|bot)',
    ...(tool === 'bytedcli' ? [
      `  case "$${TURN_VAR}:$__botmux_sc_w1:$__botmux_sc_w2" in`,
      `    ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*:auth:get-codebase-jwt-token)`,
      '      [ "${BOTMUX_MANAGED_CODEBASE_GIT_TURN:-}" = "$BOTMUX_IDENTITY_TURN" ] && [ -n "$BYTEDCLI_USER_CODE_JWT" ] || exit 77',
      '      case " $* " in',
      '        *" -j "*|*" --json "*) printf \'{"status":"success","data":{"jwt":"%s"}}\n\' "$BYTEDCLI_USER_CODE_JWT" ;;',
      '        *) printf \'%s\n\' "$BYTEDCLI_USER_CODE_JWT" ;;',
      '      esac',
      '      exit 0 ;;',
      '  esac',
      ...bytedcliRegionalSelection().map(line => `  ${line}`),
    ] : []),
    `    export ${exportKeys}`,
    ...(tool === BITSCLI_COMPANION_TOOL ? ['    export USER USERNAME'] : []),
    '    ;;',
    '  user-home)',
    // Device-code identity. HOME is scoped to THIS exec only: assign it inline
    // to the lark-cli process rather than `export`-ing, so a sibling command or
    // a later exec in the same shell keeps the machine HOME. The directory is
    // validated: an empty/missing HOME would make lark-cli fall back to the
    // operator's on-disk login, which is precisely the wrong person.
    `    if [ -z "$${HOME_VAR}" ] || [ ! -d "$${HOME_VAR}" ]; then`,
    `      printf '%s\\n' 'botmux: ${tool} 的按人身份目录缺失，命令未执行。请重新发送 /login 完成授权后重试。' >&2`,
    `      exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '    fi',
    `    __botmux_home=$${HOME_VAR}`,
    `    unset ${SNAPSHOT_EPOCH_KEYS.join(' ')} ${MODE_VAR} ${DENY_MSG_VAR} ${TURN_VAR} ${OPEN_ID_VAR} ${UNATTENDED_VAR} ${HOME_VAR}`,
    `    HOME="$__botmux_home" exec ${shellSingleQuote(realBinaryPath)} "$@"`,
    '    ;;',
    '  turn-mismatch)',
    `    printf '%s\\n' 'botmux: 当前执行的身份材料缺失或与执行主体不匹配，命令未执行。请检查任务执行状态后重试。' >&2`,
    `    exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '    ;;',
    '  *)',
    // Guidance, not just refusal: whoever reads this needs to know it was a
    // permission decision and what to do next, or they retry the same command.
    `    if [ -n "$${DENY_MSG_VAR}" ]; then`,
    // Not logged in yet: botmux hands the link to the person privately and
    // says so; the published text stays the fallback when it cannot be asked.
    `      printf '%s\\n' "$${DENY_MSG_VAR}" >&2`,
    '    else',
    // Nothing was published for this call (no refusal text either): the turn's
    // identity is still being prepared, or its publication failed. That is
    // not an authorization verdict, so say so instead of sending the person
    // to /login again.
    `      printf '%s\\n' 'botmux: ${tool} 本轮的发起人身份还没有准备好（可能仍在获取凭据），命令未执行。这不一定是没授权：稍等几秒重试本命令；连续失败再发 /login status 查看授权状态。' '[reason=identity_not_published]' >&2`,
    '    fi',
    `    exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '    ;;',
    'esac',
    // user|bot only past this point. HOME_VAR set (#2550 per-person scratch
    // HOME on a bytedcli user identity) is the exec's HOME; unset → machine HOME.
    // A person-scoped HOME published with a user identity (bytedcli): scoped to
    // this exec exactly like the user-home branch, so the parent shell and
    // every other tool keep the machine HOME. Created here, on first use: the
    // daemon publishes only the path. An unset value means the identity
    // carries no HOME and the machine HOME is kept.
    ...(tool === 'bytedcli' ? [
      // Native bytedcli skips an injected env JWT whose exp is within its 60s
      // skew (ENV_JWT_EXPIRY_SKEW_MS) and falls back to SSO, which cannot
      // complete in an unattended webhook turn. The daemon only publishes a
      // still-valid, turn-bound caller JWT, so for the export command disable
      // that client-side skew check and let the real binary own the whole argv
      // contract (help, --json/--jq, unknown flags, --force-refresh). CLIs
      // without the knob ignore it. The missing-credential invariant stays
      // fail-closed with the wrapper's 77.
      '__botmux_expcheck_keep=',
      `case "$${TURN_VAR}:$__botmux_sc_w1:$__botmux_sc_w2" in ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*:auth:get-bytecloud-jwt-token)`,
      '  [ -n "$BYTEDCLI_USER_CLOUD_JWT" ] || exit 77',
      '  export BYTEDCLI_ENV_JWT_EXP_CHECK=off',
      "  __botmux_expcheck_keep=' BYTEDCLI_ENV_JWT_EXP_CHECK' ;;",
      'esac',
    ] : []),
    `if [ -n "$${HOME_VAR}" ]; then`,
    `  __botmux_home=$${HOME_VAR}`,
    // `mkdir -p -m 700` modes the LAST level only; every intermediate level is
    // created with plain `mkdir(2)` and so takes the process umask. The path
    // crosses `/tmp/bm<uid>` (the uid-wide short-alias hub, 0700 by design) and
    // the session scratch, so at the default umask 022 the hub would land 0755
    // and every later session on this host would fail its private-owner check
    // until someone fixed the mode by hand. Creating under its own umask 077
    // makes every level this creates private, and leaves existing ones alone.
    '  (umask 077; mkdir -p -m 700 "$__botmux_home") 2>/dev/null || true',
    '  if [ ! -d "$__botmux_home" ]; then',
    `    printf '%s\\n' 'botmux: ${tool} 的按人目录无法创建，命令未执行。' >&2`,
    `    exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '  fi',
    // bytedcli installs helper CLIs (slardar app-cli: ~110MB, minutes) under
    // `$HOME/.local/share/bytedcli/dependency` and upgrades them in the
    // background when `data/*_version_check.json` is stale. Both are about npm
    // packages, not a person's state, so the person HOME links the machine
    // HOME's copies: one install, one upgrade schedule.
    ...(tool === 'bytedcli' ? [
      '  __botmux_bc_src="$HOME/.local/share/bytedcli"',
      '  __botmux_bc_dst="$__botmux_home/.local/share/bytedcli"',
      '  if [ -d "$__botmux_bc_src/dependency" ] && [ ! -e "$__botmux_bc_dst/dependency" ]; then',
      // `-n` is required: two first-use execs can both pass the existence test.
      // Without it the losing `ln -s` dereferences the winner's symlink-to-dir
      // and creates a nested `dependency/dependency` INSIDE the shared machine
      // tree. `-n` makes ln treat that symlink as the link itself, so the loser
      // fails harmlessly (suppressed) and the winner's link stays correct.
      '    (umask 077; mkdir -p "$__botmux_bc_dst/data") 2>/dev/null && ln -sn "$__botmux_bc_src/dependency" "$__botmux_bc_dst/dependency" 2>/dev/null',
      '    for __botmux_bc_f in "$__botmux_bc_src"/data/*_version_check.json; do',
      '      [ -f "$__botmux_bc_f" ] && ln -s "$__botmux_bc_f" "$__botmux_bc_dst/data/" 2>/dev/null',
      '    done',
      '  fi',
    ] : []),
    ...(governsMeego ? bytedcliMeegoBlock(realBinaryPath) : []),
    ...(tool === 'bytedcli' || tool === CODEBASE_COMPANION_TOOL ? [
      `  case "$${TURN_VAR}" in ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*)`,
      `    __botmux_run_clean "$__botmux_home" ${shellSingleQuote(exportKeys + (tool === 'bytedcli' ? ' BYTEDCLI_CLOUD_SITE' : ''))}${expcheckKeepSuffix} exec ${shellSingleQuote(realBinaryPath)} "$@" ;;`,
      '  esac',
    ] : []),
    `  unset ${SNAPSHOT_EPOCH_KEYS.join(' ')} ${MODE_VAR} ${DENY_MSG_VAR} ${TURN_VAR} ${OPEN_ID_VAR} ${UNATTENDED_VAR} ${HOME_VAR}${tool === 'bytedcli' ? ` ${MEEGO_HOME_VAR} ${MEEGO_CONSENT_VAR}` : ''}`,
    tool === BITSCLI_COMPANION_TOOL
      ? `  __botmux_run_clean "$__botmux_home" ${shellSingleQuote(IDENTITY_ENV_KEYS.bitscli.join(' '))} exec ${shellSingleQuote(realBinaryPath)} "$@"`
      : `  HOME="$__botmux_home" exec ${shellSingleQuote(realBinaryPath)} "$@"`,
    'fi',
    ...(tool === BITSCLI_COMPANION_TOOL ? [`printf '%s\\n' 'botmux: bitscli 的按人目录缺失，命令未执行。' >&2`, `exit ${IDENTITY_DENIED_EXIT_CODE}`] : []),
    `unset ${SNAPSHOT_EPOCH_KEYS.join(' ')} ${MODE_VAR} ${DENY_MSG_VAR} ${TURN_VAR} ${OPEN_ID_VAR} ${UNATTENDED_VAR} ${HOME_VAR}${tool === 'bytedcli' ? ` ${MEEGO_HOME_VAR} ${MEEGO_CONSENT_VAR}` : ''}`,
    `exec ${shellSingleQuote(realBinaryPath)} "$@"`,
    '',
  ];
  return (tool === 'bytedcli' && nativeCapabilities.auditObserved
    ? lines.map(line => line.includes('__botmux_run_clean') && line.includes(shellSingleQuote(realBinaryPath))
      ? line.replace('__botmux_run_clean', 'printf "%s\\n%s\\n%s\\n" "$__botmux_audit_mode" "$__botmux_audit_open" "$__botmux_audit_turn" >&3; __botmux_run_clean')
      : line.replaceAll(`exec ${shellSingleQuote(realBinaryPath)}`, `__botmux_audit_exec ${shellSingleQuote(realBinaryPath)}`))
    : lines).join('\n');
}

/**
 * Initialize the per-session identity directory for one storage model before
 * sandbox spawn so a sandboxed session can read the bound directory later.
 *
 * The file sandbox existence-filters its allow list: a path that does not exist
 * at spawn is dropped. Binding the directory (rather than its files) is also
 * what makes later atomic rename updates visible to a persistent sandbox.
 *
 * Empty is the right initial content. No identity exists until the first turn
 * resolves one, and both the wrapper and a `.`-source treat an empty file the
 * same as an absent one.
 *
 * When the directory was initialized for the OTHER model (or predates this
 * layout), identity artifacts are reset once first: a session must not reuse
 * the other model's snapshots. Never truncates an existing file of the current
 * model: a restart mid-session must not discard the identity already in force.
 */
export function ensureSessionIdentityStorage(
  sessionDataDir: string,
  sessionId: string,
  tools: readonly IdentityTool[],
  model: IdentityStorageModel,
): void {
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = readIdentityLayout(sessionDataDir, sessionId);
  if (current !== model) {
    if (current === undefined && model === 'single') {
      // No marker, first SINGLE init: remove ONLY R3 per-turn leftovers. The
      // root files are the live accept→fork publication channel — the daemon
      // writes the opening turn before this worker spawned, and deleting it
      // would deny the first turn (N1). A PROVEN init below still wipes
      // everything, including root files, because proven keeps no disk token.
      resetLegacyTurnSnapshots(sessionDataDir, sessionId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else {
      // Explicit model switch, or a markerless first PROVEN init: wipe every
      // artifact of the other layout (and any older build's leftovers).
      resetIdentityArtifacts(sessionDataDir, sessionId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    atomicWritePrivateSync(identityLayoutMarkerPath(sessionDataDir, sessionId), `${model}-v1\n`, 0o600);
  } else if (model === 'proven') {
    // Already proven, yet plaintext root snapshots can exist: a daemon that
    // never received this worker's identity decision kept publishing every
    // turn under the fail-closed single default. The proven wrapper never
    // reads them, so they are pure exposure; no token rests on disk here.
    clearSingleIdentityArtifacts(sessionDataDir, sessionId);
  }
  const paths = [
    sessionActiveTurnPath(sessionDataDir, sessionId),
    // The single model sources these root files on every invocation; the
    // proven model keeps no token files, so only the turn marker is needed.
    ...(model === 'single'
      ? tools.map(tool => join(dir, `${tool}.env`))
      : []),
  ];
  for (const path of paths) {
    try {
      // Skip only an existing regular file. A symlink at the target path is
      // atomically replaced with a private empty regular file without
      // dereferencing its target.
      if (lstatSync(path).isFile()) continue;
    } catch { /* absent — create below */ }
    atomicWritePrivateSync(path, '', 0o600);
  }
}

/** A bytedcli identity file left by a policy that still governed ByteCloud keeps its JWTs in
 *  plaintext; with ByteCloud off, only what Meego needs may stay in it. */
export function clearStrictBytecloudArtifacts(sessionDataDir: string, sessionId: string): void {
  const turns = provenSessionMap(provenSessionKey(sessionDataDir, sessionId), false);
  for (const tools of turns?.values() ?? []) {
    delete tools.bytedcli; delete tools.codebase; delete tools.bitscli;
  }
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  const dirs = [dir];
  try { for (const turn of readdirSync(join(dir, 'turns'))) dirs.push(join(dir, 'turns', turn)); } catch { /* no old turn files */ }
  for (const tool of ['bytedcli', 'codebase', 'bitscli']) {
    for (const target of [...dirs.map(d => join(d, `${tool}.env`)), join(sessionIdentityDir(sessionDataDir), `${assertSafeSegment(sessionId)}.${tool}.env`)]) {
      rmSync(target, { force: true });
    }
  }
}

function stripByteCloudCredentials(sessionDataDir: string, sessionId: string): void {
  const dir = sessionIdentityDataDir(sessionDataDir, sessionId);
  const files = [join(dir, 'bytedcli.env')];
  const turnsDir = join(dir, 'turns');
  try {
    const turnsStat = lstatSync(turnsDir);
    if (!turnsStat.isSymbolicLink() && turnsStat.isDirectory()) {
      for (const turn of readdirSync(turnsDir, { withFileTypes: true })) {
        if (turn.isSymbolicLink() || !turn.isDirectory()) continue;
        files.push(join(turnsDir, turn.name, 'bytedcli.env'));
      }
    }
  } catch { /* no per-turn snapshots */ }
  for (const file of files) {
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        // Never follow a symlinked credential snapshot; unlink the link itself.
        rmSync(file, { force: true });
        continue;
      }
      if (!stat.isFile()) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      const kept = lines.filter(line => !/^(BYTEDCLI_USER_CLOUD_JWT|BYTEDCLI_USER_CODE_JWT|BOTMUX_IDENTITY_CLOUD_JWT_[A-Z0-9]+)=/.test(line));
      if (kept.length !== lines.length) atomicWritePrivateSync(file, kept.join('\n'), 0o600);
    } catch { /* absent or unreadable: nothing of ours to strip */ }
  }
}

/** Whether the wrapper for `tool` is currently installed in `binDir`. */
export function identityWrapperInstalled(binDir: string, tool: IdentityTool): boolean {
  return existsSync(join(binDir, tool));
}

/**
 * Remove this session's identity wrappers for every tool `policy` does not
 * govern, and report which were removed.
 *
 * The wrapper directory outlives the policy that created it: it is also the
 * lark-cli binding's bin dir, which every bound session puts first on PATH
 * whether or not trigger-user auth is on. A wrapper left there after the
 * operator turns the policy off (or drops a tool from it) keeps intercepting
 * the tool while the daemon, correctly, publishes nothing for it — so every
 * call is refused, human turns and scheduled ones alike, until the session is
 * closed. Off has to mean the tool runs exactly as it did before the policy.
 *
 * Called only when a worker spawns, like the install it undoes: a live
 * worker's wrappers follow the policy it was spawned with (next-session
 * semantics). Removing them mid-life would leave nothing to re-arm them if the
 * policy were turned back on before a respawn — the tool would then run with
 * the machine's own login while every turn still publishes an identity.
 *
 * Only files this module generated are touched (checked by content, not name):
 * the lark-cli binding's own entry and anything else in the directory stay.
 */
export function removeUngovernedIdentityWrappers(
  sessionDataDir: string,
  sessionId: string,
  policy: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'> | null | undefined,
): IdentityTool[] {
  const governed = new Set(policy?.enabled ? identityToolsFor(policy.tools, capabilitiesOf(policy)) : []);
  const binDir = sessionIdentityBinDir(sessionDataDir, sessionId);
  const removed: IdentityTool[] = [];
  for (const tool of ALL_IDENTITY_TOOLS) {
    if (governed.has(tool)) continue;
    // Identity files a policy that was on left behind hold plaintext JWTs.
    clearSessionIdentity(sessionDataDir, sessionId, tool, undefined, 'single');
    for (const name of [tool, ...(IDENTITY_WRAPPER_ALIASES[tool] ?? [])]) {
      const path = join(binDir, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > 64 * 1024) continue;
        if (readFileSync(path, 'utf8').split('\n', 2)[1] !== IDENTITY_WRAPPER_MARKER) continue;
        rmSync(path, { force: true });
        if (!removed.includes(tool)) removed.push(tool);
      } catch { /* absent or unreadable: nothing of ours is in the way */ }
    }
  }
  return removed;
}

/**
 * Where a session's identity wrappers live.
 *
 * Deliberately NOT the shared `~/.botmux/bin`: a wrapper there would shadow
 * `lark-cli` for every bot on the machine, including ones that never enabled
 * this feature — and for the operator's own shell too, since that dir is on
 * their PATH. Keeping it per session means the shadowing is exactly as narrow
 * as the policy that asked for it.
 */
export function sessionIdentityBinDir(sessionDataDir: string, sessionId: string): string {
  return join(sessionIdentityDir(sessionDataDir), `${assertSafeSegment(sessionId)}.bin`);
}

/**
 * True when `shellPath` names a `bash` executable (e.g. `/bin/bash`,
 * `/usr/bin/bash`, `/opt/homebrew/bin/bash`). Used to decide whether to wrap
 * `$SHELL` with the interactive-bash identity shim without hijacking `zsh`,
 * `fish`, or `sh`.
 */
export function isBashShellPath(shellPath: string | undefined): boolean {
  const trimmed = shellPath?.trim().replace(/\/+$/, '');
  return !!trimmed && basename(trimmed) === 'bash';
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the real `bash` binary to wrap when the session's active `$SHELL` is
 * bash. Returns `undefined` on Windows or when the user's shell is non-bash
 * (e.g. `zsh`, where `$ZDOTDIR` already covers interactive login shells).
 */
export function resolveInteractiveBashShellTarget(
  env: NodeJS.ProcessEnv,
  pathValue: string | undefined,
  excludeDirs: readonly string[] = [],
  effectiveShell?: string,
): string | undefined {
  if (process.platform === 'win32') return undefined;
  const orig = env.BOTMUX_IDENTITY_ORIG_SHELL?.trim();
  const validOrig = orig && !isCliIdentityPath(orig) && isBashShellPath(orig) && isExecutableFile(orig)
    ? orig : undefined;

  const explicit = effectiveShell?.trim();
  let candidate: string | undefined;
  if (explicit) {
    if (isCliIdentityPath(explicit)) {
      candidate = validOrig;
    } else if (isBashShellPath(explicit)) {
      candidate = explicit;
    } else {
      return undefined;
    }
  } else {
    const envShell = env.SHELL?.trim();
    if (envShell) {
      if (isCliIdentityPath(envShell)) {
        candidate = validOrig;
      } else if (isBashShellPath(envShell)) {
        candidate = envShell;
      } else {
        return undefined;
      }
    } else {
      let passwdShell = '';
      try { passwdShell = userInfo().shell?.trim() ?? ''; } catch { passwdShell = ''; }
      if (isBashShellPath(passwdShell)) candidate = passwdShell;
      else return undefined;
    }
  }

  if (candidate && isExecutableFile(candidate)) return candidate;
  const fromPath = findRealToolBinary('bash', pathValue, excludeDirs);
  if (fromPath) return fromPath;
  return isExecutableFile('/bin/bash') ? '/bin/bash' : undefined;
}

function renderInteractiveBashShim(realBash: string, interactiveRc: string): string {
  return [
    '#!/bin/sh',
    '# botmux trigger-user identity — generated, do not edit.',
    '# GNU Bash ignores $BASH_ENV for interactive shells (-i / -ic / -ilc). CLIs',
    '# such as Cursor capture their persistent shell snapshot via `bash -O extglob -ilc`,',
    '# where /etc/profile and ~/.bashrc rebuild PATH without running BASH_ENV and',
    '# silently drop BOTMUX_IDENTITY_BIN. Re-source the session PATH shim after bash',
    '# startup finishes while preserving every flag, rcfile, and argument.',
    `real_bash=${shellSingleQuote(realBash)}`,
    `interactive_rc=${shellSingleQuote(interactiveRc)}`,
    '',
    'if [ -z "${BOTMUX_IDENTITY_BIN:-}" ]; then',
    '  exec "$real_bash" "$@"',
    'fi',
    'if [ ! -r "${BOTMUX_IDENTITY_BIN}/shell/bash_env.sh" ] && { [ -z "${BASH_ENV:-}" ] || [ ! -r "$BASH_ENV" ]; }; then',
    '  exec "$real_bash" "$@"',
    'fi',
    '',
    'interactive=0',
    'login=0',
    'has_c=0',
    'norc=0',
    'has_rcfile=0',
    'skip_next=0',
    'cmd_idx=0',
    'idx=0',
    '',
    'for arg in "$@"; do',
    '  idx=$((idx + 1))',
    '  if [ "$skip_next" -gt 0 ]; then',
    '    skip_next=$((skip_next - 1))',
    '    continue',
    '  fi',
    '  case "$arg" in',
    '    --)',
    '      if [ "$has_c" -eq 1 ] && [ "$idx" -lt "$#" ]; then',
    '        cmd_idx=$((idx + 1))',
    '      fi',
    '      break',
    '      ;;',
    '    --rcfile|--init-file)',
    '      has_rcfile=1',
    '      skip_next=$((skip_next + 1))',
    '      ;;',
    '    --login)',
    '      login=1',
    '      ;;',
    '    --norc)',
    '      norc=1',
    '      ;;',
    '    --*)',
    '      ;;',
    '    -*)',
    '      flags=${arg#-}',
    '      if [ -z "$flags" ]; then',
    '        if [ "$has_c" -eq 1 ] && [ "$idx" -lt "$#" ]; then',
    '          cmd_idx=$((idx + 1))',
    '        fi',
    '        break',
    '      fi',
    '      while [ -n "$flags" ]; do',
    '        rest=${flags#?}',
    '        ch=${flags%"$rest"}',
    '        case "$ch" in',
    '          i) interactive=1 ;;',
    '          l) login=1 ;;',
    '          c) has_c=1 ;;',
    '          o|O) skip_next=$((skip_next + 1)) ;;',
    '        esac',
    '        flags=$rest',
    '      done',
    '      ;;',
    '    +*)',
    '      flags=${arg#+}',
    '      if [ -z "$flags" ]; then',
    '        if [ "$has_c" -eq 1 ] && [ "$idx" -lt "$#" ]; then',
    '          cmd_idx=$((idx + 1))',
    '        fi',
    '        break',
    '      fi',
    '      while [ -n "$flags" ]; do',
    '        rest=${flags#?}',
    '        ch=${flags%"$rest"}',
    '        case "$ch" in',
    '          i) interactive=0 ;;',
    '          o|O) skip_next=$((skip_next + 1)) ;;',
    '        esac',
    '        flags=$rest',
    '      done',
    '      ;;',
    '    *)',
    '      if [ "$has_c" -eq 1 ]; then',
    '        cmd_idx=$idx',
    '      fi',
    '      break',
    '      ;;',
    '  esac',
    'done',
    '',
    'if [ "$interactive" -eq 1 ] && [ "$has_c" -eq 1 ] && [ "$cmd_idx" -gt 0 ]; then',
    '  prefix=\'if builtin test -n "${BOTMUX_IDENTITY_BIN:-}" && builtin test -r "${BOTMUX_IDENTITY_BIN}/shell/bash_env.sh"; then builtin . "${BOTMUX_IDENTITY_BIN}/shell/bash_env.sh"; elif builtin test -r "${BASH_ENV:-}"; then builtin . "$BASH_ENV"; fi',
    '\'',
    '  total=$#',
    '  i=1',
    '  while [ "$i" -le "$total" ]; do',
    '    a=$1',
    '    shift',
    '    if [ "$i" -eq "$cmd_idx" ]; then',
    '      set -- "$@" "$prefix$a"',
    '    else',
    '      set -- "$@" "$a"',
    '    fi',
    '    i=$((i + 1))',
    '  done',
    '  exec "$real_bash" "$@"',
    'fi',
    '',
    'if [ "$interactive" -eq 1 ] && [ "$has_c" -eq 0 ] && [ "$login" -eq 0 ] && [ "$norc" -eq 0 ] && [ "$has_rcfile" -eq 0 ] && [ -r "$interactive_rc" ]; then',
    '  exec "$real_bash" --rcfile "$interactive_rc" "$@"',
    'fi',
    '',
    'exec "$real_bash" "$@"',
    '',
  ].join('\n');
}

/**
 * Keep the wrapper dir first even after a LOGIN or INTERACTIVE shell rebuilds PATH.
 *
 * Prepending to the child's PATH is not enough. The agent's tool calls run
 * through a login shell (`bash -lc` / `zsh -lc`) or an interactive login shell
 * (`bash -O extglob -ilc` — used by Cursor Agent to capture its persistent
 * shell state snapshot), which sources `/etc/zprofile` (`path_helper` on macOS)
 * or `/etc/profile` + `~/.profile` + `~/.bashrc` (which reset or prepend to
 * PATH on Linux). Measured on both macOS 15 and Debian/Ubuntu Linux: the
 * wrapper dir is pushed down or dropped completely, so the real CLI wins and
 * every governed call silently runs unwrapped as the host machine account.
 *
 * The fix is per-session startup shims that re-prepend AFTER shell startup has
 * had its say, without touching the user's dotfiles:
 *   - zsh reads `$ZDOTDIR/.zshenv`, `.zprofile`, `.zshrc` for login and
 *     interactive shells alike;
 *   - non-interactive bash (`bash -c` / `bash -lc`) reads `$BASH_ENV`;
 *   - interactive bash (`bash -ilc` / `bash -ic` / `bash -i`) ignores
 *     `$BASH_ENV` by GNU Bash design, so `<binDir>/shell/bash` wraps `$SHELL`
 *     when the user's shell is bash and re-sources `bash_env.sh` right after
 *     bash startup finishes (before `-c` runs, or via `--rcfile` for `bash -i`).
 *
 * Verified against the real binaries: with the shims, `zsh -lc`, `bash -lc`,
 * `bash -O extglob -ilc`, `bash -ic`, and `bash -i` all resolve governed tools
 * to the wrapper while still running the user's own startup files.
 */
export function installLoginShellPathShim(
  binDir: string,
  options?: { realBash?: string | null },
): { zdotdir: string; bashEnv: string; bashShim?: string } {
  const zdotdir = join(binDir, 'shell');
  mkdirSync(zdotdir, { recursive: true, mode: 0o700 });
  // `BOTMUX_IDENTITY_BIN` rather than the literal path: one shim text for every
  // session, and a shell that inherits it without the variable is a no-op
  // instead of prepending some other session's wrapper dir.
  const reprepend = [
    '# botmux trigger-user identity — generated, do not edit.',
    '# Restore session tools AFTER login startup has rebuilt PATH.',
    '__botmux_tool_path=',
    'if [ -n "${BOTMUX_WRAPPER_BIN:-}" ] && [ -d "$BOTMUX_WRAPPER_BIN" ]; then',
    '  __botmux_tool_path="$BOTMUX_WRAPPER_BIN"',
    'fi',
    // The Linux file sandbox mounts its relay here. A host wrapper can be
    // absent or unusable in that namespace, even when its locator survives.
    ...(process.platform === 'linux' ? [
      'if [ -d /run/sbxbin ]; then',
      '  __botmux_tool_path="/run/sbxbin${__botmux_tool_path:+:$__botmux_tool_path}"',
      'fi',
    ] : []),
    'if [ -n "${BOTMUX_IDENTITY_BIN:-}" ]; then',
    '  __botmux_tool_path="$BOTMUX_IDENTITY_BIN${__botmux_tool_path:+:$__botmux_tool_path}"',
    'fi',
    // Diagnostic capture must remain outside the identity wrapper: that wrapper
    // execs its real binary directly and would otherwise bypass the trace shim.
    `if [ -n "\${${ONCALL_BYTEDCLI_TRACE_BIN_ENV}:-}" ] && [ -d "$${ONCALL_BYTEDCLI_TRACE_BIN_ENV}" ]; then`,
    `  __botmux_tool_path="$${ONCALL_BYTEDCLI_TRACE_BIN_ENV}\${__botmux_tool_path:+:$__botmux_tool_path}"`,
    'fi',
    // Restore one ordered prefix so repeated startup hooks do not prepend
    // the identity and command directories in front of each other forever.
    'if [ -n "$__botmux_tool_path" ]; then',
    '  case "${PATH:-}:" in',
    '    "$__botmux_tool_path":*) ;;',
    '    *) PATH="$__botmux_tool_path${PATH:+:$PATH}"; export PATH ;;',
    '  esac',
    'fi',
    'unset __botmux_tool_path',
    '',
  ].join('\n');
  // zsh: source the user's own file FIRST, then put ourselves back in front —
  // their `export PATH=...:$PATH` would otherwise jump ahead of the wrapper.
  const zshShim = (userFile: string) => [
    `[ -r "$HOME/${userFile}" ] && . "$HOME/${userFile}"`,
    reprepend,
  ].join('\n');
  atomicWritePrivateSync(join(zdotdir, '.zprofile'), zshShim('.zprofile'), 0o600);
  atomicWritePrivateSync(join(zdotdir, '.zshrc'), zshShim('.zshrc'), 0o600);
  atomicWritePrivateSync(join(zdotdir, '.zshenv'), zshShim('.zshenv'), 0o600);
  const bashEnv = join(zdotdir, 'bash_env.sh');
  atomicWritePrivateSync(bashEnv, reprepend, 0o600);

  let bashShim: string | undefined;
  if (process.platform !== 'win32' && options?.realBash !== null) {
    const resolvedRealBash = options?.realBash?.trim()
      || findRealToolBinary('bash', process.env.PATH, [binDir])
      || (isExecutableFile('/bin/bash') ? '/bin/bash' : null);
    if (resolvedRealBash) {
      const interactiveRc = join(zdotdir, 'bash_interactive_rc.sh');
      atomicWritePrivateSync(interactiveRc, [
        '# botmux trigger-user identity — generated, do not edit.',
        '# Restore session tools AFTER interactive ~/.bashrc has rebuilt PATH.',
        '[ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
        'if [ -n "${BOTMUX_IDENTITY_BIN:-}" ] && [ -r "${BOTMUX_IDENTITY_BIN}/shell/bash_env.sh" ]; then',
        '  . "${BOTMUX_IDENTITY_BIN}/shell/bash_env.sh"',
        'elif [ -r "${BASH_ENV:-}" ]; then',
        '  . "$BASH_ENV"',
        'fi',
        '',
      ].join('\n'), 0o600);
      bashShim = join(zdotdir, 'bash');
      atomicWritePrivateSync(bashShim, renderInteractiveBashShim(resolvedRealBash, interactiveRc), 0o755);
    }
  }
  return { zdotdir, bashEnv, ...(bashShim ? { bashShim } : {}) };
}

/**
 * Install the login/interactive shell PATH shims under `binDir` and populate
 * the corresponding environment variables on `env`. When the session's active
 * shell is bash, also wraps `env.SHELL` with `<binDir>/shell/bash` (preserving
 * the original path in `BOTMUX_IDENTITY_ORIG_SHELL`) so interactive bash
 * snapshots (`bash -ilc` / `bash -ic`) cannot drop `BOTMUX_IDENTITY_BIN`.
 */
export function applyLoginShellPathShim(
  env: NodeJS.ProcessEnv,
  binDir: string,
  options?: { pathValue?: string; effectiveShell?: string; canonicalPaths?: boolean },
): { zdotdir: string; bashEnv: string; bashShim?: string } {
  const realBashTarget = resolveInteractiveBashShellTarget(
    env,
    options?.pathValue ?? env.PATH,
    [binDir],
    options?.effectiveShell,
  );
  const realBashForShim = realBashTarget
    ? sessionVisiblePath(realBashTarget, options?.canonicalPaths)
    : undefined;
  const shim = installLoginShellPathShim(binDir, { realBash: realBashForShim });
  env.BOTMUX_IDENTITY_BIN = binDir;
  env.BOTMUX_WRAPPER_BIN = resolveBotmuxWrapperBinDir(env);
  env.ZDOTDIR = shim.zdotdir;
  env.BASH_ENV = shim.bashEnv;
  if (realBashTarget && shim.bashShim) {
    env.BOTMUX_IDENTITY_ORIG_SHELL = realBashTarget;
    env.SHELL = shim.bashShim;
  }
  return shim;
}

/** Reason tag emitted on stderr by a fail-closed missing-tool placeholder wrapper. */
export const MISSING_TOOL_WRAPPER_REASON = 'managed_tool_not_on_daemon_path';

/**
 * Render a fail-closed placeholder wrapper for a governed tool that was NOT
 * found on the host daemon PATH when the session spawned.
 *
 * Skipping wrapper installation on a narrow daemon PATH (e.g. after a
 * non-interactive `ssh host 'botmux restart'`) leaves the session without PATH
 * interception or login-shell shims — an agent that sources `.zshrc` or
 * extends PATH then silently executes the real binary with host owner
 * credentials. Installing this placeholder keeps the wrapper dir first on PATH
 * (and re-prepended by ZDOTDIR/BASH_ENV) and refuses execution with exit 77.
 *
 * Keeps `IDENTITY_WRAPPER_MARKER` on line 2 so `removeUngovernedIdentityWrappers`
 * removes it cleanly whenever the policy or capability is later turned off.
 */
export function renderMissingToolIdentityWrapper(commandName: string): string {
  const msg = [
    `botmux: 宿主 daemon 的 PATH 未找到被管工具 ${commandName}，已拒绝执行以避免退回宿主凭证（fail-closed）。请联系维护者检查 ${commandName} 安装，或在完整 PATH 下重启 daemon（botmux restart）。`,
    `botmux: managed tool "${commandName}" was not found on the host daemon PATH; execution refused (fail-closed) to avoid falling back to host credentials. Ask the maintainer to verify installation or restart the daemon with a complete PATH (botmux restart).`,
    `[reason=${MISSING_TOOL_WRAPPER_REASON}]`,
  ].join('\n');
  return [
    '#!/bin/sh',
    IDENTITY_WRAPPER_MARKER,
    '# Fail-closed placeholder: governed tool missing on host daemon PATH.',
    `printf '%s\\n' ${shellSingleQuoteMultiline(msg)} >&2`,
    `exit ${IDENTITY_DENIED_EXIT_CODE}`,
    '',
  ].join('\n');
}

/** Install a fail-closed exit-77 placeholder wrapper for a missing governed tool. */
export function installMissingToolIdentityWrapper(
  binDir: string,
  commandName: string,
): string {
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const path = join(binDir, commandName);
  atomicWritePrivateSync(path, renderMissingToolIdentityWrapper(commandName), 0o755);
  return path;
}

/**
 * Report primary governed tools (`policy.tools`: `lark-cli`, `bytedcli`) that
 * are absent from the daemon PATH while `triggerUserAuth` is enabled.
 *
 * Checks only the primary policy tools (not optional companions like `codebase`
 * or `bitscli`) so hosts that only install `bytedcli` do not see false-alarm
 * warnings while still surfacing a broken/narrow daemon PATH clearly.
 */
export function missingManagedToolsAdvisory(
  policy: Pick<TriggerUserAuthConfig, 'enabled' | 'tools' | 'capabilities'> | null | undefined,
  pathValue: string | undefined = process.env.PATH,
  extraPresentTools: ReadonlySet<TriggerUserAuthTool> = new Set(),
): { missingTools: TriggerUserAuthTool[]; advisory?: string } {
  if (!policy?.enabled || !policy.tools.length) return { missingTools: [] };
  const missingTools = policy.tools.filter(
    tool => !extraPresentTools.has(tool) && !findRealToolBinary(tool, pathValue),
  );
  if (!missingTools.length) return { missingTools: [] };
  return {
    missingTools,
    advisory:
      `宿主 daemon 的 PATH 未找到受管工具（${missingTools.join('、')}）：`
      + `会话内将安装 fail-closed 占位包装（退出码 ${IDENTITY_DENIED_EXIT_CODE}）以防止退回宿主凭证。`
      + '请确认工具已安装，并在完整 PATH 下执行 `botmux restart` 重启 daemon。',
  };
}

/**
 * Install the wrapper for `tool` into `binDir`.
 *
 * `binDir` must be prepended to the session PATH by the caller, so the wrapper
 * shadows the tool for that session only.
 *
 * Returns the wrapper path, or null when the real tool is not installed (callers
 * enforcing trigger-user auth install {@link installMissingToolIdentityWrapper}
 * instead so missing tools fail closed).
 */
export function installIdentityWrapper(
  binDir: string,
  tool: IdentityTool,
  realBinaryPath: string | null | undefined,
  model: IdentityStorageModel,
  identityResolver?: readonly string[],
  nativeCapabilities?: NativeBytedcliCapabilities,
  /** Command name the wrapper is written under, when it differs from the tool's. */
  commandName: string = tool,
): string | null {
  if (!realBinaryPath) return null;
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const materializeMeegoStandIn = tool === 'bytedcli' && !nativeCapabilities?.meego && !nativeCapabilities?.brokerClient
    && process.platform === 'darwin' && process.getuid?.() !== 0;
  if (materializeMeegoStandIn) {
    // Host-only materialization. The rendered wrapper never creates or trusts a
    // stand-in in the CLI-writable scratch HOME; fs-policy exposes this per-
    // session wrapper directory (or the exact file for broker sessions) read-only.
    ensureMeegoFileStoreStandIn(binDir);
  }
  if (model !== 'proven') mkdirSync(CLI_AUTH_EPOCH_ROOT, { recursive: true, mode: 0o700 });
  const path = join(binDir, commandName);
  atomicWritePrivateSync(path, renderIdentityWrapper(
    tool, realBinaryPath, model, identityResolver, nativeCapabilities,
    materializeMeegoStandIn ? binDir : undefined,
  ), 0o755);
  return path;
}

export interface BytedcliAuditRunnerRuntime {
  readonly spawn: { command: string; args: string[] };
  /** Interpreter + source/compiled module surfaces needed by a fresh-root sandbox. */
  readonly readOnlyPaths: readonly string[];
}

/** Resolve the audit runner and its sandbox mount contract in one place. */
export function resolveBytedcliAuditRunnerRuntime(moduleDir = dirname(fileURLToPath(import.meta.url))): BytedcliAuditRunnerRuntime {
  const runner = moduleDir.endsWith('/src/core')
    ? { command: process.execPath, args: [...(typeof (globalThis as { Bun?: unknown }).Bun === 'undefined'
      ? ['--import', createRequire(import.meta.url).resolve('tsx')] : []), resolve(moduleDir, '../bytedcli-audit-runner.ts')] }
    : resolveEntrySpawn('bytedcli-audit-runner', resolve(moduleDir, '..'));
  const readOnlyPaths = [canonicalPathNearest(dirname(process.execPath))];
  if (!isStandaloneBinary()) {
    // `moduleDir` is <root>/src/core or <root>/dist/core. Mount the real module
    // root and the real dependency target separately: node_modules may itself be
    // a symlink outside the source checkout (notably shared worktrees).
    const installRoot = canonicalPathNearest(resolve(moduleDir, '../..'));
    readOnlyPaths.push(installRoot, canonicalPathNearest(join(installRoot, 'node_modules')));
  }
  return { spawn: runner, readOnlyPaths: [...new Set(readOnlyPaths)] };
}

/** The helper still execs the real CLI; its supervisor observes exit and identity. */
function installBytedcliAuditWrapper(binDir: string, dataDir: string, sessionId: string, appId: string,
  real: string, governed: boolean, canonicalPaths: boolean): void {
  const root = canonicalPathNearest(bytedcliInvocationRoot(dataDir, sessionId));
  ensureBytedcliPrivateDirectory(root);
  // Create the shared lock on the host before any sandbox bind is compiled.
  ensureBytedcliPrivateDirectory(canonicalPathNearest(bytedcliAuditCommitLockRoot(dataDir)));
  const runtime = resolveBytedcliAuditRunnerRuntime();
  let executable = real;
  if (governed) {
    executable = join(binDir, '.bytedcli-identity');
    atomicWritePrivateSync(executable, readFileSync(join(binDir, 'bytedcli'), 'utf8'), 0o755);
  }
  const command = [runtime.spawn.command, ...runtime.spawn.args, root, sessionId, appId, governed ? 'user' : 'native', executable]
    .map(value => sessionVisiblePath(value, canonicalPaths)).map(shellSingleQuote).join(' ');
  atomicWritePrivateSync(join(binDir, 'bytedcli'), ['#!/bin/sh', governed ? IDENTITY_WRAPPER_MARKER : '# botmux bytedcli invocation audit wrapper',
    `exec ${command} "$@"`, ''].join('\n'), 0o755);
}

/**
 * Git credential helper, so a push is attributed to the person who asked for it.
 *
 * `git` over HTTPS to a Codebase host authenticates with a Codebase JWT, which
 * is derived from the acting ByteCloud identity. It does not read any of the env
 * vars above, so without this a commit pushed on someone's behalf would carry
 * the machine's identity — and "who opened this MR" is exactly the attribution
 * this feature exists to fix.
 *
 * The script asks the WRAPPED `bytedcli` for the token, which means it inherits
 * the per-turn identity for free: no second credential path to keep in sync, and
 * nothing here needs to know whose turn it is.
 *
 * `GIT_ASKPASS` is called once for the username and once for the password, with
 * the prompt text as $1 — matching on "Username" is git's own contract.
 *
 * `exchangeUrl` is an optional second source for the token, used only when
 * bytedcli cannot produce one (not installed, broken, mid-upgrade). It is passed
 * in rather than hardcoded: the endpoint is deployment-specific, and this
 * repository deliberately keeps private hostnames out of source.
 *
 * Deliberately: the JWT is fetched fresh per invocation and never written to
 * disk, never placed in a URL, and never logged. A JWT embedded in a remote URL
 * would persist in `.git/config` and in any error message git prints.
 */
export function renderGitAskpassScript(bytedcliPath: string, exchangeUrl?: string): string {
  const fallback = exchangeUrl
    ? [
        // Second source: exchange the ByteCloud JWT the wrapper already exported
        // for a Codebase JWT over HTTP. Without it a bytedcli that is missing or
        // mid-upgrade turns every push into an unexplained auth failure.
        // Pass headers and payload over stdin via `curl --config -` so the JWT
        // never appears in process arguments (`ps` / `/proc/<pid>/cmdline`), and
        // reject control, whitespace, quote, or backslash characters first.
        '  if [ -z "$__botmux_token" ] && [ -n "$BYTEDCLI_USER_CLOUD_JWT" ]; then',
        '    case "$BYTEDCLI_USER_CLOUD_JWT" in',
        '      *\\"*|*\\\\*|*[[:cntrl:][:space:]]*) ;;',
        '      *)',
        '        __botmux_token="$(printf \'header = "Content-Type: application/json"\\nheader = "domain: tenant;v1"\\nheader = "x-jwt-token: %s"\\ndata-binary = "{\\\\"jwt_token\\\\":\\\\"%s\\\\"}"\\n\' \\',
        '          "$BYTEDCLI_USER_CLOUD_JWT" "$BYTEDCLI_USER_CLOUD_JWT" \\',
        `          | curl -fsS --max-time 10 -X POST ${shellSingleQuote(exchangeUrl)} --config - 2>/dev/null \\`,
        '          | sed -n \'s/.*"code_base_token"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\')" ;;',
        '    esac',
        '  fi',
      ]
    : [];
  return [
    '#!/bin/sh',
    '# botmux trigger-user git credential helper — generated, do not edit.',
    '# Answers git\'s username/password prompts with a Codebase JWT minted for the',
    '# CURRENT acting identity, so a push is attributed to the person who asked.',
    // Only the hostname-scoped helper may use a Webhook credential. Git may
    // reach askpass for a different remote or after an HTTP redirect.
    `case "\${BOTMUX_MANAGED_CODEBASE_GIT_TURN:-}" in ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*) exit 1 ;; esac`,
    'case "$1" in',
    '  *Username*) printf %s x-access-token ;;',
    '  *)',
    // GIT_CONFIG_COUNT=0 / GIT_SSH_COMMAND=false while calling bytedcli: this
    // helper is itself reached FROM git, and bytedcli shells out to git for repo
    // context. Without the reset that inner git re-reads the very credential
    // config that invoked us and can recurse, or quietly take an SSH path that
    // authenticates as the machine instead of the person.
    //
    // -j keeps the output machine-readable. The response shape is
    // `{"status":…,"data":{"jwt":"…"}}` (verified against bytedcli 0.x), and the
    // token goes straight to git on stdout without touching disk.
    `  __botmux_token="$(GIT_CONFIG_COUNT=0 GIT_SSH_COMMAND=false ${shellSingleQuote(bytedcliPath)} \\`,
    '    -j auth get-codebase-jwt-token 2>/dev/null \\',
    '    | sed -n \'s/.*"jwt"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\')"',
    ...fallback,
    // Empty output makes git report an auth failure, which is the honest
    // outcome; a shell error here would look like a botmux bug instead.
    '  printf %s "$__botmux_token"',
    '  ;;',
    'esac',
    '',
  ].join('\n');
}

const GIT_COMMIT_WRAPPER_MARKER = '# botmux trigger-user git commit identity';
const GIT_MIXED_MODE_REMOTE_MSG = 'botmux: git_remote_unavailable_in_mixed_mode: 混合模式不向会话导出 Git 远端凭据；普通 git push 使用宿主适配和本轮触发人的授权。请使用会话 PATH 中的 git wrapper；直接 SSH/askpass 认证不受支持，不要读取宿主密钥或导出 token。';

/** The legacy askpass and its fallback remain in place for ordinary turns. */
export function renderWebhookGitCredentialHelper(bytedcliPath: string, host: string): string {
  return [
    '#!/bin/sh',
    '[ "$1" = get ] || exit 0',
    '__botmux_protocol=; __botmux_host=',
    'while IFS= read -r line && [ -n "$line" ]; do',
    '  case "$line" in protocol=*) __botmux_protocol=${line#protocol=} ;; host=*) __botmux_host=${line#host=} ;; esac',
    'done',
    '__botmux_host=$(printf %s "${__botmux_host%:443}" | LC_ALL=C tr "[:upper:]" "[:lower:]")',
    `[ "$__botmux_protocol:$__botmux_host" = ${shellSingleQuote(`https:${host.toLowerCase()}`)} ] || exit 0`,
    'unset GIT_CONFIG_PARAMETERS',
    'case "${BOTMUX_MANAGED_CODEBASE_GIT_TURN:-}" in',
    `  ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*) token=$(GIT_CONFIG_COUNT=0 GIT_SSH_COMMAND=false ${shellSingleQuote(bytedcliPath)} auth get-codebase-jwt-token) || token= ;;`,
    '  *) token= ;;',
    'esac',
    'if [ -n "$token" ]; then',
    '  printf \'username=x-access-token\\npassword=%s\\n\\n\' "$token"',
    'else',
    // Git's credential protocol stops before other helpers or askpass.
    '  printf \'quit=true\\n\\n\'',
    'fi',
    '',
  ].join('\n');
}

/** Parse global options in a function so exec receives the original argv. */
export function renderGitCommitWrapper(
  realGit: string,
  resolver?: readonly string[],
  webhook?: { turnPath: string; host: string; helperPath: string; resolver?: readonly string[] },
  refusePush = false,
  pushClient?: readonly string[],
): string {
  const helperKey = webhook ? `credential.https://${webhook.host}.helper` : '';
  const webhookGitConfig = webhook ? [
    [helperKey, ''], [helperKey, `!${shellSingleQuote(webhook.helperPath)}`],
    ...gitSshRewritePairs(webhook.host),
  ].map(([key, value]) => `-c ${shellSingleQuote(`${key}=${value}`)}`).join(' ') : '';
  return [
    '#!/bin/sh',
    GIT_COMMIT_WRAPPER_MARKER,
    `real_git=${shellSingleQuote(realGit)}`,
    'run_git() {',
    ...(webhook && !resolver ? [
      // Keep Git selection equivalent to a normal PATH search, including
      // paths added by login profiles after the worker started.
      '  remaining=${PATH-}',
      '  while :; do',
      '    directory=${remaining%%:*}',
      '    candidate=${directory:-.}/git',
      '    case "$candidate" in',
      '      */cli-identity/*.bin/git) ;;',
      '      *) if [ -f "$candidate" ] && [ -x "$candidate" ] && ! [ "$candidate" -ef "$0" ]; then',
      '        real_git=$candidate; break',
      '      fi ;;',
      '    esac',
      '    case "$remaining" in *:*) remaining=${remaining#*:} ;; *) return 127 ;; esac',
      '  done',
    ] : []),
    ...(webhook ? [
      // The marker is a hint to check the caller. A registered background
      // process can legitimately use ordinary Git during this session turn.
      '  unset BOTMUX_MANAGED_CODEBASE_GIT_TURN',
      '  turn=; identity_turn=',
      `  marker=${shellSingleQuote(webhook.turnPath)}`,
      '  if [ -r "$marker" ]; then',
      '    { IFS= read -r turn; IFS= read -r caller; IFS= read -r key; IFS= read -r identity_turn; } < "$marker"',
      '  fi',
      '  case "$turn:$identity_turn" in',
      `    ${WEBHOOK_CREDENTIAL_TURN_PREFIX}*:*|*:${WEBHOOK_CREDENTIAL_TURN_PREFIX}*)`,
      ...(webhook.resolver ? [
        `      scope=$(${webhook.resolver.map(shellSingleQuote).join(' ')} 2>/dev/null) || scope=`,
        '      if [ "$scope" = legacy ]; then exec "$real_git" "$@"; fi',
      ] : ['      scope=']),
      // On proof failure remain strict for the managed host. The credential
      // helper still needs its own proof and cannot fall back to a cached login.
      `      export BOTMUX_MANAGED_CODEBASE_GIT_TURN="\${scope:-${WEBHOOK_CREDENTIAL_TURN_PREFIX}unverified}"`,
      `      exec "$real_git" ${webhookGitConfig} "$@" ;;`,
      '  esac',
    ] : []),
    '  exec "$real_git" "$@"',
    '}',
    ...(resolver || refusePush ? [
      // Role-specific config outranks user.* even across config scopes. Capture
      // explicit user.* options before overriding the host's four role defaults.
      'capture_user_config() {',
      '  case "$1" in -c) pair=$2 ;; *) pair=${1#--config-env=} ;; esac',
      '  case "${pair%%=*}" in',
      '    [uU][sS][eE][rR].[eE][mM][aA][iI][lL]) override_email=$("$real_git" "$@" config --get user.email) || exit 1 ;;',
      '    [uU][sS][eE][rR].[nN][aA][mM][eE]) override_name=$("$real_git" "$@" config --get user.name) || exit 1 ;;',
      '  esac',
      '}',
      'unset override_name override_email',
      'needs_actor() {',
      '  while [ "$#" -gt 0 ]; do',
      '    case "$1" in',
      // These global forms terminate in version/path/help output (or their own
      // usage error); Git never executes a later subcommand. Do not demand an
      // actor for read-only informational invocations such as `git --help commit`.
      '      -h|--help|--version|--exec-path|--html-path|--man-path|--info-path|--list-cmds|--list-cmds=*) return 1 ;;',
      '      -c) [ "$#" -ge 2 ] || return 1; capture_user_config -c "$2"; shift 2 ;;',
      '      --config-env=*) capture_user_config "$1"; shift ;;',
      '      --config-env) [ "$#" -ge 2 ] || return 1; capture_user_config "--config-env=$2"; shift 2 ;;',
      // Every value-taking global option must list its separate argv form: a
      // missing entry lets the value hit the `*) return 1` passthrough and the
      // commit-family subcommand below it runs unwrapped. --shallow-file is
      // accepted by git 2.39; --replace-git-ref / --attr-source arrive with newer
      // git and the equals forms already stop at the generic `-*)` branch.
      '      -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source|--shallow-file|--replace-git-ref)',
      '        [ "$#" -ge 2 ] || return 1; shift 2 ;;',
      '      -*) shift ;;',
      // Mixed-mode (#4040): explain the mode restriction before an SSH remote
      // can fail host-key verification, or route push through the authorized
      // push client (exit 2 from needs_actor). The credential boundary itself
      // remains the sandbox. Webhook per-turn mode (#4055) is mutually exclusive
      // with strictBroker, so run_git's webhook classification is inert here.
      ...(refusePush ? [pushClient ? '      push) return 2 ;;'
        : `      push) printf '%s\\n' ${shellSingleQuote(GIT_MIXED_MODE_REMOTE_MSG)} >&2; exit 77 ;;`] : []),
      '      commit|commit-tree|merge|cherry-pick|revert|rebase|am|pull)',
      '        case "$#:${2-}" in 2:--abort|2:--quit|2:-h|2:--help) return 1 ;; esac',
      '        return 0 ;;',
      '      *) return 1 ;;',
      '    esac',
      '  done',
      '  return 1',
      '}',
      'needs_actor "$@"',
      'action=$?',
      'case "$action" in',
      // Exit 1: read-only/non-commit invocation — pass through run_git so the
      // webhook marker classification still applies on webhook turns.
      '  1) run_git "$@" ;;',
      ...(pushClient ? [`  2) exec ${pushClient.map(shellSingleQuote).join(' ')} "$@" ;;`] : []),
      'esac',
      ...(resolver ? [
        // The current-actor route attests the turn principal, not a speaker selected
        // for one command. Until it has speaker-aware semantics, never silently
        // attribute a requested BOTMUX_AS call to the principal. Read-only and push
        // paths never reach this guard; the existing askpass flow keeps its own AS handling.
        refuseBotmuxAs('exit', GIT_COMMIT_AS_UNAVAILABLE_MSG),
        `email="$(${resolver.map(shellSingleQuote).join(' ')})" || exit ${IDENTITY_DENIED_EXIT_CODE}`,
        // Ambient identity env vars outrank every -c config key (git gives them
        // precedence over all config scopes). A shell profile or an export inside
        // the session would otherwise let a PATH-wrapped commit land with the
        // machine's identity, exactly the mis-attribution this wrapper exists to
        // stop. The IDENT combined forms are cleared too: ignored by some git
        // versions, but the same channel wherever they are honored. Explicit argv
        // overrides (-c user.*, --author) still win via the capture above.
        'unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_IDENT',
        'unset GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_COMMITTER_IDENT',
        'name=${override_name-${email%@*}}',
        'email=${override_email-$email}',
        'run_git -c "user.name=$name" -c "user.email=$email" -c "author.name=$name" -c "author.email=$email" -c "committer.name=$name" -c "committer.email=$email" "$@"',
      ] : ['run_git "$@"']),
    ] : ['run_git "$@"']),
    '',
  ].join('\n');
}

/** Filename of the git askpass helper inside a session's wrapper dir. */
export const GIT_ASKPASS_BASENAME = 'botmux-git-askpass';

/**
 * Install the git askpass helper next to the tool wrappers.
 *
 * Points at the WRAPPED bytedcli (inside `binDir`) rather than the real binary,
 * so the identity file is consulted on every git operation just as it is for a
 * direct `bytedcli` call.
 *
 * Returns the helper path, or null when bytedcli is not wrapped for this session
 * — without it there is no way to mint a JWT, and a helper that always failed
 * would turn "no credentials" into an opaque git error.
 */
export function installGitAskpass(
  binDir: string,
  wrappedBytedcliInstalled: boolean,
  exchangeUrl?: string,
): string | null {
  if (!wrappedBytedcliInstalled) return null;
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const path = join(binDir, GIT_ASKPASS_BASENAME);
  atomicWritePrivateSync(
    path,
    renderGitAskpassScript(join(binDir, 'bytedcli'), exchangeUrl),
    0o755,
  );
  return path;
}

/**
 * The git `-c` content pairs that force an identity-bearing HTTPS path for
 * `host`: a host-scoped credential helper plus two URL rewrites.
 *
 * This array is the AUTHORITATIVE carrier of the turn's git identity: callers
 * that forward env into a shell-wrapped pane must pass exactly these pairs
 * (see SpawnOpts.gitConfigPairs) rather than scan the environment for numbered
 * `GIT_CONFIG_*` entries, which an ambient layer can push past the authored
 * set.
 *
 * Two settings, for two different escapes:
 *  - `credential.https://<host>.helper` binds the helper to that host alone, so
 *    it never answers prompts for unrelated remotes.
 *  - `url.https://<host>/.insteadOf ssh://git@<host>/` rewrites SSH remotes to
 *    HTTPS. Without it a repo cloned over SSH keeps authenticating with the
 *    machine's key — the push lands under the host's identity and the whole
 *    attribution chain silently breaks.
 */
export function gitIdentityConfigPairs(
  askpassPath: string,
  host: string,
): Array<[string, string]> {
  return [
    [`credential.https://${host}.helper`, `!f() { "${askpassPath}" "$@"; }; f`],
    ...gitSshRewritePairs(host),
  ];
}

function gitSshRewritePairs(host: string): Array<[string, string]> {
  return [
    [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`],
    [`url.https://${host}/.insteadOf`, `git@${host}:`],
  ];
}

/**
 * Encode {@link gitIdentityConfigPairs} as `GIT_CONFIG_*` env entries rather
 * than writing a config file: they apply to this session's git only, leave the
 * user's own `~/.gitconfig` untouched, and vanish with the process. Used by the
 * direct-exec backends (PTY, env -i strict panes), which receive the child
 * environment wholesale; the shell-wrapped backends instead rebuild the entries
 * from the pair carrier.
 */
export function gitIdentityConfigEnv(
  askpassPath: string,
  host: string,
): Record<string, string> {
  return encodeGitConfigPairs(gitIdentityConfigPairs(askpassPath, host));
}

/**
 * Encode turn-authored git `-c` pairs as the `GIT_CONFIG_*` env block
 * (`GIT_CONFIG_COUNT` + contiguous 0..n-1 KEY/VALUE entries). The inverse of
 * the pane-side rebuild in buildBotmuxEnvAssignments: direct-exec backends
 * (PTY, env -i strict panes) consume the child environment wholesale, so the
 * worker places exactly this encoded block there after wiping any ambient
 * numbered git config entries.
 */
export function encodeGitConfigPairs(
  pairs: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/**
 * Reset the whole git command-line config channel in a child environment to
 * exactly the turn-authored `pairs`: every inherited
 * GIT_CONFIG_COUNT/GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> is deleted first
 * (nested CLIs and hooks share GIT_CONFIG_COUNT as an accumulator, so a
 * spawned child can carry a pushed-up count and arbitrary high-index pairs),
 * then the contiguous 0..n-1 block is published. With no authored pairs the
 * channel is left empty rather than carrying an ambient count.
 *
 * This is the direct-exec counterpart of the shell pane carrier rebuild:
 * PTY children and env -i strict panes inherit the environment wholesale, so
 * the reset has to happen here, in the worker-built env.
 */
export function applyTurnGitConfigEnv(
  env: NodeJS.ProcessEnv,
  pairs: ReadonlyArray<readonly [string, string]>,
): void {
  for (const key of Object.keys(env)) {
    if (key === 'GIT_CONFIG_COUNT' || GIT_CONFIG_PAIR_ENV_KEY.test(key)) delete env[key];
  }
  if (pairs.length) Object.assign(env, encodeGitConfigPairs(pairs));
}

export interface TriggerUserCliEnvOptions {
  /** Actual live protected relay; never taken from Bot configuration. */
  attestedLoopback?: boolean;
  /** The session runs in a fresh bwrap root that only mounts CANONICAL paths.
   *  A symlinked home / data root (`/home/u` -> `/data00/home/u`) has no alias
   *  there, so every path written into the session env or a generated script
   *  must be the realpath. Left off, nothing changes for unsandboxed sessions. */
  canonicalPaths?: boolean;
  /** Actual spawn-network fact, not a value re-derived from frozen config.
   *  False means the engaged sandbox cuts the daemon loopback (--unshare-net or
   *  slirp); undefined preserves the legacy callers that have no network fact. */
  loopbackShared?: boolean;
  /** Effective PATH to search for real governed binaries (defaults to `childEnv.PATH`). */
  effectivePath?: string;
  /** Effective `$SHELL` for the session (e.g. per-bot env override, defaults to `childEnv.SHELL`). */
  effectiveShell?: string;
}

/**
 * The single wiring seam every CLI/engine spawn site must call to install the
 * trigger-user identity: it prepares the wrapper env (PATH shim, askpass,
 * wrappers) AND resets the git command-line config channel to the authored
 * pair set in one step, returning that set so pane-style backends also carry
 * it via SpawnOpts.gitConfigPairs.
 *
 * Keeping prepare + reset in ONE function is load-bearing: calling only
 * prepareTriggerUserCliEnv leaves an inherited/pushed-up GIT_CONFIG_COUNT and
 * ambient high-index pairs in the env (the field failure — git aborts or a
 * foreign pair silently applies), which is what happened on the RPC
 * app-server engineEnv path before it used this seam. Native-pane spawns,
 * PTY, env -i strict panes and RPC app-servers all go through here.
 */
export function prepareTurnGitConfigEnv(
  env: NodeJS.ProcessEnv,
  sessionDataDir: string | undefined,
  sessionId: string,
  policy: TriggerUserAuthConfig | undefined,
  log: (message: string) => void,
  model: IdentityStorageModel,
  execution?: { appId: string; ipcPort?: number },
  options?: TriggerUserCliEnvOptions,
): Array<[string, string]> {
  const pairs = prepareTriggerUserCliEnv(env, sessionDataDir, sessionId, policy, log, model, execution, options);
  applyTurnGitConfigEnv(env, pairs);
  return pairs;
}

/**
 * Locate the real tool binary, skipping any botmux wrapper.
 *
 * `which` would happily return our own wrapper once it is on PATH, producing a
 * script that execs itself forever. Scanning the caller-supplied PATH while
 * excluding the wrapper dir keeps that impossible by construction.
 */
export function findRealToolBinary(
  tool: string,
  pathValue: string | undefined,
  excludeDirs: readonly string[] = [],
): string | null {
  const excluded = new Set(excludeDirs.filter(Boolean).map(dir => resolve(dir)));
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (!dir || excluded.has(resolve(dir)) || isCliIdentityPath(dir)) continue;
    const candidate = resolve(dir, tool);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* not here, keep looking */ }
  }
  return null;
}

/**
 * `realpath` that tolerates a not-yet-created tail: resolve the deepest existing
 * ancestor and re-append the rest. Used to name a path the way a fresh bwrap
 * root will see it. A relative path is returned as is: resolving it would
 * silently anchor it to this process's cwd.
 */
export function canonicalPathNearest(path: string): string {
  if (!path.startsWith('/')) return path;
  try { return realpathSync(path); } catch { /* fall through to the parent */ }
  const parent = dirname(path);
  return parent === path ? path : join(canonicalPathNearest(parent), basename(path));
}

/**
 * How a host path has to be written into a session's env or into a script the
 * session runs. A sandboxed session (`canonicalPaths`) lives in a fresh bwrap
 * root that only mounts canonical paths, so a symlinked home / data root
 * (`/home/u` -> `/data00/home/u`) has no alias there: absolute paths are named
 * by realpath. Everything else — unsandboxed sessions, relative paths, flags in
 * a runner argv — is returned unchanged.
 */
export function sessionVisiblePath(path: string, canonicalPaths: boolean | undefined): string {
  return canonicalPaths ? canonicalPathNearest(path) : path;
}

/** Install identity interception on the process that actually executes tools.
 * Used before both native CLI and RPC app-server startup. In the proven model
 * no token is copied into the process environment or disk: the wrapper fetches
 * the current turn's identity from the daemon over the proven loopback channel
 * on each call; the single model keeps one daemon-written, turn-checked file.
 *
 * Returns the git `-c` content pairs authored for THIS turn (empty when git
 * attribution is not installed). Shell-wrapped backends must forward exactly
 * that list via SpawnOpts.gitConfigPairs instead of reading GIT_CONFIG_* out
 * of the environment. */
export function prepareTriggerUserCliEnv(
  childEnv: NodeJS.ProcessEnv, sessionDataDir: string | undefined, sessionId: string,
  policy: TriggerUserAuthConfig | undefined, log: (message: string) => void,
  model: IdentityStorageModel,
  execution?: { appId: string; ipcPort?: number },
  options?: TriggerUserCliEnvOptions,
): Array<[string, string]> {
  const strictBroker = !!sessionDataDir && bytecloudExportBlocked(sessionDataDir, sessionId, policy);
  if (strictBroker) {
    if (process.platform !== 'linux' || model !== 'proven' || !execution?.ipcPort || (options?.loopbackShared === false && options.attestedLoopback !== true)) {
      throw new Error('ByteCloud broker requires Linux proven identity and host loopback');
    }
    // A disabled live mode never relaxes a previously strict session.
    policy = { ...policy, enabled: true, tools: [...new Set([...(policy?.enabled ? policy.tools : []), 'bytedcli' as const])] };
    clearStrictBytecloudArtifacts(sessionDataDir!, sessionId);
  }
  if (policy?.enabled && policy.gitCommitIdentity && options?.loopbackShared === false && options.attestedLoopback !== true) {
    throw new Error('triggerUserAuth.gitCommitIdentity 需要会话内可访问 daemon loopback；'
      + '当前沙盒通过 --unshare-net 或 slirp 隔离了 loopback，无法核验当前回合触发人。'
      + '请关闭 gitCommitIdentity，或调整沙盒网络后重启会话');
  }
  const gitCommitIdentity = policy?.enabled === true && policy.gitCommitIdentity === true;
  const webhookGitHost = !strictBroker && capabilityOn(policy, 'bytecloud') ? policy?.gitHost : undefined;
  // Before anything else, including the early return below: a policy that is
  // off now may have been on when this session last spawned.
  if (sessionDataDir) {
    try {
      const removed = removeUngovernedIdentityWrappers(sessionDataDir, sessionId, policy);
      if (removed.length) log(`[trigger-user-auth] removed wrappers no longer governed: ${removed.join(', ')}`);
    } catch (e) {
      log(`[trigger-user-auth] WARN could not remove ungoverned wrappers: ${(e as Error).message}`);
    }
  }
  if (sessionDataDir && !gitCommitIdentity && !webhookGitHost) {
    const git = join(sessionIdentityBinDir(sessionDataDir, sessionId), 'git');
    try {
      const stat = lstatSync(git);
      if (stat.isFile() && stat.size <= 64 * 1024
        && readFileSync(git, 'utf8').split('\n', 2)[1] === GIT_COMMIT_WRAPPER_MARKER) {
        rmSync(git, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`[trigger-user-auth] WARN could not remove git commit wrapper: ${(error as Error).message}`);
      }
    }
  }
  // The worker may legitimately filter every ordinary tool out (the dedicated
  // Lark binding owns lark-cli). Git attribution is an independent opt-in and
  // must still be installed; otherwise an explicit request silently falls back
  // to the host's author/committer.
  //
  // Contract: when identity policy is off / no governed tools, this path must
  // leave the real binary and any operator-provided shim untouched. Invocation
  // auditing for governed bytedcli sessions is attached in the wrapping loop
  // below; installing an observation wrapper here would change the off-policy
  // execution PATH and break the native/operator-shim contract.
  if (!policy?.enabled || (!policy.tools.length && !gitCommitIdentity) || !sessionDataDir) return [];
  const canonicalPaths = options?.canonicalPaths === true;
  sessionDataDir = sessionVisiblePath(sessionDataDir, canonicalPaths);
  childEnv.SESSION_DATA_DIR = sessionDataDir;
  childEnv.BOTMUX_SESSION_ID = sessionId;
  const wrapperDir = sessionIdentityBinDir(sessionDataDir, sessionId);
  // Turn-authored git -c pairs; returned to the caller for the pane carrier.
  let gitConfigPairs: Array<[string, string]> = [];
  let identityResolver: string[] | undefined;
  let gitResolver: string[] | undefined;
  let gitWebhookResolver: string[] | undefined;
  if (gitCommitIdentity || (model === 'proven' && execution)) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const sourceExecArgs = process.execArgv.map((arg, index, args) =>
      args[index - 1] === '--import' && arg === 'tsx' ? createRequire(import.meta.url).resolve('tsx') : arg);
    const runner = moduleDir.endsWith('/src/core')
      ? { command: process.execPath, args: [...sourceExecArgs, resolve(moduleDir, '../cli-identity-runner.ts')] }
      : resolveEntrySpawn('cli-identity-runner', resolve(moduleDir, '..'));
    const launcher = [runner.command, ...runner.args].map(p => sessionVisiblePath(p, canonicalPaths));
    if (gitCommitIdentity) gitResolver = [...launcher, '--git-actor-email'];
    if (model === 'proven' && execution) {
      const sessionArgs = ['--session-id', sessionId, '--app-id', execution.appId, '--ipc-port', String(execution.ipcPort)];
      identityResolver = [...launcher, '--data-dir', sessionDataDir, ...sessionArgs, '--tool'];
      if (process.platform === 'linux' && webhookGitHost && execution.ipcPort && (options?.loopbackShared !== false || options.attestedLoopback)) {
        gitWebhookResolver = [...launcher, ...sessionArgs, '--git-webhook-turn'];
      }
    }
  }
  // Initialize the directory for THIS model before sandbox spawn so its bound
  // directory survives the existence-filter and leftovers from the other model
  // (or an older layout) are cleared rather than reused. Expand the governed
  // tool list to include the Codebase companion exactly as publication does.
  const capabilities = capabilitiesOf(policy);
  const identityTools = identityToolsFor(policy.tools, strictBroker ? new Set([...capabilities, 'bytecloud']) : capabilities);
  if (!capabilities.has('bytecloud')) stripByteCloudCredentials(sessionDataDir, sessionId);
  try {
    ensureSessionIdentityStorage(
      sessionDataDir,
      sessionId,
      identityTools,
      model,
    );
  } catch (e) {
    if (strictBroker) throw e;
    log(`[trigger-user-auth] WARN could not initialize identity storage: ${(e as Error).message}`);
  }
  const brokerRunner = strictBroker
    ? resolveEntrySpawn('bytedcli-exec-runner', resolve(dirname(fileURLToPath(import.meta.url)), '..')) : undefined;
  const brokerClient = brokerRunner ? [brokerRunner.command, ...brokerRunner.args,
    '--session-id', sessionId, '--ipc-port', String(execution!.ipcPort), '--'].map(value => sessionVisiblePath(value, canonicalPaths)) : undefined;
  const toolSearchPath = options?.effectivePath ?? childEnv.PATH;
  let installedAny = false;
  const missingTools: string[] = [];
  if (gitResolver || webhookGitHost || strictBroker) {
    if (gitResolver && process.platform !== 'linux') {
      // The resolver proves lineage through /proc and the daemon's loopback
      // peer scan, neither of which exists off Linux. The wrapper still fails
      // closed (every governed subcommand exits 77); say why in the log so the
      // refusal is not mistaken for an authorization problem.
      log('[trigger-user-auth] WARN gitCommitIdentity is supported only on Linux; '
        + 'on this platform git commit-family commands will be refused until it is turned off');
    }
    const realGit = findRealToolBinary('git', toolSearchPath, [wrapperDir]);
    if (!realGit && gitResolver) throw new Error('gitCommitIdentity requires git on PATH');
    mkdirSync(wrapperDir, { recursive: true, mode: 0o700 });
    const helperPath = join(wrapperDir, 'botmux-webhook-git-credential');
    if (webhookGitHost) {
      atomicWritePrivateSync(helperPath, renderWebhookGitCredentialHelper(join(wrapperDir, 'bytedcli'), webhookGitHost), 0o755);
    }
    // Install the git wrapper when a real git is visible on the effective
    // daemon PATH (aligned with the login-shell probe via effectivePath), or
    // in webhook mode where run_git re-searches PATH at invocation time (so a
    // git added by a later login shell is still found). In strict mode without
    // an initial git (#4040 behavior), writing a real_git='' wrapper would
    // intercept that later PATH git and fail with 126.
    if (realGit || webhookGitHost) {
      // #4040 mixed-mode push authorization client (strict broker mode). The
      // webhook per-turn path (#4055) is mutually exclusive with strictBroker.
      const pushClient = strictBroker && brokerRunner && realGit ? [brokerRunner.command, ...brokerRunner.args,
        '--session-id', sessionId, '--ipc-port', String(execution!.ipcPort), '--git-push',
        realGit, '--git-host', policy?.gitHost ?? '', '--'].map(value => sessionVisiblePath(value, canonicalPaths)) : undefined;
      atomicWritePrivateSync(join(wrapperDir, 'git'), renderGitCommitWrapper(
        realGit ? sessionVisiblePath(realGit, canonicalPaths) : '', gitResolver,
        webhookGitHost ? { turnPath: sessionActiveTurnPath(sessionDataDir, sessionId), host: webhookGitHost,
          helperPath, resolver: gitWebhookResolver } : undefined,
        strictBroker, pushClient,
      ), 0o755);
    }
  }
  for (const [tool, commandName] of identityTools.flatMap(tool =>
    [tool, ...(IDENTITY_WRAPPER_ALIASES[tool] ?? [])].map(name => [tool, name] as const))) {
    try {
      const real = strictBroker && tool !== 'lark-cli' ? '/bin/false' : findRealToolBinary(commandName, toolSearchPath, [wrapperDir]);
      if (!real) {
        installMissingToolIdentityWrapper(wrapperDir, commandName);
        installedAny = true;
        missingTools.push(commandName);
        log(`[trigger-user-auth] WARN ${commandName} not found on host daemon PATH; installed fail-closed placeholder wrapper (exit ${IDENTITY_DENIED_EXIT_CODE})`);
        continue;
      }
      const realInSession = sessionVisiblePath(real, canonicalPaths);
      installIdentityWrapper(wrapperDir, tool, realInSession, model, identityResolver,
        { meego: !capabilities.has('meego'), bytecloud: !capabilities.has('bytecloud'),
          ...(tool === 'bytedcli' && !strictBroker ? { auditObserved: true } : {}), ...(brokerClient ? { brokerClient } : {}) }, commandName);
      if (tool === 'bytedcli' && !strictBroker) installBytedcliAuditWrapper(wrapperDir, sessionDataDir, sessionId,
        execution?.appId ?? '', realInSession, true, canonicalPaths);
      installedAny = true;
      log(`[trigger-user-auth] wrapping ${commandName} -> ${realInSession}`);
    } catch (e) {
      // A missing wrapper means the tool keeps its previous behavior; it must
      // not stop the session from starting.
      if (strictBroker) throw e;
      log(`[trigger-user-auth] WARN could not wrap ${tool}: ${(e as Error).message}`);
    }
  }
  // Do not install an observation-only bytedcli wrapper when bytedcli is not a
  // governed identity tool: that would alter the native/operator-shim PATH
  // contract (e.g. lark-cli-only or capability-off sessions). Governed bytedcli
  // auditing is attached inside the wrapping loop above.
  if (missingTools.length) {
    log(`[trigger-user-auth] WARN governed tool(s) missing from host daemon PATH (${missingTools.join(', ')}); `
      + `calls will exit ${IDENTITY_DENIED_EXIT_CODE} instead of falling back to host credentials — `
      + 'verify installation or restart daemon under a complete PATH (`botmux restart`)');
  }
  // Every governed tool failed to wrap, yet the policy is on. The session
  // then runs completely unprotected while the operator believes otherwise —
  // the failure mode observed in production, where the agent cheerfully
  // reported `identity: user` (the machine account) as "normal". Absence of a
  // wrapper is invisible by nature, so it has to be said out loud.
  if (!installedAny && identityTools.length) {
    log('[trigger-user-auth] WARN no tool wrapper installed — this session is NOT running under '
      + 'trigger-user identity; calls will use whatever credentials the machine has');
  }
  if (installedAny || gitResolver || webhookGitHost) {
    childEnv.PATH = [wrapperDir, ...(childEnv.PATH ?? '').split(delimiter).filter(p => p !== wrapperDir)].join(delimiter);
    // A prepend alone loses to path_helper or /etc/profile + ~/.bashrc in the
    // login / interactive shell the agent's tool calls run through — see
    // installLoginShellPathShim. These vars put the wrapper dir back in front
    // after startup files have run, without touching the user's dotfiles.
    try {
      applyLoginShellPathShim(childEnv, wrapperDir, {
        pathValue: toolSearchPath,
        effectiveShell: options?.effectiveShell,
        canonicalPaths,
      });
    } catch (e) {
      // Without the shim a login shell resolves the REAL tool, which is the
      // silent-bypass this feature exists to prevent. Say so loudly rather
      // than letting the session look protected while it is not.
      if (strictBroker || webhookGitHost) throw e;
      log(`[trigger-user-auth] WARN login-shell PATH shim not installed (${(e as Error).message}); `
        + `tool calls made through a login shell may bypass the identity wrapper`);
    }
  }
  // Git attribution: a push over HTTPS to Codebase authenticates with a
  // Codebase JWT, which git mints via GIT_ASKPASS and which reads none of the
  // env vars above. Without this, work pushed on someone's behalf carries the
  // machine's identity — and "who opened this MR" is exactly what this feature
  // exists to fix. The helper asks the WRAPPED bytedcli, so it inherits the
  // per-turn identity with no second credential path to keep in sync.
  if (strictBroker) {
    const denied = join(wrapperDir, GIT_ASKPASS_BASENAME);
    atomicWritePrivateSync(denied, '#!/bin/sh\n'
      + `printf '%s\\n' ${shellSingleQuote(GIT_MIXED_MODE_REMOTE_MSG)} >&2\n`
      + 'exit 77\n', 0o755);
    childEnv.GIT_ASKPASS = denied;
    childEnv.GIT_TERMINAL_PROMPT = '0';
    gitConfigPairs = [['credential.helper', ''], ['core.askPass', denied]];
  }
  if (!strictBroker && capabilities.has('bytecloud')
      && identityWrapperInstalled(wrapperDir, 'bytedcli')) {
    try {
      const askpass = installGitAskpass(
        wrapperDir,
        true,
        policy.gitTokenExchangeUrl,
      );
      if (askpass) {
        childEnv.GIT_ASKPASS = askpass;
        // Bind the helper to the configured code host and rewrite SSH remotes
        // to HTTPS for it. Without the rewrite, a repo cloned over SSH keeps
        // authenticating with the machine's key and the attribution chain
        // breaks silently. Scoped via GIT_CONFIG_* env so the operator's own
        // ~/.gitconfig is never touched.
        if (policy.gitHost) {
          gitConfigPairs = gitIdentityConfigPairs(askpass, policy.gitHost);
          // Direct-exec backends (PTY, env -i strict panes) receive childEnv
          // wholesale, so also publish the encoded entries there. The
          // shell-wrapped backends rebuild them from the returned carrier.
          Object.assign(childEnv, gitIdentityConfigEnv(askpass, policy.gitHost));
          log(`[trigger-user-auth] git pushes to ${policy.gitHost} authenticate as the acting user`);
        } else {
          log('[trigger-user-auth] git askpass installed; set triggerUserAuth.gitHost to also force HTTPS for a code host');
        }
      }
    } catch (e) {
      log(`[trigger-user-auth] WARN could not install the git credential helper: ${(e as Error).message}`);
    }
  }
  return gitConfigPairs;
}
