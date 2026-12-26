/**
 * Bounded retry for the small window between a worker's type-ahead IPC and the
 * daemon's queue registration (or rotating sandbox capability IPC propagation).
 * Only an explicit 404 — or, when `retryOriginUnproven` is enabled in live
 * capability mode, a side-effect-free `403 { error: "origin_unproven" }` — is
 * retried: a transport error may mean the daemon already returned 200 and the
 * response was lost, so retrying it could consume a later candidate after the
 * first successful pop.
 *
 * Every request also tells the daemon that the CLI submitted a prompt. A 404
 * that answers `submissionReported` has passed that on; later requests say so,
 * or the daemon would report the same prompt again, as typed in the terminal.
 */
export interface PromptContextClaimRetryOptions {
  retryForMs?: number;
  retryIntervalMs?: number;
  retryOriginUnproven?: boolean;
  /** Daemon refusal codes that mean "not settled yet, ask again" rather than
   * "refused". Only codes that authorize nothing and consume nothing (a
   * background wake its live worker has not acknowledged yet) may be listed:
   * the caller repeats the same request and the daemon answers it from the
   * single attempt it already made. */
  retryErrorCodes?: readonly string[];
  /** Opt in only for requests with a server-deduplicated stable identity. This
   * must stay off for ordinary context pops: a lost response may hide a success. */
  retryTransportErrors?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY_FOR_MS = 1_000;
const DEFAULT_RETRY_INTERVAL_MS = 25;

export interface PromptContextOriginClaim {
  capability: string;
  turnId?: string;
  dispatchAttempt?: number;
  ipcPort?: number;
}

export interface PromptContextKeyCandidate {
  fingerprint: string;
  prefix?: string;
}

/** Build a fresh body for every attempt. In capability mode the managed origin
 * may rotate while a retry is waiting, so the caller supplies a live reader
 * rather than a one-time snapshot. */
export function makePromptContextClaimBody(
  fingerprint: string,
  prefix: string | undefined,
  readOrigin?: () => PromptContextOriginClaim | undefined,
  keyCandidates?: readonly PromptContextKeyCandidate[],
): Record<string, unknown> {
  return buildPromptContextClaimBody(fingerprint, prefix, readOrigin?.(), keyCandidates);
}

function buildPromptContextClaimBody(
  fingerprint: string,
  prefix: string | undefined,
  claim: PromptContextOriginClaim | undefined,
  keyCandidates?: readonly PromptContextKeyCandidate[],
): Record<string, unknown> {
  const body: Record<string, unknown> = { fingerprint, ...(prefix ? { prefix } : {}) };
  // 候选集（raw 在前、至多一层 unwrapped 在后）让宿主在单次请求内做唯一消歧；
  // fingerprint/prefix 仍是 raw 主身份，供路由校验与 keepalive 匹配。
  if (keyCandidates && keyCandidates.length > 1) {
    body.keyCandidates = keyCandidates.map(c => ({
      fingerprint: c.fingerprint,
      ...(c.prefix ? { prefix: c.prefix } : {}),
    }));
  }
  if (claim) {
    body.originCapability = claim.capability;
    if (claim.turnId) body.originTurnId = claim.turnId;
    if (claim.dispatchAttempt !== undefined) body.originDispatchAttempt = claim.dispatchAttempt;
  }
  return body;
}

export function claimPromptContextEnvelopeWithLiveOrigin(input: {
  fingerprint: string;
  prefix?: string;
  keyCandidates?: readonly PromptContextKeyCandidate[];
  readOrigin?: () => PromptContextOriginClaim | undefined;
  request: (body: Record<string, unknown>, claim?: PromptContextOriginClaim) => Promise<Response>;
}, options: PromptContextClaimRetryOptions = {}): Promise<string | undefined> {
  return claimPromptContextEnvelopeWithRetry(
    submissionReported => {
      const claim = input.readOrigin?.();
      return input.request({
        ...buildPromptContextClaimBody(input.fingerprint, input.prefix, claim, input.keyCandidates),
        ...(submissionReported ? { submissionReported } : {}),
      }, claim);
    },
    {
      ...options,
      retryOriginUnproven: options.retryOriginUnproven ?? Boolean(input.readOrigin),
    },
  );
}

async function responseErrorCode(res: Response): Promise<unknown> {
  try {
    return (JSON.parse(await res.text()) as { error?: unknown } | null)?.error;
  } catch {
    return undefined;
  }
}

export async function claimPromptContextEnvelopeWithRetry(
  request: (submissionReported: boolean) => Promise<Response>,
  options: PromptContextClaimRetryOptions = {},
): Promise<string | undefined> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (async (ms: number) => {
    await new Promise<void>(resolve => setTimeout(resolve, ms));
  });
  const retryForMs = Math.max(0, options.retryForMs ?? DEFAULT_RETRY_FOR_MS);
  const retryIntervalMs = Math.max(1, options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
  const retryOriginUnproven = options.retryOriginUnproven === true;
  const retryErrorCodes = new Set(options.retryErrorCodes ?? []);
  const deadline = now() + retryForMs;
  let submissionReported = false;

  for (;;) {
    let res: Response;
    try {
      res = await request(submissionReported);
    } catch (error) {
      if (options.retryTransportErrors !== true) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) return undefined;
      await sleep(Math.min(retryIntervalMs, remaining));
      continue;
    }
    if (res.status === 200) {
      const data = await res.json() as { envelope?: unknown };
      return typeof data?.envelope === 'string' ? data.envelope : undefined;
    }
    if (res.status === 503 && retryErrorCodes.size > 0) {
      // A wake the daemon has not settled with its worker yet: nothing was
      // granted and nothing was consumed, so asking again is safe.
      const errorCode = await responseErrorCode(res);
      if (typeof errorCode !== 'string' || !retryErrorCodes.has(errorCode)) return undefined;
    } else if (res.status === 403 && retryOriginUnproven) {
      const errorCode = await responseErrorCode(res);
      if (errorCode !== 'origin_unproven') return undefined;
    } else if (res.status === 404) {
      // Read the small JSON error body to the end before reusing the loopback connection.
      const answer = await res.text();
      try {
        if ((JSON.parse(answer) as { submissionReported?: unknown } | null)?.submissionReported === true) submissionReported = true;
      } catch { /* not this route's answer */ }
    } else {
      return undefined;
    }
    const remaining = deadline - now();
    if (remaining <= 0) return undefined;
    await sleep(Math.min(retryIntervalMs, remaining));
  }
}
