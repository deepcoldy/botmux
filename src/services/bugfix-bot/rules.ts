// Rule table for the bugfix watcher: classify one daemon log entry into a
// category + disposition, normalise it into a signature, and redact it into a
// bounded evidence sample. Default-deny: anything not matched by an explicit
// rule is dropped, except [ERROR]/[FATAL] lines, which become `unknown_error`
// and only reach diagnosis after repeating (see watcher thresholds).
//
// Calibrated on a real host's daemon *-err.log corpus (25.7k lines) where
// ~95% of WARN/ERROR lines were benign: reporting-only orphan sweeps, Lark
// websocket reconnects and DNS blips. Triggering on log level alone would
// wake the bot thousands of times a day.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import {
  BUGFIX_LOG_TAG,
  BUGFIX_SAMPLE_MAX,
  type BugfixCategory,
  type BugfixDisposition,
} from './protocol.js';

export interface BugfixRule {
  id: string;
  /** Sees the entry's first line only, unless built with `whole()`: a crash
   *  stack that mentions ENOTFOUND must not be dropped as a DNS blip. */
  test: (firstLine: string, entry: string) => boolean;
  /** `ignore` drops the entry (counted only in watcher stats). */
  disposition: BugfixDisposition | 'ignore';
  category?: BugfixCategory;
  /** Upstream issue/PR explaining this class. */
  reference?: string;
  /** What one incident groups: `message` (default) = the normalised message
   *  per log source; `source` = every message of this rule from one bot;
   *  `host` = the whole machine (disk full must notify once, not per path). */
  scope?: 'message' | 'source' | 'host';
}

const has = (needle: string) => (firstLine: string) => firstLine.includes(needle);
const matches = (pattern: RegExp) => (firstLine: string) => pattern.test(firstLine);
/** Match anywhere in a multi-line entry (header + continuation lines). */
const whole = (needle: string) => (_firstLine: string, entry: string) => entry.includes(needle);

/** Ordered; first match wins. */
export const BUGFIX_RULES: readonly BugfixRule[] = [
  // Self-exclusion must stay first: the feature's own lines never trigger it.
  { id: 'self', test: whole(BUGFIX_LOG_TAG), disposition: 'ignore' },
  // A crash outranks every cause/noise rule: the fixed FATAL header is on the
  // first line while its reason sits on continuation lines, but a first-line
  // ENOTFOUND/[ws] token must not let an actual crash be dropped as noise.
  { id: 'daemon-fatal', test: matches(/\[FATAL\]/), disposition: 'diagnose', category: 'daemon_crash', reference: '#3716' },
  // Report-only by default; logs every probe timeout (#3657).
  { id: 'orphan-sweep', test: has('[orphan-session-sweep]'), disposition: 'ignore', reference: '#3657' },
  // VC delivery lease watchdog is a periodic scan that retries on the next
  // tick; a lock-timeout scan failure is self-healing and flooded real logs
  // (hundreds of lines per daemon during host lock contention).
  { id: 'vc-delivery-lock-scan', test: has('[vc-delivery] lease watchdog scan failed'), disposition: 'ignore' },
  // Lark long-connection reconnects / DNS blips recover on their own; even the
  // [ERROR] "exiting for supervisor recovery" form is a planned restart.
  { id: 'lark-ws', test: has('[ws]'), disposition: 'ignore' },
  { id: 'dns', test: matches(/\b(ENOTFOUND|EAI_AGAIN)\b/), disposition: 'ignore' },
  { id: 'allowed-users-degraded', test: has('allowedUsers resolve degraded'), disposition: 'ignore' },
  // Graceful message that replaced the unhandled rejection after #4484.
  { id: 'feedback-report-unavailable', test: has('Feedback maintenance participant report unavailable'), disposition: 'ignore', reference: '#4484' },
  // Host disk full. The logger no longer crash-loops on it (#4503), but the
  // host still needs space freed: notify once per cooldown, host-wide.
  { id: 'enospc', test: matches(/\bENOSPC\b/), disposition: 'notify', category: 'host_disk', reference: '#4503', scope: 'host' },
  // Fixed upstream: seeing it means this host runs an old build.
  { id: 'feedback-identity', test: has('feedback_process_identity_unavailable'), disposition: 'notify', category: 'fixed_upstream', reference: '#4484', scope: 'host' },
  // Upstream model overload / quota: nothing to fix locally (#4816).
  {
    id: 'upstream-overload',
    test: matches(/\b(529|503|429)\b.*\b(overload|unavailable|rate.?limit|quota)|provider_(server_error|rate_limited)|codex_rate_limited/i),
    disposition: 'notify',
    category: 'upstream_overload',
    reference: '#4816',
    scope: 'host',
  },
  // The user already got the notice; only a confirmed/uncertain final failure
  // reaches `user_notify`, so this is a real user-visible failure (#4746).
  // The error code sits on a continuation line of the user_notify entry.
  { id: 'submit-unconfirmed', test: whole('submit_unconfirmed'), disposition: 'notify', category: 'submit_unconfirmed', reference: '#4746' },
  { id: 'unhandled-rejection', test: has('Unhandled promise rejection'), disposition: 'diagnose', category: 'unhandled_rejection' },
  // Allowlist could not be resolved: with an empty runtime allowlist every
  // user is refused, which is a user-visible outage even though nothing crashed.
  // The cause (contact API / network) is shared, so one incident per host.
  { id: 'allowlist-unresolved', test: matches(/\[ERROR\].*allowedUsers.*(resolve failed|仍失败)/), disposition: 'notify', category: 'permission', scope: 'host' },
  { id: 'missing-permission', test: matches(/\[ERROR\].*(缺少?\s*\d+\s*项|missing (scope|permission))/i), disposition: 'notify', category: 'permission', scope: 'source' },
  { id: 'generic-error', test: matches(/\[ERROR\]/), disposition: 'diagnose', category: 'unknown_error' },
];

