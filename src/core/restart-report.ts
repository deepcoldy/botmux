/**
 * Restart-report DM: after an *intentional* restart (manual /
 * auto-update), the primary daemon (bot-0) privately messages the owner a
 * summary — dashboard link, unfinished-session count, version, and (for an
 * update) the changelog. This replaces re-posting streaming cards into the
 * groups on restart (those stay silent now). See core/maintenance.ts and the
 * daemon startup wiring.
 */
import { githubAuthHeaders, type GithubAuthResolveOptions } from './github-auth.js';
import type { RestartKind } from '../services/restart-intent-store.js';
import { claimRestartIntentForReport } from '../services/restart-intent-store.js';
import { countActiveSessionsOnDisk, SessionStoreSqliteUnavailableError } from '../services/session-store.js';
import { botmuxVersion } from '../utils/install-info.js';
import { t, localeForBot, type Locale } from '../i18n/index.js';

export const GITHUB_REPO = 'deepcoldy/botmux';

/** Upper bound on embedded GitHub Release notes inside a Feishu interactive
 *  card so oversized releases never trigger card-size rejection. */
export const MAX_CHANGELOG_CHARS = 1500;

export interface RestartReportInput {
  kind: RestartKind;
  /** Current (post-restart) botmux version. */
  version: string;
  /** Unfinished sessions across all bots. */
  sessionCount: number;
  dashboardUrl?: string;
  /** Local host:port direct link — set only when `dashboardUrl` routes through
   *  the central platform, so the owner can still reach the dashboard if the
   *  platform is down. */
  dashboardLocalUrl?: string;
  /** Version delta for update/rollback; changelog is update-only. */
  oldVersion?: string;
  newVersion?: string;
  changelog?: string;
}

function vtag(v: string): string {
  return v.startsWith('v') ? v : `v${v}`;
}

function sliceSafeUtf16(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  // Avoid splitting a UTF-16 surrogate pair in half.
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Bound a release changelog to `maxChars` (default 1500) with ellipsis and an
 *  optional GitHub release link when truncated. Pure — unit tested. */
export function truncateChangelog(
  changelog: string,
  opts?: { maxChars?: number; releaseUrl?: string; locale?: Locale },
): string {
  const trimmed = changelog.trim();
  if (!trimmed) return '';
  const maxChars = opts?.maxChars ?? MAX_CHANGELOG_CHARS;
  if (trimmed.length <= maxChars) return trimmed;
  const linkLine = opts?.releaseUrl
    ? `\n${t('restart.changelog_link_fallback', { url: opts.releaseUrl }, opts?.locale)}`
    : '';
  const suffix = `…${linkLine}`;
  if (maxChars <= suffix.length) return sliceSafeUtf16(suffix, maxChars);
  const head = sliceSafeUtf16(trimmed, maxChars - suffix.length).trimEnd();
  return `${head}${suffix}`;
}

/** The human-facing markdown body of the report. Pure — unit tested. */
export function buildRestartReportText(input: RestartReportInput, locale?: Locale): string {
  const lines: string[] = [];
  lines.push(input.kind === 'update'
    ? t('restart.updated_restarted', undefined, locale)
    : input.kind === 'rollback'
      ? t('restart.rolled_back_restarted', undefined, locale)
      : t('restart.restarted', undefined, locale));

  if (input.kind !== 'manual' && input.oldVersion && input.newVersion) {
    lines.push(t('restart.version_delta', { old: vtag(input.oldVersion), new: vtag(input.newVersion) }, locale));
  } else {
    lines.push(t('restart.version', { version: vtag(input.version) }, locale));
  }

  lines.push(t('restart.unfinished_sessions', { count: input.sessionCount }, locale));
  if (input.dashboardUrl) lines.push(t('restart.dashboard', { url: input.dashboardUrl }, locale));
  if (input.dashboardLocalUrl) lines.push(t('restart.dashboard_local', { url: input.dashboardLocalUrl }, locale));

  if (input.kind === 'update' && input.changelog && input.changelog.trim()) {
    const releaseLink = input.newVersion
      ? releasesUrl(input.newVersion)
      : input.version
        ? releasesUrl(input.version)
        : undefined;
    lines.push('');
    lines.push(t('restart.changelog_label', undefined, locale));
    lines.push(truncateChangelog(input.changelog, { releaseUrl: releaseLink, locale }));
  }
  return lines.join('\n');
}

/** Wrap the report body in a minimal Lark interactive card (JSON string). */
export function buildRestartReportCard(input: RestartReportInput, locale?: Locale): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      template: input.kind === 'update' ? 'green' : input.kind === 'rollback' ? 'orange' : 'blue',
      title: { tag: 'plain_text', content: t('restart.card_title', undefined, locale) },
    },
    elements: [{ tag: 'markdown', content: buildRestartReportText(input, locale) }],
  });
}

export function releasesUrl(version: string): string {
  return `https://github.com/${GITHUB_REPO}/releases/tag/${vtag(version)}`;
}

