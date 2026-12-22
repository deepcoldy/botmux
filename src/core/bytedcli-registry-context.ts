import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';

// Browser-safe seam. The host installs an async-local provider; synchronous
// editors use an explicit scoped registry without importing node modules.
let synchronousRegistry: BytedcliCommandRegistry | undefined;
let provider: () => BytedcliCommandRegistry | undefined = () => undefined;
export function currentBytedcliRegistry(): BytedcliCommandRegistry | undefined {
  return synchronousRegistry ?? provider();
}
export function setBytedcliRegistryProvider(next: () => BytedcliCommandRegistry | undefined): void {
  provider = next;
}
export function withBytedcliRegistrySync<T>(registry: BytedcliCommandRegistry | undefined, work: () => T): T {
  const previous = synchronousRegistry;
  synchronousRegistry = registry;
  try { return work(); } finally { synchronousRegistry = previous; }
}
