// Wire contract between the supervisor-side bugfix watcher and the selected
// bot's daemon. The supervisor owns detection (log tail + liveness) because it
// outlives every daemon and sees all of their logs; the daemon owns delivery
// (it has the Lark transport and the constrained-invocation service).
import { z } from 'zod';

export const BUGFIX_INCIDENT_PATH = '/api/bugfix/incidents';
export const BUGFIX_PING_PATH = '/api/bugfix/ping';

/** Every line this feature writes carries this tag, and the rule table drops
 *  tagged lines first — so the watcher can never be triggered by its own
 *  diagnosis/notification logging (no self-excitation). */
export const BUGFIX_LOG_TAG = '[bugfix-bot]';

export const bugfixCategories = [
  'host_disk',
  'fixed_upstream',
  'upstream_overload',
  'submit_unconfirmed',
  'unhandled_rejection',
  'daemon_crash',
  'daemon_stalled',
  'permission',
  'unknown_error',
] as const;
export type BugfixCategory = typeof bugfixCategories[number];

export const bugfixDispositions = ['notify', 'diagnose'] as const;
export type BugfixDisposition = typeof bugfixDispositions[number];

const SAMPLE_MAX = 400;

export const remediationOutcomes = [
  'needs_human',
  'resolved',
  'escalated',
  'pr_opened',
  'ready_for_review',
  'gate_failed',
  'abstained',
  'failed',
] as const;
export type RemediationOutcome = typeof remediationOutcomes[number];

/** What bugfix-bot did (or why a human is needed). Absent on legacy incidents. */
export const bugfixRemediation = z.object({
  action: z.enum(['restart_bot', 'code_fix', 'none', 'human']),
  outcome: z.enum(remediationOutcomes),
  detail: z.string().max(1_000),
  humanStep: z.string().max(300).optional(),
  url: z.string().regex(/^https:\/\/\S{1,290}$/).optional(),
  branch: z.string().max(200).optional(),
}).strict();
export type BugfixRemediation = z.infer<typeof bugfixRemediation>;

export const bugfixIncident = z.object({
  /** Stable id: hash of (signature, first-seen window). Doubles as the
   *  invocation requestId and the Lark message uuid, so a retried dispatch
   *  can neither diagnose nor DM twice. */
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  category: z.enum(bugfixCategories),
  disposition: z.enum(bugfixDispositions),
  ruleId: z.string().min(1).max(64),
  /** Upstream issue/PR that explains this class, when one exists. */
  reference: z.string().max(64).optional(),
  /** `daemon-3`, `dashboard`, or `supervisor-liveness`. */
  source: z.string().min(1).max(64),
  botAppId: z.string().max(128).optional(),
  firstSeenAt: z.string().max(40),
  lastSeenAt: z.string().max(40),
  count: z.number().int().min(1),
  /** Redacted, length-bounded evidence lines (never raw transcripts). */
  samples: z.array(z.string().max(SAMPLE_MAX)).min(1).max(5),
  remediation: bugfixRemediation.optional(),
}).strict();
export type BugfixIncident = z.infer<typeof bugfixIncident>;

export function parseBugfixIncident(value: unknown): BugfixIncident {
  return bugfixIncident.parse(value);
}

export const BUGFIX_SAMPLE_MAX = SAMPLE_MAX;

/** Closed output schema for the model-only diagnosis. `checkSchema` in the
 *  constrained-invocation contract enforces the closed-object shape. */
export const BUGFIX_DIAGNOSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rootCause', 'confidence', 'evidence', 'action', 'nextStep'],
  properties: {
    rootCause: { type: 'string', description: 'One or two sentences: the most likely root cause.' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    evidence: { type: 'string', description: 'Which sample lines support the cause, quoted briefly.' },
    action: {
      type: 'string',
      enum: ['none', 'wait_for_upstream', 'free_disk', 'upgrade_botmux', 'restart_daemon_proposal', 'code_fix_proposal', 'human_investigation'],
    },
    nextStep: { type: 'string', description: 'What the operator should do or check next.' },
  },
} as const;

export interface BugfixDiagnosis {
  rootCause: string;
  confidence: 'low' | 'medium' | 'high';
  evidence: string;
  action: string;
  nextStep: string;
}
