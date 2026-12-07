/**
 * `botmux bots invite --bot <name|larkAppId>...` — the local + federation mode of
 * "add bots to an EXISTING chat", mirroring `create-group --bot`.
 *
 * The platform mode (`--team` + `--agent`) needs a central-platform binding; a
 * LAN federation without one could create a new group with remote bots
 * (`create-group --bot`, team-bot-directory) but could not add them to the group
 * it is already in. This module holds the pure pieces of that path so they can be
 * tested without Lark or a daemon:
 *
 *  - {@link parseBotsInviteMode}: picks platform vs local mode; `--bot` together
 *    with `--team`/`--agent` is an error, never a guess.
 *  - {@link resolveInviteBotRefs}: resolves refs against the local roster
 *    (bots.json + bots-info.json) and the team directory (platform team +
 *    federation rosters) MERGED and de-duplicated by appId, exactly like in-group
 *    `/invite`: one app → target; several apps under one name → ambiguous (the
 *    caller must use the larkAppId); nothing → invalid. A bare `cli_…` id that is
 *    in neither roster is rejected — this command is not a way to add arbitrary
 *    apps.
 *  - {@link runLocalInvite}: refuses p2p / unknown chat modes and the bot hall,
 *    skips bots already in the chat, then adds the rest through the proxy bot in
 *    batches, retrying one by one when a whole batch fails (same fallback as
 *    `/invite` and group-creator).
 *
 * Authorization (who may run it, which bot acts as proxy, which chat) is decided
 * by the CLI glue in cli.ts before any of this runs.
 */

import { SESSION_TURN_MARKER_ENV_KEYS } from '../utils/child-env.js';

export type BotsInviteMode =
  | { kind: 'platform' }
  | { kind: 'local'; chatId?: string; botRefs: string[]; jsonStatus: boolean }
  | { kind: 'error'; error: string };

function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) out.push('');
      else { out.push(next); i++; }
    } else if (a.startsWith(flag + '=')) {
      out.push(a.slice(flag.length + 1));
    }
  }
  return out;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some(a => a === flag || a.startsWith(flag + '='));
}

export const BOTS_INVITE_LOCAL_USAGE =
  '用法: botmux bots invite [--chat <chatId>] --bot <name|larkAppId> [--bot ...] [--json-status]';

/**
 * Classify a process as a botmux session child rather than a host terminal.
 * The marker set is the canonical {@link SESSION_TURN_MARKER_ENV_KEYS} — the
 * same list fleet entrypoints scrub at process boundaries (routing ids, the
 * frozen owner identity markers, sandbox/read-isolation verdicts, per-session
 * display/reply env, …). Maintaining a hand-picked subset here once missed
 * 35 of the 45 keys: a partially cleaned session (e.g. an ownerless session
 * that only retains the worker-injected `BOTMUX=1` pane marker, or a
 * surviving `BOTMUX_CHAT_TYPE` / `BOTMUX_READ_ISOLATION`) fell through to the
 * host fallback and bypassed the turn operator gate.
 *
 * The marker values are context evidence only — never caller identity; the
 * caller is always attested through turn provenance / the operator allowlist.
 * If turn attestation returns no session but ANY canonical marker is set, the
 * process is an agent shell with variables stripped (or a leaked session
 * environment), never a genuine host terminal: the host fallback fails closed.
 * A process that strips every marker and severs the process tree is
 * indistinguishable from a host shell by local signals and stays on the host
 * trust path (the same boundary every host CLI command has).
 */
export function findBotsInviteSessionContextLeak(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return SESSION_TURN_MARKER_ENV_KEYS.filter(key => env[key]?.trim());
}