export interface RestartReportWiring {
  /** Primary bot (bot-0) app id — the DM sender. */
  primaryLarkAppId: string;
  /** Owner to DM (bot-0's first resolved allowedUser); undefined → skip the DM. */
  ownerOpenId: string | undefined;
  dashboardUrl: string | undefined;
  /** Local host:port direct fallback link (set only when dashboardUrl is a
   *  central-platform link). */
  dashboardLocalUrl?: string | undefined;
  /** Missing preserves the legacy behavior (send intentional-restart DMs). */
  notifyOnRestart?: boolean;
  /** Send the interactive card as a p2p DM to the owner. */
  sendCard: (openId: string, cardJson: string) => Promise<void>;
  githubAuth?: GithubAuthResolveOptions;
  /** Injectable clock for deterministic tests. */
  now?: number | (() => number);
  log?: (msg: string) => void;
  wait?: (ms: number) => Promise<void>;
  /** Optional caller/test ceiling. Production leaves this unset so a durable
   *  prepared intent is followed until it commits, aborts, or becomes stale. */
  preparedCommitWaitMs?: number;
}

/**
 * If an intentional-restart breadcrumb is pending, DM the owner a restart
 * summary (exactly once — the breadcrumb is consumed). A crash / pm2
 * auto-restart leaves no breadcrumb, so this stays silent. Call only on the
 * primary daemon after sessions are restored.
 */
export async function sendRestartReportIfPending(w: RestartReportWiring): Promise<void> {
  const log = w.log ?? (() => {});
  const now = () => typeof w.now === 'function' ? w.now() : w.now ?? Date.now();
  const wait = w.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let claim = claimRestartIntentForReport(now());
  let remainingPreparedWaitMs = w.preparedCommitWaitMs === undefined
    ? undefined
    : Math.max(0, w.preparedCommitWaitMs);
  const pollMs = 500;
  while (claim.state === 'prepared') {
    if (remainingPreparedWaitMs !== undefined && remainingPreparedWaitMs <= 0) return;
    const delayMs = remainingPreparedWaitMs === undefined
      ? pollMs
      : Math.min(pollMs, remainingPreparedWaitMs);
    await wait(delayMs);
    if (remainingPreparedWaitMs !== undefined) remainingPreparedWaitMs -= delayMs;
    claim = claimRestartIntentForReport(now());
  }
  if (claim.state !== 'claimed') return;
  const intent = claim.intent;
  if (w.notifyOnRestart === false) {
    log(`restart-report suppressed by maintenance.notifyOnRestart=false (kind=${intent.kind})`);
    return;
  }
  if (!w.ownerOpenId) { log('restart-report: no owner configured — skipping DM'); return; }

  const locale = localeForBot(w.primaryLarkAppId);
  let sessionCount = 0;
  try {
    sessionCount = countActiveSessionsOnDisk();
  } catch (err) {
    if (!(err instanceof SessionStoreSqliteUnavailableError)) throw err;
    log(`restart-report: session store unreadable — ${err.message}`);
  }
  const version = botmuxVersion();
  let changelog: string | undefined;
  if (intent.kind === 'update' && intent.newVersion) {
    changelog = (await fetchChangelog(intent.newVersion, { auth: w.githubAuth }))
      ?? t('restart.changelog_link_fallback', { url: releasesUrl(intent.newVersion) }, locale);
  }
  const reportInput: RestartReportInput = {
    kind: intent.kind,
    version,
    sessionCount,
    dashboardUrl: w.dashboardUrl,
    dashboardLocalUrl: w.dashboardLocalUrl,
    oldVersion: intent.oldVersion,
    newVersion: intent.newVersion,
    changelog,
  };
  const card = buildRestartReportCard(reportInput, locale);
  try {
    await w.sendCard(w.ownerOpenId, card);
    log(`restart-report sent (kind=${intent.kind}, sessions=${sessionCount})`);
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (changelog && changelog.trim()) {
      log(`restart-report send with changelog failed (${errMsg}); retrying compact card without changelog`);
      const compactCard = buildRestartReportCard({ ...reportInput, changelog: undefined }, locale);
      try {
        await w.sendCard(w.ownerOpenId, compactCard);
        log(`restart-report sent via compact fallback (kind=${intent.kind}, sessions=${sessionCount})`);
        return;
      } catch (fallbackErr) {
        log(`restart-report compact fallback send failed: ${fallbackErr instanceof Error ? fallbackErr.message : fallbackErr}`);
        return;
      }
    }
    log(`restart-report send failed: ${errMsg}`);
  }
}

/** Best-effort GitHub release notes for a version. null on any failure (offline,
 *  rate-limited, release not yet published) — caller falls back to a link. */
export async function fetchChangelog(
  newVersion: string,
  opts?: { auth?: GithubAuthResolveOptions; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<string | null> {
  const fetchImpl = opts?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${GITHUB_REPO}/releases/tags/${vtag(newVersion)}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'botmux',
        ...githubAuthHeaders(opts?.auth),
      },
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 8_000),
    });
    if (!res.ok) return null;
    const body = await res.json() as { body?: string };
    const notes = (body?.body ?? '').trim();
    return notes || null;
  } catch {
    return null;
  }
}
