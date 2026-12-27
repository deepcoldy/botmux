/**
 * Immutable v3 run execution envelope.
 *
 * `run.json` is the durable authorization/identity boundary between the
 * pre-runtime product flows (grill Gate-2, saved-definition instantiation, or
 * the local developer CLI) and the v3 scheduler.  It deliberately contains no
 * mutable phase/status: once execution starts, `journal.ndjson` is the only
 * state truth and `STATE` remains a derived projection.
 *
 * Publication is create-once.  Every referenced artifact is pinned by the
 * SHA-256 of its exact bytes; readers verify and parse those same bytes so a
 * caller cannot approve one DAG and execute a different one after a re-read.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { z } from 'zod';

import {
  fsyncDirectorySyncPortable,
  fsyncFilesAndDirectorySync,
} from '../../utils/fs-durability.js';
import { validateDag, type V3Dag } from './dag.js';
import { validateSpec } from './spec.js';
import type { Spec } from './contract.js';
import type { RunChatBinding } from './grill-state.js';
import { V3FlowSummarySchema, v3FlowSummarySha256 } from './flow-summary.js';

export const V3_RUN_ENVELOPE_FILE = 'run.json';
export const V3_RUN_ENVELOPE_SCHEMA_VERSION = 1 as const;
export const V3_RUN_ENGINE = 'workflow-v3' as const;

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_ENVELOPE_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CANONICALIZE_DEPTH = 128;

export type Sha256Digest = `sha256:${string}`;

export type V3RunArtifactPath =
  | 'dag.json'
  | 'goal.request.json'
  | 'spec.json'
  | 'bots.snapshot.json'
  | 'params.resolved.json'
  | 'definition.snapshot.json';

export interface V3ArtifactRef<Path extends V3RunArtifactPath = V3RunArtifactPath> {
  path: Path;
  sha256: Sha256Digest;
}

const sha256Schema = z.string()
  .regex(SHA256_RE, 'must be sha256:<64 lowercase hex>')
  .transform((value) => value as Sha256Digest);
const runIdSchema = z.string().regex(RUN_ID_RE, 'must be a path-safe v3 run id');
const timestampSchema = z.string().datetime({ offset: true });
const nonEmptyString = z.string().min(1);

const chatBindingSchema = z.object({
  larkAppId: nonEmptyString,
  chatId: nonEmptyString,
  chatType: z.enum(['group', 'p2p']).optional(),
  rootMessageId: nonEmptyString.optional(),
  sessionId: nonEmptyString.optional(),
  ownerOpenId: nonEmptyString.optional(),
}).strict();

function artifactRefSchema<Path extends V3RunArtifactPath>(path: Path) {
  return z.object({
    path: z.literal(path),
    sha256: sha256Schema,
  }).strict();
}

const baseShape = {
  schemaVersion: z.literal(V3_RUN_ENVELOPE_SCHEMA_VERSION),
  engine: z.literal(V3_RUN_ENGINE),
  runId: runIdSchema,
  createdAt: timestampSchema,
  chatBinding: chatBindingSchema.optional(),
  creatorBirthRef: z.object({ receiverBot: nonEmptyString, birthId: z.string().min(1).max(1024), nonce: z.uuid() }).strict().optional(),
};

/**
 * Goal-node execution mode, frozen at authorization (design D1). Absent =
 * ephemeral CLI workers (the historical behaviour). `bot` = each goal node is
 * handed off to a bot session and completes through a structured submission.
 * Only daemon-driven ad-hoc / saved runs may carry it; older readers reject
 * the key through `.strict()`, so a new-mode run is never driven the old way.
 */
const nodeExecutorSchema = z.literal('bot').optional();

/**
 * Gate-2 `approve-dag --working-dir` for a bot-executed ad-hoc run (design
 * §15.4): the absolute directory every goal node's session starts in. It is
 * frozen into each bot snapshot's `workingDir` exactly as an ephemeral run
 * freezes it; this key additionally marks it as an explicit choice that the
 * executing bot's daemon checks against its configured directory range — and
 * applies — when it starts the node session (in a bot run the snapshots'
 * `workingDir` is otherwise display-only, the bot's own default applies).
 * Only with `nodeExecutor: "bot"`; older readers reject the key (`.strict()`).
 */
const nodeWorkingDirSchema = z.string().min(1).max(4096)
  .refine((path) => isAbsolute(path) && !path.includes('\0'), 'must be an absolute path');

/**
 * The project of the Dashboard draft a bot-executed run was launched from
 * (拉群开始): the absolute directory its clarify session ran in. Unlike
 * `nodeWorkingDir` it is not a choice for every node: only a node whose
 * executing bot has no default working dir of its own starts there, checked
 * by that bot's daemon against the same §15.4 rule (its configured range, or
 * the initiator's operate right); a bot with a default dir keeps it. Never
 * together with `nodeWorkingDir`. Only with `nodeExecutor: "bot"`, and only
 * written when every executing bot's daemon advertises
 * `workflowNodeProjectDir` — older readers reject the key (`.strict()`).
 */
const nodeProjectDirSchema = nodeWorkingDirSchema;

/** Tools the initiator could run as themselves on the main bot (mirrors
 *  `TRIGGER_USER_AUTH_TOOLS`; kept literal so this module stays host-neutral). */
export const V3_HANDOFF_IDENTITY_TOOLS = ['lark-cli', 'bytedcli'] as const;
export type V3HandoffIdentityTool = typeof V3_HANDOFF_IDENTITY_TOOLS[number];

/**
 * 交接带发起人身份 (design 2026-11-03 §10.2, D5), frozen at authorization
 * next to the initiator's open_id: their tenant-stable union_id and the tools
 * they had on the main bot at that moment (its `triggerUserAuth.tools`; may
 * be empty). Every handoff of the run is signed from this record by the main
 * bot's daemon, never from a node's report. Present only on a bot-executed
 * run authorized while the switch was on; a reader without this key rejects
 * the envelope through `.strict()`, so an older daemon never drives such a
 * run without honouring it.
 */
const handoffIdentityFreezeSchema = z.object({
  unionId: z.string().regex(/^on_[A-Za-z0-9_-]{1,128}$/, 'must be a union_id (on_…)'),
  tools: z.array(z.enum(V3_HANDOFF_IDENTITY_TOOLS)).min(1).max(V3_HANDOFF_IDENTITY_TOOLS.length)
    .refine((tools) => new Set(tools).size === tools.length, 'must not repeat a tool'),
}).strict();

/** Why a run authorized with the switch on carries no initiator identity. The
 *  run is approved all the same (identity is asked for only when a tool needs
 *  it); its handoffs then go out without one and say why. */
export const V3_HANDOFF_IDENTITY_UNAVAILABLE_REASONS = [
  /** Approved in a scheduled task's or another synthetic turn. */
  'not_human_turn',
  /** No authenticated initiator on the run. */
  'no_initiator',
  /** The main bot's app may not see the initiator's union_id. */
  'lookup_unavailable',
  /** The union_id lookup failed at approval time. */
  'lookup_failed',
  /** The main bot runs no tool as its trigger user: nothing to hand on. */
  'no_tools',
] as const;
export type V3HandoffIdentityUnavailableReason = typeof V3_HANDOFF_IDENTITY_UNAVAILABLE_REASONS[number];

const handoffIdentitySchema = z.union([
  handoffIdentityFreezeSchema,
  z.object({ unavailable: z.enum(V3_HANDOFF_IDENTITY_UNAVAILABLE_REASONS) }).strict(),
]);

export type V3HandoffIdentityFreeze = z.infer<typeof handoffIdentityFreezeSchema>;
/** What run.json records for 交接带发起人身份: the frozen initiator, or why
 *  there is none. */
export type V3HandoffIdentityRecord = z.infer<typeof handoffIdentitySchema>;

