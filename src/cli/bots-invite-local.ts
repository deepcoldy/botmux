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

  const out: ResolvedInviteRefs = { targets: [], ambiguous: [], invalid: [] };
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
  addBots(proxyAppId: string, chatId: string, appIds: string[]): Promise<Array<{ id: string; ok: boolean; error?: string }>>;
  warn?(message: string): void;
  /** Post-write membership read for ACK verification. Feishu can answer code 0
   *  with empty invalid lists while the bot never joined (see getChatBotCount
   *  in services/groups-store). When omitted, no read-back reconciliation runs
   *  (pure unit convenience); the production CLI always supplies it. `reliable`
   *  is false when the member discovery degraded to a partial list (members/bots
   *  unavailable/failed): absence must then NOT be used as negative evidence. */
  readBackPresent?(proxyAppId: string, chatId: string): Promise<ReadBackPresence>;
  /** Delay between read-back attempts so brief membership visibility lag is not
   *  reported as a definite failure. Tests inject an immediate resolve. */
  readBackDelay?(ms: number): Promise<void>;
}

/** One membership row as needed by post-add reconciliation. */
export interface ReadBackMember {
  /** Bound botmux app id; empty/undefined for pure remote bots the observer
   *  cannot bind to a local/roster app. */
  larkAppId?: string;
  /** Observer-scoped display name from the member list. */
  displayName?: string;
  /** Observer-scoped member handle (the `/members/bots` `bot_id`, an open_id
   *  in the observer app's namespace). Stable across pre/post reads and used to
   *  diff newly joined rows from pre-existing members. */
  openId?: string;
}

/** Result of a post-add membership read. `reliable:false` means the rows are a
 *  known-partial degraded discovery result and cannot prove a target absent. */
export interface ReadBackPresence {
  rows: ReadBackMember[];
  reliable: boolean;
}

export type LocalInviteResult =
  | { ok: false; refused: 'p2p' | 'hall' | 'chat_unknown'; chatId: string }
  | {
      ok: boolean;
      chatId: string;
      added: InviteTarget[];
      already: InviteTarget[];
      failed: Array<{ target: InviteTarget; error: string }>;
    };

/** Feishu's chatMembers.create rejects id lists above ~5 (see group-creator). */
export const LOCAL_INVITE_BATCH_SIZE = 5;

/** Delay between the two post-add membership reads, to ride out brief member
 *  visibility lag before declaring a definite shortfall. */
export const LOCAL_INVITE_READBACK_DELAY_MS = 1_200;

/** How one ACK-ok target is evidenced by the pre/post membership read-backs. */
export type InviteJoinVerdict =
  | { status: 'confirmed-app' }
  | { status: 'confirmed-name' }
  | { status: 'unconfirmed' };

function readBackRowKey(r: ReadBackMember): string {
  if (r.openId) return `open:${r.openId}`;
  return `row:${r.larkAppId ?? ''}|${(r.displayName ?? '').trim()}`;
}

/**
 * Reconcile ACK-ok invite targets against PRE-write and POST-write member
 * snapshots with fail-closed identity rules. A post row only evidences a NEW
 * join when it was absent from the pre snapshot (matched by observer-scoped
 * openId); a same-named row that already existed before the invite must not
 * confirm a target whose add did not actually land.
 *
 * Identity rules:
 *  - a post row carrying the target's appId is authoritative `confirmed-app`;
 *  - name evidence requires a NEW post row whose display name equals the
 *    target's botName and which is not bound to a different non-empty appId;
 *    when multiple targets share that name, the row cannot be attributed to a
 *    specific app without an appId/openId binding, so the whole shared-name
 *    group stays `unconfirmed` (never assigned by target order);
 *  - anything else is `unconfirmed` (caller reports it, never guesses by order).
 * The retry decision and final settlement in {@link runLocalInvite} both use
 * this function so the two cannot diverge.
 */
