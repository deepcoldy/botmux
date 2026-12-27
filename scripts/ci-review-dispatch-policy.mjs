#!/usr/bin/env node
/**
 * Pure policy engine and GitHub Actions gate/status runner for Review Bot /
 * maintainer `/ci <40-hex-sha>` PR dispatch (`.github/workflows/ci-dispatch.yml`).
 *
 * Security invariants enforced here (all executed from trusted default branch
 * `master`, never from untrusted PR code):
 *   Gate 1 — PR comment only (`issue.pull_request != null`), strict command line
 *            `/ci <40-char lowercase hex SHA> [--runner=hosted|self-hosted]`,
 *            comment author in `CI_DISPATCH_MAINTAINERS` (defaults to repo owner
 *            when empty). Non-maintainers exit silently with zero API calls.
 *   Gate 2 — Zero-TOCTOU exact SHA binding via GitHub PR API: PR must be `open`,
 *            `pr.head.sha === requestedSha`, and `pr.base.sha` must be a verified
 *            ancestor of the default branch (`master`).
 *   Gate 3 — Sensitive path hard block on external fork PRs using immutable SHA
 *            Compare API (`base_sha...requested_sha`, checking both `filename`
 *            and `previous_filename` for renames, failing closed on >=300 file
 *            truncation or API error). External fork PRs touching any sensitive
 *            path are ALWAYS routed to `ubuntu-latest`, even with
 *            `--runner=self-hosted`.
 *   Gate 4 — Explicit self-hosted pool authorization: when
 *            `SELF_HOSTED_TEST_RUNNERS == 'true'` and `--runner=hosted` is absent,
 *            same-repo PRs route to `botmux-ci` by default. An external fork PR
 *            routes there only after Gate 3 verifies its complete diff is clean
 *            AND a maintainer or Review Bot explicitly supplies
 *            `--runner=self-hosted` for the exact SHA. That flag is permitted only
 *            after the reviewer has read the complete exact-SHA diff and confirmed
 *            it contains no malicious code. A bare `/ci <sha>` on an external fork
 *            fails closed to `ubuntu-latest`; no flag bypasses Gates 1–3 or the
 *            global kill-switch.
 *
 * Zero external dependencies — Node built-ins only (Node >= 22 / Bun compatible).
 */

import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAINTAINER_FALLBACK = 'deepcoldy';
export const SELF_HOSTED_LABELS = Object.freeze(['self-hosted', 'Linux', 'X64', 'botmux-ci']);
export const HOSTED_RUNNER = 'ubuntu-latest';
export const GITHUB_COMPARE_FILE_CAP = 300;
export const CORE_STATUS_CONTEXTS = Object.freeze(['build', 'test', 'bun-test']);
export const OPTIONAL_BINARY_STATUS_CONTEXTS = Object.freeze([
  'bun-binary',
  'bun-binary-musl',
  'bun-binary-darwin',
]);

