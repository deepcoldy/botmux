import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import type { RoleInjectMode } from '../../core/role-resolver.js';
import type { WikiInboxKind } from '../../core/wiki/types.js';

import { publicationPending, type SkillPublication } from './skill-source.js';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface EvidenceRef {
  id: string;
  source: 'oncall' | 'session' | 'expansion';
  at: number;
  chatId?: string;
  messageId?: string;
  threadId?: string;
  sessionId?: string;
  turnIndex?: number;
}

export interface ImprovementCoverage {
  chatsRead: number;
  chatsSkipped: Array<{ chatId: string; reason: string; name?: string }>;
  sessionsRead: number;
  sessionsSkipped: number;
  truncated: boolean;
  expansionDirectory?: { active: number; shown: number; selected: number; picked?: number };
}

export interface ImprovementEdit {
  targetId: string;
  target: { kind: 'role'; oldRole: string; oldMode: RoleInjectMode; newMode: RoleInjectMode }
    | { kind: 'skill'; path: string; oldSha256: string };
  content: string;
  rationale: string;
  evidenceIds: string[];
  diff: string;
}

export interface FileSnapshot {
  file: { kind: 'role' | 'role-meta' } | { kind: 'skill'; path: string };
  before: { bytes: string; mode: number } | null;
  after: { bytes: string; mode: number } | null;
  expectedNewSha256: string | null;
}

export interface ImprovementWikiNote {
  entity: string;
  title: string;
  kind: WikiInboxKind;
  body: string;
  confidence: 'low' | 'medium' | 'high';
  evidenceIds: string[];
}

export interface AppliedWikiInboxNote {
  digest: string;
  /** Normalized content-only fact digest (excludes `proposalId`) for cross-review deduplication. */
  factDigest?: string;
  /** Full SHA-256 hex digest of the deterministically rendered UTF-8 Markdown file. */
  contentSha256?: string;
  filename: string;
  entity: string;
  title: string;
  truncated?: boolean;
}

export interface SkippedDuplicateWikiInboxNote {
  digest: string;
  factDigest: string;
  entity: string;
  title: string;
  reason: 'duplicate_fact';
  existingFilename?: string;
  evidenceIds: string[];
}

export interface WikiInboxApplyResult {
  status: 'pending' | 'applied' | 'partial' | 'skipped' | 'failed';
  notes: AppliedWikiInboxNote[];
  /** Notes skipped because an identical fact was already applied or staged in this wiki. */
  duplicates?: SkippedDuplicateWikiInboxNote[];
  /** Canonical wiki root pinned when this proposal began applying wiki inbox notes. */
  root?: string;
  error?: string;
}

/**
 * Deterministic fact-level digest over normalized `(kind, entity, title, body)`,
 * intentionally omitting `proposalId` so identical facts across separate reviews
 * collapse cleanly while proposal-scoped execution digests stay distinct.
 */
export function wikiNoteFactDigest(
  note: Pick<ImprovementWikiNote, 'kind' | 'entity' | 'title' | 'body'>,
): string {
  const normSingle = (value: string) => value.replace(/\r\n?/g, '\n').trim().replace(/\s+/g, ' ').toLowerCase();
  const normBody = (value: string) => value.replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trim();
  return sha256(JSON.stringify([
    normSingle(note.kind),
    normSingle(note.entity),
    normSingle(note.title),
    normBody(note.body),
  ]));
}

