import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import type { RoleInjectMode } from '../../core/role-resolver.js';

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
  chatsSkipped: Array<{ chatId: string; reason: string }>;
  sessionsRead: number;
  sessionsSkipped: number;
  truncated: boolean;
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

export interface ImprovementProposal {
  id: string;
  version: string;
  nonce: string;
  epoch: number;
  owner: string;
  createdAt: number;
  state: 'pending' | 'approved' | 'applying' | 'applied' | 'rejected' | 'superseded' | 'conflict' | 'rolling_back' | 'rolled_back';
  edits: ImprovementEdit[];
  selected?: string[];
  coverage: ImprovementCoverage;
  evidence: EvidenceRef[];
  notification: { state: 'pending' | 'sending' | 'sent' | 'failed'; messageId?: string; attemptedAt?: number };
  snapshots?: FileSnapshot[];
  error?: string;
}

export interface ImprovementRun {
  id: string;
  key: string;
  date: string;
  epoch: number;
  state: 'running' | 'done' | 'failed' | 'superseded';
  startedAt: number;
  coverage?: ImprovementCoverage;
  error?: string;
}

export interface ImprovementState {
  configEpoch: number;
  authority?: string;
  schedule?: string;
  scheduleSince?: number;
  readyEpoch?: number;
  readySource?: 'local' | 'platform';
  daily: Record<string, string>;
  run?: ImprovementRun;
  manual: Array<{ key: string; id: string }>;
  proposals: ImprovementProposal[];
}

function emptyState(): ImprovementState {
  return { configEpoch: 0, daily: {}, manual: [], proposals: [] };
}

export class ImprovementStore {
  readonly path: string;
  constructor(dataDir: string, appId: string) {
    this.path = join(dataDir, 'oncall-self-improvement', `${sha256(appId)}.json`);
  }

  read(): ImprovementState {
    try { return JSON.parse(readFileSync(this.path, 'utf8')) as ImprovementState; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw error;
    }
  }

  transaction<T>(fn: (state: ImprovementState) => { value: T; changed?: boolean }): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    return withFileLockSync(this.path, () => {
      const state = this.read();
      const { value, changed = true } = fn(state);
      if (changed) atomicWriteFileSync(this.path, JSON.stringify(state), { mode: 0o600, durable: true, followTargetSymlink: false });
      return value;
    });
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
        if (state.run?.state === 'running') state.run.state = 'superseded';
        for (const proposal of state.proposals) {
          if (proposal.state === 'pending' || proposal.state === 'approved') proposal.state = 'superseded';
        }
      }
      return { value: state, changed };
    });
  }

  claim(key: string, date: string, epoch: number, now: number, manual: boolean): { status: 'claimed' | 'duplicate' | 'busy' | 'stale'; id?: string } {
    return this.transaction<{ status: 'claimed' | 'duplicate' | 'busy' | 'stale'; id?: string }>(state => {
      if (epoch !== state.configEpoch) return { value: { status: 'stale' } as const, changed: false };
      const replay = manual && state.manual.find(run => run.key === key);
      if (replay) return { value: { status: 'duplicate', id: replay.id } as const, changed: false };
      if (state.run?.state === 'running') return { value: { status: 'busy', id: state.run.id } as const, changed: false };
      if (!manual && state.daily[date]) {
        return { value: { status: 'duplicate', id: state.daily[date] } as const, changed: false };
      }
      const id = randomUUID();
      state.run = { id, key, date, epoch, state: 'running', startedAt: now };
      if (manual) state.manual.push({ key, id });
      else state.daily[date] = id;
      return { value: { status: 'claimed', id } as const };
    });
  }
}
