interface HostedLarkIdentityBinding {
  machineId: string;
  platformUrl: string;
  identityKey: string;
}

const bindings = new Map<object, HostedLarkIdentityBinding>();

/** The authenticated registered ACK is the sole source of delivery verification keys. */
export function registerHostedLarkIdentityKey(
  connection: object,
  identity: { machineId: string; platformUrl: string },
  identityKey: unknown,
): void {
  bindings.delete(connection);
  if (typeof identityKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(identityKey)) return;
  bindings.set(connection, { ...identity, identityKey });
}

export function clearHostedLarkIdentityKey(connection: object): void {
  bindings.delete(connection);
}

/** A data bridge selects candidates by its authenticated platform and machine identity. */
export function hostedLarkIdentityKeysFor(identity: {
  machineId: string;
  platformUrl: string;
}): string[] {
  return [...bindings.values()]
    .filter(binding => binding.machineId === identity.machineId && binding.platformUrl === identity.platformUrl)
    .map(binding => binding.identityKey);
}
