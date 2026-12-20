import { createHash } from 'node:crypto';

export const TRAEX_INITIAL_FIXED_CONTEXT_BUDGET_BYTES = 24 * 1024;
export const TRAEX_STEADY_FIXED_CONTEXT_BUDGET_BYTES = 4 * 1024;

export interface TraexNativeContextReceipt {
  nativeThreadId: string;
  roleDigest: string;
  projectGroupDigest?: string;
  skillCatalogDigest: string;
  /** Digest of the operator-configured `<botmux_response_style>` block.
   *  Optional on receipts persisted before response-style dedup existed;
   *  a missing digest forces one full re-send under the initial budget. */
  responseStyleDigest?: string;
  turnId: string;
  status: 'accepted' | 'unknown';
  /** Only native compaction invalidations set this. Ambiguous writes do not. */
  compacted?: true;
  /** Per-thread native compaction generation; missing on old receipts means 0. */
  compactionEpoch?: number;
}

/** The write-edge form of one TraeX RPC turn. `content` may omit fixed blocks
 * the native thread already accepted, so it is only valid for the single
 * `turn/start` it was prepared for: never persist, queue or forward it. Every
 * queued/persisted payload stays self-contained, and the RPC write edge
 * prepares it again against the receipt that is current at that moment. */
export interface PreparedTraexNativeContext {
  content: string;
  /** Local identity only. An older in-flight write cannot clear a later compaction. */
  compactionReceipt?: TraexNativeContextReceipt;
  nativeThreadId: string;
  roleDigest: string;
  skillCatalogDigest: string;
  responseStyleDigest: string;
  fixedContextBytes: number;
  budgetBytes: number;
  includedRole: boolean;
  includedSkillCatalog: boolean;
  includedResponseStyle: boolean;
  contextVersion?: {
    nativeThreadId: string;
    roleDigest: string;
    projectGroupDigest?: string;
    compacted?: true;
    compactionEpoch?: number;
    skillCatalogDigest: string;
    responseStyleDigest: string;
  };
}

export class TraexContextBudgetError extends Error {
  readonly code = 'traex_fixed_context_budget_exceeded';

  constructor(
    readonly fixedContextBytes: number,
    readonly budgetBytes: number,
  ) {
    super(`TraeX fixed context is ${fixedContextBytes} bytes; budget is ${budgetBytes} bytes`);
    this.name = 'TraexContextBudgetError';
  }
}

const ROLE_BLOCK = /<role(?:\s[^>]*)?>[\s\S]*?<\/role>/;
const PROJECT_GROUP_BLOCK = /<project_group_mode(?:\s[^>]*)?>[\s\S]*?<\/project_group_mode>/;
const SKILL_REFRESH_BLOCK = /<botmux_skills_refresh>[\s\S]*?<\/botmux_skills_refresh>/;
const SKILL_BLOCK = /<botmux_skills(?:\s[^>]*)?>[\s\S]*?<\/botmux_skills>/;
// Operator response-style contract (#4850): a stable per-locale fixed block
// re-rendered on every turn. Like role/skills it is deduplicated against the
// accepted receipt so a multi-KB contract does not eat the 4KB steady budget.
const RESPONSE_STYLE_BLOCK = /<botmux_response_style(?:\s[^>]*)?>[\s\S]*?<\/botmux_response_style>/;
const VARIABLE_BLOCK_START = /<(?:user_message|attachments|mentions|quoted_message|chat_context|shared_group_context|group_history|substitute_trigger)(?:\s|>)|<sender(?:\s|\/)/;
const VARIABLE_BLOCKS = [
  /<user_message>[\s\S]*<\/user_message>/g,
  /<attachments(?:\s[^>]*)?>[\s\S]*<\/attachments>/g,
  /<mentions>[\s\S]*<\/mentions>/g,
  /<quoted_message(?:\s[^>]*)?>[\s\S]*<\/quoted_message>/g,
  /<chat_context(?:\s[^>]*)?>[\s\S]*<\/chat_context>/g,
  /<shared_group_context(?:\s[^>]*)?>[\s\S]*<\/shared_group_context>/g,
  /<group_history(?:\s[^>]*)?>[\s\S]*<\/group_history>/g,
  /<substitute_trigger>[\s\S]*<\/substitute_trigger>/g,
  /<sender(?:\s[^>]*)?\s*\/>/g,
];