/** Where a run's initiator came from (design 2026-11-03
 *  workflow-dashboard-orchestration §7.3, I11). Kept literal so this module
 *  stays host-neutral; core/workflow-initiator re-exports it. */
export const V3_RUN_INITIATOR_SOURCES = ['dashboard-local', 'dashboard-platform', 'feishu'] as const;
export type V3RunInitiatorSource = typeof V3_RUN_INITIATOR_SOURCES[number];

const openIdSchema = z.string().regex(/^ou_[A-Za-z0-9_-]{1,128}$/, 'must be an open_id (ou_…)');
const unionIdSchema = z.string().regex(/^on_[A-Za-z0-9_-]{1,128}$/, 'must be a union_id (on_…)');

/**
 * The run's initiator (§7.3): the main bot app's open_id, the tenant-stable
 * union_id when the login carried one, and which entry established them.
 * Only on a bot-executed run; older readers reject the key (`.strict()`), so
 * an older daemon never drives such a run (§10).
 */
const runInitiatorSchema = z.object({
  openId: openIdSchema,
  unionId: unionIdSchema.optional(),
  source: z.enum(V3_RUN_INITIATOR_SOURCES),
}).strict();

/**
 * The second gate ("确认流程") as it happened (§4.4 / §7.3): who confirmed —
 * absent when the confirming turn's person is not known — when, and the flow
 * summary they confirmed (normalized content + its sha256, flow-summary.ts).
 * Gate-2 only; requires `nodeExecutor: "bot"`.
 */
const flowConfirmationSchema = z.object({
  confirmedByOpenId: openIdSchema.optional(),
  confirmedAt: timestampSchema,
  flowSummary: V3FlowSummarySchema,
  flowSummarySha256: sha256Schema,
}).strict();

const snapshotDraftConfirmationSchema = z.object({
  confirmedByOpenId: openIdSchema,
  confirmedAt: timestampSchema,
  flowConfirmedAt: timestampSchema.optional(),
  flowSummary: V3FlowSummarySchema,
  flowSummarySha256: sha256Schema,
}).strict();

export type V3RunInitiator = z.infer<typeof runInitiatorSchema>;

/** A Feishu-born run's initiator: the authenticated caller frozen on its chat
 *  binding (Gate-2: the grill's caller; Saved Workflow: the `/workflow run`
 *  sender), with the union_id only when 交接带发起人身份 already resolved it —
 *  no extra lookup. Undefined when the binding names no open_id. */
export function feishuRunInitiator(
  ownerOpenId: string | undefined,
  handoffIdentity: V3HandoffIdentityRecord | undefined,
): V3RunInitiator | undefined {
  if (!ownerOpenId || !openIdSchema.safeParse(ownerOpenId).success) return undefined;
  return {
    openId: ownerOpenId,
    ...(handoffIdentity && 'unionId' in handoffIdentity ? { unionId: handoffIdentity.unionId } : {}),
    source: 'feishu',
  };
}
export type V3FlowConfirmation = z.infer<typeof flowConfirmationSchema>;

const adHocEnvelopeSchema = z.object({
  ...baseShape,
  nodeExecutor: nodeExecutorSchema,
  nodeWorkingDir: nodeWorkingDirSchema.optional(),
  nodeProjectDir: nodeProjectDirSchema.optional(),
  source: z.object({
    kind: z.literal('ad_hoc'),
    grillStatePath: z.literal('grill.state.json'),
  }).strict(),
  artifacts: z.object({
    dag: artifactRefSchema('dag.json'),
    spec: artifactRefSchema('spec.json'),
    botSnapshots: artifactRefSchema('bots.snapshot.json'),
  }).strict(),
  authorization: z.object({
    kind: z.literal('gate2'),
    authorizedAt: timestampSchema,
    authorizedByOpenId: nonEmptyString.optional(),
    dagSha256: sha256Schema,
    specSha256: sha256Schema,
    handoffIdentity: handoffIdentitySchema.optional(),
    initiator: runInitiatorSchema.optional(),
    flowConfirmation: flowConfirmationSchema.optional(),
  }).strict(),
}).strict();

const savedDefinitionEnvelopeSchema = z.object({
  ...baseShape,
  nodeExecutor: nodeExecutorSchema,
  nodeProjectDir: nodeProjectDirSchema.optional(),
  source: z.object({
    kind: z.literal('saved_definition'),
    workflowId: runIdSchema,
    revisionId: nonEmptyString,
    humanVersion: z.number().int().positive(),
  }).strict(),
  artifacts: z.object({
    dag: artifactRefSchema('dag.json'),
    spec: artifactRefSchema('spec.json'),
    botSnapshots: artifactRefSchema('bots.snapshot.json'),
    resolvedParams: artifactRefSchema('params.resolved.json'),
    definitionSnapshot: artifactRefSchema('definition.snapshot.json'),
  }).strict(),
  authorization: z.object({
    kind: z.literal('published_revision'),
    authorizedAt: timestampSchema,
    workflowId: runIdSchema,
    revisionId: nonEmptyString,
    definitionSnapshotSha256: sha256Schema,
    dagSha256: sha256Schema,
    specSha256: sha256Schema,
    handoffIdentity: handoffIdentitySchema.optional(),
    initiator: runInitiatorSchema.optional(),
    /** The second confirmation a version saved from a Dashboard draft
     *  carries (its provenance): who confirmed the flow, when, the summary —
     *  recorded as is on every run of that version, Dashboard or Feishu (I13,
     *  11-05: such versions run without a new confirmation). Absent for every
     *  other version. Older readers reject the key, so an older daemon never
     *  drives such a run. */
    flowConfirmation: flowConfirmationSchema.optional(),
  }).strict(),
}).strict();

const manualCliEnvelopeSchema = z.object({
  ...baseShape,
  source: z.object({ kind: z.literal('manual_cli') }).strict(),
  artifacts: z.object({
    dag: artifactRefSchema('dag.json'),
    botSnapshots: artifactRefSchema('bots.snapshot.json'),
    /** Present for `botmux goal run`; absent for hand-authored `v3 run`. */
    goalRequest: artifactRefSchema('goal.request.json').optional(),
  }).strict(),
  authorization: z.object({
    kind: z.literal('local_cli'),
    authorizedAt: timestampSchema,
    dagSha256: sha256Schema,
    goalRequestSha256: sha256Schema.optional(),
  }).strict(),
}).strict();

const legacyV3EnvelopeSchema = z.object({
  ...baseShape,
  source: z.object({
    kind: z.literal('legacy_v3'),
    original: z.enum(['grill', 'manual_cli']),
  }).strict(),
  artifacts: z.object({
    dag: artifactRefSchema('dag.json'),
    spec: artifactRefSchema('spec.json').optional(),
    botSnapshots: artifactRefSchema('bots.snapshot.json').optional(),
  }).strict(),
  authorization: z.object({
    kind: z.literal('legacy_backfill'),
    backfilledAt: timestampSchema,
    basis: z.enum(['grill_dag_approved', 'runtime_started']),
    integrity: z.literal('unverifiable_before_backfill'),
    dagSha256: sha256Schema,
    specSha256: sha256Schema.optional(),
  }).strict(),
}).strict();