export function reconcileInviteJoinEvidence(
  targets: readonly InviteTarget[],
  preRows: readonly ReadBackMember[],
  postRows: readonly ReadBackMember[],
): Map<string, InviteJoinVerdict> {
  const verdicts = new Map<string, InviteJoinVerdict>();
  const preKeys = new Set(preRows.map(readBackRowKey));
  const newRowIdx = new Set<number>();
  postRows.forEach((r, idx) => {
    if (!preKeys.has(readBackRowKey(r))) newRowIdx.add(idx);
  });

  // Authoritative appId evidence in the post snapshot.
  for (const t of targets) {
    if (postRows.some(r => !!r.larkAppId && r.larkAppId === t.larkAppId)) {
      verdicts.set(t.larkAppId, { status: 'confirmed-app' });
    }
  }

  // Count same-name groups among targets still needing name evidence. When two
  // or more targets share a display name, a name-only row has no appId/openId
  // binding to a specific target (the row may belong to the LATER target);
  // attributing it by target order would guess ownership and can report the
  // wrong app as added. Such groups stay unconfirmed (fail-closed); only a
  // UNIQUE-name target can be confirmed from a new eligible name row.
  const nameCounts = new Map<string, number>();
  for (const t of targets) {
    if (verdicts.has(t.larkAppId)) continue;
    const name = t.botName.trim();
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  for (const t of targets) {
    if (verdicts.has(t.larkAppId)) continue;
    const name = t.botName.trim();
    if (!name) {
      verdicts.set(t.larkAppId, { status: 'unconfirmed' });
      continue;
    }
    if ((nameCounts.get(name) ?? 0) > 1) {
      verdicts.set(t.larkAppId, { status: 'unconfirmed' });
      continue;
    }
    const hasNewNameEvidence = postRows.some((r, idx) =>
      newRowIdx.has(idx)
      && (r.displayName ?? '').trim() === name
      // A row explicitly bound to another app is evidence for that other bot.
      && (!r.larkAppId || r.larkAppId === t.larkAppId));
    verdicts.set(t.larkAppId, hasNewNameEvidence ? { status: 'confirmed-name' } : { status: 'unconfirmed' });
  }
  return verdicts;
}

export async function runLocalInvite(
  input: { proxyAppId: string; chatId: string; targets: readonly InviteTarget[] },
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

  const already: InviteTarget[] = [];
  const toAdd: InviteTarget[] = [];
  for (const t of input.targets) {
    if (t.larkAppId === proxyAppId || present.has(t.larkAppId)) already.push(t);
    else toAdd.push(t);
  }

  const byId = new Map(toAdd.map(t => [t.larkAppId, t]));
  const results = new Map<string, { ok: boolean; error?: string }>();
  // Baseline membership snapshot BEFORE any write; post-read evidence must be a
  // NEW row, otherwise a same-named member that was already in the chat could
  // falsely confirm an add that never landed.
  let prePresence: ReadBackPresence | null = null;
  if (deps.readBackPresent && toAdd.length > 0) {
    try {
      prePresence = await deps.readBackPresent(proxyAppId, chatId);
    } catch (err) {
      deps.warn?.(`写前成员快照失败，回读将无法区分既有同名成员：${err instanceof Error ? err.message : String(err)}`);
      prePresence = null;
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
        results.set(id, hit ? { ok: hit.ok, error: hit.error } : { ok: false, error: 'no result' });
      }
      continue;
    }
    for (const id of batch) {
      const hit = r.find(x => x.id === id);
      results.set(id, hit ? { ok: hit.ok, error: hit.error } : { ok: false, error: 'no result' });
    }
  }

  // Post-write read-back against the pre-write baseline: an add ACK (code 0,
  // empty invalid list) is not proof of membership, and a same-named row that
  // already existed before the invite must not confirm a new add. Re-read once
  // after a short delay for visibility lag; reconcile with
  // reconcileInviteJoinEvidence (shared by retry and settlement). A failed or
  // degraded read only warns (cannot invent a shortfall), matching create-group.
  if (deps.readBackPresent && toAdd.length > 0) {
    const delay = deps.readBackDelay
      ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const ackedTargets = toAdd.filter(t => results.get(t.larkAppId)?.ok);
    const baselineReliable = prePresence?.reliable === true;
    const preRows = prePresence?.rows ?? [];
    let presence: ReadBackPresence | null = null;
    let verdicts = new Map<string, InviteJoinVerdict>();
    let degraded = !baselineReliable;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        presence = await deps.readBackPresent(proxyAppId, chatId);
      } catch (err) {
        deps.warn?.(`写后成员回读失败，未能确认 bot 是否真正入群：${err instanceof Error ? err.message : String(err)}`);
        presence = null;
        degraded = true;
        break;
      }
      // A degraded/partial discovery (members/bots unavailable/failed) must not
      // supply negative evidence: the legacy list omits pure remote bots.
      if (!presence.reliable) {
        degraded = true;
        break;
      }
      verdicts = reconcileInviteJoinEvidence(ackedTargets, preRows, presence.rows);
      const allConfirmed = ackedTargets.every(t => {
        const s = verdicts.get(t.larkAppId)?.status;
        return s === 'confirmed-app' || s === 'confirmed-name';
      });
      if (allConfirmed) break;
      if (attempt === 0) await delay(LOCAL_INVITE_READBACK_DELAY_MS);
    }
    if (degraded) {
      deps.warn?.('写前/写后成员发现接口降级或快照不完整，回读未能建立新增成员证据，未据此判定缺席；请用 botmux bots list 核对入群结果。');
    } else if (presence) {
      const nameOnlyConfirmed: string[] = [];
      for (const t of ackedTargets) {
        const verdict = verdicts.get(t.larkAppId);
        if (verdict?.status === 'confirmed-app') continue;
        if (verdict?.status === 'confirmed-name') {
          nameOnlyConfirmed.push(t.botName);
          continue;
        }
        // No unique NEW identity evidence (absent row, pre-existing same-name
        // member, cross-app-bound row, or shared name row) → report unconfirmed.
        results.set(t.larkAppId, {
          ok: false,
          error: '飞书已受理添加但写前/写后回读未能确认该 bot 为本次新增入群（同名成员可能早已在群、属于其它应用，或存在可见延迟/群设置拦截）；请核对群成员后重试',
        });
      }
      if (nameOnlyConfirmed.length > 0) {
        deps.warn?.(`写后回读中 ${nameOnlyConfirmed.join('、')} 仅按新增同名行一对一确认入群（远端 bot 在成员接口无 appId 映射）；如需强身份核对请用 botmux bots list 复查。`);
      }
    }
  }

  const added: InviteTarget[] = [];
  const failed: Array<{ target: InviteTarget; error: string }> = [];
  for (const [id, r] of results) {
    const target = byId.get(id)!;
    if (r.ok) added.push(target);
    else failed.push({ target, error: r.error ?? 'unknown' });
  }
  return { ok: failed.length === 0, chatId, added, already, failed };
}

/** `--json-status` line: same keys as platform mode, plus local-mode detail. */
export function localInviteJsonStatus(result: Extract<LocalInviteResult, { added: InviteTarget[] }>) {
  return {
    ok: result.ok,
    chatId: result.chatId,
    invalidBotIds: result.failed.map(f => f.target.larkAppId),
    invalidOwnerUnionIds: [] as string[],
    teamId: null,
    mode: 'local' as const,
    added: result.added.map(t => t.larkAppId),
    already: result.already.map(t => t.larkAppId),
  };
}
