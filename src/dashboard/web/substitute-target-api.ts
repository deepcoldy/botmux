import type { SubstituteTarget } from '../../bot-registry.js';

export type SubstituteTargetResolution = {
  input?: string;
  ok?: boolean;
  appId?: string;
  openId?: string;
  unionId?: string;
  name?: string;
  avatarUrl?: string;
  reason?: 'cross_app_open_id' | 'not_visible' | 'resolve_failed' | 'unresolvable';
};

/** Preview one target through the selected Bot's authenticated contact scope.
 * This endpoint never persists the target; the Settings save remains explicit. */
export async function resolveSubstituteTarget(
  larkAppId: string,
  target: SubstituteTarget,
): Promise<{ ok: false; error: string } | { ok: true; resolution: SubstituteTargetResolution }> {
  try {
    const r = await fetch(`/api/bots/${encodeURIComponent(larkAppId)}/substitute-targets/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, error: body?.error ? `HTTP ${r.status}: ${body.error}` : `HTTP ${r.status}` };
    }
    return { ok: true, resolution: body?.resolution ?? {} };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}