const SHA40_LOWER_PATTERN = /^[0-9a-f]{40}$/;
const SHA40_ANY_CASE_PATTERN = /^[0-9a-f]{40}$/i;
const GITHUB_LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\[bot\])?$/i;
const DISPATCH_GENERATION_PATTERN = /^([1-9][0-9]*)\.([1-9][0-9]*)$/;
const DISPATCH_GENERATION_QUERY_PARAM = 'botmux_ci_generation';
// Commit statuses are shared by every PR that references the same commit.
// Bind status-derived cancellation candidates to the PR as well as the SHA.
const DISPATCH_PR_QUERY_PARAM = 'botmux_ci_pr';
// Four-space/tab indentation is a Markdown code block, not a live command.
const COMMAND_TRIGGER_LINE_PATTERN = /^ {0,3}\/ci(?:$|[ \t])/;
const COMMAND_STRICT_PATTERN = /^ {0,3}\/ci[ \t]+([0-9a-f]{40})(?:[ \t]+--runner=(hosted|self-hosted))?[ \t]*$/;
const FENCE_OPEN_PATTERN = /^[ \t]{0,3}(`{3,}|~{3,})/;
const BLOCKQUOTE_LINE_PATTERN = /^[ \t]{0,3}>/;

export const SENSITIVE_PATH_RULES = Object.freeze([
  Object.freeze({
    id: 'github-workflows-and-actions',
    description: '.github/** workflows, composite actions, scripts, and repo automation',
    exact: Object.freeze(['.github']),
    prefixes: Object.freeze(['.github/']),
    patterns: Object.freeze([]),
  }),
  Object.freeze({
    id: 'ci-and-test-runner-scripts',
    description: 'CI gate, Bun/Vitest test runner, partition checker, and shard planner scripts',
    exact: Object.freeze([
      'scripts/run-bun-tests.mjs',
      'scripts/check-vitest-partition.mjs',
      'scripts/run-vitest-targeted.mjs',
      'scripts/duration-shards.mjs',
    ]),
    prefixes: Object.freeze(['scripts/ci-']),
    patterns: Object.freeze([
      /^scripts\/bun-test-.*\.mjs$/i,
    ]),
  }),
  Object.freeze({
    id: 'manifests-lockfiles-and-test-configs',
    description: 'Package manifests, lockfiles, Bun preload config, Vitest configs, and TypeScript configs',
    exact: Object.freeze([
      'package.json',
      'bun.lock',
      'bun.lockb',
      'package-lock.json',
      'bunfig.toml',
    ]),
    prefixes: Object.freeze([]),
    patterns: Object.freeze([
      /^vitest(?:\.[^/]+)?\.config\.[^/]+$/i,
      /^tsconfig[^/]*\.json$/i,
    ]),
  }),
]);

export function isValidLowerSha40(value) {
  return typeof value === 'string' && SHA40_LOWER_PATTERN.test(value);
}

export function isValidSha40(value) {
  return typeof value === 'string' && SHA40_ANY_CASE_PATTERN.test(value.trim());
}

/**
 * A monotonically ordered dispatch generation. A new issue-comment run gets a
 * newer run ID; re-running its gate gets a newer attempt number. A standalone
 * reporter retry keeps the successful gate's original generation output.
 */
export function createDispatchGeneration(runId, runAttempt = '1') {
  const run = String(runId ?? '').trim();
  const attempt = String(runAttempt ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(run) || !/^[1-9][0-9]*$/.test(attempt)) {
    throw new Error(`Invalid dispatch generation coordinates: run=${run || '<empty>'} attempt=${attempt || '<empty>'}`);
  }
  return `${run}.${attempt}`;
}

function parseDispatchGeneration(value) {
  const match = typeof value === 'string' ? DISPATCH_GENERATION_PATTERN.exec(value) : null;
  return match ? { runId: BigInt(match[1]), attempt: BigInt(match[2]) } : null;
}

function compareDispatchGenerations(left, right) {
  const a = parseDispatchGeneration(left);
  const b = parseDispatchGeneration(right);
  if (!a || !b) return null;
  if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
  if (a.attempt === b.attempt) return 0;
  return a.attempt < b.attempt ? -1 : 1;
}

function withDispatchGeneration(targetUrl, dispatchGeneration, prNumber = null) {
  if (!dispatchGeneration) return targetUrl;
  if (!parseDispatchGeneration(dispatchGeneration)) {
    throw new Error(`Invalid dispatch generation: ${dispatchGeneration}`);
  }
  const url = new URL(targetUrl);
  url.searchParams.set(DISPATCH_GENERATION_QUERY_PARAM, dispatchGeneration);
  // Keep the optional shape for compatibility with already-running reporters
  // whose workflow predates the PR query parameter.
  if (prNumber !== null && prNumber !== undefined && prNumber !== '') {
    const normalized = String(prNumber);
    if (!/^[1-9][0-9]*$/.test(normalized)) throw new Error(`Invalid dispatch PR number: ${normalized}`);
    url.searchParams.set(DISPATCH_PR_QUERY_PARAM, normalized);
  }
  return url.toString();
}

function generationFromStatus(status) {
  if (typeof status?.target_url !== 'string' || !status.target_url) return null;
  try {
    const value = new URL(status.target_url).searchParams.get(DISPATCH_GENERATION_QUERY_PARAM);
    return value && parseDispatchGeneration(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Commit statuses are shared by every run for a SHA. Check every fetched core
 * marker, not only the newest entry per context: a legacy unmarked status or a
 * stale overwrite must never hide a newer generation elsewhere in the history.
 */
export function isDispatchSuperseded({ dispatchGeneration, statuses }) {
  if (!parseDispatchGeneration(dispatchGeneration) || !Array.isArray(statuses)) return true;
  for (const status of statuses) {
    if (!CORE_STATUS_CONTEXTS.includes(status?.context)) continue;
    const otherGeneration = generationFromStatus(status);
    if (otherGeneration && compareDispatchGenerations(otherGeneration, dispatchGeneration) > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a comma/whitespace-separated list of GitHub logins into deduplicated,
 * sorted, lowercase logins. Rejects wildcards or malformed tokens.
 *
 * @param {string | null | undefined} raw
 * @returns {string[]}
 */
export function parseLoginList(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const entries = new Set();
  for (const token of raw.split(/[\s,]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (!GITHUB_LOGIN_PATTERN.test(trimmed)) continue;
    entries.add(trimmed.toLowerCase());
  }
  return [...entries].sort();
}

/**
 * Resolve the maintainer allowlist from `vars.CI_DISPATCH_MAINTAINERS`.
 * When empty/unset, defaults strictly to the repository owner (fallback `deepcoldy`).
 *
 * @param {string | null | undefined} raw
 * @param {string | null | undefined} [repository]
 * @returns {string[]}
 */
export function resolveMaintainerAllowlist(raw, repository = '') {
  const configured = parseLoginList(raw);
  if (configured.length > 0) return configured;
  const repoOwner = typeof repository === 'string' && repository.includes('/')
    ? repository.split('/')[0].trim()
    : '';
  const fallback = GITHUB_LOGIN_PATTERN.test(repoOwner)
    ? repoOwner.toLowerCase()
    : DEFAULT_MAINTAINER_FALLBACK;
  return [fallback];
}

/**
 * Parse a PR comment body for a strict `/ci <40-hex-sha> [--runner=hosted|self-hosted]`
 * directive on the first line or any standalone line outside Markdown fenced
 * or indented code blocks, HTML comments, and blockquote/lazy-continuation
 * containers.
 *
 * @param {string | null | undefined} commentBody
 * @returns {{ kind: 'none' } | { kind: 'valid', requestedSha: string, requestedRunner: 'auto' | 'hosted' | 'self-hosted', lineNumber: number, rawLine: string } | { kind: 'invalid', reason: string, lineNumber: number, rawLine: string }}
 */
export function parseCiCommand(commentBody) {
  if (typeof commentBody !== 'string' || commentBody.length === 0) {
    return { kind: 'none' };
  }
  const lines = commentBody.split(/\r?\n/);
  let activeFenceChar = null;
  let activeFenceLen = 0;
  let activeHtmlComment = false;
  let activeBlockquote = false;
  const directiveLines = [];

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (activeFenceChar !== null) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    if (activeHtmlComment) {
      const close = line.indexOf('-->');
      if (close < 0) continue;
      activeHtmlComment = false;
      line = line.slice(close + 3);
    }

    // CommonMark also accepts these two complete empty-comment forms.
    line = line.replace(/<!---?>/g, '');

    // Strip HTML comments before looking for commands or Markdown containers.
    // A comment may open and close more than once on the same physical line.
    let visible = '';
    let cursor = 0;
    while (cursor < line.length) {
      const open = line.indexOf('<!--', cursor);
      if (open < 0) {
        visible += line.slice(cursor);
        break;
      }
      visible += line.slice(cursor, open);
      const close = line.indexOf('-->', open + 4);
      if (close < 0) {
        activeHtmlComment = true;
        cursor = line.length;
        break;
      }
      cursor = close + 3;
    }
    line = visible;

    if (!line.trim()) {
      activeBlockquote = false;
      continue;
    }

    const fenceOpen = FENCE_OPEN_PATTERN.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1];
      activeFenceChar = marker[0];
      activeFenceLen = marker.length;
      activeBlockquote = false;
      continue;
    }

    if (BLOCKQUOTE_LINE_PATTERN.test(line)) {
      activeBlockquote = true;
      continue;
    }
    // A non-blank line following a blockquote can be a lazy continuation. Be
    // conservative until a blank line or an unquoted fenced block ends it.
    if (activeBlockquote) continue;

    if (COMMAND_TRIGGER_LINE_PATTERN.test(line)) {
      directiveLines.push({ lineNumber: i + 1, rawLine: line });
    }
  }

  if (directiveLines.length === 0) {
    return { kind: 'none' };
  }
  if (directiveLines.length > 1) {
    return {
      kind: 'invalid',
      reason: 'multiple-commands',
      lineNumber: directiveLines[1].lineNumber,
      rawLine: directiveLines[1].rawLine.trim(),
    };
  }

  const { lineNumber, rawLine } = directiveLines[0];
  const strict = COMMAND_STRICT_PATTERN.exec(rawLine);
  if (!strict) {
    const tokens = rawLine.trim().split(/[ \t]+/);
    let reason = 'invalid-syntax';
    if (tokens.length < 2) {
      reason = 'missing-sha';
    } else if (!SHA40_LOWER_PATTERN.test(tokens[1])) {
      reason = SHA40_ANY_CASE_PATTERN.test(tokens[1]) ? 'sha-not-lowercase' : 'invalid-sha';
    } else if (tokens.length > 3) {
      reason = 'unexpected-extra-args';
    } else if (tokens.length === 3) {
      reason = 'invalid-runner-flag';
    }
    return { kind: 'invalid', reason, lineNumber, rawLine: rawLine.trim() };
  }

  return {
    kind: 'valid',
    requestedSha: strict[1],
    requestedRunner: strict[2] ?? 'auto',
    lineNumber,
    rawLine: rawLine.trim(),
  };
}

/**
 * Normalize a repository-relative path for sensitive-path matching.
 * Returns `{ ok: false }` on absolute paths, traversal segments, empty paths,
 * or NUL bytes so callers fail closed.
 *
 * @param {string | null | undefined} rawPath
 * @returns {{ ok: true, normalized: string } | { ok: false, raw: string }}
 */
export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return { ok: false, raw: String(rawPath ?? '') };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, raw: rawPath };
  }
  let normalized = rawPath.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized.startsWith('/')) {
    return { ok: false, raw: rawPath };
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { ok: false, raw: rawPath };
  }
  return { ok: true, normalized };
}

/**
 * Match a single file path against sensitive self-hosted isolation rules.
 * Matching is case-insensitive on normalized POSIX paths and fails closed on
 * malformed/traversal paths.
 *
 * @param {string | null | undefined} filePath
 * @returns {string | null} matching rule id, or null if non-sensitive
 */
export function matchSensitivePath(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm.ok) {
    return 'invalid-or-traversal-path';
  }
  const lower = norm.normalized.toLowerCase();
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.exact.some((item) => item.toLowerCase() === lower)) return rule.id;
    if (rule.prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))) return rule.id;
    if (rule.patterns.some((pattern) => pattern.test(norm.normalized))) return rule.id;
  }
  return null;
}

/**
 * Classify a list of changed paths (strings or GitHub Compare/PR file entries
 * `{ filename, previous_filename? }`). Inspects both current and previous
 * filenames so renaming a sensitive file cannot bypass Gate 3.
 *
 * @param {Array<string | { filename?: string, previous_filename?: string }>} files
 * @returns {{ hasSensitive: boolean, matched: Array<{ file: string, rule: string }> }}
 */
export function classifySensitiveFiles(files) {
  if (!Array.isArray(files)) {
    return {
      hasSensitive: true,
      matched: [{ file: '<unreadable-file-list>', rule: 'invalid-file-list' }],
    };
  }
  const seen = new Map();
  for (const entry of files) {
    const candidates = typeof entry === 'string'
      ? [entry]
      : [
          entry?.filename,
          ...(entry?.previous_filename ? [entry.previous_filename] : []),
        ];
    for (const candidate of candidates) {
      const rule = matchSensitivePath(candidate);
      if (rule) {
        const key = typeof candidate === 'string' ? candidate : String(candidate ?? '<missing>');
        if (!seen.has(key)) {
          seen.set(key, rule);
        }
      }
    }
  }
  const matched = [...seen.entries()]
    .map(([file, rule]) => ({ file, rule }))
    .sort((a, b) => a.file.localeCompare(b.file));
  return {
    hasSensitive: matched.length > 0,
    matched,
  };
}

/**
 * Gate 1 pre-API evaluation: runs before ANY GitHub API request.
 * Non-PR comments, non-`/ci` comments, and non-maintainer comments exit
 * silently (`shouldComment: false`).
 */
export function evaluatePreApiGate({
  isPullRequest,
  commentBody,
  commentAuthor,
  repository = '',
  maintainersRaw = '',
}) {
  if (!isPullRequest) {
    return {
      proceed: false,
      action: 'ignore',
      reason: 'not-pull-request',
      shouldComment: false,
      command: { kind: 'none' },
      maintainers: [],
    };
  }

  const command = parseCiCommand(commentBody);
  if (command.kind === 'none') {
    return {
      proceed: false,
      action: 'ignore',
      reason: 'no-command',
      shouldComment: false,
      command,
      maintainers: [],
    };
  }

  const maintainers = resolveMaintainerAllowlist(maintainersRaw, repository);
  const normalizedAuthor = typeof commentAuthor === 'string' ? commentAuthor.trim().toLowerCase() : '';
  if (!normalizedAuthor || !maintainers.includes(normalizedAuthor)) {
    return {
      proceed: false,
      action: 'ignore',
      reason: 'not-maintainer',
      shouldComment: false,
      command,
      maintainers,
    };
  }

  if (command.kind === 'invalid') {
    return {
      proceed: false,
      action: 'reject',
      reason: `invalid-command:${command.reason}`,
      shouldComment: true,
      command,
      maintainers,
    };
  }

  return {
    proceed: true,
    action: 'continue',
    reason: 'gate1-passed',
    shouldComment: false,
    command,
    maintainers,
  };
}

/**
 * Full 4-gate dispatch decision engine (pure & synchronous).
 */
export function evaluateDispatchGates({
  isPullRequest,
  commentBody,
  commentAuthor,
  repository = '',
  defaultBranch = 'master',
  maintainersRaw = '',
  selfHostedEnabledRaw = '',
  pr = null,
  baseAncestry = null,
  compareDiff = null,
}) {
  const pre = evaluatePreApiGate({
    isPullRequest,
    commentBody,
    commentAuthor,
    repository,
    maintainersRaw,
  });
  if (!pre.proceed) {
    return {
      approved: false,
      action: pre.action,
      reason: pre.reason,
      shouldComment: pre.shouldComment,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: null,
      baseSha: null,
      baseRef: null,
      headSha: null,
      currentHeadSha: null,
      prState: null,
    };
  }

  const { requestedSha, requestedRunner } = pre.command;

  // Gate 2: Zero-TOCTOU PR state, exact head SHA, and trusted base SHA checks.
  if (!pr || typeof pr !== 'object') {
    return {
      approved: false,
      action: 'reject',
      reason: 'pr-not-found',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: null,
      baseSha: null,
      baseRef: null,
      headSha: null,
      currentHeadSha: null,
      prState: null,
    };
  }

  const prState = typeof pr.state === 'string' ? pr.state.toLowerCase() : '';
  const currentHeadSha = typeof pr.head?.sha === 'string' ? pr.head.sha.trim().toLowerCase() : null;
  if (prState !== 'open') {
    return {
      approved: false,
      action: 'reject',
      reason: 'pr-not-open',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: pr.number ?? null,
      baseSha: null,
      baseRef: pr.base?.ref ?? null,
      headSha: null,
      currentHeadSha,
      prState,
    };
  }

  if (!currentHeadSha || !isValidLowerSha40(currentHeadSha) || currentHeadSha !== requestedSha) {
    return {
      approved: false,
      action: 'reject',
      reason: 'sha-mismatch',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: pr.number ?? null,
      baseSha: null,
      baseRef: pr.base?.ref ?? null,
      headSha: null,
      currentHeadSha,
      prState,
    };
  }

  const baseSha = typeof pr.base?.sha === 'string' ? pr.base.sha.trim().toLowerCase() : '';
  const baseRef = typeof pr.base?.ref === 'string' ? pr.base.ref.trim() : '';
  const baseRepoFull = typeof pr.base?.repo?.full_name === 'string' ? pr.base.repo.full_name.trim() : '';
  if (!isValidLowerSha40(baseSha) || !baseRef) {
    return {
      approved: false,
      action: 'reject',
      reason: 'invalid-base-ref',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: pr.number ?? null,
      baseSha: null,
      baseRef: baseRef || null,
      headSha: requestedSha,
      currentHeadSha,
      prState,
    };
  }

  if (repository && baseRepoFull.toLowerCase() !== repository.trim().toLowerCase()) {
    return {
      approved: false,
      action: 'reject',
      reason: 'unexpected-base-repo',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: pr.number ?? null,
      baseSha,
      baseRef,
      headSha: requestedSha,
      currentHeadSha,
      prState,
    };
  }

  // Requirement 4: `base_sha` must be a verified ancestor of origin/<defaultBranch>.
  // When Compare API checks `base_sha...<defaultBranch>`, `status` is 'identical'
  // (base_sha == master) or 'ahead' (master is ahead of base_sha, so base_sha is
  // an ancestor of master). Anything else ('behind', 'diverged', error, missing)
  // fails closed.
  const ancestryStatus = typeof baseAncestry?.status === 'string' ? baseAncestry.status.toLowerCase() : '';
  if (!baseAncestry?.ok || (ancestryStatus !== 'identical' && ancestryStatus !== 'ahead')) {
    return {
      approved: false,
      action: 'reject',
      reason: 'untrusted-base-sha',
      shouldComment: true,
      command: pre.command,
      useSelfHosted: false,
      routingReason: null,
      sensitiveFiles: [],
      prNumber: pr.number ?? null,
      baseSha,
      baseRef,
      headSha: requestedSha,
      currentHeadSha,
      prState,
      detail: baseAncestry?.error ?? `base_sha ${baseSha.slice(0, 12)} is not an ancestor of ${defaultBranch} (status=${ancestryStatus || 'unknown'})`,
    };
  }

  // Gate 3 & Gate 4: Sensitive file hard block + explicit self-hosted routing.
  const headRepoFull = typeof pr.head?.repo?.full_name === 'string' ? pr.head.repo.full_name.trim() : '';
  const isSameRepo = Boolean(repository && headRepoFull)
    && headRepoFull.toLowerCase() === repository.trim().toLowerCase();
  const prAuthor = typeof pr.user?.login === 'string' ? pr.user.login.trim().toLowerCase() : '';
  const selfHostedEnabled = String(selfHostedEnabledRaw ?? '').trim() === 'true';

  let diffVerified = false;
  let sensitiveBlocked = false;
  let sensitiveFiles = [];

  if (compareDiff?.ok && compareDiff.truncated !== true && Array.isArray(compareDiff.files)) {
    const compareFileCount = typeof compareDiff.totalFiles === 'number'
      ? compareDiff.totalFiles
      : compareDiff.files.length;
    const prChangedFiles = typeof pr.changed_files === 'number' ? pr.changed_files : 0;
    if (
      compareDiff.files.length < GITHUB_COMPARE_FILE_CAP
      && compareFileCount < GITHUB_COMPARE_FILE_CAP
      && prChangedFiles < GITHUB_COMPARE_FILE_CAP
      && !(prChangedFiles > 0 && compareDiff.files.length === 0)
    ) {
      const classified = classifySensitiveFiles(compareDiff.files);
      diffVerified = true;
      sensitiveBlocked = classified.hasSensitive;
      sensitiveFiles = classified.matched;
    } else {
      diffVerified = false;
      sensitiveBlocked = true;
    }
  } else {
    diffVerified = false;
    sensitiveBlocked = true;
  }

  let useSelfHosted = false;
  let routingReason = 'external-fork-default-hosted';

  if (!selfHostedEnabled) {
    useSelfHosted = false;
    routingReason = 'kill-switch-disabled';
  } else if (requestedRunner === 'hosted') {
    useSelfHosted = false;
    routingReason = 'forced-hosted-by-flag';
  } else if (isSameRepo) {
    useSelfHosted = true;
    routingReason = 'same-repo-pr';
  } else if (!diffVerified) {
    // External fork PR whose diff could not be verified completely (error or
    // >=300-file Compare API cap) ALWAYS fails closed to ubuntu-latest.
    useSelfHosted = false;
    routingReason = 'external-fork-diff-unverified';
  } else if (sensitiveBlocked) {
    // Gate 3 hard block: external fork touching sensitive paths NEVER enters
    // the self-hosted pool, even with `--runner=self-hosted`.
    useSelfHosted = false;
    routingReason = 'external-fork-sensitive-paths';
  } else if (requestedRunner === 'self-hosted') {
    // The maintainer/Review Bot must read the complete exact-SHA diff and confirm
    // it has no malicious code before explicitly authorizing the self-hosted pool.
    useSelfHosted = true;
    routingReason = 'explicit-self-hosted-external-fork';
  } else {
    // A bare `/ci <sha>` never implicitly authorizes external fork code for the
    // self-hosted pool, regardless of author identity or legacy caller fields.
    useSelfHosted = false;
    routingReason = 'external-fork-default-hosted';
  }

  return {
    approved: true,
    action: 'dispatch',
    reason: 'approved',
    shouldComment: true,
    command: pre.command,
    isSameRepo,
    prAuthor,
    useSelfHosted,
    routingReason,
    sensitiveFiles,
    prNumber: pr.number ?? null,
    baseSha,
    baseRef,
    headSha: requestedSha,
    currentHeadSha,
    prState,
  };
}

const ROUTING_REASON_LABELS = Object.freeze({
  'kill-switch-disabled': 'SELF_HOSTED_TEST_RUNNERS kill-switch is disabled',
  'forced-hosted-by-flag': 'explicitly downgraded via `--runner=hosted`',
  'same-repo-pr': 'same-repository PR',
  'explicit-self-hosted-external-fork': 'maintainer explicitly selected self-hosted for this exact-SHA external fork via `--runner=self-hosted`; complete Compare diff verified clean',
  'external-fork-sensitive-paths': 'external fork PR touched sensitive CI/build/config paths (hard-blocked to hosted)',
  'external-fork-diff-unverified': 'external fork PR diff could not be fully verified or hit 300-file cap (fail-closed to hosted)',
  'external-fork-default-hosted': 'external fork requires complete exact-SHA diff review and explicit `--runner=self-hosted` (fail-closed to hosted)',
});

function formatMarkdownCodeSpan(value) {
  const text = String(value ?? '').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  const longestBacktickRun = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(longestBacktickRun + 1);
  // Padding also makes leading/trailing backticks unambiguous to CommonMark.
  return `${fence} ${text} ${fence}`;
}

export function formatDispatchReceiptComment({
  headSha,
  baseSha,
  useSelfHosted,
  routingReason,
  sensitiveFiles = [],
  runUrl,
}) {
  const poolLabel = useSelfHosted
    ? `\`self-hosted\` (\`${JSON.stringify(SELF_HOSTED_LABELS)}\`)`
    : `\`${HOSTED_RUNNER}\``;
  const reasonText = ROUTING_REASON_LABELS[routingReason] ?? String(routingReason ?? 'default');
  const lines = [
    `CI dispatched for \`${headSha}\` (base \`${String(baseSha ?? '').slice(0, 12)}\`).`,
    `- **Runner pool**: ${poolLabel}`,
    `- **Routing reason**: ${reasonText}`,
  ];
  if (routingReason === 'external-fork-sensitive-paths' && sensitiveFiles.length > 0) {
    const shown = sensitiveFiles.slice(0, 5).map((item) => formatMarkdownCodeSpan(item.file)).join(', ');
    const more = sensitiveFiles.length > 5 ? ` (+${sensitiveFiles.length - 5} more)` : '';
    lines.push(`- **Sensitive paths matched**: ${shown}${more}`);
  }
  lines.push(`- **Workflow run**: ${runUrl}`);
  return lines.join('\n');
}