/** Strict v1 schema. Unknown keys are rejected at every envelope-owned level. */
export const V3RunEnvelopeSchema = z.union([
  adHocEnvelopeSchema,
  savedDefinitionEnvelopeSchema,
  manualCliEnvelopeSchema,
  legacyV3EnvelopeSchema,
]).superRefine((envelope, ctx) => {
  if (envelope.authorization.dagSha256 !== envelope.artifacts.dag.sha256) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorization', 'dagSha256'],
      message: 'must match artifacts.dag.sha256',
    });
  }

  // A frozen initiator identity only means something for a bot-executed run
  // that names its initiator (the open_id the union_id was resolved from).
  if ('handoffIdentity' in envelope.authorization && envelope.authorization.handoffIdentity) {
    const executor = 'nodeExecutor' in envelope ? envelope.nodeExecutor : undefined;
    if (executor !== 'bot') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'handoffIdentity'],
        message: 'requires nodeExecutor "bot"',
      });
    }
    if ('unionId' in envelope.authorization.handoffIdentity && !initiatorOpenIdOf(envelope)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'handoffIdentity'],
        message: 'requires the authenticated initiator (authorizedByOpenId / chatBinding.ownerOpenId)',
      });
    }
  }

  // Initiator and flow confirmation (§7.3) belong to bot-executed runs only,
  // like handoffIdentity, and must agree with the identities already on the run.
  const authorization = envelope.authorization as { initiator?: V3RunInitiator; flowConfirmation?: V3FlowConfirmation; handoffIdentity?: V3HandoffIdentityRecord };
  const botExecuted = 'nodeExecutor' in envelope && envelope.nodeExecutor === 'bot';
  const gate2 = envelope.authorization.kind === 'gate2';
  // A published revision's confirmation is the version's own (who saved it),
  // checked against the definition snapshot on load; it binds no initiator.
  for (const key of gate2 ? ['initiator', 'flowConfirmation'] as const : ['initiator'] as const) {
    if (authorization[key] !== undefined && !botExecuted) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['authorization', key], message: 'requires nodeExecutor "bot"' });
    }
  }
  if (authorization.initiator) {
    // The authenticated anchor must exist and name the same person: an
    // initiator is never recorded on a run that authenticated nobody.
    const authenticated = initiatorOpenIdOf(envelope);
    if (authenticated !== authorization.initiator.openId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'initiator', 'openId'],
        message: 'must match the authenticated initiator (authorizedByOpenId / chatBinding.ownerOpenId)',
      });
    }
    if (authorization.initiator.source === 'dashboard-local' && authorization.initiator.unionId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'initiator', 'unionId'],
        message: 'must be absent for a dashboard-local initiator (a local token login names no person)',
      });
    }
    const frozen = authorization.handoffIdentity;
    if (frozen && 'unionId' in frozen && authorization.initiator.unionId !== undefined
      && frozen.unionId !== authorization.initiator.unionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'initiator', 'unionId'],
        message: 'must match authorization.handoffIdentity.unionId',
      });
    }
  }
  if (gate2 && authorization.flowConfirmation && !authorization.initiator) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorization', 'flowConfirmation'],
      message: 'requires authorization.initiator',
    });
  }
  // A template version's confirmation always names who confirmed.
  if (envelope.authorization.kind === 'published_revision' && authorization.flowConfirmation
    && authorization.flowConfirmation.confirmedByOpenId === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorization', 'flowConfirmation', 'confirmedByOpenId'],
      message: 'is required on a published_revision run',
    });
  }
  const confirmer = authorization.flowConfirmation?.confirmedByOpenId;
  if (gate2 && confirmer !== undefined && confirmer !== authorization.initiator?.openId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorization', 'flowConfirmation', 'confirmedByOpenId'],
      message: 'must match authorization.initiator.openId (only the initiator confirms the flow)',
    });
  }
  if (authorization.flowConfirmation
    && v3FlowSummarySha256(authorization.flowConfirmation.flowSummary) !== authorization.flowConfirmation.flowSummarySha256) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['authorization', 'flowConfirmation', 'flowSummarySha256'],
      message: 'must be the sha256 of the canonical flowSummary',
    });
  }

  if ('nodeWorkingDir' in envelope && envelope.nodeWorkingDir !== undefined && envelope.nodeExecutor !== 'bot') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['nodeWorkingDir'],
      message: 'requires nodeExecutor "bot"',
    });
  }
  if ('nodeProjectDir' in envelope && envelope.nodeProjectDir !== undefined) {
    if (envelope.nodeExecutor !== 'bot') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nodeProjectDir'], message: 'requires nodeExecutor "bot"' });
    }
    if ('nodeWorkingDir' in envelope && envelope.nodeWorkingDir !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['nodeProjectDir'], message: 'must be absent when nodeWorkingDir is set' });
    }
  }

  if (envelope.authorization.kind === 'gate2') {
    const artifacts = envelope.artifacts as z.infer<typeof adHocEnvelopeSchema>['artifacts'];
    if (envelope.authorization.specSha256 !== artifacts.spec.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'specSha256'],
        message: 'must match artifacts.spec.sha256',
      });
    }
  } else if (envelope.authorization.kind === 'published_revision') {
    const source = envelope.source as z.infer<typeof savedDefinitionEnvelopeSchema>['source'];
    const artifacts = envelope.artifacts as z.infer<typeof savedDefinitionEnvelopeSchema>['artifacts'];
    if (envelope.authorization.workflowId !== source.workflowId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'workflowId'],
        message: 'must match source.workflowId',
      });
    }
    if (envelope.authorization.revisionId !== source.revisionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'revisionId'],
        message: 'must match source.revisionId',
      });
    }
    if (envelope.authorization.definitionSnapshotSha256 !== artifacts.definitionSnapshot.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'definitionSnapshotSha256'],
        message: 'must match artifacts.definitionSnapshot.sha256',
      });
    }
    if (envelope.authorization.specSha256 !== artifacts.spec.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'specSha256'],
        message: 'must match artifacts.spec.sha256',
      });
    }
  } else if (envelope.authorization.kind === 'local_cli') {
    const artifacts = envelope.artifacts as z.infer<typeof manualCliEnvelopeSchema>['artifacts'];
    const requestRef = artifacts.goalRequest;
    const requestDigest = envelope.authorization.goalRequestSha256;
    if (requestRef && requestDigest !== requestRef.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'goalRequestSha256'],
        message: 'must match artifacts.goalRequest.sha256 when goalRequest is present',
      });
    } else if (!requestRef && requestDigest !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'goalRequestSha256'],
        message: 'must be absent when artifacts.goalRequest is absent',
      });
    }
  } else if (envelope.authorization.kind === 'legacy_backfill') {
    const artifacts = envelope.artifacts as z.infer<typeof legacyV3EnvelopeSchema>['artifacts'];
    if (artifacts.spec) {
      if (envelope.authorization.specSha256 !== artifacts.spec.sha256) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['authorization', 'specSha256'],
          message: 'must match artifacts.spec.sha256 when a legacy spec is present',
        });
      }
    } else if (envelope.authorization.specSha256 !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['authorization', 'specSha256'],
        message: 'must be absent when artifacts.spec is absent',
      });
    }
  }
});

/**
 * The authenticated initiator of a chat-authorized run, as the run's own (main)
 * bot app sees them: Gate-2's approver for an ad-hoc run, the sender of
 * `/workflow run` for a Saved Workflow run (design §13.1). App-scoped.
 */
function initiatorOpenIdOf(envelope: {
  authorization: { kind: string; authorizedByOpenId?: string };
  chatBinding?: { ownerOpenId?: string };
}): string | undefined {
  if (envelope.authorization.kind === 'gate2') return envelope.authorization.authorizedByOpenId;
  if (envelope.authorization.kind === 'published_revision') return envelope.chatBinding?.ownerOpenId;
  return undefined;
}

export type V3RunEnvelope = z.infer<typeof V3RunEnvelopeSchema>;

/** The frozen initiator identity a handoff may carry (design §10.2), or
 *  undefined when the run was not authorized with it. `openId` belongs to the
 *  run's main bot app only. */
export interface V3FrozenHandoffIdentity extends V3HandoffIdentityFreeze {
  openId: string;
}

