/**
 * Daemon-owned delivery of a version-gated CLI launch notice.
 *
 * The worker observes each launch and renders the localized copy. Only the
 * daemon can tell whether its turn has a visible Lark surface, so a suppressed
 * report stays pending instead of spending the once-per-session notice. The
 * next visible input receipt flushes it even when no new launch/buildArgs runs.
 *
 * State is deliberately in-memory and lives on DaemonSession. A successful
 * visible handoff (including acceptance by the durable notice outbox) is the
 * only delivery operation that forms the delivered latch. The ACK then lets
 * the worker stop re-reporting; a lost ACK is safe because the daemon answers
 * a repeated report without delivering the notice twice.
 */

export interface CliLaunchNoticeReport {
  /** Stable kind/flag/version identity supplied by the worker. */
  key: string;
  kind: string;
  flag: string;
  version: string;
  message: string;
  turnId?: string;
  dispatchAttempt?: number;
}

export interface CliLaunchNoticeSessionState {
  /** Reports awaiting a visible turn. In-memory only. */
  cliLaunchNoticePending?: Map<string, CliLaunchNoticeReport>;
  /** Visible deliveries already accepted, keyed like the worker report. */
  cliLaunchNoticeDelivered?: Set<string>;
  /** One unsettled send per key. Later visible reports await it and retry a
   * failure themselves instead of losing their visible opportunity. */
  cliLaunchNoticeInFlight?: Map<string, Promise<boolean>>;
  /** Latest human-visible delivery attribution per key, kept separately from
   * the report facts so a later silent launch cannot re-anchor a visible retry. */
  cliLaunchNoticeVisibleAttribution?: Map<string, { turnId?: string; dispatchAttempt?: number }>;
  /** Latest report seen for each kind/flag, including after its delivery. A
   * late older report is obsolete and can only receive a superseding ACK. */
  cliLaunchNoticeLatest?: Map<string, { key: string; version: string }>;
}

export interface CliLaunchNoticeDeliveryHooks {
  /** Called once while a key is still neither pending nor delivered. The
   * transport gate does not silence the session's attention/audit signal. */
  onAttention: (report: CliLaunchNoticeReport) => void;
  /** A resolved Promise means visible delivery OR durable outbox acceptance. */
  deliver: (report: CliLaunchNoticeReport) => Promise<void>;
  /** Best-effort worker settlement. Failure is retryable on a later report. */
  acknowledge: (key: string) => void;
  log: (line: string) => void;
}

function safeAcknowledge(key: string, hooks: CliLaunchNoticeDeliveryHooks): void {
  try {
    hooks.acknowledge(key);
  } catch (error) {
    // Delivery has already settled. Keep the daemon latch: a later report will
    // retry the ACK without posting a second user-visible notice.
    hooks.log(`CLI launch notice ${key}: ACK failed (${String(error)})`);
  }
}

const groupOf = (report: Pick<CliLaunchNoticeReport, 'kind' | 'flag'>): string => `${report.kind}\0${report.flag}`;

/** A respawn can repeat a pending fact after its live capture identity was
 * cleared. Missing attribution inherits the pending pair; an explicitly newer
 * turn never inherits the older turn's dispatchAttempt. */
export function inheritCliLaunchNoticeAttribution(
  ds: CliLaunchNoticeSessionState,
  report: CliLaunchNoticeReport,
): CliLaunchNoticeReport {
  const previous = ds.cliLaunchNoticePending?.get(report.key);
  if (!previous) return report;
  const turnId = report.turnId ?? previous.turnId;
  const dispatchAttempt = report.dispatchAttempt
    ?? (turnId === previous.turnId ? previous.dispatchAttempt : undefined);
  return {
    ...report,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  };
}

/** The worker only reports versions it successfully parsed and found too old.
 * Unknown versions therefore need no ordering rule here; if one ever arrives,
 * keep it rather than accidentally superseding a known report. */
function compareVersions(a: string, b: string): number {
  const parse = (version: string): number[] | undefined => {
    const core = version.trim().replace(/^[^0-9]*/, '').split(/[-+]/, 1)[0];
    const parts = core.split('.');
    if (parts.length < 2 || parts.some(part => !/^\d+$/.test(part))) return undefined;
    return parts.map(Number);
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return 0;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta < 0 ? -1 : 1;
  }
  return 0;
}

/** Returns false only for an actually-older report. Equal versions are handled
 * separately so equivalent spellings cannot produce a second visible notice. */
function isOlderThanLatest(ds: CliLaunchNoticeSessionState, report: CliLaunchNoticeReport): boolean {
  const latest = ds.cliLaunchNoticeLatest?.get(groupOf(report));
  return !!latest && latest.key !== report.key && compareVersions(report.version, latest.version) < 0;
}

function supersede(
  ds: CliLaunchNoticeSessionState,
  key: string,
  hooks: CliLaunchNoticeDeliveryHooks,
  reason: string,
): void {
  ds.cliLaunchNoticePending?.delete(key);
  ds.cliLaunchNoticeVisibleAttribution?.delete(key);
  hooks.log(`CLI launch notice ${key}: ${reason}; visible post superseded`);
  // Superseding is also a daemon settlement: the old worker must not keep
  // re-reporting an obsolete version, but no visible-delivery latch is formed.
  safeAcknowledge(key, hooks);
}