export interface ClassifiedEntry {
  ruleId: string;
  category: BugfixCategory;
  disposition: BugfixDisposition;
  reference?: string;
  signature: string;
  sample: string;
}

const TIMESTAMP = /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\]\s*/;

/** A log entry starts at a timestamped line or a bare `[FATAL]` line; any
 *  other line (stack frames, multi-line notices) continues the previous one. */
export function isEntryStart(line: string): boolean {
  return TIMESTAMP.test(line) || line.startsWith('[FATAL]');
}

/** Turn volatile tokens into placeholders so repeats of one problem share a
 *  signature regardless of ids, times, paths and counters. */
export function normaliseEntry(entry: string): string {
  return entry
    .split('\n')[0]!
    .replace(TIMESTAMP, '')
    .replace(/\b(ou|oc|om|on|cli)_[A-Za-z0-9_-]+/g, '$1_*')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\[[0-9a-f]{8}(:\w+)?\]/g, '[<sid>$1]')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/(\/[\w.@-]+){2,}/g, '<path>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

const HOME = homedir();

/** A key token naming a credential, matched inside larger camelCase/snake_case
 *  compounds (larkAppSecret, clientAssertion, refresh_token, DB_PASSWORD). */
const CREDENTIAL_KEY_WORD = [
  'access[_-]?token', 'refresh[_-]?token', 'client[_-]?assertion', 'assertion',
  'client[_-]?secret', 'app[_-]?secret', 'secret', 'password', 'passwd', 'pwd',
  'api[_-]?key', 'access[_-]?key', 'secret[_-]?key', 'private[_-]?key',
  'authorization', 'token',
].join('|');
const CREDENTIAL_KV_RE = new RegExp(
  `(['"]?)([A-Za-z0-9_.-]*(?:${CREDENTIAL_KEY_WORD})[A-Za-z0-9_.-]*)\\1(\\s*[:=]\\s*)`
  // Consume the WHOLE quoted value (spaces and escaped quotes included), or a
  // single unquoted token. Masking only the first word previously leaked the
  // remainder of a multi-word quoted secret.
  + `(?:"((?:\\\\.|[^"\\\\])*)"|'((?:\\\\.|[^'\\\\])*)'|([^\\s"';,}]+))`,
  'gi',
);

/** Strip identities and secrets from evidence before it leaves the log. */
export function redactSample(entry: string): string {
  let text = entry.replace(TIMESTAMP, '');
  if (HOME && HOME !== '/') text = text.split(HOME).join('~');
  text = text
    .replace(/\b(ou|oc|om|on|cli|u)_[A-Za-z0-9_-]{6,}/g, '$1_***')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]+)?/g, '<jwt>')
    // Standalone cloud access-key IDs (the matching secret is covered by the
    // KV rule; this also catches an id printed without its key= wrapper).
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<aws-key>')
    .replace(/\b(sk|ghp|gho|ghs|xox[abp]|t|at)[-_][A-Za-z0-9_-]{8,}/g, '<secret>')
    // PEM private-key blocks never belong in evidence.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key>')
    .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 <secret>')
    // key=value / key: value for any key token that NAMES a credential,
    // including camelCase/snake_case compounds (larkAppSecret, clientAssertion,
    // refresh_token, DB_PASSWORD) and optional single/double quotes around the
    // key and value. A leading \b before the keyword misses compounds because
    // '_' is a word character, so the whole key token is matched instead.
    .replace(CREDENTIAL_KV_RE, (_match, keyQuote: string, key: string, sep: string, doubleQuoted?: string, singleQuoted?: string) => {
      // Groups 4/5 are the inner quoted values (defined, possibly empty);
      // a bare token leaves both undefined. Re-wrap with the matching quote.
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : '';
      return `${keyQuote}${key}${keyQuote}${sep}${quote}<secret>${quote}`;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > BUGFIX_SAMPLE_MAX ? `${text.slice(0, BUGFIX_SAMPLE_MAX - 1)}…` : text;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 20);
}

export function classifyEntry(entry: string, source: string): ClassifiedEntry | null {
  const firstLine = entry.split('\n', 1)[0]!;
  const rule = BUGFIX_RULES.find(candidate => candidate.test(firstLine, entry));
  if (!rule || rule.disposition === 'ignore' || !rule.category) return null;
  const scope = rule.scope ?? 'message';
  const key = scope === 'host' ? rule.id
    : scope === 'source' ? `${rule.id}|${source}`
      : `${rule.id}|${source}|${normaliseEntry(entry)}`;
  return {
    ruleId: rule.id,
    category: rule.category,
    disposition: rule.disposition,
    ...(rule.reference ? { reference: rule.reference } : {}),
    signature: digest(key),
    sample: redactSample(entry),
  };
}