function digest(value: string | undefined): string {
  return createHash('sha256').update(value ?? '', 'utf8').digest('hex');
}

function findFixedContextBlock(content: string, pattern: RegExp): string | undefined {
  const variableStart = content.match(VARIABLE_BLOCK_START)?.index;
  if (variableStart === undefined) return undefined;
  const match = content.slice(0, variableStart).match(pattern);
  return match?.index === undefined
    ? undefined
    : content.slice(match.index, match.index + match[0].length);
}

function withoutExactBlock(content: string, block: string | undefined): string {
  if (!block) return content;
  const index = content.indexOf(block);
  if (index < 0) return content;
  let start = index;
  let end = index + block.length;
  if (content.slice(end, end + 2) === '\n\n') end += 2;
  else if (start >= 2 && content.slice(start - 2, start) === '\n\n') start -= 2;
  return content.slice(0, start) + content.slice(end);
}

const COMPACT_EPOCH_ATTRIBUTE = /\scompact_epoch="(\d+)"/;

function payloadCompactionEpoch(role: string): number {
  const raw = role.match(COMPACT_EPOCH_ATTRIBUTE)?.[1];
  // Missing metadata is always the old generation. Legacy journal payloads
  // must not borrow the receipt's current epoch after a worker upgrade.
  return raw === undefined ? 0 : Number(raw);
}

function withoutCompactionEpoch(role: string): string {
  return role.replace(COMPACT_EPOCH_ATTRIBUTE, '');
}

function withoutRoleMetadata(role: string): string {
  return withoutCompactionEpoch(role).replace('<role inject="compact" ', '<role ');
}

/** A parked RPC follow-up can end up on the paste transport. Rewrite only the
 * fixed envelope, keeping the original queued input intact for retries. */
export function prepareTraexPasteContext(
  content: string, threadId?: string, receipt?: TraexNativeContextReceipt,
): { content: string; consumed?: TraexNativeContextReceipt } {
  const role = findFixedContextBlock(content, ROLE_BLOCK);
  if (!role) return { content };
  const compactRole = role.startsWith('<role inject="compact" ');
  const compacted = receipt?.compacted && receipt.nativeThreadId === threadId;
  const currentEpoch = compacted ? receipt.compactionEpoch ?? 0 : 0;
  const payloadEpoch = payloadCompactionEpoch(role);
  if (compacted) {
    if (payloadEpoch === currentEpoch) {
      return { content: content.replace(role, () => withoutRoleMetadata(role)), consumed: receipt };
    }
    // Any pre-compaction role (compact, every, once or opening) may be stale or
    // deleted. Deliver only user text and keep the boundary for a current payload.
    return { content: withoutExactBlock(content, role) };
  }
  if (compactRole) return { content: withoutExactBlock(content, role) };
  const cleaned = withoutCompactionEpoch(role);
  return cleaned === role ? { content } : { content: content.replace(role, () => cleaned) };
}

function fixedContextBytes(content: string): number {
  if (content.match(VARIABLE_BLOCK_START)?.index === undefined) return 0;
  const fixed = VARIABLE_BLOCKS.reduce(
    (remaining, pattern) => remaining.replace(pattern, ''),
    content,
  );
  return Buffer.byteLength(fixed, 'utf8');
}

function enforceMeasuredBudget(measured: number, budgetBytes: number): number {
  if (measured > budgetBytes) throw new TraexContextBudgetError(measured, budgetBytes);
  return measured;
}

function enforceBudget(
  content: string,
  budgetBytes: number,
): number {
  return enforceMeasuredBudget(fixedContextBytes(content), budgetBytes);
}