/**
 * Stable marker every approved-dispatch receipt starts with. Only receipt
 * comments are a trustworthy registry of ci-dispatch run ids for a PR: user
 * comments may quote arbitrary run URLs (other workflows, other repos), and
 * rejection comments belong to gates that never start CI.
 */
export const DISPATCH_RECEIPT_MARKER = 'CI dispatched for `';
// Receipts are posted with the built-in GITHUB_TOKEN, so their author is the
// Actions bot. Trusting only bot-authored receipts prevents a malicious comment
// from smuggling arbitrary run ids into the cancellation list.
export const DISPATCH_BOT_LOGIN = 'github-actions[bot]';
export const CI_DISPATCH_WORKFLOW_PATH = '.github/workflows/ci-dispatch.yml';
const ACTIONS_RUN_URL_PATTERN = /\/actions\/runs\/([1-9][0-9]*)/g;
// The receipt's own run link is the only line the formatter builds from the
// trusted GITHUB_RUN_ID. Other receipt lines echo PR-controlled data (e.g.
// sensitive file paths), which may itself contain an `/actions/runs/<id>`
// fragment — or even the words "Workflow run". The label must therefore be
// anchored to the START of the structural line emitted by
// formatDispatchReceiptComment (`- **Workflow run**: <url>`); a substring match
// would let a crafted filename on another line smuggle an arbitrary run id.
// The formatter escapes CR/LF in file paths, so a filename cannot forge a fresh
// line. Only the URL tail after the label is scanned.
const RECEIPT_RUN_LINE_PATTERN = /^\s*(?:[-*]\s+)?\*\*Workflow run\*\*\s*:\s*(\S+)\s*$/i;