/** Platform mode stays the default; `--bot` selects the local/federation mode. */
export function parseBotsInviteMode(rest: readonly string[]): BotsInviteMode {
  if (!hasFlag(rest, '--bot')) return { kind: 'platform' };
  if (hasFlag(rest, '--team') || hasFlag(rest, '--agent')) {
    return {
      kind: 'error',
      error: '--bot（本机/联邦模式）不能和 --team / --agent（平台模式）一起用，请二选一。',
    };
  }
  const rawRefs = flagValues(rest, '--bot');
  if (rawRefs.some(r => !r.trim())) {
    return { kind: 'error', error: `--bot 后面要跟 bot 名字或 larkAppId。\n${BOTS_INVITE_LOCAL_USAGE}` };
  }
  const botRefs = [...new Set(rawRefs.map(r => r.trim()))];
  const chats = flagValues(rest, '--chat').map(c => c.trim());
  if (chats.some(c => !c)) {
    return { kind: 'error', error: `--chat 后面要跟群 chatId（oc_…）。\n${BOTS_INVITE_LOCAL_USAGE}` };
  }
  if (new Set(chats).size > 1) {
    return { kind: 'error', error: '--chat 只能指定一个群。' };
  }
  return {
    kind: 'local',
    chatId: chats[0],
    botRefs,
    jsonStatus: rest.includes('--json-status'),
  };
}

export interface InviteTarget {
  larkAppId: string;
  botName: string;
  /** `local` for this deployment; otherwise the team-directory source label. */
  source: string;
}

export interface ResolvedInviteRefs {
  targets: InviteTarget[];
  ambiguous: Array<{ ref: string; candidates: InviteTarget[] }>;
  invalid: string[];
  /**
   * Trimmed display names that map to MORE THAN ONE distinct app in the merged
   * roster (after excludedAppIds). A live member row carrying such a name can
   * never be treated as positive presence evidence for one specific target, so
   * the pre-write name idempotency skip must not use it. Computed over the full
   * candidate universe, not just the invoked refs: an explicit appId ref still
   * carries its shared display name.
   */
  ambiguousNames: string[];
}

export interface InviteRosters {
  /** bots.json of this deployment (may be empty when the CLI is read-isolated). */
  localConfigs: ReadonlyArray<{ larkAppId: string; cliId?: string }>;
  /** bots-info.json of this deployment. */
  localBotInfo: ReadonlyArray<{ larkAppId: string; botName: string | null }>;
  /** Platform team + federation rosters (team-bot-directory). */
  teamDirectory: ReadonlyArray<{ larkAppId: string; botName: string; source: string }>;
  /** App ids that must never become invite targets (e.g. local apiOnly/core-only
   *  bots that may still be advertised by a stale platform/federation roster). */
  excludedAppIds?: ReadonlySet<string>;
}

/**
 * Resolve `--bot` refs. Local and team candidates are merged before deciding, so
 * a same-named bot on another machine is reported as ambiguous instead of the
 * local one being picked silently.
 */
export function resolveInviteBotRefs(refs: readonly string[], rosters: InviteRosters): ResolvedInviteRefs {
  const localName = new Map<string, string>();
  for (const b of rosters.localBotInfo) if (b.botName) localName.set(b.larkAppId, b.botName);

  const candidates: InviteTarget[] = [];
  for (const c of rosters.localConfigs) {
    if (rosters.excludedAppIds?.has(c.larkAppId)) continue;
    candidates.push({ larkAppId: c.larkAppId, botName: localName.get(c.larkAppId) ?? c.cliId ?? c.larkAppId, source: 'local' });
  }
  for (const b of rosters.localBotInfo) {
    if (!b.botName || rosters.excludedAppIds?.has(b.larkAppId)) continue;
    candidates.push({ larkAppId: b.larkAppId, botName: b.botName, source: 'local' });
  }
  for (const d of rosters.teamDirectory) {
    if (rosters.excludedAppIds?.has(d.larkAppId)) continue;
    candidates.push({ larkAppId: d.larkAppId, botName: d.botName, source: d.source });
  }
  const cliIdOf = new Map<string, string>();
  for (const c of rosters.localConfigs) if (c.cliId) cliIdOf.set(c.larkAppId, c.cliId);

  // Names shared by distinct apps across the WHOLE merged roster (duplicate
  // candidate rows for one app collapse via the appId set).
  const nameAppIds = new Map<string, Set<string>>();
  for (const c of candidates) {
    const name = c.botName.trim();
    if (!name) continue;
    const apps = nameAppIds.get(name) ?? new Set<string>();
    apps.add(c.larkAppId);
    nameAppIds.set(name, apps);
  }
  const ambiguousNames = [...nameAppIds.entries()]
    .filter(([, apps]) => apps.size > 1)
    .map(([name]) => name)
    .sort();

  const out: ResolvedInviteRefs = { targets: [], ambiguous: [], invalid: [], ambiguousNames };
  const seen = new Set<string>();
  for (const raw of refs) {
    const ref = raw.trim();
    if (!ref) continue;
    let hits = candidates.filter(c => c.larkAppId === ref);
    if (hits.length === 0) {
      const lower = ref.toLowerCase();
      hits = candidates.filter(c => c.botName.trim().toLowerCase() === lower);
      if (hits.length === 0) {
        // cliId is only a fallback for local bots whose name is not known yet.
        hits = candidates.filter(c => c.source === 'local' && cliIdOf.get(c.larkAppId)?.toLowerCase() === lower);
      }
    }
    // One entry per app; prefer the local label (this deployment knows it best).
    const byApp = new Map<string, InviteTarget>();
    for (const h of hits) {
      const prev = byApp.get(h.larkAppId);
      if (!prev || (prev.source !== 'local' && h.source === 'local')) byApp.set(h.larkAppId, h);
    }
    const apps = [...byApp.values()];
    if (apps.length === 0) out.invalid.push(ref);
    else if (apps.length > 1) out.ambiguous.push({ ref, candidates: apps });
    else if (!seen.has(apps[0].larkAppId)) {
      seen.add(apps[0].larkAppId);
      out.targets.push(apps[0]);
    }
  }
  return out;
}