export function prepareTraexNativeContext(
  content: string,
  nativeThreadId: string,
  receipt?: TraexNativeContextReceipt,
): PreparedTraexNativeContext {
  const roleBlock = findFixedContextBlock(content, ROLE_BLOCK);
  const projectGroupBlock = findFixedContextBlock(content, PROJECT_GROUP_BLOCK);
  // In compact mode edits wait for the next native compaction. Project
  // protocol changes must still reach the thread immediately and independently.
  const compactRole = roleBlock?.startsWith('<role inject="compact" ');
  const compacted = receipt?.nativeThreadId === nativeThreadId && receipt.compacted;
  const threadCompactionEpoch = receipt?.nativeThreadId === nativeThreadId
    ? receipt.compactionEpoch ?? 0
    : 0;
  const currentCompactionEpoch = compacted ? threadCompactionEpoch : 0;
  const payloadEpoch = roleBlock ? payloadCompactionEpoch(roleBlock) : 0;
  const currentEpochPayload = !!roleBlock && payloadEpoch === currentCompactionEpoch;
  const projectGroupDigest = projectGroupBlock ? digest(projectGroupBlock) : undefined;
  const roleContext = [
    compactRole ? '<role inject="compact">' : roleBlock ? withoutCompactionEpoch(roleBlock) : undefined,
    projectGroupBlock,
  ].filter(Boolean).join('\n\n');
  const skillCatalogBlock = findFixedContextBlock(content, SKILL_REFRESH_BLOCK)
    ?? findFixedContextBlock(content, SKILL_BLOCK);
  const roleDigest = digest(roleContext);
  const skillCatalogDigest = digest(skillCatalogBlock);
  const responseStyleBlock = findFixedContextBlock(content, RESPONSE_STYLE_BLOCK);
  const responseStyleDigest = digest(responseStyleBlock);
  // Only an accepted receipt proves the thread holds this context. An
  // `unknown` one (turn/start dispatched, outcome unconfirmed) is treated as
  // absent: resending identical fixed blocks is idempotent, while omitting a
  // role/authorization boundary the thread never received is not, and a
  // blocking `unknown` has no event that could ever clear it.
  const sameThreadReceipt = receipt?.nativeThreadId === nativeThreadId && receipt.status === 'accepted'
    ? receipt
    : undefined;

  let preparedContent = content;
  const sameRoleContext = !!roleContext && sameThreadReceipt?.roleDigest === roleDigest;
  const omitRole = compactRole
    ? !(compacted && currentEpochPayload)
    : sameRoleContext || !!(compacted && !currentEpochPayload);
  const tracksCompaction = !!compacted && (!roleBlock || currentEpochPayload);
  const consumesCompaction = !!compacted && !!roleBlock && currentEpochPayload && !omitRole;
  // A once-only role disappears on follow-up. Older receipts only have the combined digest.
  const omitProject = sameThreadReceipt?.projectGroupDigest
    ? sameThreadReceipt.projectGroupDigest === projectGroupDigest
    : sameRoleContext;
  const omitSkillCatalog = !!skillCatalogBlock
    && sameThreadReceipt?.skillCatalogDigest === skillCatalogDigest;
  if (omitRole) preparedContent = withoutExactBlock(preparedContent, roleBlock);
  else if (roleBlock) {
    preparedContent = preparedContent.replace(roleBlock, () => withoutRoleMetadata(roleBlock));
  }
  if (omitProject) preparedContent = withoutExactBlock(preparedContent, projectGroupBlock);
  if (omitSkillCatalog) preparedContent = withoutExactBlock(preparedContent, skillCatalogBlock);
  const omitResponseStyle = !!responseStyleBlock
    && sameThreadReceipt?.responseStyleDigest === responseStyleDigest;
  if (omitResponseStyle) preparedContent = withoutExactBlock(preparedContent, responseStyleBlock);

  const includedRole = (!!roleBlock && !omitRole) || (!!projectGroupBlock && !omitProject);
  const includedSkillCatalog = !!skillCatalogBlock && !omitSkillCatalog;
  const includedResponseStyle = !!responseStyleBlock && !omitResponseStyle;
  const contextChanged = includedRole || includedSkillCatalog || includedResponseStyle;
  const effectiveRoleDigest = roleContext
    ? roleDigest
    : sameThreadReceipt?.roleDigest ?? roleDigest;
  const effectiveSkillCatalogDigest = skillCatalogBlock
    ? skillCatalogDigest
    : sameThreadReceipt?.skillCatalogDigest ?? skillCatalogDigest;
  const effectiveResponseStyleDigest = responseStyleBlock
    ? responseStyleDigest
    : sameThreadReceipt?.responseStyleDigest ?? responseStyleDigest;
  const budgetBytes = sameThreadReceipt && !contextChanged
    ? TRAEX_STEADY_FIXED_CONTEXT_BUDGET_BYTES
    : TRAEX_INITIAL_FIXED_CONTEXT_BUDGET_BYTES;
  const measuredFixedContextBytes = enforceBudget(preparedContent, budgetBytes);

  return {
    content: preparedContent,
    ...(tracksCompaction && receipt ? { compactionReceipt: receipt } : {}),
    nativeThreadId,
    roleDigest: effectiveRoleDigest,
    skillCatalogDigest: effectiveSkillCatalogDigest,
    responseStyleDigest: effectiveResponseStyleDigest,
    fixedContextBytes: measuredFixedContextBytes,
    budgetBytes,
    includedRole,
    includedSkillCatalog,
    includedResponseStyle,
    ...(!sameThreadReceipt || contextChanged
      ? {
          contextVersion: {
            nativeThreadId,
            roleDigest: effectiveRoleDigest,
            ...(projectGroupDigest ? { projectGroupDigest } : {}),
            ...(compacted && !consumesCompaction ? { compacted: true as const } : {}),
            ...(threadCompactionEpoch > 0 ? { compactionEpoch: threadCompactionEpoch } : {}),
            skillCatalogDigest: effectiveSkillCatalogDigest,
            responseStyleDigest: effectiveResponseStyleDigest,
          },
        }
      : {}),
  };
}