export interface ImprovementProposal {
  id: string;
  version: string;
  nonce: string;
  epoch: number;
  owner: string;
  createdAt: number;
  state: 'pending' | 'approved' | 'applying' | 'applied' | 'rejected' | 'superseded' | 'conflict' | 'rolling_back' | 'rolled_back';
  edits: ImprovementEdit[];
  wikiNotes?: ImprovementWikiNote[];
  /** Explicit caller confirmation that `wikiNotes` were reviewed and approved for writing to `inbox/`. */
  includeWikiNotes?: boolean;
  /** Canonical wiki root pinned at proposal creation so approval cannot be retargeted. */
  wikiRoot?: string;
  wikiInbox?: WikiInboxApplyResult;
  /** A terminal Wiki result still needs a successful Feishu card refresh. */
  wikiCardRefreshPending?: true;
  selected?: string[];
  coverage: ImprovementCoverage;
  evidence: EvidenceRef[];
  notification: { state: 'pending' | 'sending' | 'sent' | 'failed'; messageId?: string; attemptedAt?: number };
  snapshots?: FileSnapshot[];
  publications?: SkillPublication[];
  publicationTracePending?: true;
  error?: string;
  /** Edits the model proposed that failed a rule and were left out. */
  dropped?: Array<{ targetId: string; reason: string }>;
}

export interface ImprovementRun {
  id: string;
  key: string;
  date: string;
  epoch: number;
  owner?: string;
  state: 'running' | 'done' | 'failed' | 'superseded';
  startedAt: number;
  coverage?: ImprovementCoverage;
  error?: string;
  startedNoticeSent?: true;
  resultQueued?: true;
  manualFailureNotice?: { attemptedAt: number; sent?: true };
  /** Where a running run is: reading chats, or files analyzed so far. */
  progress?: { stage: 'reading' | 'analyzing'; done?: number; total?: number };
}

export type ImprovementResultNotice = {
  runId: string;
  owner: string;
  attemptedAt?: number;
  lastAttemptAt?: number;
  retryCount?: number;
  blocked?: true;
  recordedAt?: number;
  retiredAt?: number;
  legacyUuid?: string;
  legacyUnconfirmed?: true;
} & ({ error: string; coverage?: never; proposal?: never; publication?: never }
  | { coverage: ImprovementCoverage; error?: never; proposal?: never; publication?: never }
  | { proposal: true; coverage?: never; error?: never; publication?: never }
  | { publication: SkillPublication; coverage?: never; error?: never; proposal?: never });

type ImprovementRunOutcome = { error: string } | { coverage: ImprovementCoverage } | { proposal: true };

type ProposalDetails = Pick<ImprovementProposal, 'edits' | 'wikiNotes' | 'evidence' | 'coverage' | 'snapshots'>;
type ProposalIndex = Omit<ImprovementProposal, keyof ProposalDetails> & { targetIds: string[]; hasSnapshot: boolean; hasWikiNotes?: boolean; terminalSeq?: number };
type ManualClaim = { key: string; id: string; at: number };

export interface ImprovementState {
  version: 2;
  configEpoch: number;
  terminalSeq?: number;
  authority?: string;
  schedule?: string;
  scheduleSince?: number;
  readyEpoch?: number;
  readySource?: 'local' | 'platform';
  daily: Record<string, string>;
  run?: ImprovementRun;
  /** Undelivered terminal cards, committed in the same transaction as the result. */
  resultNotices?: ImprovementResultNotice[];
  /** Per-owner permanent-delivery latch; independent of any prunable notice. */
  resultDeliveryParked?: Array<{ owner: string; at: number }>;
  /** Legacy scheduled failure receipt, migrated only if delivery was pending. */
  failureNotice?: { epoch: number; error: string; runId: string; sent?: true };
  manual: ManualClaim[];
  proposals: ProposalIndex[];
}

type LegacyState = Omit<ImprovementState, 'version' | 'manual' | 'proposals'> & {
  version?: undefined; manual: Array<Omit<ManualClaim, 'at'>>; proposals: ImprovementProposal[];
};

const dayMs = 86_400_000;
export const IMPROVEMENT_RESULT_NOTICE_UUID_WINDOW_MS = 60 * 60_000;
export const IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT = 32;
export const IMPROVEMENT_RESULT_NOTICE_INACTIVE_MAX_AGE_MS = 30 * dayMs;
const terminalLimit = 60;
const pendingLimit = 24;

function emptyState(): ImprovementState {
  return { version: 2, configEpoch: 0, terminalSeq: 0, daily: {}, manual: [], proposals: [] };
}