/**
 * Collect unique numeric workflow-run ids from dispatch receipt comments.
 * Only receipts authored by the Actions bot are accepted: issue comments are
 * writable by anyone, so a user comment that quotes the receipt marker must
 * never become a cancellation target. Within a receipt only the anchored
 * canonical "Workflow run" line is parsed, because the rest of the body
 * contains attacker-influenced fields (file paths, SHAs). Pure and defensive.
 */
export function extractDispatchRunIdsFromReceipts(comments) {
  const ids = new Set();
  if (!Array.isArray(comments)) return [];
  for (const comment of comments) {
    if (comment?.user?.login !== DISPATCH_BOT_LOGIN) continue;
    const body = typeof comment?.body === 'string' ? comment.body : '';
    if (!body.includes(DISPATCH_RECEIPT_MARKER)) continue;
    for (const line of body.split(/\r?\n/)) {
      const runLine = line.match(RECEIPT_RUN_LINE_PATTERN);
      if (!runLine) continue;
      for (const match of runLine[1].matchAll(ACTIONS_RUN_URL_PATTERN)) {
        const runId = Number(match[1]);
        if (Number.isSafeInteger(runId) && runId > 0) ids.add(runId);
      }
    }
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * Recover dispatch run ids from same-head Commit Statuses when the receipt
 * comment failed or had not become visible yet. A candidate must be a core CI
 * status for the SAME PR, carry our generation marker, and use the canonical
 * `<server>/<repo>/actions/runs/<id>[/job/<id>]` URL. The cancellation loop
 * still re-fetches every run and verifies ci-dispatch.yml before cancelling.
 */
export function extractDispatchRunIdsFromStatuses(statuses, { serverUrl = 'https://github.com', repository = '', prNumber = null } = {}) {
  const expectedPrNumber = Number(prNumber);
  if (!Number.isSafeInteger(expectedPrNumber) || expectedPrNumber <= 0) return [];
  if (!Array.isArray(statuses) || typeof repository !== 'string' || !/^[^/]+\/[^/]+$/.test(repository)) return [];
  let base;
  try {
    base = new URL(`${String(serverUrl ?? '').replace(/\/$/, '')}/${repository}/actions/runs/`);
  } catch {
    return [];
  }
  if (base.username || base.password || base.search || base.hash) return [];

  const ids = new Set();
  for (const status of statuses) {
    if (!CORE_STATUS_CONTEXTS.includes(status?.context) || !generationFromStatus(status)) continue;
    let url;
    try {
      url = new URL(status.target_url);
    } catch {
      continue;
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) continue;
    if (url.searchParams.get(DISPATCH_PR_QUERY_PARAM) !== String(expectedPrNumber)) continue;
    const suffix = url.pathname.slice(base.pathname.length);
    const match = /^([1-9][0-9]*)(?:\/job\/[1-9][0-9]*)?\/?$/.exec(suffix);
    if (!match) continue;
    const runId = Number(match[1]);
    if (Number.isSafeInteger(runId) && runId > 0) ids.add(runId);
  }
  return [...ids].sort((a, b) => a - b);
}

export function formatGateRejectionComment({
  reason,
  requestedSha = null,
  currentHeadSha = null,
  prState = null,
  detail = null,
  runUrl = '',
}) {
  const suffix = runUrl ? `\n- **Run**: ${runUrl}` : '';
  if (reason === 'sha-mismatch') {
    return [
      'CI dispatch aborted (Gate 2 — SHA mismatch / TOCTOU protection):',
      `- Requested SHA: \`${requestedSha ?? '<unknown>'}\``,
      `- Current PR head SHA: \`${currentHeadSha ?? '<unknown>'}\``,
      'Please review the latest commit and re-run `/ci <40-char-head-sha>`.',
    ].join('\n') + suffix;
  }
  if (reason === 'pr-not-open') {
    return `CI dispatch aborted: pull request state is \`${prState ?? 'unknown'}\` (must be \`open\`).${suffix}`;
  }
  if (reason === 'untrusted-base-sha') {
    return `CI dispatch aborted (Gate 2 — untrusted base commit): ${detail ?? 'base commit is not an ancestor of default branch'}.${suffix}`;
  }
  if (typeof reason === 'string' && reason.startsWith('invalid-command:')) {
    const subReason = reason.slice('invalid-command:'.length);
    return [
      `CI dispatch ignored (\`${subReason}\`): expected a single standalone line matching:`,
      '`/ci <40-char-lowercase-hex-sha> [--runner=hosted|self-hosted]`',
    ].join('\n') + suffix;
  }
  return `CI dispatch aborted (\`${reason}\`): ${detail ?? 'failed safety gate'}.${suffix}`;
}

export function computePendingStatusPayloads({ headSha, runUrl, useSelfHosted, dispatchGeneration = '', prNumber = null }) {
  const poolShort = useSelfHosted ? 'self-hosted' : HOSTED_RUNNER;
  return CORE_STATUS_CONTEXTS.map((context) => ({
    sha: headSha,
    context,
    state: 'pending',
    target_url: withDispatchGeneration(runUrl, dispatchGeneration, prNumber),
    description: `Dispatched CI (${poolShort}) for ${headSha.slice(0, 12)}`,
  }));
}

/**
 * Map a GitHub Actions job record to a Commit Status state (`success` | `failure`).
 */
export function mapJobConclusionToCommitStatus(job) {
  if (!job || job.status !== 'completed') return 'failure';
  return job.conclusion === 'success' ? 'success' : 'failure';
}

function findJobByContext(jobs, context) {
  if (!Array.isArray(jobs)) return null;
  const prefixed = `ci / ${context}`;
  return (
    jobs.find((job) => job?.name === prefixed)
    ?? jobs.find((job) => job?.name === context)
    ?? null
  );
}

function detectMergeConflictFailure(jobs) {
  if (!Array.isArray(jobs)) return false;
  for (const job of jobs) {
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    if (steps.some((step) => step?.name === 'Synthesize verified PR test merge' && step?.conclusion === 'failure')) {
      return true;
    }
  }
  return false;
}

/**
 * Compute final Commit Status payloads from GitHub Actions Jobs API results,
 * with fallback to `workflow_call` outputs if the Jobs API is unavailable.
 */
export function computeFinalStatusPayloadsFromJobs({
  headSha,
  runUrl,
  jobs = null,
  fallbackOutputs = {},
  dispatchGeneration = '',
  prNumber = null,
}) {
  const mergeConflict = detectMergeConflictFailure(jobs);
  const payloads = [];
  const fallbackMap = {
    build: fallbackOutputs.buildResult,
    test: fallbackOutputs.testResult,
    'bun-test': fallbackOutputs.bunTestResult,
  };

  for (const context of CORE_STATUS_CONTEXTS) {
    const job = findJobByContext(jobs, context);
    let state;
    let description;
    let targetUrl = runUrl;

    if (job) {
      state = mapJobConclusionToCommitStatus(job);
      if (typeof job.html_url === 'string' && job.html_url.length > 0) {
        targetUrl = job.html_url;
      }
      if (state === 'success') {
        description = `${context} succeeded (${headSha.slice(0, 12)})`;
      } else if (mergeConflict) {
        description = `${context} failed: merge conflict or test-merge error (${headSha.slice(0, 12)})`;
      } else {
        description = `${context} ${job.conclusion ?? job.status ?? 'failed'} (${headSha.slice(0, 12)})`;
      }
    } else if (jobs === null) {
      // Jobs API unavailable: fall back to workflow_call outputs (fail-closed).
      state = fallbackMap[context] === 'success' ? 'success' : 'failure';
      description = state === 'success'
        ? `${context} succeeded (${headSha.slice(0, 12)})`
        : `${context} failed or did not complete (${headSha.slice(0, 12)})`;
    } else {
      // Jobs API succeeded but this required job never completed (e.g. cancelled).
      state = 'failure';
      description = mergeConflict
        ? `${context} failed: merge conflict (${headSha.slice(0, 12)})`
        : `${context} did not complete (${headSha.slice(0, 12)})`;
    }

    payloads.push({
      sha: headSha,
      context,
      state,
      target_url: withDispatchGeneration(targetUrl, dispatchGeneration, prNumber),
      description: description.slice(0, 140),
    });
  }

  // Optional binary canary jobs: report exact outcome only when they actually executed.
  if (Array.isArray(jobs)) {
    for (const context of OPTIONAL_BINARY_STATUS_CONTEXTS) {
      const job = findJobByContext(jobs, context);
      if (!job || job.conclusion === 'skipped') continue;
      const state = mapJobConclusionToCommitStatus(job);
      const targetUrl = typeof job.html_url === 'string' && job.html_url.length > 0 ? job.html_url : runUrl;
      payloads.push({
        sha: headSha,
        context,
        state,
        target_url: withDispatchGeneration(targetUrl, dispatchGeneration, prNumber),
        description: (state === 'success'
          ? `${context} succeeded (${headSha.slice(0, 12)})`
          : `${context} ${job.conclusion ?? job.status ?? 'failed'} (${headSha.slice(0, 12)})`).slice(0, 140),
      });
    }
  }

  return payloads;
}

// ---------------------------------------------------------------------------
// GitHub REST API client & CLI orchestration (injectable for full unit tests)
// ---------------------------------------------------------------------------

async function githubRequest({
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  apiBase = 'https://api.github.com',
  token,
  method = 'GET',
  path,
  body = undefined,
  maxAttempts = 3,
}) {
  const url = `${apiBase.replace(/\/$/, '')}${path}`;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'botmux-ci-dispatch',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (res.ok) {
        return { ok: true, status: res.status, data };
      }
      const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
      if (retryable && attempt < maxAttempts) {
        await sleepImpl(1000 * attempt);
        continue;
      }
      return {
        ok: false,
        status: res.status,
        data,
        error: `HTTP ${res.status}: ${typeof data === 'object' && data?.message ? data.message : String(text).slice(0, 200)}`,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) {
        await sleepImpl(1000 * attempt);
        continue;
      }
    }
  }
  return { ok: false, status: 0, data: null, error: lastError ?? 'request failed' };
}

