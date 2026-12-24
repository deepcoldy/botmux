interface HostedLarkIdentityBinding {
  machineId: string;
  platformUrl: string;
  identityKey: string;
  turnProofKey?: string;
}

/** One physical control can represent several authenticated same-machine aliases. */
const bindings = new Map<object, Map<string, HostedLarkIdentityBinding>>();

function allBindings(): HostedLarkIdentityBinding[] {
  return [...bindings.values()].flatMap(byOrigin => [...byOrigin.values()]);
}

/** The authenticated registered ACK is the sole source of delivery verification keys. */
export function registerHostedLarkIdentityKey(
  connection: object,
  identity: { machineId: string; platformUrl: string },
  identityKey: unknown,
  turnProofKey?: unknown,
): void {
  const byOrigin = bindings.get(connection) ?? new Map<string, HostedLarkIdentityBinding>();
  // Rotate only this origin: a malformed/empty ACK must not erase a sibling
  // alias's still-authenticated key on the same physical control connection.
  byOrigin.delete(identity.platformUrl);
  if (typeof identityKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(identityKey)) {
    byOrigin.set(identity.platformUrl, { ...identity, identityKey,
      ...(typeof turnProofKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(turnProofKey) ? { turnProofKey } : {}) });
  }
  if (byOrigin.size === 0) bindings.delete(connection);
  else bindings.set(connection, byOrigin);
}

export function hostedTurnProofKeysFor(identity: {
  machineId: string;
  platformUrl: string;
}): string[] {
  return allBindings()
    .filter(binding => binding.machineId === identity.machineId && binding.platformUrl === identity.platformUrl)
    .flatMap(binding => binding.turnProofKey ? [binding.turnProofKey] : []);
}

export function clearHostedLarkIdentityKey(connection: object): void {
  bindings.delete(connection);
}

/** A data bridge selects candidates by its authenticated platform and machine identity. */
export function hostedLarkIdentityKeysFor(identity: {
  machineId: string;
  platformUrl: string;
}): string[] {
  return allBindings()
    .filter(binding => binding.machineId === identity.machineId && binding.platformUrl === identity.platformUrl)
    .map(binding => binding.identityKey);
}