export function frozenHandoffIdentity(envelope: V3RunEnvelope): V3FrozenHandoffIdentity | undefined {
  const frozen = handoffIdentityRecordOf(envelope);
  const openId = initiatorOpenIdOf(envelope);
  if (!frozen || !('unionId' in frozen) || !openId) return undefined;
  return { openId, unionId: frozen.unionId, tools: [...frozen.tools] };
}

/** The Gate-2 working dir of a bot-executed run (design §15.4), or
 *  undefined: then every node runs in its executing bot's own default. */
export function frozenNodeWorkingDir(envelope: V3RunEnvelope): string | undefined {
  if (!('nodeWorkingDir' in envelope) || envelope.nodeExecutor !== 'bot') return undefined;
  return envelope.nodeWorkingDir;
}

/** The project of the Dashboard draft a bot-executed run was launched from,
 *  or undefined: then (and for every bot with a default working dir) a node
 *  runs in its executing bot's own default. */
export function frozenNodeProjectDir(envelope: V3RunEnvelope): string | undefined {
  if (!('nodeProjectDir' in envelope) || envelope.nodeExecutor !== 'bot') return undefined;
  return envelope.nodeProjectDir;
}

/** Who started a bot-executed run, as the §15.4 working-dir rule asks
 *  whether they may operate a node's bot: the authenticated initiator's
 *  open_id — valid for the run's main bot app (`sourceLarkAppId`) ONLY —
 *  and their union_id when the authorization already froze one. Read-only;
 *  nothing here is (or may be) frozen for this purpose. */
export interface V3RunInitiatorRef {
  sourceLarkAppId: string;
  openId: string;
  unionId?: string;
}

export function runInitiatorRef(envelope: V3RunEnvelope): V3RunInitiatorRef | undefined {
  const sourceLarkAppId = envelope.chatBinding?.larkAppId;
  const openId = initiatorOpenIdOf(envelope);
  if (!sourceLarkAppId || !openId || !openIdSchema.safeParse(openId).success) return undefined;
  const authorization = envelope.authorization as { initiator?: V3RunInitiator };
  const frozen = handoffIdentityRecordOf(envelope);
  const unionId = authorization.initiator?.unionId ?? (frozen && 'unionId' in frozen ? frozen.unionId : undefined);
  return { sourceLarkAppId, openId, ...(unionId ? { unionId } : {}) };
}

/** The run's 交接带发起人身份 record (frozen or why not), or undefined when
 *  the switch was off at authorization. */
export function handoffIdentityRecordOf(envelope: V3RunEnvelope): V3HandoffIdentityRecord | undefined {
  const record = 'handoffIdentity' in envelope.authorization ? envelope.authorization.handoffIdentity : undefined;
  if (!record || !('nodeExecutor' in envelope) || envelope.nodeExecutor !== 'bot') return undefined;
  return record;
}
export type V3AdHocRunEnvelope = Extract<V3RunEnvelope, { source: { kind: 'ad_hoc' } }>;
export type V3SavedDefinitionRunEnvelope = Extract<V3RunEnvelope, { source: { kind: 'saved_definition' } }>;
export type V3ManualCliRunEnvelope = Extract<V3RunEnvelope, { source: { kind: 'manual_cli' } }>;
export type V3LegacyRunEnvelope = Extract<V3RunEnvelope, { source: { kind: 'legacy_v3' } }>;
export type V3RunSourceKind = V3RunEnvelope['source']['kind'];

