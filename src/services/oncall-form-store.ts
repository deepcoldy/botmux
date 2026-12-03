import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { oncallSourceEnabled, OncallGroupStore, type OncallGroupSource } from './oncall-group-store.js';
import { loadOncallGroupTarget } from './oncall-group-client.js';
import type { NativeOncallResultQuery, NativeOncallScan, OncallChoices } from './oncall-platform.js';
import { nativeFormPolicyMatches, type OncallForwardMode, type OncallGroupPolicy } from './oncall-group-policy.js';
import type { OncallCardField } from './oncall-custom-form.js';

const FORM_LIFETIME_MS = 24 * 60 * 60_000;

export interface OncallNativeSubmissionAttempt extends NativeOncallResultQuery {
  preparedAtMs: number;
  policyFingerprint: string;
  forwardMode: OncallForwardMode;
  sidebarLink?: { token: string; href: string; hostedHref?: string };
}
export interface OncallNativeSubmission {
  attempts: OncallNativeSubmissionAttempt[];
  completed?: boolean;
  scan?: NativeOncallScan;
}

function normalizeNativeSubmission(draft: any): void {
  const submission = draft?.nativeSubmission;
  if (!submission || Array.isArray(submission.attempts) || typeof submission.sourceLocation !== 'string') return;
  const { completed, ...attempt } = submission;
  // The first native-form implementation persisted one slot and took the route
  // from the draft. Migrate that record without discarding its verified identity.
  draft.nativeSubmission = { attempts: [{ ...attempt, typeId: draft.typeId, region: draft.region }],
    ...(completed !== undefined ? { completed } : {}) };
}

export interface OncallFormDraft {
  id: string;
  version: number;
  appId: string;
  ownerOpenId: string;
  source: OncallGroupSource;
  choices: OncallChoices;
  region: string;
  typeId?: number;
  priority: 'P2' | 'P1' | 'P0';
  description: string;
  /** Prepared before publication, so custom-form confirmation opens the sidebar directly. */
  nativeFormLink?: string;
  /** Published field definition, scoped to this draft and version. */
  botmuxFields?: OncallCardField[];
  /** Explains why a preferred card form needs the native sidebar. */
  nativeFormReason?: string;
  /** Every published selection is retained until the card is retired. */
  nativeSubmission?: OncallNativeSubmission;
  oncallUsername?: string;
  /** Selected native form; selection stays frozen while the platform owns submission. */
  nativeEntry?: { href: string; categoryName: string; policyFingerprint: string };
  /** Read-only native form entry messages are excluded from conversation handoff. */
  nativeMessageIds?: string[];
  targetFingerprint?: string;
  visibility?: 'private' | 'thread';
  publishStartedAtMs?: number;
  messageId?: string;
  /** True once any native sidebar link was issued for this draft (retained after cancellation). */
  nativeLinkIssued?: boolean;
  closed?: boolean;
  closedAtMs?: number;
  createdAtMs: number;
}

