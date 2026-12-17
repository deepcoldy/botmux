import { AsyncLocalStorage } from 'node:async_hooks';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';
import { setBytedcliRegistryProvider } from './bytedcli-registry-context.js';
import { defaultBytedcliRegistryStore } from './bytedcli-registry-control.js';
import { existsSync } from 'node:fs';

const registryContext = new AsyncLocalStorage<BytedcliCommandRegistry>();
let defaultReader:(()=>BytedcliCommandRegistry)|undefined;
setBytedcliRegistryProvider(() => registryContext.getStore()??(process.env.BOTMUX_CORE_ONLY==='1'?undefined:defaultReader?.()));
export function initializeBytedcliConfiguration():BytedcliCommandRegistry|undefined {
  if(process.env.BOTMUX_CORE_ONLY==='1')return undefined;
  const store=defaultBytedcliRegistryStore();const snapshot=store.read();defaultReader=()=>store.read().registry;return snapshot.registry;
}
/** Read existing configuration without materializing defaults for unrelated CLI commands. */
export function useExistingBytedcliConfiguration():void {
  if(process.env.BOTMUX_CORE_ONLY==='1')return;
  const store=defaultBytedcliRegistryStore();if(existsSync(store.directory)){store.read();defaultReader=()=>store.read().registry;}
}
export function withBytedcliRegistry<T>(registry: BytedcliCommandRegistry, work: () => T): T {
  return registryContext.run(registry, work);
}