function isTerminal(proposal: Pick<ImprovementProposal, 'state'>): boolean {
  return !['pending', 'approved', 'applying', 'rolling_back'].includes(proposal.state);
}

export function resultNoticeUnconfirmed(notice: ImprovementResultNotice, now: number): boolean {
  return notice.legacyUnconfirmed === true
    || notice.attemptedAt !== undefined && now - notice.attemptedAt >= IMPROVEMENT_RESULT_NOTICE_UUID_WINDOW_MS;
}

export function isResultDeliveryParked(state: ImprovementState, owner: string): boolean {
  return state.resultDeliveryParked?.some(entry => entry.owner === owner)
    || state.resultNotices?.some(notice => notice.owner === owner && notice.blocked) || false;
}

function resultNoticeKind(notice: ImprovementResultNotice): 'proposal' | 'coverage' | 'error' | 'publication' {
  return notice.proposal ? 'proposal' : notice.coverage ? 'coverage' : notice.publication ? 'publication' : 'error';
}

function failProposalDelivery(state: ImprovementState, notice: ImprovementResultNotice): void {
  if (!notice.proposal) return;
  const proposal = state.proposals.find(item => item.id === notice.runId);
  if (proposal && proposal.notification.state !== 'sent') proposal.notification = { ...proposal.notification, state: 'failed' };
}

/** Park every current result for one owner and make that latch independent of queue pruning. */
export function parkResultDelivery(state: ImprovementState, owner: string, at: number): void {
  const existing = state.resultDeliveryParked?.find(entry => entry.owner === owner);
  if (!existing) (state.resultDeliveryParked ??= []).push({ owner, at });
  const retiredAt = existing?.at ?? at;
  for (const notice of state.resultNotices ?? []) {
    if (notice.owner !== owner) continue;
    notice.retiredAt ??= retiredAt;
    failProposalDelivery(state, notice);
  }
}

function pruneResultNotices(state: ImprovementState, now: number): void {
  if (!state.resultNotices?.length) return;
  // Upgrade the previous per-notice latch before any record can be coalesced or pruned.
  for (const notice of state.resultNotices) {
    if (notice.blocked) parkResultDelivery(state, notice.owner, notice.lastAttemptAt ?? now);
  }

  const dropped = new Set<ImprovementResultNotice>();
  const latestParked = new Map<string, ImprovementResultNotice>();
  for (const notice of state.resultNotices) {
    if (!isResultDeliveryParked(state, notice.owner) || resultNoticeUnconfirmed(notice, now)) continue;
    const key = `${notice.owner}:${resultNoticeKind(notice)}`;
    const previous = latestParked.get(key);
    if (previous) dropped.add(previous);
    latestParked.set(key, notice);
  }

  const inactiveByOwner = new Map<string, Array<{ notice: ImprovementResultNotice; at: number; order: number }>>();
  for (const [order, notice] of state.resultNotices.entries()) {
    if (dropped.has(notice)) continue;
    if (!isResultDeliveryParked(state, notice.owner) && !resultNoticeUnconfirmed(notice, now) && notice.retiredAt === undefined) continue;
    // A pre-upgrade inactive record without timestamps gets one retention window
    // from first observation, rather than being deleted during the same migration.
    if (notice.retiredAt === undefined && notice.lastAttemptAt === undefined
      && notice.attemptedAt === undefined && notice.recordedAt === undefined) notice.recordedAt = now;
    const at = notice.retiredAt ?? notice.lastAttemptAt ?? notice.attemptedAt ?? notice.recordedAt ?? now;
    if (now - at >= IMPROVEMENT_RESULT_NOTICE_INACTIVE_MAX_AGE_MS) {
      dropped.add(notice);
      continue;
    }
    const entries = inactiveByOwner.get(notice.owner) ?? [];
    entries.push({ notice, at, order });
    inactiveByOwner.set(notice.owner, entries);
  }
  for (const entries of inactiveByOwner.values()) {
    entries.sort((a, b) => a.at - b.at || a.order - b.order);
    for (const entry of entries.slice(0, Math.max(0, entries.length - IMPROVEMENT_RESULT_NOTICE_INACTIVE_LIMIT))) {
      dropped.add(entry.notice);
    }
  }
  if (!dropped.size) return;
  for (const notice of dropped) failProposalDelivery(state, notice);
  state.resultNotices = state.resultNotices.filter(notice => !dropped.has(notice));
}