async function fetchCommitStatuses({ fetchImpl, sleepImpl, apiBase, token, repository, headSha }) {
  const statuses = [];
  for (let page = 1; page <= 10; page += 1) {
    const res = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      path: `/repos/${repository}/commits/${encodeURIComponent(headSha)}/statuses?per_page=100&page=${page}`,
    });
    if (!res.ok || !Array.isArray(res.data)) {
      return { ok: false, statuses: null, error: res.error ?? 'Commit Statuses API returned a non-array response' };
    }
    statuses.push(...res.data);
    if (res.data.length < 100) return { ok: true, statuses, error: null };
  }
  // Never mistake a capped history for proof that no newer generation exists.
  return { ok: false, statuses: null, error: 'Commit Statuses history exceeds 1000 entries; freshness is inconclusive' };
}

// Receipt comments are the per-PR dispatch registry (issue_comment runs do not
// expose their PR number on the Actions run object). 10 pages * 100 comments
// is far beyond any real PR and bounds the gate's API budget.
const DISPATCH_RECEIPT_PAGE_LIMIT = 10;

/**
 * Actively cancel older ci-dispatch runs of the same PR so repeated `/ci`
 * generations do not pile up on the runner pool.
 *
 * Safety invariants:
 *   • candidates come only from approved-dispatch receipts or same-PR/head core
 *     statuses carrying our generation marker, PR binding, and canonical URL;
 *   • only ids strictly smaller than the current run id are cancelled. Run ids
 *     are globally monotonic, so a newer dispatch can never be cancelled by an
 *     older gate, and the current run is excluded;
 *   • every candidate is re-fetched and its workflow path verified. Every
 *     non-completed state (including queued/pending/waiting/requested) is
 *     eligible; GitHub, not a local status allowlist, decides cancellation;
 *   • every failure is best-effort and reported, never thrown — the new
 *     dispatch must proceed even if cancellation is unavailable (e.g. token
 *     lacks actions:write or the run already finished).
 */
export async function cancelSupersededDispatchRuns({
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  apiBase = 'https://api.github.com',
  serverUrl = 'https://github.com',
  token,
  repository,
  prNumber,
  currentRunId,
  statuses = [],
  pageLimit = DISPATCH_RECEIPT_PAGE_LIMIT,
  log = () => {},
} = {}) {
  const result = { candidates: [], canceled: [], alreadyFinished: [], skipped: [], errors: [], receiptScanFailed: false };
  const currentId = Number(currentRunId);
  if (!repository || !prNumber || !token || !Number.isSafeInteger(currentId) || currentId <= 0) {
    return result;
  }

  const dispatchRunIds = new Set(
    extractDispatchRunIdsFromStatuses(statuses, { serverUrl, repository, prNumber }),
  );
  for (let page = 1; page <= pageLimit; page += 1) {
    const commentsRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      path: `/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`,
    });
    if (!commentsRes.ok || !Array.isArray(commentsRes.data)) {
      result.receiptScanFailed = true;
      result.errors.push({ stage: 'list-comments', error: commentsRes.error ?? 'Comments API returned a non-array response' });
      log(`[ci-dispatch] Warning: failed to scan PR #${prNumber} receipt comments on page ${page}: ${commentsRes.error ?? 'unexpected response'}`);
      break;
    }
    for (const runId of extractDispatchRunIdsFromReceipts(commentsRes.data)) dispatchRunIds.add(runId);
    if (commentsRes.data.length < 100) break;
  }

  // Strictly older generations only. Equality is the current run itself.
  result.candidates = [...dispatchRunIds]
    .filter((runId) => runId < currentId)
    .sort((a, b) => a - b);

  for (const runId of result.candidates) {
    // Defense in depth: re-verify the run is actually a CI Dispatch run before
    // issuing a state-changing cancel. Receipts are bot-authored, but this also
    // bounds blast radius if parsing ever drifts.
    const runRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      method: 'GET',
      path: `/repos/${repository}/actions/runs/${runId}`,
      maxAttempts: 2,
    });
    if (!runRes.ok || typeof runRes.data !== 'object' || runRes.data === null) {
      result.errors.push({ stage: 'get-run', runId, error: runRes.error ?? 'Run API returned a non-object response' });
      log(`[ci-dispatch] Warning: refusing to cancel run ${runId}: run lookup failed (${runRes.error ?? 'unexpected response'})`);
      continue;
    }
    if (runRes.data.path !== CI_DISPATCH_WORKFLOW_PATH) {
      result.skipped.push({ runId, reason: `path=${String(runRes.data.path ?? 'unknown')}` });
      log(`[ci-dispatch] Skipping run ${runId}: path ${String(runRes.data.path ?? 'unknown')} is not ${CI_DISPATCH_WORKFLOW_PATH}`);
      continue;
    }
    if (runRes.data.status === 'completed') {
      result.alreadyFinished.push(runId);
      continue;
    }
    const cancelRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      method: 'POST',
      path: `/repos/${repository}/actions/runs/${runId}/cancel`,
      maxAttempts: 2,
    });
    if (cancelRes.ok) {
      result.canceled.push(runId);
      log(`[ci-dispatch] Cancelled superseded CI dispatch run ${runId} for PR #${prNumber}`);
    } else if (cancelRes.status === 400 || cancelRes.status === 409) {
      // Raced to completion between the GET and cancel — expected for
      // generations that finished while the new gate was being evaluated.
      result.alreadyFinished.push(runId);
    } else {
      result.errors.push({ stage: 'cancel-run', runId, error: cancelRes.error });
      log(`[ci-dispatch] Warning: failed to cancel superseded run ${runId}: ${cancelRes.error}`);
    }
  }

  return result;
}