export interface LocalInviteDeps {
  /** Strict chat-mode lookup through the proxy bot; `unknown` when it cannot tell. */
  chatMode(proxyAppId: string, chatId: string): Promise<'group' | 'topic' | 'p2p' | 'unknown'>;
  isHallChat(chatId: string): boolean;
  /** App ids of bots already in the chat. May throw — detection is best-effort. */
  botAppIdsInChat(proxyAppId: string, chatId: string): Promise<Set<string>>;
  addBots(
    proxyAppId: string,
    chatId: string,
    appIds: string[],
  ): Promise<Array<{ id: string; ok: boolean; error?: string; outcome?: InviteAddOutcome }>>;
  warn?(message: string): void;
  /** Reliable bot count of the chat (`chat.get` bot_count), used for count-based
   *  post-add shortfall detection — the same signal create-group uses. Undefined
   *  when the lookup fails. */
  readBackBotCount?(proxyAppId: string, chatId: string): Promise<number | undefined>;
  /** Reliable pre-write member rows for idempotent name-based already-skip of
   *  pure remote bots (the appId pre-read cannot see their empty-appId rows). */
  readExistingMembers?(proxyAppId: string, chatId: string): Promise<{ rows: ReadBackMember[]; reliable: boolean }>;
  /** Delay between count reads for visibility lag (tests inject immediate). */
  readBackDelay?(ms: number): Promise<void>;
}

/**
 * Outcome class of one add-members call. `rejected` = the API answered with a
 * definitive per-id rejection (non-zero business code / invalid id); `unknown`
 * = the response was lost (timeout, abort, connection/network failure, HTTP 5xx)
 * so the server may already have committed the join.
 */
export type InviteAddOutcome = 'rejected' | 'unknown';

/**
 * Classify a per-id add failure from its error text when the transport layer
 * did not propagate a structured {@link InviteAddOutcome}. The production
 * `addBotToChat` stamps the outcome structurally; this is the shared fallback
 * for injected deps and keeps human wording and the JSON protocol on one
 * classification. Patterns cover the observed transport shapes:
 * `Request failed with status code 500`, `connect ETIMEDOUT`, `AbortError`, …
 */
export function classifyInviteFailureOutcome(error: string | undefined): InviteAddOutcome {
  const e = (error ?? '').toLowerCase();
  if (!e) return 'rejected';
  const unknownPatterns: readonly RegExp[] = [
    /timeout/,
    /timed out/,
    /etimedout/,
    /esockettimedout/,
    /socket hang up/,
    /aborterror/,
    /aborted/,
    /operation was aborted/,
    /fetch failed/,
    /network/,
    /econn/,
    /enotfound/,
    /eai_again/,
    /ehostunreach/,
    /gateway/,
    /status code 5\d\d/,
    /\b500\b/,
    /\b502\b/,
    /\b503\b/,
    /\b504\b/,
    /bad gateway/,
    /service unavailable/,
    /gateway timeout/,
    /internal server error/,
  ];
  return unknownPatterns.some(re => re.test(e)) ? 'unknown' : 'rejected';
}