export class ImprovementStore {
  readonly path: string;
  private readonly detailsDir: string;

  constructor(dataDir: string, appId: string, private readonly now = Date.now) {
    const dir = join(dataDir, 'oncall-self-improvement');
    const bot = sha256(appId);
    this.path = join(dir, `${bot}.json`);
    this.detailsDir = join(dir, bot);
  }

  private readDisk(): ImprovementState | LegacyState {
    try { return JSON.parse(readFileSync(this.path, 'utf8')) as ImprovementState | LegacyState; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  read(): ImprovementState {
    const state = this.readDisk();
    return state.version === 2 ? state : withFileLockSync(this.path, () => this.loadLocked());
  }

  private detailName(id: string): string { return `${sha256(id)}.json`; }

  loadProposal(index: ProposalIndex): ImprovementProposal | undefined {
    try {
      const details = JSON.parse(readFileSync(join(this.detailsDir, this.detailName(index.id)), 'utf8')) as ProposalDetails;
      const { hasSnapshot, hasWikiNotes: _hasWikiNotes, targetIds: _targetIds, terminalSeq: _terminalSeq, ...metadata } = index;
      return { ...details, ...metadata, snapshots: hasSnapshot ? details.snapshots : undefined };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  readProposal(id: string): ImprovementProposal | undefined {
    const entry = this.read().proposals.find(proposal => proposal.id === id);
    return entry && this.loadProposal(entry);
  }

  private write(path: string, value: ImprovementState | ProposalDetails): void {
    atomicWriteFileSync(path, JSON.stringify(value), { mode: 0o600, durable: true, followTargetSymlink: false });
  }

  private writeDetails(id: string, details: ProposalDetails): void {
    const created = mkdirSync(this.detailsDir, { recursive: true, mode: 0o700 });
    this.write(join(this.detailsDir, this.detailName(id)), details);
    if (created !== undefined && process.platform !== 'win32') {
      const parent = openSync(dirname(this.detailsDir), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  }

  // Called inside transaction, so a detail file is durable before its index is published.
  addProposal(state: ImprovementState, proposal: ImprovementProposal): void {
    if (state.proposals.some(p => p.id === proposal.id)) throw new Error('duplicate_proposal');
    const { edits, wikiNotes, evidence, coverage, snapshots, ...metadata } = proposal;
    this.writeDetails(proposal.id, { edits, ...(wikiNotes?.length ? { wikiNotes } : {}), evidence, coverage, snapshots });
    state.proposals.push({
      ...metadata,
      targetIds: edits.map(edit => edit.targetId),
      hasSnapshot: !!snapshots?.length,
      ...(wikiNotes?.length ? { hasWikiNotes: true } : {}),
    });
  }

  saveSnapshots(index: ProposalIndex, snapshots: FileSnapshot[]): void {
    const proposal = this.loadProposal(index);
    if (!proposal) throw new Error('proposal_details_unavailable');
    const { edits, wikiNotes, evidence, coverage } = proposal;
    this.writeDetails(index.id, { edits, ...(wikiNotes?.length ? { wikiNotes } : {}), evidence, coverage, snapshots });
    index.hasSnapshot = !!snapshots.length;
  }

  private nextTerminalSeq(state: ImprovementState): number {
    let max = typeof state.terminalSeq === 'number' && Number.isFinite(state.terminalSeq) ? state.terminalSeq : 0;
    for (const item of state.proposals) {
      if (typeof item.terminalSeq === 'number' && Number.isFinite(item.terminalSeq) && item.terminalSeq > max) {
        max = item.terminalSeq;
      }
    }
    state.terminalSeq = max + 1;
    return state.terminalSeq;
  }

  private stampTerminalTransitions(state: ImprovementState,
    priorStates: Map<string, ImprovementProposal['state']>, publishing = new Set<string>(),
    pendingWiki = new Set<string>()): void {
    // Backfill pre-existing terminal records lacking terminalSeq first so newly transitioned items strictly outrank them.
    for (const item of state.proposals) {
      const prev = priorStates.get(item.id);
      if (prev !== undefined && isTerminal({ state: prev }) && prev === item.state && typeof item.terminalSeq !== 'number') {
        item.terminalSeq = this.nextTerminalSeq(state);
      }
    }
    for (const item of state.proposals) {
      if (!isTerminal(item)) {
        delete item.terminalSeq;
        continue;
      }
      const prev = priorStates.get(item.id);
      const settledPublication = publishing.has(item.id) && !item.publications?.some(publicationPending);
      const settledWiki = pendingWiki.has(item.id) && item.wikiInbox?.status !== 'pending';
      if (settledWiki) item.wikiCardRefreshPending = true;
      if (prev === undefined || prev !== item.state || typeof item.terminalSeq !== 'number' || settledPublication || settledWiki) {
        item.terminalSeq = this.nextTerminalSeq(state);
      }
    }
  }

  private prune(state: ImprovementState): void {
    const now = this.now();
    pruneResultNotices(state, now);
    const cutoffDate = new Date(now - 90 * dayMs).toISOString().slice(0, 10);
    state.daily = Object.fromEntries(Object.entries(state.daily).filter(([date]) => date >= cutoffDate)
      .sort(([a], [b]) => b.localeCompare(a)).slice(0, 62));
    state.manual = state.manual.filter(claim => this.manualRetained(state, claim, now)).slice(-256);
    const pending = state.proposals.filter(p => p.state === 'pending');
    for (const item of pending.slice(0, Math.max(0, pending.length - pendingLimit))) {
      item.state = 'superseded';
      item.terminalSeq = this.nextTerminalSeq(state);
    }
    const undelivered = new Set(state.resultNotices?.filter(notice => notice.proposal).map(notice => notice.runId));
    const terminal = state.proposals
      .map((proposal, index) => ({ proposal, index }))
      .filter(({ proposal }) => isTerminal(proposal) && !undelivered.has(proposal.id) && !proposal.publications?.some(publicationPending) && proposal.wikiInbox?.status !== 'pending')
      .sort((a, b) => ((a.proposal.terminalSeq ?? 0) - (b.proposal.terminalSeq ?? 0)) || (a.index - b.index));
    const expired = new Set(terminal.slice(0, Math.max(0, terminal.length - terminalLimit)).map(({ proposal }) => proposal.id));
    state.proposals = state.proposals.filter(p => !expired.has(p.id));
  }

  private sweep(state: ImprovementState): void {
    const retained = new Set(state.proposals.map(p => this.detailName(p.id)));
    try {
      for (const name of readdirSync(this.detailsDir)) {
        if (/^[a-f0-9]{64}\.json$/.test(name) && !retained.has(name)) {
          rmSync(join(this.detailsDir, name), { force: true });
        }
      }
    } catch {
      // The hot index already committed. Retry garbage collection on the next write.
    }
  }

  private loadLocked(): ImprovementState {
    const disk = this.readDisk();
    if (disk.version === 2) return disk;
    if (disk.version !== undefined) throw new Error('unsupported_improvement_store');
    const { proposals, manual, ...rest } = disk;
    const state: ImprovementState = { ...rest, version: 2, terminalSeq: 0, proposals: [],
      manual: manual.slice(-256).map(claim => ({ ...claim, at: this.now() })) };
    const retained = new Set(proposals.filter(isTerminal).slice(-terminalLimit).map(p => p.id));
    for (const proposal of proposals) {
      if (!isTerminal(proposal) || retained.has(proposal.id)) this.addProposal(state, proposal);
    }
    this.stampTerminalTransitions(state, new Map());
    this.prune(state);
    this.write(this.path, state);
    this.sweep(state);
    return state;
  }

  transaction<T>(fn: (state: ImprovementState) => { value: T; changed?: boolean }): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    return withFileLockSync(this.path, () => {
      const state = this.loadLocked();
      const priorStates = new Map(state.proposals.map(p => [p.id, p.state] as const));
      const publishing = new Set(state.proposals.filter(p => p.publications?.some(publicationPending)).map(p => p.id));
      const pendingWiki = new Set(state.proposals.filter(p => p.wikiInbox?.status === 'pending').map(p => p.id));
      const { value, changed = true } = fn(state);
      if (changed) {
        this.stampTerminalTransitions(state, priorStates, publishing, pendingWiki);
        this.prune(state);
        this.write(this.path, state);
        this.sweep(state);
      }
      return value;
    });
  }

  private manualRetained(state: ImprovementState, claim: ManualClaim, now: number): boolean {
    return (state.run?.state === 'running' && state.run.id === claim.id) || now - claim.at < 7 * dayMs;
  }

  manualRun(key: string): string | undefined {
    const state = this.read();
    const now = this.now();
    return state.manual.find(claim => claim.key === key && this.manualRetained(state, claim, now))?.id;
  }

  enqueueResult(state: ImprovementState, run: ImprovementRun, owner: string,
    outcome: ImprovementRunOutcome): void {
    run.resultQueued = true;
    const recordedAt = this.now();
    (state.resultNotices ??= []).push({ runId: run.id, owner, recordedAt,
      ...(isResultDeliveryParked(state, owner) ? { retiredAt: recordedAt } : {}), ...outcome });
  }

  supersedeRun(state: ImprovementState): void {
    const run = state.run;
    if (run?.state !== 'running') return;
    run.state = 'superseded';
    run.error = 'authority_changed';
    delete run.progress;
    if (run.owner) this.enqueueResult(state, run, run.owner, { error: run.error });
  }

  syncAuthority(authority: string, schedule: string, now: number): ImprovementState {
    const current = this.read();
    if (current.authority === authority && current.schedule === schedule) return current;
    return this.transaction(state => {
      const changed = state.authority !== authority || state.schedule !== schedule;
      if (state.schedule !== schedule) {
        state.schedule = schedule;
        state.scheduleSince = now;
      }
      if (state.authority !== authority) {
        state.authority = authority;
        state.configEpoch++;
        delete state.readyEpoch;
        this.supersedeRun(state);
        for (const proposal of state.proposals) {
          if (proposal.state === 'pending' || proposal.state === 'approved') proposal.state = 'superseded';
        }
      }
      return { value: state, changed };
    });
  }

  claim(key: string, date: string, epoch: number, now: number, manual: boolean, owner?: string): { status: 'claimed' | 'duplicate' | 'busy' | 'stale'; id?: string } {
    return this.transaction<{ status: 'claimed' | 'duplicate' | 'busy' | 'stale'; id?: string }>(state => {
      if (epoch !== state.configEpoch) return { value: { status: 'stale' } as const, changed: false };
      const replay = manual && state.manual.find(run => run.key === key && this.manualRetained(state, run, now));
      if (replay) return { value: { status: 'duplicate', id: replay.id } as const, changed: false };
      if (state.run?.state === 'running') return { value: { status: 'busy', id: state.run.id } as const, changed: false };
      if (!manual && state.daily[date]) {
        return { value: { status: 'duplicate', id: state.daily[date] } as const, changed: false };
      }
      const id = randomUUID();
      state.run = { id, key, date, epoch, owner, state: 'running', startedAt: now };
      if (manual) state.manual.push({ key, id, at: now });
      else state.daily[date] = id;
      return { value: { status: 'claimed', id } as const };
    });
  }
}