const STATUS_LOCK_REF_PREFIX = 'ci-dispatch-locks/';
const STATUS_LOCK_LEASE_MS = 15 * 60 * 1000;

// Canonical SHA-1 of Git's empty tree object. It is content-independent and
// identical in every repository, so a lock commit can carry its JSON metadata
// in the message without referencing any project tree.
//
// The lock ref is created by the Actions GITHUB_TOKEN, which has `contents:
// write` but NOT `workflows: write`. Reusing the PR head tree (which may modify
// .github/workflows/*) — and especially a fork PR head reachable only via
// refs/pull/<n>/head — makes GitHub reject the ref update with
// `403 Resource not accessible by integration`
// (`x-accepted-github-permissions: contents=write; ...,workflows=write`).
// Content-free empty-tree commits keep every lock ref clear of workflow paths.
export const STATUS_LOCK_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function statusLockRef(headSha) {
  if (!isValidLowerSha40(headSha)) throw new Error(`Invalid status-lock head SHA: ${headSha}`);
  return `${STATUS_LOCK_REF_PREFIX}${headSha}`;
}

async function readStatusLock({ fetchImpl, sleepImpl, apiBase, token, repository, headSha }) {
  const ref = statusLockRef(headSha);
  const refRes = await githubRequest({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    path: `/repos/${repository}/git/ref/${ref}`,
  });
  if (refRes.status === 404) return { ok: true, lock: null, error: null };
  if (!refRes.ok || !isValidSha40(refRes.data?.object?.sha)) {
    return { ok: false, lock: null, error: refRes.error ?? 'Status-lock ref returned an invalid object' };
  }
  const commitSha = refRes.data.object.sha.toLowerCase();
  const commitRes = await githubRequest({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    path: `/repos/${repository}/git/commits/${commitSha}`,
  });
  if (!commitRes.ok) return { ok: false, lock: null, error: commitRes.error };
  let metadata;
  try {
    metadata = JSON.parse(commitRes.data?.message ?? '');
  } catch {
    return { ok: false, lock: null, error: 'Status-lock commit has invalid metadata' };
  }
  const createdAtMs = Date.parse(metadata?.createdAt ?? '');
  if (
    !Number.isFinite(createdAtMs)
    || !parseDispatchGeneration(metadata?.dispatchGeneration)
    || typeof metadata?.acquisitionId !== 'string'
    || metadata.acquisitionId.length === 0
  ) {
    return { ok: false, lock: null, error: 'Status-lock commit is missing generation/timestamp/acquisition metadata' };
  }
  return {
    ok: true,
    lock: {
      commitSha,
      createdAtMs,
      dispatchGeneration: metadata.dispatchGeneration,
      acquisitionId: metadata.acquisitionId,
    },
    error: null,
  };
}

async function acquireCommitStatusLock({
  fetchImpl,
  sleepImpl,
  apiBase,
  token,
  repository,
  headSha,
  dispatchGeneration,
  acquisitionId = randomUUID(),
  nowImpl = () => Date.now(),
  retryDelayMs = 5000,
  maxAttempts = 40,
}) {
  const ref = statusLockRef(headSha);
  if (!parseDispatchGeneration(dispatchGeneration)) {
    throw new Error(`Invalid status-lock generation: ${dispatchGeneration}`);
  }

  const ownedLock = (existing) => existing.ok && existing.lock?.acquisitionId === acquisitionId
    ? { commitSha: existing.lock.commitSha, headSha, ref }
    : null;
  // Lock commits are pure metadata carriers: their message holds the lease
  // JSON and their tree is the canonical empty tree. They must never reuse the
  // PR head tree or parent the head commit, or a workflow-touching fork PR
  // would make the GITHUB_TOKEN ref update fail with 403 (no workflows scope).
  const createLockCommit = async (parentShas) => {
    const createdAt = new Date(nowImpl()).toISOString();
    const lockCommit = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      method: 'POST',
      path: `/repos/${repository}/git/commits`,
      body: {
        message: JSON.stringify({ dispatchGeneration, createdAt, acquisitionId }),
        tree: STATUS_LOCK_EMPTY_TREE_SHA,
        parents: parentShas,
        committer: { name: 'botmux-ci', email: 'botmux-ci@users.noreply.github.com', date: createdAt },
      },
    });
    if (!lockCommit.ok || !isValidSha40(lockCommit.data?.sha)) {
      throw new Error(`Failed to create status-lock commit: ${lockCommit.error ?? 'invalid commit'}`);
    }
    return lockCommit.data.sha.toLowerCase();
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const existing = await readStatusLock({ fetchImpl, sleepImpl, apiBase, token, repository, headSha });
    if (!existing.ok) throw new Error(`Failed to read status lock: ${existing.error}`);
    const alreadyOwned = ownedLock(existing);
    if (alreadyOwned) return alreadyOwned;

    const expired = existing.lock !== null && nowImpl() - existing.lock.createdAtMs >= STATUS_LOCK_LEASE_MS;
    if (existing.lock && !expired) {
      if (attempt < maxAttempts) await sleepImpl(retryDelayMs);
      continue;
    }

    // First acquisition uses compare-and-create against an orphan content-free
    // commit (no parent at all, so the ref cannot reach the PR head or its
    // workflow diff); POST /git/refs is a genuine atomic create-if-absent CAS
    // (a duplicate returns 422). Expired acquisition instead creates a successor
    // whose sole parent is the exact observed lock commit and PATCHes the ref
    // with force:false.
    //
    // Caveat (verified against GitHub 2026-12-18): the Git Data PATCH on a
    // custom namespace such as refs/ci-dispatch-locks/* does NOT enforce
    // fast-forward even with force:false — a sibling successor is accepted and
    // last-writer-wins (only refs/heads/* returns 422 for a non-FF). So the
    // 409/422 handling below is correct defensive logic but the takeover PATCH
    // is not itself a hard CAS. The practical safety of an expired takeover
    // rests on the 15m lease, the release-time commitSha comparison, the short
    // 5-minute job timeout (a live holder can never outlive the lease), and the
    // generation-freshness gate on status writes. A real conditional-update
    // primitive for takeover is tracked as a separate follow-up.
    const parentShas = expired ? [existing.lock.commitSha] : [];
    const commitSha = await createLockCommit(parentShas);
    const mutation = expired
      ? await githubRequest({
          fetchImpl,
          sleepImpl,
          apiBase,
          token,
          method: 'PATCH',
          path: `/repos/${repository}/git/refs/${ref}`,
          body: { sha: commitSha, force: false },
        })
      : await githubRequest({
          fetchImpl,
          sleepImpl,
          apiBase,
          token,
          method: 'POST',
          path: `/repos/${repository}/git/refs`,
          body: { ref: `refs/${ref}`, sha: commitSha },
        });
    if (mutation.ok) return { commitSha, headSha, ref };

    // A successful create/PATCH can be followed by an ambiguous transport or
    // retry response. Re-read and recognize our nonce before treating it as a
    // contender or an outage, so we never wait against our own lock.
    const current = await readStatusLock({ fetchImpl, sleepImpl, apiBase, token, repository, headSha });
    if (!current.ok) throw new Error(`Failed to re-read status lock after mutation: ${current.error}`);
    const acquiredDuringMutation = ownedLock(current);
    if (acquiredDuringMutation) return acquiredDuringMutation;
    if (mutation.status !== 409 && mutation.status !== 422) {
      throw new Error(`Failed to ${expired ? 'fast-forward expired' : 'create'} status-lock ref: ${mutation.error}`);
    }
    if (attempt < maxAttempts) await sleepImpl(retryDelayMs);
  }
  throw new Error(`Timed out waiting for status lock on ${headSha}`);
}

async function releaseCommitStatusLock({ fetchImpl, sleepImpl, apiBase, token, repository, lock }) {
  const existing = await readStatusLock({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    headSha: lock.headSha,
  });
  if (!existing.ok) return { ok: false, error: existing.error };
  if (!existing.lock || existing.lock.commitSha !== lock.commitSha) return { ok: true, error: null };
  const deleted = await githubRequest({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    method: 'DELETE',
    path: `/repos/${repository}/git/refs/${lock.ref}`,
  });
  if (!deleted.ok && deleted.status !== 404) return { ok: false, error: deleted.error };
  return { ok: true, error: null };
}