/** One membership row used by the pre-write idempotent name skip. */
export interface ReadBackMember {
  /** Bound botmux app id; empty/undefined for pure remote bots the observer
   *  cannot bind to a local/roster app. */
  larkAppId?: string;
  /** Observer-scoped display name from the member list. */
  displayName?: string;
}

/** Count-based post-add verification result (create-group style). */
export interface InviteCountReadback {
  beforeCount: number;
  afterCount: number;
  /** ACK-accepted new targets expected to increase the bot count. */
  expectedDelta: number;
  actualDelta: number;
  shortfall: number;
}

/**
 * Certainty of a count shortfall. `definite` = the pre-write membership
 * evidence was complete AND the shortfall targets had unique name keys, so the
 * flat delta is a real deficit. `uncertain` = discovery was degraded (snapshot
 * unreliable/read failed) OR the name key is shared (duplicate live rows under
 * distinct open_ids, shared roster/invoked names): a flat count may be an
 * idempotent no-op for a bot already in the chat (or a lost-ACK join), so the
 * discrepancy is reported for human verification rather than as a confirmed
 * missing bot.
 */
export type InviteCountCertainty = 'definite' | 'uncertain';
export type InviteCountVerdict = InviteCountReadback & { certainty: InviteCountCertainty };

export interface InviteFailure {
  target: InviteTarget;
  error: string;
  outcome: InviteAddOutcome;
}

export type LocalInviteResult =
  | { ok: false; refused: 'p2p' | 'hall' | 'chat_unknown'; chatId: string }
  | {
      ok: boolean;
      chatId: string;
      /** Targets whose add call returned a definitive ACK (code 0, not invalid).
       *  This is the ACK ledger, not per-target membership proof. */
      added: InviteTarget[];
      already: InviteTarget[];
      failed: InviteFailure[];
      /** Present when the count delta showed a deficit; certainty distinguishes
       *  a confirmed shortfall from a degraded-snapshot uncertainty. */
      readback?: InviteCountVerdict;
      /** True when both count reads were available and the delta covered the
       *  ACK-accepted count (aggregate-level corroboration only). */
      countCorroborated?: boolean;
    };

/** Feishu's chatMembers.create rejects id lists above ~5 (see group-creator). */
export const LOCAL_INVITE_BATCH_SIZE = 5;

/** Delay between the two post-add count reads, to ride out brief visibility lag. */
export const LOCAL_INVITE_READBACK_DELAY_MS = 1_200;

/**
 * Count-based shortfall reconciliation. Feishu can ACK code 0 with empty
 * invalid lists while bots never join (the documented getChatBotCount quirk);
 * the reliable `bot_count` delta catches the definite shortfall without fragile
 * per-target name/appId attribution. Returns null when a count is unavailable
 * or the observed delta covers the ACK-accepted new targets.
 */
export function reconcileInviteCount(input: {
  beforeCount?: number;
  afterCount?: number;
  ackedNewCount: number;
}): InviteCountReadback | null {
  const { beforeCount, afterCount, ackedNewCount } = input;
  if (beforeCount === undefined || afterCount === undefined) return null;
  const actualDelta = afterCount - beforeCount;
  if (actualDelta >= ackedNewCount) return null;
  return {
    beforeCount,
    afterCount,
    expectedDelta: ackedNewCount,
    actualDelta,
    shortfall: ackedNewCount - actualDelta,
  };
}