export function appendTraexSkillCatalog(
  prepared: PreparedTraexNativeContext,
  skillCatalog: string,
  receipt?: TraexNativeContextReceipt,
  catalogDigest?: string,
): PreparedTraexNativeContext {
  if (!skillCatalog) return prepared;
  const skillCatalogDigest = catalogDigest ?? digest(skillCatalog);
  const sameAccepted = receipt?.nativeThreadId === prepared.nativeThreadId
    && receipt.status === 'accepted';
  const includeSkillCatalog = !sameAccepted
    || receipt.skillCatalogDigest !== skillCatalogDigest;
  const content = includeSkillCatalog
    ? `${prepared.content}\n\n${skillCatalog}`
    : prepared.content;
  const includedRole = prepared.includedRole;
  const includedSkillCatalog = includeSkillCatalog;
  const includedResponseStyle = prepared.includedResponseStyle;
  const previous = prepared.contextVersion ?? (sameAccepted ? receipt : undefined);
  const contextChanged = includedRole || includedSkillCatalog || includedResponseStyle;
  const budgetBytes = sameAccepted && !contextChanged
    ? TRAEX_STEADY_FIXED_CONTEXT_BUDGET_BYTES
    : TRAEX_INITIAL_FIXED_CONTEXT_BUDGET_BYTES;
  const appendedFixedBytes = includeSkillCatalog
    ? Buffer.byteLength(`\n\n${skillCatalog}`, 'utf8')
    : 0;
  const measuredFixedContextBytes = enforceMeasuredBudget(
    fixedContextBytes(prepared.content) + appendedFixedBytes,
    budgetBytes,
  );
  return {
    content,
    ...(prepared.compactionReceipt ? { compactionReceipt: prepared.compactionReceipt } : {}),
    nativeThreadId: prepared.nativeThreadId,
    roleDigest: prepared.roleDigest,
    skillCatalogDigest,
    responseStyleDigest: prepared.responseStyleDigest,
    fixedContextBytes: measuredFixedContextBytes,
    budgetBytes,
    includedRole,
    includedSkillCatalog,
    includedResponseStyle,
    ...(contextChanged
      ? {
          contextVersion: {
            nativeThreadId: prepared.nativeThreadId,
            roleDigest: prepared.roleDigest,
            ...(previous?.projectGroupDigest ? { projectGroupDigest: previous.projectGroupDigest } : {}),
            ...(previous?.compacted ? { compacted: true as const } : {}),
            ...(previous?.compactionEpoch ? { compactionEpoch: previous.compactionEpoch } : {}),
            skillCatalogDigest,
            responseStyleDigest: prepared.responseStyleDigest,
          },
        }
      : {}),
  };
}

export function settleTraexNativeContextReceipt(
  prepared: PreparedTraexNativeContext,
  acceptedTurnId: string,
  status: TraexNativeContextReceipt['status'],
): TraexNativeContextReceipt | undefined {
  if (!prepared.contextVersion) return undefined;
  return {
    ...prepared.contextVersion, turnId: acceptedTurnId, status,
    ...(status === 'unknown' && prepared.compactionReceipt ? { compacted: true as const } : {}),
  };
}
