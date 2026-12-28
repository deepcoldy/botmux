import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { oncallSourceEnabled, OncallGroupStore, sourceGroupChatId, type OncallGroupSource } from './oncall-group-store.js';
import { resolveOncallGroupTarget, sameOncallGroupTarget } from './oncall-group-client.js';
import type { NativeOncallResultQuery, NativeOncallScan, OncallChoices } from './oncall-platform.js';
import { nativeFormPolicyMatches, type OncallForwardMode, type OncallGroupPolicy } from './oncall-group-policy.js';
import type { OncallCardField } from './oncall-custom-form.js';

const FORM_LIFETIME_MS = 24 * 60 * 60_000;

export function normalizeNativeSubmissionAttempts(value: unknown): OncallNativeSubmissionAttempt[] {
  if (!Array.isArray(value)) return [];
  // Filter structurally invalid entries only. Do not drop valid attempts here:
  // callers need the complete set to find capabilities/receipts before applying
  // the display-history cap when a new attempt is recorded.
  return value.filter((item): item is OncallNativeSubmissionAttempt => Boolean(
    item
    && typeof item === 'object'
    && typeof item.sourceLocation === 'string'
    && typeof item.username === 'string'
    && typeof item.region === 'string'
    && typeof item.policyFingerprint === 'string'
    && typeof item.forwardMode === 'string'
    && Number.isSafeInteger(item.typeId),
  ));
}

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
  if (!submission || typeof submission !== 'object') return;
  if (!Array.isArray(submission.attempts)) {
    if (typeof submission.sourceLocation !== 'string') {
      submission.attempts = [];
    } else {
      const { completed, ...attempt } = submission;
      // The first native-form implementation persisted one slot and took the route
      // from the draft. Migrate that record without discarding its verified identity.
      draft.nativeSubmission = { attempts: [{ ...attempt, typeId: draft.typeId, region: draft.region }],
        ...(completed !== undefined ? { completed } : {}) };
    }
  }
  // Isolate structurally corrupt entries. Do not position-prune valid attempts:
  // an old tab may still submit any issued capability, and receipts are not a
  // reliable proxy for whether that happened.
  submission.attempts = normalizeNativeSubmissionAttempts(submission.attempts);
}

export interface OncallFormDraft {
  id: string;
  version: number;
  /** Bumped only when the custom form field structure changes so priority edits keep user input. */
  formVersion?: number;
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
  /** In-flight submission attempt owning the disabled submitting state on this card. */
  submittingAttemptId?: string;
  /** Confirmed creation failure message shown inline on the preserved card. */
  submitError?: string;
  /** User-entered Botmux form values retained across submitting/failure renders; cleared on close or field change. */
  formValues?: Record<string, string>;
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
  /** Legacy persisted drafts may carry 'private'; all newly created drafts use 'thread'. */
  visibility?: 'private' | 'thread';
  publishStartedAtMs?: number;
  messageId?: string;
  closed?: boolean;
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
        && previous.visibility !== 'private'
        && !previous.closed && Date.now() - previous.createdAtMs < FORM_LIFETIME_MS) return previous;
      const draft: OncallFormDraft = { ...input, id: randomUUID(), version: 0, createdAtMs: Date.now() };
      this.write(this.file(input.appId, draft.id), draft);
      this.write(index, { id: draft.id });
      return draft;
    });
  }
  /** Read the same active draft `open()` would reuse without creating one. */
  findActiveDraft(appId: string, source: OncallGroupSource, ownerOpenId: string): OncallFormDraft | undefined {
    const index = this.file('index', appId, source.chatId, source.questionId, ownerOpenId);
    const legacyIndex = this.file('index', appId, source.sessionId ?? source.questionId, ownerOpenId);
    const id = this.read<{ id: string }>(index)?.id ?? this.read<{ id: string }>(legacyIndex)?.id;
    if (!id) return undefined;
    const draft = this.read<OncallFormDraft>(this.file(appId, id));
    if (!draft || draft.appId !== appId || draft.ownerOpenId !== ownerOpenId
      || draft.source.chatId !== source.chatId || draft.source.questionId !== source.questionId
      || draft.visibility === 'private' || draft.closed
      || Date.now() - draft.createdAtMs >= FORM_LIFETIME_MS) return undefined;
    return draft;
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
      const groupChatId = sourceGroupChatId(draft.source);
      if (!oncallSourceEnabled(policy, draft.source) || !nativeFormPolicyMatches(policy, attempt.policyFingerprint, groupChatId)
        || !sameOncallGroupTarget(resolveOncallGroupTarget(this.dataDir, appId, policy, groupChatId), draft.targetFingerprint)) return;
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
      const before = JSON.stringify(draft);
      let persisted = false;
      const persist = () => { persisted = true; this.write(file, draft); };
      try { return await operation(draft, persist); }
      finally { if (persisted || JSON.stringify(draft) !== before) this.write(file, draft); }
    }, { maxWaitMs: 30_000 });
  }
}