/**
 * Positive pre-write presence evidence for idempotent skip of pure remote bots
 * that the appId-based pre-read cannot see (their member rows carry no appId).
 * A name match is accepted only when ALL of these hold:
 *  - the target's name is unique among the invoked targets (a shared-name group
 *    cannot be mapped to one target);
 *  - the name is not shared by several apps in the FULL merged roster
 *    (`ambiguousNames`, e.g. an explicit appId ref whose display name collides
 *    with another roster app that may own the unbound live row);
 *  - the name is unique among the LIVE member rows: two distinct observer
 *    open_ids can carry the same display name (different bots), so a duplicate
 *    live name cannot prove which row is this target — the skip is vetoed and
 *    the appId/write+count path decides;
 *  - the single matching row is either unbound or bound to this same appId (a
 *    row explicitly bound to a different app is not evidence).
 */
export function findNameAlreadyPresent(
  targets: readonly InviteTarget[],
  members: readonly ReadBackMember[],
  ambiguousNames: ReadonlySet<string> = new Set(),
): Set<string> {
  const present = new Set<string>();
  const targetNameCounts = new Map<string, number>();
  for (const t of targets) {
    const name = t.botName.trim();
    if (name) targetNameCounts.set(name, (targetNameCounts.get(name) ?? 0) + 1);
  }
  const memberNameCounts = new Map<string, number>();
  for (const m of members) {
    const name = (m.displayName ?? '').trim();
    if (name) memberNameCounts.set(name, (memberNameCounts.get(name) ?? 0) + 1);
  }
  for (const t of targets) {
    const name = t.botName.trim();
    if (!name
      || (targetNameCounts.get(name) ?? 0) > 1
      || ambiguousNames.has(name)
      || (memberNameCounts.get(name) ?? 0) !== 1) {
      continue;
    }
    const hit = members.some(m => (m.displayName ?? '').trim() === name
      && (!m.larkAppId || m.larkAppId === t.larkAppId));
    if (hit) present.add(t.larkAppId);
  }
  return present;
}