export async function withCommitStatusLock({
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  apiBase = 'https://api.github.com',
  token,
  repository,
  headSha,
  dispatchGeneration,
  acquisitionId,
  nowImpl,
  retryDelayMs,
  maxAttempts,
  log = () => {},
  run,
}) {
  const lock = await acquireCommitStatusLock({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    headSha,
    dispatchGeneration,
    ...(acquisitionId ? { acquisitionId } : {}),
    ...(nowImpl ? { nowImpl } : {}),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
  });
  let result;
  let bodyError = null;
  try {
    result = await run();
  } catch (error) {
    bodyError = error;
  }
  const released = await releaseCommitStatusLock({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    lock,
  });
  if (bodyError) {
    if (!released.ok) log(`[ci-dispatch] Warning: failed to release status lock after error: ${released.error}`);
    throw bodyError;
  }
  if (!released.ok) throw new Error(`Failed to release status lock: ${released.error}`);
  return result;
}

function defaultWriteOutput(outputPath, entries) {
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${String(v ?? '').replace(/[\r\n]/g, '')}`);
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

export async function runDispatchGate(options = {}) {
  const {
    env = process.env,
    eventPayload,
    fetchImpl = globalThis.fetch,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    withLockImpl = withCommitStatusLock,
    acquisitionId,
    nowImpl,
    retryDelayMs,
    maxAttempts,
    log = () => {},
  } = options;
  const repository = String(env.GITHUB_REPOSITORY ?? '').trim();
  const pre = evaluatePreApiGate({
    isPullRequest: Boolean(eventPayload?.issue?.pull_request),
    commentBody: typeof eventPayload?.comment?.body === 'string' ? eventPayload.comment.body : '',
    commentAuthor: typeof eventPayload?.comment?.user?.login === 'string' ? eventPayload.comment.user.login : '',
    repository,
    maintainersRaw: env.CI_DISPATCH_MAINTAINERS ?? '',
  });
  // Rejections and non-maintainers perform no status writes and need no lock.
  if (!pre.proceed) return runDispatchGateUnlocked(options);
  const runId = String(env.GITHUB_RUN_ID ?? '').trim();
  const dispatchGeneration = createDispatchGeneration(runId, env.GITHUB_RUN_ATTEMPT ?? '1');
  return withLockImpl({
    fetchImpl,
    sleepImpl,
    apiBase: String(env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, ''),
    token: String(env.GITHUB_TOKEN ?? ''),
    repository,
    headSha: pre.command.requestedSha,
    dispatchGeneration,
    ...(acquisitionId ? { acquisitionId } : {}),
    ...(nowImpl ? { nowImpl } : {}),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    log,
    run: () => runDispatchGateUnlocked(options),
  });
}

async function runDispatchGateUnlocked({
  env = process.env,
  eventPayload,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  writeOutput = (entries) => defaultWriteOutput(env.GITHUB_OUTPUT, entries),
  log = (msg) => console.log(msg),
} = {}) {
  const repository = String(env.GITHUB_REPOSITORY ?? '').trim();
  const defaultBranch = String(env.DEFAULT_BRANCH ?? eventPayload?.repository?.default_branch ?? 'master').trim() || 'master';
  const serverUrl = String(env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/$/, '');
  const runId = String(env.GITHUB_RUN_ID ?? '').trim();
  const runUrl = repository && runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : '';
  const apiBase = String(env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const token = String(env.GITHUB_TOKEN ?? '');

  const isPullRequest = Boolean(eventPayload?.issue?.pull_request);
  const prNumber = Number(eventPayload?.issue?.number ?? 0);
  const commentBody = typeof eventPayload?.comment?.body === 'string' ? eventPayload.comment.body : '';
  const commentAuthor = typeof eventPayload?.comment?.user?.login === 'string' ? eventPayload.comment.user.login : '';

  const pre = evaluatePreApiGate({
    isPullRequest,
    commentBody,
    commentAuthor,
    repository,
    maintainersRaw: env.CI_DISPATCH_MAINTAINERS ?? '',
  });

  if (!pre.proceed) {
    log(`[ci-dispatch] Gate 1 stopped: action=${pre.action} reason=${pre.reason}`);
    if (pre.shouldComment && prNumber > 0 && repository && token) {
      const body = formatGateRejectionComment({ reason: pre.reason, runUrl });
      await githubRequest({
        fetchImpl,
        sleepImpl,
        apiBase,
        token,
        method: 'POST',
        path: `/repos/${repository}/issues/${prNumber}/comments`,
        body: { body },
      });
    }
    writeOutput({ approved: 'false', routing_reason: pre.reason });
    return { approved: false, action: pre.action, reason: pre.reason };
  }

  // Gate 2: fetch PR state & head/base SHAs from GitHub API (zero local PR checkout).
  const prRes = await githubRequest({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    path: `/repos/${repository}/pulls/${prNumber}`,
  });
  const pr = prRes.ok ? prRes.data : null;

  let baseAncestry = null;
  let compareDiff = null;

  if (
    pr
    && String(pr.state ?? '').toLowerCase() === 'open'
    && typeof pr.head?.sha === 'string'
    && pr.head.sha.toLowerCase() === pre.command.requestedSha
    && isValidSha40(pr.base?.sha)
  ) {
    const baseSha = pr.base.sha.trim().toLowerCase();
    const ancestryRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      path: `/repos/${repository}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(defaultBranch)}`,
    });
    baseAncestry = ancestryRes.ok
      ? { ok: true, status: ancestryRes.data?.status }
      : { ok: false, error: ancestryRes.error };

    // Gate 3: compare immutable base_sha...requested_sha (zero TOCTOU).
    const compareRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      path: `/repos/${repository}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(pre.command.requestedSha)}`,
    });
    compareDiff = compareRes.ok
      ? {
          ok: true,
          files: Array.isArray(compareRes.data?.files) ? compareRes.data.files : [],
          totalFiles: Array.isArray(compareRes.data?.files) ? compareRes.data.files.length : 0,
          // Honor the Compare API's own truncation flag alongside the 300-file
          // count cross-check; the engine fails closed when this is true.
          truncated: compareRes.data?.truncated === true,
        }
      : { ok: false, error: compareRes.error };
  }

  const decision = evaluateDispatchGates({
    isPullRequest,
    commentBody,
    commentAuthor,
    repository,
    defaultBranch,
    maintainersRaw: env.CI_DISPATCH_MAINTAINERS ?? '',
    selfHostedEnabledRaw: env.SELF_HOSTED_TEST_RUNNERS ?? '',
    pr,
    baseAncestry,
    compareDiff,
  });

  if (!decision.approved) {
    log(`[ci-dispatch] Gate rejected: reason=${decision.reason}`);
    if (decision.shouldComment && prNumber > 0 && repository && token) {
      const body = formatGateRejectionComment({
        reason: decision.reason,
        requestedSha: pre.command.requestedSha,
        currentHeadSha: decision.currentHeadSha,
        prState: decision.prState,
        detail: decision.detail ?? (prRes.ok ? null : prRes.error),
        runUrl,
      });
      await githubRequest({
        fetchImpl,
        sleepImpl,
        apiBase,
        token,
        method: 'POST',
        path: `/repos/${repository}/issues/${prNumber}/comments`,
        body: { body },
      });
    }
    writeOutput({ approved: 'false', routing_reason: decision.reason });
    return decision;
  }

  const dispatchGeneration = createDispatchGeneration(runId, env.GITHUB_RUN_ATTEMPT ?? '1');
  const currentStatuses = await fetchCommitStatuses({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    headSha: decision.headSha,
  });
  let freshnessRejection = null;
  if (!currentStatuses.ok) {
    freshnessRejection = {
      reason: 'status-freshness-unavailable',
      detail: currentStatuses.error,
    };
  } else if (isDispatchSuperseded({ dispatchGeneration, statuses: currentStatuses.statuses })) {
    freshnessRejection = {
      reason: 'superseded-dispatch',
      detail: `a newer dispatch already owns statuses for ${decision.headSha}`,
    };
  }
  if (freshnessRejection) {
    log(`[ci-dispatch] Gate rejected: reason=${freshnessRejection.reason}`);
    if (prNumber > 0 && repository && token) {
      await githubRequest({
        fetchImpl,
        sleepImpl,
        apiBase,
        token,
        method: 'POST',
        path: `/repos/${repository}/issues/${prNumber}/comments`,
        body: {
          body: formatGateRejectionComment({
            reason: freshnessRejection.reason,
            requestedSha: pre.command.requestedSha,
            currentHeadSha: decision.currentHeadSha,
            prState: decision.prState,
            detail: freshnessRejection.detail,
            runUrl,
          }),
        },
      });
    }
    writeOutput({ approved: 'false', routing_reason: freshnessRejection.reason });
    return {
      ...decision,
      approved: false,
      action: 'reject',
      reason: freshnessRejection.reason,
      detail: freshnessRejection.detail,
      dispatchGeneration,
    };
  }

  // Publish the fully authorized dispatch before any best-effort side effect.
  // Downstream jobs use always() so even an unexpected later gate failure cannot
  // strand an approved run without CI and finalization.
  writeOutput({
    approved: 'true',
    pr_number: String(prNumber),
    base_sha: decision.baseSha,
    base_ref: decision.baseRef,
    head_sha: decision.headSha,
    use_self_hosted: decision.useSelfHosted ? 'true' : 'false',
    routing_reason: decision.routingReason,
    dispatch_generation: dispatchGeneration,
  });

  // A pending write is only a progress hint. Try every context and let the real
  // CI + final reporter repair partial outages instead of orphaning statuses.
  const pendingPayloads = computePendingStatusPayloads({
    headSha: decision.headSha,
    runUrl,
    useSelfHosted: decision.useSelfHosted,
    dispatchGeneration,
    prNumber,
  });
  const pendingStatusErrors = [];
  for (const payload of pendingPayloads) {
    const statusRes = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      method: 'POST',
      path: `/repos/${repository}/statuses/${decision.headSha}`,
      body: {
        state: payload.state,
        context: payload.context,
        target_url: payload.target_url,
        description: payload.description,
      },
    });
    if (!statusRes.ok) {
      const error = `${payload.context}: ${statusRes.error}`;
      pendingStatusErrors.push(error);
      log(`[ci-dispatch] Warning: failed to write pending commit status for ${error}`);
    }
  }

  // Post concise receipt comment on the PR.
  const receiptBody = formatDispatchReceiptComment({
    headSha: decision.headSha,
    baseSha: decision.baseSha,
    useSelfHosted: decision.useSelfHosted,
    routingReason: decision.routingReason,
    sensitiveFiles: decision.sensitiveFiles,
    runUrl,
  });
  const commentRes = await githubRequest({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    method: 'POST',
    path: `/repos/${repository}/issues/${prNumber}/comments`,
    body: { body: receiptBody },
  });
  if (!commentRes.ok) {
    log(`[ci-dispatch] Warning: failed to post dispatch receipt comment: ${commentRes.error}`);
  }

  // Newest dispatch wins the runner pool: actively cancel older generations
  // of this PR. Concurrency groups intentionally stay per-generation (see
  // ci.yml) so a re-run of an old attempt can never reverse-cancel this run;
  // this age-ordered API sweep is the missing forward-cancellation half. It is
  // best-effort and never blocks the approved dispatch.
  const cancellation = await cancelSupersededDispatchRuns({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    prNumber,
    currentRunId: runId,
    statuses: currentStatuses.statuses ?? [],
    serverUrl,
    log,
  });
  if (cancellation.canceled.length > 0) {
    log(`[ci-dispatch] Superseded-run cleanup for PR #${prNumber}: cancelled ${cancellation.canceled.length} older dispatch run(s)`);
  }

  if (decision.routingReason === 'explicit-self-hosted-external-fork') {
    log(
      `[ci-dispatch] Maintainer explicitly selected self-hosted for external fork PR #${prNumber} `
      + `at exact head=${decision.headSha} via --runner=self-hosted`,
    );
  }
  log(
    `[ci-dispatch] Approved PR #${prNumber} head=${decision.headSha} base=${decision.baseSha} `
    + `use_self_hosted=${decision.useSelfHosted} reason=${decision.routingReason} generation=${dispatchGeneration}`,
  );
  return { ...decision, dispatchGeneration, pendingStatusErrors, supersededCancellation: cancellation };
}