export class OncallFormStore {
  private readonly directory: string;
  constructor(private readonly dataDir: string) { this.directory = join(dataDir, 'oncall-groups', 'forms'); }
  private file(...ids: string[]): string {
    return join(this.directory, createHash('sha256').update(JSON.stringify(ids)).digest('hex') + '.json');
  }
  private read<T>(file: string): T | undefined {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      normalizeNativeSubmission(value);
      return value as T;
    }
    catch (e: any) { if (e.code === 'ENOENT') return undefined; throw e; }
  }
  private write(file: string, value: unknown): void {
    atomicWriteFileSync(file, JSON.stringify(value), { mode: 0o600, durable: true });
  }
  open(input: Omit<OncallFormDraft, 'id' | 'version' | 'createdAtMs'>): OncallFormDraft {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const index = this.file('index', input.appId, input.source.chatId, input.source.questionId, input.ownerOpenId);
    return withFileLockSync(index, () => {
      const id = this.read<{ id: string }>(index)?.id
        ?? this.read<{ id: string }>(this.file('index', input.appId, input.source.sessionId ?? input.source.questionId, input.ownerOpenId))?.id;
      const previous = id ? this.read<OncallFormDraft>(this.file(input.appId, id)) : undefined;
      if (previous && previous.source.chatId === input.source.chatId && previous.source.questionId === input.source.questionId
        && !previous.closed && Date.now() - previous.createdAtMs < FORM_LIFETIME_MS) return previous;
      const draft: OncallFormDraft = { ...input, id: randomUUID(), version: 0, createdAtMs: Date.now() };
      this.write(this.file(input.appId, draft.id), draft);
      this.write(index, { id: draft.id });
      return draft;
    });
  }
  /** An issued capability stays bound to its original selection while the card is active. */
  readNativeSidebarLink(appId: string, id: string, token: string, readPolicy: (appId: string) => OncallGroupPolicy | undefined): string | undefined {
    const draft = this.read<OncallFormDraft>(this.file(appId, id));
    if (!draft || draft.closed) return;
    return this.activeSidebarAttempt(draft, appId, id, token, readPolicy)?.sidebarLink?.href;
  }
  private activeSidebarAttempt(draft: OncallFormDraft, appId: string, id: string, token: string,
    readPolicy: (appId: string) => OncallGroupPolicy | undefined): OncallNativeSubmissionAttempt | undefined {
    if (draft.appId !== appId || draft.id !== id || draft.nativeSubmission?.completed
      || Date.now() - draft.createdAtMs >= FORM_LIFETIME_MS) return;
    const attempt = draft.nativeSubmission?.attempts.find(item => item.sidebarLink?.token === token);
    if (!attempt?.sidebarLink) return;
    try {
      const policy = readPolicy(appId);
      if (!oncallSourceEnabled(policy, draft.source) || !nativeFormPolicyMatches(policy, attempt.policyFingerprint)
        || JSON.stringify(loadOncallGroupTarget(this.dataDir, appId)) !== draft.targetFingerprint) return;
      const request = new OncallGroupStore(this.dataDir).getRequest(draft.source);
      if (request && request.status !== 'failed') return;
      return attempt;
    } catch { return; }
  }
  async recordSidebarReceipt(appId: string, id: string, token: string, receipt: { flowId: string; openChatId: string },
    readPolicy: (appId: string) => OncallGroupPolicy | undefined): Promise<boolean> {
    const draft = this.read<OncallFormDraft>(this.file(appId, id));
    if (!draft || !this.activeSidebarAttempt(draft, appId, id, token, readPolicy)) return false;
    return this.use(appId, id, draft.ownerOpenId, async current => {
      const attempt = this.activeSidebarAttempt(current, appId, id, token, readPolicy);
      if (!attempt?.hostedSourceLocation) return false;
      // A client hint is replaceable. Only the later platform read can bind
      // a group, so a malformed or out-of-date hint cannot lock the form.
      attempt.receipt = receipt;
      return true;
    }, { allowClosed: true });
  }
  publishedMessageIds(source: OncallGroupSource): Set<string> {
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (error: any) { if (error.code === 'ENOENT') return new Set(); throw error; }
    const ids = new Set<string>();
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const draft = this.read<OncallFormDraft>(join(this.directory, name));
      if (draft?.appId === source.appId && draft.source?.chatId === source.chatId
        && (source.sessionId ? draft.source.sessionId === source.sessionId : draft.source.questionId === source.questionId)) {
        if (draft.messageId) ids.add(draft.messageId);
        for (const id of draft.nativeMessageIds ?? []) ids.add(id);
      }
    }
    return ids;
  }
  /**
   * Returns true if another native-sidebar draft for the same (appId, target, username)
   * could overlap this draft's window and reuse its `bizFrom` / `source_type` channel
   * on a different topic. Fails closed (returns true) on unreadable files.
   */
  hasCompetingNativeDraft(appId: string, draftId: string, targetFingerprint: string | undefined, username: string, preparedAtMs: number): boolean {
    if (!targetFingerprint || !username) return true;
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (error: any) { return error?.code !== 'ENOENT'; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      let other: OncallFormDraft | undefined;
      try { other = this.read<OncallFormDraft>(join(this.directory, name)); }
      catch { return true; }
      if (!other || other.appId !== appId || !other.id || other.id === draftId) continue;
      if (other.targetFingerprint !== targetFingerprint) continue;
      const sameUser = other.oncallUsername === username
        || other.nativeSubmission?.attempts.some(item => item.username === username);
      if (!sameUser) continue;
      const hadNative = other.nativeLinkIssued === true || Boolean(other.nativeFormLink)
        || Boolean(other.nativeEntry) || Boolean(other.nativeSubmission?.attempts.length);
      if (!hadNative) continue;
      if (other.createdAtMs >= preparedAtMs) return true;
      if (preparedAtMs - other.createdAtMs < FORM_LIFETIME_MS) {
        const closedBefore = other.closed === true && (
          other.closedAtMs !== undefined
            ? other.closedAtMs < preparedAtMs
            : other.nativeSubmission?.completed === true
        );
        if (!closedBefore) return true;
      }
    }
    return false;
  }
  pendingNativeSubmissions(appId: string): OncallFormDraft[] {
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
    return files.filter(name => name.endsWith('.json')).flatMap(name => {
      const draft = this.read<OncallFormDraft>(join(this.directory, name));
      return draft?.appId === appId && draft.nativeSubmission?.attempts.length && !draft.nativeSubmission.completed
        && Date.now() - draft.createdAtMs < FORM_LIFETIME_MS ? [draft] : [];
    });
  }
  async use<T>(appId: string, id: string, owner: string, operation: (draft: OncallFormDraft, persist: () => void) => Promise<T>, options: { allowClosed?: boolean; allowExpired?: boolean } = {}): Promise<T> {
    const file = this.file(appId, id);
    return withFileLock(file, async () => {
      const draft = this.read<OncallFormDraft>(file);
      if (!draft || draft.appId !== appId || draft.ownerOpenId !== owner || (draft.closed && !options.allowClosed)
        || (!options.allowExpired && Date.now() - draft.createdAtMs > FORM_LIFETIME_MS)) throw new Error('此表单已失效或不属于当前用户');
      try { return await operation(draft, () => this.write(file, draft)); }
      finally { this.write(file, draft); }
    }, { maxWaitMs: 30_000 });
  }
}