export class RunEnvelopeValidationError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid v3 run envelope:\n  - ${problems.join('\n  - ')}`);
    this.name = 'RunEnvelopeValidationError';
  }
}

export class RunEnvelopeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunEnvelopeConflictError';
  }
}

export class RunEnvelopeIntegrityError extends Error {
  constructor(
    public readonly code:
      | 'envelope_missing'
      | 'envelope_invalid'
      | 'source_not_allowed'
      | 'artifact_missing'
      | 'artifact_not_regular_file'
      | 'artifact_digest_mismatch'
      | 'artifact_invalid_json'
      | 'artifact_invalid_content'
      | 'run_id_mismatch',
    message: string,
    public readonly artifact?: V3RunArtifactPath,
  ) {
    super(message);
    this.name = 'RunEnvelopeIntegrityError';
  }
}

function zodProblems(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    return `${where}${issue.message}`;
  });
}

export function validateRunEnvelope(raw: unknown, expectedRunId?: string): V3RunEnvelope {
  const parsed = V3RunEnvelopeSchema.safeParse(raw);
  if (!parsed.success) throw new RunEnvelopeValidationError(zodProblems(parsed.error));
  if (expectedRunId !== undefined && parsed.data.runId !== expectedRunId) {
    throw new RunEnvelopeValidationError([
      `runId must match run directory "${expectedRunId}" (got "${parsed.data.runId}")`,
    ]);
  }
  return parsed.data;
}

export type ReadRunEnvelopeResult =
  | { kind: 'missing'; path: string }
  | { kind: 'invalid'; path: string; problems: string[] }
  | { kind: 'ok'; path: string; envelope: V3RunEnvelope; bytes: Buffer };

/**
 * Defensive reader that preserves the crucial missing-vs-corrupt distinction.
 * Compatibility callers may fall back to grill state only for `missing`; an
 * existing invalid envelope must fail closed.
 *
 * Only an ENOENT from the initial lstat is `missing`. An existing path that
 * is a symlink, FIFO, directory, device, or otherwise non-regular file is
 * always `invalid` — even when a dangling symlink would make existsSync/stat
 * follow-and-miss. The type check runs on lstat BEFORE any open: a plain
 * open(2) on a writerless FIFO blocks forever, and this reader sits on
 * daemon-side integrity paths. The open then uses O_NOFOLLOW + O_NONBLOCK and
 * re-confirms via fstat dev+ino so a lstat→open TOCTOU swap can neither block
 * nor substitute another file. Once lstat has observed the path, every later
 * error — including ENOENT from a removal race — is `invalid`: the path
 * changed mid-read, and missing-only legacy fallbacks must not engage.
 */
class BoundedReadSizeError extends Error {
  constructor(
    public readonly label: string,
    public readonly maxBytes: number,
    public readonly actualBytes?: number,
  ) {
    super(
      actualBytes !== undefined
        ? `${label} exceeds maximum allowed size of ${maxBytes} bytes (got ${actualBytes} bytes)`
        : `${label} exceeds maximum allowed size of ${maxBytes} bytes`,
    );
    this.name = 'BoundedReadSizeError';
  }
}

class CanonicalizeDepthError extends Error {
  constructor(maxDepth: number) {
    super(`value exceeds maximum canonicalization nesting depth of ${maxDepth}`);
    this.name = 'CanonicalizeDepthError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripTrailingSeparators(dirPath: string): string {
  if (dirPath.length === 0) return dirPath;
  let end = dirPath.length;
  while (end > 1 && (dirPath[end - 1] === '/' || (process.platform === 'win32' && dirPath[end - 1] === '\\'))) {
    if (process.platform === 'win32' && end === 3 && dirPath[1] === ':') break;
    end--;
  }
  return dirPath.slice(0, end);
}

type RunDirInspection =
  | { kind: 'ok'; normalizedPath: string; dev: number; ino: number }
  | { kind: 'missing'; normalizedPath: string }
  | { kind: 'invalid'; normalizedPath: string; reason: string };

/**
 * Inspect only the final component of `runDir` via `lstatSync` (after stripping
 * trailing path separators so POSIX does not follow a symlinked directory).
 * Checking only the final component preserves compatibility with legitimate
 * ancestor symlinks such as `/var -> /private/var` on macOS while blocking
 * direct `runDir` symlink traversal and dangling-symlink legacy fallbacks.
 */
function inspectRunDir(runDir: string): RunDirInspection {
  if (runDir.length === 0 || runDir.includes('\0')) {
    return {
      kind: 'invalid',
      normalizedPath: runDir,
      reason: 'run directory path must be a non-empty path without NUL bytes',
    };
  }
  const normalizedPath = stripTrailingSeparators(runDir);
  let st;
  try {
    st = lstatSync(normalizedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { kind: 'missing', normalizedPath };
    }
    return {
      kind: 'invalid',
      normalizedPath,
      reason: `run directory cannot be inspected (${code ?? (err instanceof Error ? err.message : String(err))})`,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      kind: 'invalid',
      normalizedPath,
      reason: 'run directory must not be a symbolic link',
    };
  }
  if (!st.isDirectory()) {
    return {
      kind: 'invalid',
      normalizedPath,
      reason: 'run directory must be a real directory',
    };
  }
  return { kind: 'ok', normalizedPath, dev: st.dev, ino: st.ino };
}

function readBoundedRegularFd(
  fd: number,
  st: { size: number },
  maxBytes: number,
  label: string,
): Buffer {
  // Zero-allocation fast fail for oversized or sparse files.
  if (st.size > maxBytes) {
    throw new BoundedReadSizeError(label, maxBytes, st.size);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
  for (;;) {
    const remaining = maxBytes - total;
    const toRead = Math.min(scratch.length, remaining + 1);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw new BoundedReadSizeError(label, maxBytes);
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function assertMaxNestingDepth(value: unknown, maxDepth: number, depth = 0): void {
  if (value === null || typeof value !== 'object') return;
  if (depth >= maxDepth) {
    throw new CanonicalizeDepthError(maxDepth);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertMaxNestingDepth(item, maxDepth, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    assertMaxNestingDepth(obj[key], maxDepth, depth + 1);
  }
}

export function readRunEnvelope(runDir: string, expectedRunId: string = basename(stripTrailingSeparators(runDir))): ReadRunEnvelopeResult {
  const dirCheck = inspectRunDir(runDir);
  const path = dirCheck.kind === 'invalid' && runDir.includes('\0')
    ? `${runDir}/${V3_RUN_ENVELOPE_FILE}`
    : join(dirCheck.normalizedPath, V3_RUN_ENVELOPE_FILE);
  if (dirCheck.kind === 'missing') {
    return { kind: 'missing', path };
  }
  if (dirCheck.kind === 'invalid') {
    return { kind: 'invalid', path, problems: [dirCheck.reason] };
  }
  // Boundary 1: the initial lstat is the only place a true "file was never
  // there" can be told apart from "path mutated while we were reading".
  // It also must run before any open — open(O_RDONLY) on a FIFO with no
  // writer blocks indefinitely regardless of O_NOFOLLOW.
  let linkStat;
  try {
    linkStat = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing', path };
    return {
      kind: 'invalid',
      path,
      problems: [`cannot read run.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (!linkStat.isFile()) {
    return {
      kind: 'invalid',
      path,
      problems: ['run.json must be a regular file'],
    };
  }
  // Boundary 2: lstat saw a regular file, so from here every failure —
  // ENOENT included — means the path changed underneath us and must fail
  // closed as invalid, never as missing.
  let fd: number | undefined;
  let bytes: Buffer;
  try {
    // O_NONBLOCK makes an open on a race-swapped FIFO return immediately
    // instead of blocking (it is a no-op for regular files); O_NOFOLLOW
    // rejects a swap to a symlink.
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    // Re-confirm on the open fd and pin the inode identity: anything that is
    // not the exact regular file lstat approved fails closed.
    if (!st.isFile() || st.dev !== linkStat.dev || st.ino !== linkStat.ino) {
      return {
        kind: 'invalid',
        path,
        problems: ['run.json must be a regular file'],
      };
    }
    const dirAfter = inspectRunDir(runDir);
    if (dirAfter.kind !== 'ok' || dirAfter.dev !== dirCheck.dev || dirAfter.ino !== dirCheck.ino) {
      return {
        kind: 'invalid',
        path,
        problems: ['run directory changed during read'],
      };
    }
    bytes = readBoundedRegularFd(fd, st, MAX_ENVELOPE_BYTES, V3_RUN_ENVELOPE_FILE);
  } catch (err) {
    if (err instanceof BoundedReadSizeError) {
      return {
        kind: 'invalid',
        path,
        problems: [err.message],
      };
    }
    const code = (err as NodeJS.ErrnoException).code;
    // ELOOP (Linux O_NOFOLLOW on symlink), EPERM (some NOFOLLOW platforms),
    // EISDIR, and a raced ENOENT all mean "the observed path stopped being a
    // stable regular file".
    if (code === 'ELOOP' || code === 'EPERM' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENOENT') {
      return {
        kind: 'invalid',
        path,
        problems: [`run.json must be a stable regular file (${code})`],
      };
    }
    return {
      kind: 'invalid',
      path,
      problems: [`cannot read run.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }

  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    return {
      kind: 'invalid',
      path,
      problems: [`cannot read/parse run.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  try {
    return { kind: 'ok', path, envelope: validateRunEnvelope(raw, expectedRunId), bytes };
  } catch (err) {
    return {
      kind: 'invalid',
      path,
      problems: err instanceof RunEnvelopeValidationError ? err.problems : [String(err)],
    };
  }
}

/** SHA-256 of exact bytes (no JSON parse/re-serialization). */
export function sha256Bytes(bytes: string | Buffer): Sha256Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function artifactPath(runDir: string, path: V3RunArtifactPath): string {
  return join(runDir, path);
}

function readRegularArtifact(runDir: string, path: V3RunArtifactPath): Buffer {
  const dirCheck = inspectRunDir(runDir);
  if (dirCheck.kind === 'missing') {
    throw new RunEnvelopeIntegrityError(
      'artifact_missing',
      `v3 run artifact ${path} is missing: run directory does not exist`,
      path,
    );
  }
  if (dirCheck.kind === 'invalid') {
    throw new RunEnvelopeIntegrityError(
      'artifact_not_regular_file',
      `v3 run artifact ${path} cannot be read: ${dirCheck.reason}`,
      path,
    );
  }
  const absolutePath = artifactPath(dirCheck.normalizedPath, path);
  let stat;
  try {
    stat = lstatSync(absolutePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new RunEnvelopeIntegrityError(
        'artifact_missing',
        `v3 run artifact ${path} is missing: ${err instanceof Error ? err.message : String(err)}`,
        path,
      );
    }
    throw new RunEnvelopeIntegrityError(
      'artifact_not_regular_file',
      `v3 run artifact ${path} cannot be accessed as a regular file (${code ?? String(err)})`,
      path,
    );
  }
  // Reject symlinks as well as directories/devices. A fixed basename plus a
  // symlink to outside runDir would otherwise bypass the path allowlist.
  if (!stat.isFile()) {
    throw new RunEnvelopeIntegrityError(
      'artifact_not_regular_file',
      `v3 run artifact ${path} must be a regular file`,
      path,
    );
  }
  // Same TOCTOU discipline as readRunEnvelope: O_NONBLOCK so a race-swapped
  // FIFO cannot block the open, O_NOFOLLOW against symlink swaps, then fstat
  // dev+ino must match the inode lstat approved.
  let fd: number | undefined;
  try {
    fd = openSync(
      absolutePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== stat.dev || st.ino !== stat.ino) {
      throw new RunEnvelopeIntegrityError(
        'artifact_not_regular_file',
        `v3 run artifact ${path} must be a regular file`,
        path,
      );
    }
    const dirAfter = inspectRunDir(runDir);
    if (dirAfter.kind !== 'ok' || dirAfter.dev !== dirCheck.dev || dirAfter.ino !== dirCheck.ino) {
      throw new RunEnvelopeIntegrityError(
        'artifact_not_regular_file',
        `v3 run artifact ${path} cannot be trusted because run directory changed during read`,
        path,
      );
    }
    return readBoundedRegularFd(fd, st, MAX_ARTIFACT_BYTES, `v3 run artifact ${path}`);
  } catch (err) {
    if (err instanceof RunEnvelopeIntegrityError) throw err;
    if (err instanceof BoundedReadSizeError) {
      throw new RunEnvelopeIntegrityError('artifact_invalid_content', err.message, path);
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new RunEnvelopeIntegrityError(
        'artifact_missing',
        `v3 run artifact ${path} is missing: ${err instanceof Error ? err.message : String(err)}`,
        path,
      );
    }
    throw new RunEnvelopeIntegrityError(
      'artifact_not_regular_file',
      `v3 run artifact ${path} must be a regular file (${code ?? String(err)})`,
      path,
    );
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/** Build an exact-byte artifact ref for an already-materialized run file. */
export function artifactRef<Path extends V3RunArtifactPath>(runDir: string, path: Path): V3ArtifactRef<Path> {
  return { path, sha256: sha256Bytes(readRegularArtifact(runDir, path)) };
}

function parseJsonArtifact(bytes: Buffer, path: V3RunArtifactPath): unknown {
  try {
    return JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    throw new RunEnvelopeIntegrityError(
      'artifact_invalid_json',
      `v3 run artifact ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      path,
    );
  }
}

function verifyArtifact(runDir: string, ref: V3ArtifactRef): Buffer {
  const bytes = readRegularArtifact(runDir, ref.path);
  const actual = sha256Bytes(bytes);
  if (actual !== ref.sha256) {
    throw new RunEnvelopeIntegrityError(
      'artifact_digest_mismatch',
      `v3 run artifact ${ref.path} digest mismatch: expected ${ref.sha256}, got ${actual}`,
      ref.path,
    );
  }
  return bytes;
}

export interface LoadedAuthorizedV3Run {
  envelope: V3RunEnvelope;
  /** Validated from the exact bytes whose digest was checked. */
  dag: V3Dag;
  spec?: Spec;
  /** Shape validation belongs to the bot-snapshot materializer; kept as exact JSON here. */
  botSnapshots?: unknown;
  resolvedParams?: unknown;
  definitionSnapshot?: unknown;
  /** Exact idempotency request for `botmux goal run`, when present. */
  goalRequest?: unknown;
  /** Exact verified bytes, for a caller that must avoid a second filesystem read. */
  bytes: {
    runEnvelope: Buffer;
    dag: Buffer;
    spec?: Buffer;
    botSnapshots?: Buffer;
    resolvedParams?: Buffer;
    definitionSnapshot?: Buffer;
    goalRequest?: Buffer;
  };
}

export interface LoadAuthorizedV3RunOptions {
  expectedRunId?: string;
  allowedSources?: readonly V3RunSourceKind[];
}

/** Strictly read, authorize, hash-check, and parse a materialized v3 run. */
export function loadAuthorizedV3Run(
  runDir: string,
  options: LoadAuthorizedV3RunOptions = {},
): LoadedAuthorizedV3Run {
  const expectedRunId = options.expectedRunId ?? basename(stripTrailingSeparators(runDir));
  const read = readRunEnvelope(runDir, expectedRunId);
  if (read.kind === 'missing') {
    throw new RunEnvelopeIntegrityError('envelope_missing', `v3 run envelope is missing at ${read.path}`);
  }
  if (read.kind === 'invalid') {
    throw new RunEnvelopeIntegrityError(
      'envelope_invalid',
      `v3 run envelope is invalid: ${read.problems.join('; ')}`,
    );
  }
  const envelope = read.envelope;
  if (options.allowedSources && !options.allowedSources.includes(envelope.source.kind)) {
    throw new RunEnvelopeIntegrityError(
      'source_not_allowed',
      `v3 run source "${envelope.source.kind}" is not allowed here`,
    );
  }

  const dagBytes = verifyArtifact(runDir, envelope.artifacts.dag);
  let dag: V3Dag;
  try {
    dag = validateDag(parseJsonArtifact(dagBytes, 'dag.json'));
  } catch (err) {
    if (err instanceof RunEnvelopeIntegrityError) throw err;
    throw new RunEnvelopeIntegrityError(
      'artifact_invalid_content',
      `v3 run artifact dag.json failed validation: ${err instanceof Error ? err.message : String(err)}`,
      'dag.json',
    );
  }
  if (dag.runId !== envelope.runId) {
    throw new RunEnvelopeIntegrityError(
      'run_id_mismatch',
      `dag.runId "${dag.runId}" does not match envelope.runId "${envelope.runId}"`,
      'dag.json',
    );
  }

  const bytes: LoadedAuthorizedV3Run['bytes'] = {
    runEnvelope: read.bytes,
    dag: dagBytes,
  };
  let spec: Spec | undefined;
  let botSnapshots: unknown;
  let resolvedParams: unknown;
  let definitionSnapshot: unknown;
  let goalRequest: unknown;

  if ('spec' in envelope.artifacts && envelope.artifacts.spec) {
    const specBytes = verifyArtifact(runDir, envelope.artifacts.spec);
    bytes.spec = specBytes;
    try {
      spec = validateSpec(parseJsonArtifact(specBytes, 'spec.json'));
    } catch (err) {
      if (err instanceof RunEnvelopeIntegrityError) throw err;
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        `v3 run artifact spec.json failed validation: ${err instanceof Error ? err.message : String(err)}`,
        'spec.json',
      );
    }
    if (spec.runId !== envelope.runId) {
      throw new RunEnvelopeIntegrityError(
        'run_id_mismatch',
        `spec.runId "${spec.runId}" does not match envelope.runId "${envelope.runId}"`,
        'spec.json',
      );
    }
  }

  if ('botSnapshots' in envelope.artifacts && envelope.artifacts.botSnapshots) {
    const botBytes = verifyArtifact(runDir, envelope.artifacts.botSnapshots);
    bytes.botSnapshots = botBytes;
    botSnapshots = parseJsonArtifact(botBytes, 'bots.snapshot.json');
  }
  if ('resolvedParams' in envelope.artifacts) {
    const paramBytes = verifyArtifact(runDir, envelope.artifacts.resolvedParams);
    bytes.resolvedParams = paramBytes;
    resolvedParams = parseJsonArtifact(paramBytes, 'params.resolved.json');
  }
  if ('definitionSnapshot' in envelope.artifacts) {
    const definitionBytes = verifyArtifact(runDir, envelope.artifacts.definitionSnapshot);
    bytes.definitionSnapshot = definitionBytes;
    definitionSnapshot = parseJsonArtifact(definitionBytes, 'definition.snapshot.json');
  }
  if ('goalRequest' in envelope.artifacts && envelope.artifacts.goalRequest) {
    const requestBytes = verifyArtifact(runDir, envelope.artifacts.goalRequest);
    bytes.goalRequest = requestBytes;
    goalRequest = parseJsonArtifact(requestBytes, 'goal.request.json');
  }

  if (envelope.source.kind === 'saved_definition') {
    if (!isPlainObject(definitionSnapshot)) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        'definition.snapshot.json must be an object for a saved-definition run',
        'definition.snapshot.json',
      );
    }
    try {
      assertMaxNestingDepth(definitionSnapshot, MAX_CANONICALIZE_DEPTH);
    } catch (err) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        `definition.snapshot.json failed validation: ${err instanceof Error ? err.message : String(err)}`,
        'definition.snapshot.json',
      );
    }
    const snapshot = definitionSnapshot;
    const rawDefinition = snapshot.definition;
    if (rawDefinition !== undefined && !isPlainObject(rawDefinition)) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        'definition.snapshot.json definition must be an object when present',
        'definition.snapshot.json',
      );
    }
    const rawProvenance = rawDefinition?.provenance;
    if (rawProvenance !== undefined && !isPlainObject(rawProvenance)) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        'definition.snapshot.json provenance must be an object when present',
        'definition.snapshot.json',
      );
    }
    // The recorded confirmation is exactly the one the version carries, and
    // a version that carries one never runs without it.
    let expected: V3FlowConfirmation | undefined;
    if (rawProvenance !== undefined) {
      if (rawProvenance.kind !== 'dashboard_run' && rawProvenance.kind !== 'dashboard_draft') {
        throw new RunEnvelopeIntegrityError(
          'artifact_invalid_content',
          'definition.snapshot.json provenance.kind must be dashboard_run or dashboard_draft',
          'definition.snapshot.json',
        );
      }
      if (rawProvenance.kind === 'dashboard_draft') {
        const rawConfirmation = rawProvenance.confirmation;
        if (!isPlainObject(rawConfirmation)) {
          throw new RunEnvelopeIntegrityError(
            'artifact_invalid_content',
            'definition.snapshot.json dashboard_draft provenance must carry a confirmation object',
            'definition.snapshot.json',
          );
        }
        const parsedConfirmation = snapshotDraftConfirmationSchema.safeParse(rawConfirmation);
        if (!parsedConfirmation.success) {
          throw new RunEnvelopeIntegrityError(
            'artifact_invalid_content',
            `definition.snapshot.json dashboard_draft confirmation is invalid: ${zodProblems(parsedConfirmation.error).join('; ')}`,
            'definition.snapshot.json',
          );
        }
        if (v3FlowSummarySha256(parsedConfirmation.data.flowSummary) !== parsedConfirmation.data.flowSummarySha256) {
          throw new RunEnvelopeIntegrityError(
            'artifact_invalid_content',
            'definition.snapshot.json dashboard_draft confirmation flowSummarySha256 does not match flowSummary',
            'definition.snapshot.json',
          );
        }
        expected = {
          confirmedByOpenId: parsedConfirmation.data.confirmedByOpenId,
          confirmedAt: parsedConfirmation.data.confirmedAt,
          flowSummary: parsedConfirmation.data.flowSummary,
          flowSummarySha256: parsedConfirmation.data.flowSummarySha256,
        };
      }
    }
    const recorded = (envelope.authorization as { flowConfirmation?: V3FlowConfirmation }).flowConfirmation;
    let matchesConfirmation: boolean;
    try {
      matchesConfirmation = JSON.stringify(canonicalize(expected)) === JSON.stringify(canonicalize(recorded));
    } catch (err) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        `definition.snapshot.json confirmation comparison failed: ${err instanceof Error ? err.message : String(err)}`,
        'definition.snapshot.json',
      );
    }
    if (!matchesConfirmation) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        'run.json flowConfirmation does not match the confirmation of its definition snapshot',
        'definition.snapshot.json',
      );
    }
    if (
      snapshot.workflowId !== envelope.source.workflowId ||
      snapshot.revisionId !== envelope.source.revisionId ||
      snapshot.humanVersion !== envelope.source.humanVersion
    ) {
      throw new RunEnvelopeIntegrityError(
        'artifact_invalid_content',
        'definition.snapshot.json identity does not match run.json source revision',
        'definition.snapshot.json',
      );
    }
  }

  return { envelope, dag, spec, botSnapshots, resolvedParams, definitionSnapshot, goalRequest, bytes };
}

function canonicalize(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_CANONICALIZE_DEPTH) {
    throw new CanonicalizeDepthError(MAX_CANONICALIZE_DEPTH);
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, depth + 1));
  const source = value as Record<string, unknown>;
  // Use a null-prototype object + defineProperty so an own "__proto__" key
  // from JSON.parse stays a normal enumerable data property instead of
  // invoking Object.prototype.__proto__ setter and silently dropping the key.
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source).filter((k) => source[k] !== undefined).sort()) {
    Object.defineProperty(out, key, {
      value: canonicalize(source[key], depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export function serializeRunEnvelope(envelope: V3RunEnvelope): string {
  return `${JSON.stringify(canonicalize(envelope))}\n`;
}

export interface PublishRunEnvelopeResult {
  created: boolean;
  path: string;
  envelope: V3RunEnvelope;
}

function fsyncEnvelopeArtifacts(
  runDir: string,
  envelope: V3RunEnvelope,
  opts?: { includeEnvelope?: boolean },
): void {
  const refs = Object.values(envelope.artifacts) as Array<V3ArtifactRef | undefined>;
  const files = refs
    .filter((ref): ref is V3ArtifactRef => ref !== undefined)
    .map((ref) => join(runDir, ref.path));
  if (opts?.includeEnvelope) {
    files.push(join(runDir, V3_RUN_ENVELOPE_FILE));
  }
  fsyncFilesAndDirectorySync(runDir, files);
}

/**
 * Atomically publish run.json without ever replacing an existing envelope.
 * A hard-link publishes a fully-written same-filesystem temp inode with
 * create-only semantics; an exact semantic repeat is accepted idempotently.
 *
 * run.json is also the commit marker for every digest-pinned artifact. Before
 * exposing it we fsync each referenced regular file and the run directory, so
 * a crash cannot retain the authorization while losing its DAG/spec/snapshot.
 */
export function publishRunEnvelopeOnce(runDir: string, raw: V3RunEnvelope): PublishRunEnvelopeResult {
  if (runDir.length === 0 || runDir.includes('\0')) {
    throw new RunEnvelopeConflictError(
      'cannot publish run.json: run directory path must be a non-empty path without NUL bytes',
    );
  }
  const normalizedRunDir = stripTrailingSeparators(runDir);
  const expectedRunId = basename(normalizedRunDir);
  const envelope = validateRunEnvelope(raw, expectedRunId);

  const dirBefore = inspectRunDir(runDir);
  if (dirBefore.kind === 'invalid') {
    throw new RunEnvelopeConflictError(`cannot publish run.json: ${dirBefore.reason} (${runDir})`);
  }
  if (dirBefore.kind === 'missing') {
    mkdirSync(normalizedRunDir, { recursive: true });
    const dirAfterMkdir = inspectRunDir(runDir);
    if (dirAfterMkdir.kind !== 'ok') {
      throw new RunEnvelopeConflictError(
        `cannot publish run.json: ${dirAfterMkdir.kind === 'invalid' ? dirAfterMkdir.reason : 'run directory disappeared after creation'} (${runDir})`,
      );
    }
  }
  const path = join(normalizedRunDir, V3_RUN_ENVELOPE_FILE);

  const existingBefore = readRunEnvelope(normalizedRunDir, expectedRunId);
  if (existingBefore.kind === 'ok') {
    if (serializeRunEnvelope(existingBefore.envelope) === serializeRunEnvelope(envelope)) {
      // Besides validating an idempotent retry, this heals a process that
      // crashed after link(2) but before syncing run.json / the directory entry,
      // and upgrades envelopes published before artifact fsync was introduced.
      fsyncEnvelopeArtifacts(normalizedRunDir, existingBefore.envelope, { includeEnvelope: true });
      return { created: false, path, envelope: existingBefore.envelope };
    }
    throw new RunEnvelopeConflictError(`run.json already exists with different content at ${path}`);
  }
  if (existingBefore.kind === 'invalid') {
    throw new RunEnvelopeConflictError(
      `run.json already exists but is invalid at ${path}: ${existingBefore.problems.join('; ')}`,
    );
  }

  // The authorization marker must never become durable before the exact bytes
  // it authorizes. atomicWrite's rename gives atomic visibility, while these
  // fsyncs provide the separate crash-durability guarantee.
  fsyncEnvelopeArtifacts(normalizedRunDir, envelope);

  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, serializeRunEnvelope(envelope), 'utf-8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmp, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const raced = readRunEnvelope(normalizedRunDir, expectedRunId);
      if (raced.kind === 'ok' && serializeRunEnvelope(raced.envelope) === serializeRunEnvelope(envelope)) {
        // Ensure full crash durability (all artifacts, winning run.json, and
        // runDir entry) before reporting idempotent success to the caller.
        fsyncEnvelopeArtifacts(normalizedRunDir, raced.envelope, { includeEnvelope: true });
        return { created: false, path, envelope: raced.envelope };
      }
      const detail = raced.kind === 'invalid'
        ? `: ${raced.problems.join('; ')}`
        : raced.kind === 'missing'
          ? ': run.json disappeared during concurrent publication'
          : '';
      throw new RunEnvelopeConflictError(`run.json was concurrently published with different content at ${path}${detail}`);
    }
    // Persist the newly-created directory entry as well as the file inode.
    // Without this, a crash can lose run.json after Gate-2 has advanced even
    // though the file itself was fsync'd.
    fsyncDirectorySyncPortable(normalizedRunDir);
    return { created: true, path, envelope };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { unlinkSync(tmp); } catch { /* temp may already be absent */ }
  }
}

interface CommonBuilderInput {
  runId: string;
  createdAt: string;
  chatBinding?: RunChatBinding;
  creatorBirthRef?: import('./runtime-host-contract.js').ExecutionCreatorBirthReference;
}

export function makeAdHocRunEnvelope(input: CommonBuilderInput & {
  authorizedAt: string;
  authorizedByOpenId?: string;
  artifacts: V3AdHocRunEnvelope['artifacts'];
  nodeExecutor?: 'bot';
  nodeWorkingDir?: string;
  nodeProjectDir?: string;
  handoffIdentity?: V3HandoffIdentityRecord;
  initiator?: V3RunInitiator;
  flowConfirmation?: V3FlowConfirmation;
}): V3AdHocRunEnvelope {
  return validateRunEnvelope({
    schemaVersion: V3_RUN_ENVELOPE_SCHEMA_VERSION,
    engine: V3_RUN_ENGINE,
    runId: input.runId,
    createdAt: input.createdAt,
    ...(input.chatBinding ? { chatBinding: input.chatBinding } : {}),
    ...(input.creatorBirthRef ? { creatorBirthRef: input.creatorBirthRef } : {}),
    ...(input.nodeExecutor ? { nodeExecutor: input.nodeExecutor } : {}),
    ...(input.nodeWorkingDir !== undefined ? { nodeWorkingDir: input.nodeWorkingDir } : {}),
    ...(input.nodeProjectDir !== undefined ? { nodeProjectDir: input.nodeProjectDir } : {}),
    source: { kind: 'ad_hoc', grillStatePath: 'grill.state.json' },
    artifacts: input.artifacts,
    authorization: {
      kind: 'gate2',
      authorizedAt: input.authorizedAt,
      ...(input.authorizedByOpenId ? { authorizedByOpenId: input.authorizedByOpenId } : {}),
      dagSha256: input.artifacts.dag.sha256,
      specSha256: input.artifacts.spec.sha256,
      ...(input.handoffIdentity ? { handoffIdentity: input.handoffIdentity } : {}),
      ...(input.initiator ? { initiator: input.initiator } : {}),
      ...(input.flowConfirmation ? { flowConfirmation: input.flowConfirmation } : {}),
    },
  }) as V3AdHocRunEnvelope;
}

export function makeSavedDefinitionRunEnvelope(input: CommonBuilderInput & {
  workflowId: string;
  revisionId: string;
  humanVersion: number;
  authorizedAt: string;
  artifacts: V3SavedDefinitionRunEnvelope['artifacts'];
  nodeExecutor?: 'bot';
  nodeProjectDir?: string;
  handoffIdentity?: V3HandoffIdentityRecord;
  initiator?: V3RunInitiator;
  flowConfirmation?: V3FlowConfirmation;
}): V3SavedDefinitionRunEnvelope {
  return validateRunEnvelope({
    schemaVersion: V3_RUN_ENVELOPE_SCHEMA_VERSION,
    engine: V3_RUN_ENGINE,
    runId: input.runId,
    createdAt: input.createdAt,
    ...(input.chatBinding ? { chatBinding: input.chatBinding } : {}),
    ...(input.creatorBirthRef ? { creatorBirthRef: input.creatorBirthRef } : {}),
    ...(input.nodeExecutor ? { nodeExecutor: input.nodeExecutor } : {}),
    ...(input.nodeProjectDir !== undefined ? { nodeProjectDir: input.nodeProjectDir } : {}),
    source: {
      kind: 'saved_definition',
      workflowId: input.workflowId,
      revisionId: input.revisionId,
      humanVersion: input.humanVersion,
    },
    artifacts: input.artifacts,
    authorization: {
      kind: 'published_revision',
      authorizedAt: input.authorizedAt,
      workflowId: input.workflowId,
      revisionId: input.revisionId,
      definitionSnapshotSha256: input.artifacts.definitionSnapshot.sha256,
      dagSha256: input.artifacts.dag.sha256,
      specSha256: input.artifacts.spec.sha256,
      ...(input.handoffIdentity ? { handoffIdentity: input.handoffIdentity } : {}),
      ...(input.initiator ? { initiator: input.initiator } : {}),
      ...(input.flowConfirmation ? { flowConfirmation: input.flowConfirmation } : {}),
    },
  }) as V3SavedDefinitionRunEnvelope;
}

export function makeManualCliRunEnvelope(input: CommonBuilderInput & {
  authorizedAt: string;
  artifacts: V3ManualCliRunEnvelope['artifacts'];
}): V3ManualCliRunEnvelope {
  return validateRunEnvelope({
    schemaVersion: V3_RUN_ENVELOPE_SCHEMA_VERSION,
    engine: V3_RUN_ENGINE,
    runId: input.runId,
    createdAt: input.createdAt,
    ...(input.chatBinding ? { chatBinding: input.chatBinding } : {}),
    ...(input.creatorBirthRef ? { creatorBirthRef: input.creatorBirthRef } : {}),
    source: { kind: 'manual_cli' },
    artifacts: input.artifacts,
    authorization: {
      kind: 'local_cli',
      authorizedAt: input.authorizedAt,
      dagSha256: input.artifacts.dag.sha256,
      ...(input.artifacts.goalRequest
        ? { goalRequestSha256: input.artifacts.goalRequest.sha256 }
        : {}),
    },
  }) as V3ManualCliRunEnvelope;
}

export function makeLegacyV3RunEnvelope(input: CommonBuilderInput & {
  original: 'grill' | 'manual_cli';
  basis: 'grill_dag_approved' | 'runtime_started';
  backfilledAt: string;
  artifacts: V3LegacyRunEnvelope['artifacts'];
}): V3LegacyRunEnvelope {
  return validateRunEnvelope({
    schemaVersion: V3_RUN_ENVELOPE_SCHEMA_VERSION,
    engine: V3_RUN_ENGINE,
    runId: input.runId,
    createdAt: input.createdAt,
    ...(input.chatBinding ? { chatBinding: input.chatBinding } : {}),
    ...(input.creatorBirthRef ? { creatorBirthRef: input.creatorBirthRef } : {}),
    source: { kind: 'legacy_v3', original: input.original },
    artifacts: input.artifacts,
    authorization: {
      kind: 'legacy_backfill',
      backfilledAt: input.backfilledAt,
      basis: input.basis,
      integrity: 'unverifiable_before_backfill',
      dagSha256: input.artifacts.dag.sha256,
      ...(input.artifacts.spec ? { specSha256: input.artifacts.spec.sha256 } : {}),
    },
  }) as V3LegacyRunEnvelope;
}