async function fetchAllRunJobs({ fetchImpl, sleepImpl, apiBase, token, repository, runId }) {
  const jobs = [];
  for (let page = 1; page <= 5; page += 1) {
    const res = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      path: `/repos/${repository}/actions/runs/${encodeURIComponent(runId)}/jobs?per_page=100&page=${page}`,
    });
    if (!res.ok) {
      return { ok: false, error: res.error, jobs: null };
    }
    const batch = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  return { ok: true, jobs };
}

export async function runReportStatuses(options = {}) {
  const {
    env = process.env,
    fetchImpl = globalThis.fetch,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    withLockImpl = withCommitStatusLock,
    acquisitionId,
    nowImpl,
    retryDelayMs,
    maxAttempts,
    log = () => {},
  } = options;
  const repository = String(env.GITHUB_REPOSITORY ?? '').trim();
  const headSha = String(env.DISPATCH_HEAD_SHA ?? '').trim().toLowerCase();
  const dispatchGeneration = String(env.DISPATCH_GENERATION ?? '').trim();
  if (!isValidLowerSha40(headSha)) {
    throw new Error(`Invalid DISPATCH_HEAD_SHA for status writeback: ${headSha}`);
  }
  if (!parseDispatchGeneration(dispatchGeneration)) {
    throw new Error(`Invalid DISPATCH_GENERATION for status writeback: ${dispatchGeneration || '<empty>'}`);
  }
  return withLockImpl({
    fetchImpl,
    sleepImpl,
    apiBase: String(env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, ''),
    token: String(env.GITHUB_TOKEN ?? ''),
    repository,
    headSha,
    dispatchGeneration,
    ...(acquisitionId ? { acquisitionId } : {}),
    ...(nowImpl ? { nowImpl } : {}),
    ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    log,
    run: () => runReportStatusesUnlocked(options),
  });
}

async function runReportStatusesUnlocked({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (msg) => console.log(msg),
} = {}) {
  const repository = String(env.GITHUB_REPOSITORY ?? '').trim();
  const serverUrl = String(env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/$/, '');
  const runId = String(env.GITHUB_RUN_ID ?? '').trim();
  const runUrl = repository && runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : '';
  const apiBase = String(env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const token = String(env.GITHUB_TOKEN ?? '');
  const headSha = String(env.DISPATCH_HEAD_SHA ?? '').trim().toLowerCase();
  const dispatchGeneration = String(env.DISPATCH_GENERATION ?? '').trim();

  if (!isValidLowerSha40(headSha)) {
    throw new Error(`Invalid DISPATCH_HEAD_SHA for status writeback: ${headSha}`);
  }
  if (!parseDispatchGeneration(dispatchGeneration)) {
    throw new Error(`Invalid DISPATCH_GENERATION for status writeback: ${dispatchGeneration || '<empty>'}`);
  }

  let jobs = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const fetched = await fetchAllRunJobs({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      repository,
      runId,
    });
    if (!fetched.ok) {
      log(`[ci-dispatch] Warning: Jobs API query failed (attempt ${attempt}): ${fetched.error}`);
      jobs = null;
      if (attempt < 3) {
        await sleepImpl(1500 * attempt);
        continue;
      }
      break;
    }
    jobs = fetched.jobs;
    const allCoreCompleted = CORE_STATUS_CONTEXTS.every((ctx) => {
      const job = findJobByContext(jobs, ctx);
      return job && job.status === 'completed';
    });
    if (allCoreCompleted || attempt === 3) break;
    await sleepImpl(1500 * attempt);
  }

  const payloads = computeFinalStatusPayloadsFromJobs({
    headSha,
    runUrl,
    jobs,
    fallbackOutputs: {
      buildResult: env.BUILD_RESULT ?? '',
      testResult: env.TEST_RESULT ?? '',
      bunTestResult: env.BUN_TEST_RESULT ?? '',
    },
    dispatchGeneration,
    prNumber: String(env.DISPATCH_PR_NUMBER ?? '').trim() || null,
  });

  // Check immediately before the first write while holding the per-SHA ref
  // lock. Another generation cannot enter its write sequence until we release.
  const currentStatuses = await fetchCommitStatuses({
    fetchImpl,
    sleepImpl,
    apiBase,
    token,
    repository,
    headSha,
  });
  if (!currentStatuses.ok) {
    throw new Error(`Failed to verify dispatch freshness before final status write: ${currentStatuses.error}`);
  }
  if (isDispatchSuperseded({ dispatchGeneration, statuses: currentStatuses.statuses })) {
    log(`[ci-dispatch] Skipping stale final status write for generation ${dispatchGeneration} on ${headSha}`);
    return [];
  }

  const writeErrors = [];
  for (const payload of payloads) {
    const res = await githubRequest({
      fetchImpl,
      sleepImpl,
      apiBase,
      token,
      method: 'POST',
      path: `/repos/${repository}/statuses/${headSha}`,
      body: {
        state: payload.state,
        context: payload.context,
        target_url: payload.target_url,
        description: payload.description,
      },
    });
    if (!res.ok) {
      const error = `${payload.context}: ${res.error}`;
      writeErrors.push(error);
      log(`[ci-dispatch] Warning: failed to write final commit status for ${error}`);
      continue;
    }
    log(`[ci-dispatch] Reported status ${payload.context}=${payload.state} on ${headSha}`);
  }

  if (writeErrors.length > 0) {
    throw new Error(`Failed to write final commit statuses: ${writeErrors.join('; ')}`);
  }
  return payloads;
}

async function main() {
  const mode = process.argv[2] ?? '';
  if (mode === 'gate') {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
      throw new Error('GITHUB_EVENT_PATH is required in gate mode');
    }
    const eventPayload = JSON.parse(readFileSync(eventPath, 'utf8'));
    await runDispatchGate({ env: process.env, eventPayload });
    return;
  }
  if (mode === 'report-status') {
    await runReportStatuses({ env: process.env });
    return;
  }
  throw new Error(`Unknown mode "${mode}" (expected "gate" or "report-status")`);
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[ci-dispatch] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