export async function runLocalInvite(
  input: {
    proxyAppId: string;
    chatId: string;
    targets: readonly InviteTarget[];
    /** Display names shared by multiple apps in the full roster; name-skip disabled for them. */
    ambiguousNames?: ReadonlySet<string>;
  },
  deps: LocalInviteDeps,
): Promise<LocalInviteResult> {
  const { proxyAppId, chatId } = input;
  if (deps.isHallChat(chatId)) return { ok: false, refused: 'hall', chatId };
  const mode = await deps.chatMode(proxyAppId, chatId);
  if (mode === 'p2p') return { ok: false, refused: 'p2p', chatId };
  if (mode === 'unknown') return { ok: false, refused: 'chat_unknown', chatId };

  let present = new Set<string>();
  try {
    present = await deps.botAppIdsInChat(proxyAppId, chatId);
  } catch (err) {
    deps.warn?.(`读取群内 bot 列表失败，「已在群内」判断降级为由飞书加成员接口兜底：${err instanceof Error ? err.message : String(err)}`);
  }

  // Idempotent skip for pure remote bots: the appId pre-read only sees rows
  // bound to a local appId; a reliable member snapshot with unique display-name
  // evidence lets us skip bots already in the chat (e.g. duplicate re-runs).
  // preSnapshotReliable also decides the certainty of a later count shortfall:
  // with a degraded/absent snapshot a flat count may be an idempotent no-op for
  // an already-present remote bot, so the discrepancy is `uncertain`, not a
  // confirmed deficit. Defaults true when no snapshot dep is injected (pure
  // unit seams that only script counts).
  let nameAlready = new Set<string>();
  let preSnapshotReliable = true;
  // Even a RELIABLE snapshot cannot uniquely attribute a shared display name:
  // when the live rows carry duplicate names (distinct observer open_ids) or the
  // name is shared among invoked/roster apps, a target that stays in `toAdd`
  // under that key may be an already-present bot behind one of the rows (its
  // add is an idempotent no-op ACK and the count stays flat). A shortfall in
  // that shape is `uncertain`, not a confirmed deficit.
  let identityAmbiguous = false;
  if (deps.readExistingMembers) {
    try {
      const snap = await deps.readExistingMembers(proxyAppId, chatId);
      preSnapshotReliable = snap.reliable;
      if (snap.reliable) {
        nameAlready = findNameAlreadyPresent(input.targets, snap.rows, input.ambiguousNames);
        const memberNameCounts = new Map<string, number>();
        for (const m of snap.rows) {
          const n = (m.displayName ?? '').trim();
          if (n) memberNameCounts.set(n, (memberNameCounts.get(n) ?? 0) + 1);
        }
        const targetNameCounts = new Map<string, number>();
        for (const t of input.targets) {
          const n = t.botName.trim();
          if (n) targetNameCounts.set(n, (targetNameCounts.get(n) ?? 0) + 1);
        }
        for (const t of input.targets) {
          if (t.larkAppId === proxyAppId || present.has(t.larkAppId) || nameAlready.has(t.larkAppId)) continue;
          const n = t.botName.trim();
          if (!n) continue;
          if ((memberNameCounts.get(n) ?? 0) > 1
            || (targetNameCounts.get(n) ?? 0) > 1
            || input.ambiguousNames?.has(n)) {
            identityAmbiguous = true;
            break;
          }
        }
      }
    } catch (err) {
      preSnapshotReliable = false;
      deps.warn?.(`读取群成员快照失败，远端 bot 的幂等跳过降级：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const already: InviteTarget[] = [];
  const toAdd: InviteTarget[] = [];
  for (const t of input.targets) {
    if (t.larkAppId === proxyAppId || present.has(t.larkAppId) || nameAlready.has(t.larkAppId)) {
      already.push(t);
    } else {
      toAdd.push(t);
    }
  }

  const byId = new Map(toAdd.map(t => [t.larkAppId, t]));
  const results = new Map<string, { ok: boolean; error?: string; outcome?: InviteAddOutcome }>();
  // Baseline reliable bot count before writes (count-based shortfall check).
  let beforeCount: number | undefined;
  if (deps.readBackBotCount && toAdd.length > 0) {
    try {
      beforeCount = await deps.readBackBotCount(proxyAppId, chatId);
    } catch {
      beforeCount = undefined;
    }
  }
  for (let i = 0; i < toAdd.length; i += LOCAL_INVITE_BATCH_SIZE) {
    const batch = toAdd.slice(i, i + LOCAL_INVITE_BATCH_SIZE).map(t => t.larkAppId);
    const r = await deps.addBots(proxyAppId, chatId, batch);
    if (batch.length > 1 && r.length > 0 && r.every(x => !x.ok)) {
      // One bad id can fail the whole batch; retry individually so good ids land.
      for (const id of batch) {
        const one = await deps.addBots(proxyAppId, chatId, [id]);
        const hit = one.find(x => x.id === id);
        results.set(id, hit
          ? { ok: hit.ok, error: hit.error, outcome: hit.outcome }
          : { ok: false, error: 'no result' });
      }
      continue;
    }
    for (const id of batch) {
      const hit = r.find(x => x.id === id);
      results.set(id, hit
        ? { ok: hit.ok, error: hit.error, outcome: hit.outcome }
        : { ok: false, error: 'no result' });
    }
  }

  // Count-based post-add verification (create-group pattern): the reliable
  // bot_count delta catches the Feishu "ACK code 0 but nobody joined" quirk
  // without fragile per-target name/appId attribution. One delayed re-read
  // rides out visibility lag. A shortfall makes the result not-ok; its
  // certainty records whether the pre-write membership snapshot was complete
  // (a degraded snapshot turns a flat count into an `uncertain` no-op/unknown
  // rather than a confirmed deficit). The aggregate delta cannot attribute
  // joins to specific apps (concurrent unrelated joins can mask a missed ACK),
  // so countCorroborated is evidence at the TOTAL level only — the CLI wording
  // keeps `added` as the ACK ledger and never claims per-target membership.
  let readback: InviteCountVerdict | undefined;
  let countCorroborated = false;
  if (deps.readBackBotCount && toAdd.length > 0) {
    const delay = deps.readBackDelay
      ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const certainty: InviteCountCertainty = (preSnapshotReliable && !identityAmbiguous) ? 'definite' : 'uncertain';
    const ackedNewCount = toAdd.filter(t => results.get(t.larkAppId)?.ok).length;
    let afterCount: number | undefined;
    try {
      afterCount = await deps.readBackBotCount(proxyAppId, chatId);
    } catch {
      afterCount = undefined;
    }
    const firstShortfall = reconcileInviteCount({ beforeCount, afterCount, ackedNewCount });
    if (firstShortfall && beforeCount !== undefined) {
      // A shortfall was already observed. The delayed re-read only rides out
      // visibility lag: a SUCCESSFUL count whose delta now covers the ACKs may
      // clear it. If the re-read throws or returns no count, the first evidence
      // stands — a failed confirmation window must never erase an observed
      // shortfall and turn the result into ok:true.
      await delay(LOCAL_INVITE_READBACK_DELAY_MS);
      let secondCount: number | undefined;
      let secondAvailable = false;
      try {
        const reread = await deps.readBackBotCount(proxyAppId, chatId);
        if (typeof reread === 'number') {
          secondCount = reread;
          secondAvailable = true;
        }
      } catch {
        secondAvailable = false;
      }
      if (secondAvailable) {
        const second = reconcileInviteCount({ beforeCount, afterCount: secondCount, ackedNewCount });
        if (second) readback = { ...second, certainty };
        else countCorroborated = true;
      } else {
        readback = { ...firstShortfall, certainty };
        deps.warn?.('写后计数的延迟重读失败或未返回计数，保留首次短缺判定（不确定即失败）；请用 botmux bots list 核对。');
      }
    } else if (firstShortfall) {
      readback = { ...firstShortfall, certainty };
    } else {
      // No arithmetic shortfall: either both counts are present and the delta
      // covers the ACKs (aggregate corroboration), or a count was unavailable
      // (stay silent — the ACK ledger stands).
      countCorroborated = beforeCount !== undefined && afterCount !== undefined;
    }
    if (readback?.shortfall) {
      if (certainty === 'uncertain') {
        deps.warn?.(`写后 bot 计数未按受理数增长（预期新增 ${readback.expectedDelta}，实际增加 ${readback.actualDelta}，${readback.beforeCount}→${readback.afterCount}），但写前成员证据不足以唯一归属（快照不可靠，或存在同名多行 / 共享名）：这可能是已在群内 bot 的幂等 no-op，也可能是 bot 未真正入群；按不确定处理，请用 botmux bots list 核对。`);
      } else {
        deps.warn?.(`写后 bot 计数回读：预期新增 ${readback.expectedDelta} 个，实际计数增加 ${readback.actualDelta}（${readback.beforeCount}→${readback.afterCount}）；可能有 bot 未真正入群或存在可见延迟，请用 botmux bots list 核对。`);
      }
    }
  }

  const added: InviteTarget[] = [];
  const failed: InviteFailure[] = [];
  for (const [id, r] of results) {
    const target = byId.get(id)!;
    if (r.ok) {
      added.push(target);
    } else {
      failed.push({
        target,
        error: r.error ?? 'unknown',
        outcome: r.outcome ?? classifyInviteFailureOutcome(r.error),
      });
    }
  }
  return {
    ok: failed.length === 0 && !readback?.shortfall,
    chatId,
    added,
    already,
    failed,
    ...(readback ? { readback } : {}),
    ...(countCorroborated ? { countCorroborated: true } : {}),
  };
}

/** `--json-status` line: same keys as platform mode, plus local-mode detail. */
export function localInviteJsonStatus(result: Extract<LocalInviteResult, { added: InviteTarget[] }>) {
  return {
    ok: result.ok,
    chatId: result.chatId,
    mode: 'local' as const,
    // Only definitive API rejections are invalid ids; lost transport outcomes
    // (timeout/5xx/abort) are reported separately so machine consumers never
    // treat a possibly-committed add as a hard invalid.
    invalidBotIds: result.failed.filter(f => f.outcome !== 'unknown').map(f => f.target.larkAppId),
    unknownOutcomeBotIds: result.failed.filter(f => f.outcome === 'unknown').map(f => f.target.larkAppId),
    invalidOwnerUnionIds: [] as string[],
    teamId: null,
    added: result.added.map(t => t.larkAppId),
    already: result.already.map(t => t.larkAppId),
    ...(result.readback ? { countReadback: result.readback } : {}),
    ...(result.countCorroborated ? { countCorroborated: true } : {}),
  };
}