async function deliverVisible(
  ds: CliLaunchNoticeSessionState,
  report: CliLaunchNoticeReport,
  hooks: CliLaunchNoticeDeliveryHooks,
): Promise<void> {
  const { key } = report;
  let registered = false;
  for (;;) {
    if (ds.cliLaunchNoticeDelivered?.has(key)) {
      ds.cliLaunchNoticePending?.delete(key);
      ds.cliLaunchNoticeVisibleAttribution?.delete(key);
      safeAcknowledge(key, hooks);
      return;
    }
    if (isOlderThanLatest(ds, report)) {
      supersede(ds, key, hooks, 'a newer version was reported');
      return;
    }

    // Register this caller's visible attribution once. After waiting, keep the
    // newest pending attribution instead of overwriting it with this older one.
    const pending = ds.cliLaunchNoticePending ??= new Map<string, CliLaunchNoticeReport>();
    if (!registered) {
      pending.set(key, report);
      (ds.cliLaunchNoticeVisibleAttribution ??= new Map<string, { turnId?: string; dispatchAttempt?: number }>())
        .set(key, {
          ...(report.turnId !== undefined ? { turnId: report.turnId } : {}),
          ...(report.dispatchAttempt !== undefined ? { dispatchAttempt: report.dispatchAttempt } : {}),
        });
      registered = true;
    }
    const current = ds.cliLaunchNoticeInFlight?.get(key);
    if (current) {
      await current;
      // Success settles delivered above; failure leaves pending. Loop so THIS
      // visible caller performs the retry instead of waiting for a third event.
      continue;
    }

    const next = pending.get(key) ?? report;
    const attribution = ds.cliLaunchNoticeVisibleAttribution?.get(key);
    const delivery = { ...next, ...attribution };
    const latest = ds.cliLaunchNoticeLatest?.get(groupOf(next));
    if (latest && latest.key !== next.key && compareVersions(next.version, latest.version) <= 0) {
      supersede(ds, next.key, hooks, 'a same/newer version was reported');
      return;
    }
    hooks.log(`CLI launch notice ${key}: visible delivery attempting`);
    const attempt = (async (): Promise<boolean> => {
      try {
        await hooks.deliver(delivery);
      } catch (error) {
        hooks.log(`CLI launch notice ${key}: delivery failed (${String(error)}); pending retained`);
        return false;
      }
      // Settle BEFORE resolving the shared attempt. Waiters then either see the
      // delivered latch or retry the still-pending failure; none can double-post.
      (ds.cliLaunchNoticeDelivered ??= new Set<string>()).add(key);
      ds.cliLaunchNoticePending?.delete(key);
      ds.cliLaunchNoticeVisibleAttribution?.delete(key);
      hooks.log(`CLI launch notice ${key}: visible delivery settled`);
      safeAcknowledge(key, hooks);
      return true;
    })();
    const inFlight = ds.cliLaunchNoticeInFlight ??= new Map<string, Promise<boolean>>();
    inFlight.set(key, attempt);
    try {
      await attempt;
    } finally {
      if (inFlight.get(key) === attempt) inFlight.delete(key);
    }
    return;
  }
}

/** Handle one worker launch report. Suppression retains, rather than spends,
 * the notice; only a visible successful handoff acknowledges it. */
export async function handleCliLaunchNoticeReport(input: {
  ds: CliLaunchNoticeSessionState;
  report: CliLaunchNoticeReport;
  auxUiSuppressed: boolean;
  hooks: CliLaunchNoticeDeliveryHooks;
}): Promise<void> {
  const { ds, auxUiSuppressed, hooks } = input;
  const report = inheritCliLaunchNoticeAttribution(ds, input.report);
  const { key } = report;
  const group = groupOf(report);
  hooks.log(`CLI launch notice reported: ${key}${report.turnId ? ` turn=${report.turnId}` : ''}`);

  if (ds.cliLaunchNoticeDelivered?.has(key)) {
    ds.cliLaunchNoticePending?.delete(key);
    ds.cliLaunchNoticeVisibleAttribution?.delete(key);
    safeAcknowledge(key, hooks);
    return;
  }
  if (isOlderThanLatest(ds, report)) {
    supersede(ds, key, hooks, 'a newer version was reported');
    return;
  }

  const latest = ds.cliLaunchNoticeLatest?.get(group);
  if (latest && latest.key !== key && compareVersions(report.version, latest.version) === 0
    && ds.cliLaunchNoticeDelivered?.has(latest.key)) {
    supersede(ds, key, hooks, 'the same version was already delivered');
    return;
  }
  // A newer report replaces only UNSEEN reports for the same option. Delivered
  // history remains latched; a late old launch can no longer be re-enqueued.
  for (const [pendingKey, pending] of ds.cliLaunchNoticePending ?? []) {
    if (groupOf(pending) === group && pendingKey !== key) supersede(ds, pendingKey, hooks, 'replaced by a newer report');
  }
  (ds.cliLaunchNoticeLatest ??= new Map<string, { key: string; version: string }>()).set(group, {
    key, version: report.version,
  });

  const firstUnresolvedReport = !ds.cliLaunchNoticePending?.has(key);
  if (firstUnresolvedReport) hooks.onAttention(report);
  (ds.cliLaunchNoticePending ??= new Map<string, CliLaunchNoticeReport>()).set(key, report);
  if (auxUiSuppressed) {
    hooks.log(`CLI launch notice ${key}: auxiliary UI suppressed; pending retained`);
    return;
  }
  await deliverVisible(ds, report, hooks);
}

/** Flush all deferred notices at a later human-visible input. This path does
 * not depend on another CLI launch or on the worker knowing daemon policy. */
export async function flushCliLaunchNoticesForVisibleTurn(input: {
  ds: CliLaunchNoticeSessionState;
  turnId: string;
  dispatchAttempt?: number;
  hooks: CliLaunchNoticeDeliveryHooks;
}): Promise<void> {
  const { ds, turnId, dispatchAttempt, hooks } = input;
  const pending = ds.cliLaunchNoticePending;
  if (!pending?.size) return;
  for (const report of [...pending.values()]) {
    await deliverVisible(ds, { ...report, turnId, ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) }, hooks);
  }
}
