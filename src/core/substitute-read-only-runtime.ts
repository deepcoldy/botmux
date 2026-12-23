import {
  substituteReadOnlySessionAdmission,
  type SubstituteReadOnlySessionMarker,
  type SubstituteReadOnlyTurnPolicy,
} from './substitute-mode-policy.js';

type TrustResolver = () => Promise<SubstituteReadOnlyTurnPolicy>;

/** Resolve launch authority before the MCP manifest is generated. External
 * markers never need a network lookup; internal markers must be re-proved. */
export async function resolveSubstituteReadOnlyLaunchPolicy(
  marker: SubstituteReadOnlySessionMarker | undefined,
  resolveTrust: TrustResolver,
): Promise<{ marker: SubstituteReadOnlySessionMarker | undefined; downgraded: boolean }> {
  if (!marker || marker.external || marker.source === 'im-user-bridge') return { marker, downgraded: false };
  const current = await resolveTrust();
  if (!current.external) return { marker, downgraded: false };
  return { marker: { schemaVersion: 1, ...current }, downgraded: true };
}

/** Actual worker dequeue boundary. A running internal snapshot cannot be hot
 * edited, so internal→external/unknown rejects the input before any CLI write. */
export async function assertSubstituteReadOnlyExecutionPolicy(
  marker: SubstituteReadOnlySessionMarker | undefined,
  resolveTrust: TrustResolver,
): Promise<void> {
  if (!marker || marker.external || marker.source === 'im-user-bridge') return;
  const current = await resolveTrust();
  const admission = substituteReadOnlySessionAdmission(marker, current);
  if (!admission.ok) throw new Error(`substitute_read_only_${admission.reason}`);
}
