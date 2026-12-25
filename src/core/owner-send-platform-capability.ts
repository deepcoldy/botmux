const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;

export interface OwnerSendPlatformIdentity {
  openId?: string;
  unionId?: string;
}

export interface OwnerSendPlatformCapabilityVerdict {
  sendAsUserSupported: boolean;
  userAuthorizedSendAsUser: boolean;
}

export interface OwnerSendPlatformCapabilityDeps {
  /** Resolve an app-scoped owner open_id with that same bot's credentials. */
  resolveUnionId(openId: string): Promise<string | null | undefined>;
  /** Probe both the application feature and this exact owner's authorization. */
  probe(unionId: string): Promise<OwnerSendPlatformCapabilityVerdict | undefined>;
}

/**
 * A positive guide verdict requires a resolved current owner and two independent
 * positives: the platform application supports send_as_user AND this owner has
 * authorized it. Missing identity, lookup failures and probe failures all fail
 * closed without turning into prompt capability.
 */
/**
 * A positive guide verdict requires a resolved current owner and two independent
 * positives: the platform application supports send_as_user AND this owner has
 * authorized it. Missing identity, lookup failures and probe failures all fail
 * closed without turning into prompt capability.
 */
export async function probeOwnerSendPlatformAuthorization(
  identity: OwnerSendPlatformIdentity | undefined,
  deps: OwnerSendPlatformCapabilityDeps,
): Promise<boolean> {
  try {
    let unionId = identity?.unionId;
    if (!unionId && identity?.openId) unionId = await deps.resolveUnionId(identity.openId) ?? undefined;
    if (!unionId || !UNION_ID_RE.test(unionId)) return false;
    const probe = await deps.probe(unionId);
    return probe?.sendAsUserSupported === true && probe.userAuthorizedSendAsUser === true;
  } catch {
    return false;
  }
}

export interface OwnerSendPlatformGateDeps extends OwnerSendPlatformCapabilityDeps {
  /** Read the live permission owner; daemon deliberately supplies openId only. */
  readOwner(): OwnerSendPlatformIdentity | undefined;
  now?(): number;
}

export interface OwnerSendPlatformGate {
  cached(): boolean;
  refresh(): Promise<boolean>;
}

function ownerKey(identity: OwnerSendPlatformIdentity | undefined): string {
  if (identity?.openId) return `open:${identity.openId}`;
  if (identity?.unionId) return `union:${identity.unionId}`;
  return 'missing';
}

/**
 * Cache capability by the live owner, not merely by bot. An owner switch
 * immediately hides the old positive verdict, starts an independent probe, and
 * invalidates any older in-flight completion. The promise comparison in finally
 * prevents an old request from clearing a newer owner's probe.
 */
export function createOwnerSendPlatformGate(deps: OwnerSendPlatformGateDeps): OwnerSendPlatformGate {
  let activeKey: string | undefined;
  let epoch = 0;
  let verdict: { key: string; value: boolean; at: number } | undefined;
  const inFlight = new Map<string, Promise<boolean>>();
  const now = (): number => deps.now?.() ?? Date.now();
  const readOwner = (): OwnerSendPlatformIdentity | undefined => {
    try { return deps.readOwner(); } catch { return undefined; }
  };
  const readKey = (): string => ownerKey(readOwner());

  return {
    cached(): boolean {
      const key = readKey();
      return key === activeKey && verdict?.key === key && verdict.value === true;
    },
    refresh(): Promise<boolean> {
      const identity = readOwner();
      const key = ownerKey(identity);
      if (key !== activeKey) {
        activeKey = key;
        epoch++;
        verdict = undefined;
      }
      const requestEpoch = epoch;
      if (verdict?.key === key && now() - verdict.at < 60_000) return Promise.resolve(verdict.value);
      const existing = inFlight.get(key);
      if (existing) return existing;
      const pending = (async (): Promise<boolean> => {
        const value = await probeOwnerSendPlatformAuthorization(identity, deps);
        const current = requestEpoch === epoch && key === readKey();
        if (current) verdict = { key, value, at: now() };
        return current ? value : false;
      })();
      const tracked = pending.finally(() => {
        if (inFlight.get(key) === tracked) inFlight.delete(key);
      });
      inFlight.set(key, tracked);
      return tracked;
    },
  };
}
