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
/** Read existing configuration without materializing defaults for unrelated CLI commands.
 *
 * Best-effort context wiring for the generic pre-switch CLI path: a corrupt or
 * partial registry must not take down unrelated operations such as
 * `--version`/`stop`/`status`/`logs`. Enforcement paths still read strictly and
 * fail closed: the daemon broker host-policy reader, `botmux bytedcli-config`,
 * and `start`/`restart` initialization all call {@link initializeBytedcliConfiguration}
 * or the store directly. */
export function useExistingBytedcliConfiguration():void {
  if(process.env.BOTMUX_CORE_ONLY==='1')return;
  // Construction itself can throw when HOME is missing/deleted (realpathSync),
  // so the whole best-effort setup — including store construction and the
  // existence check — stays inside the isolation boundary.
  try {
    const store=defaultBytedcliRegistryStore();if(!existsSync(store.directory))return;
    store.read();defaultReader=()=>store.read().registry;
  } catch(error) {
    defaultReader=undefined;
    console.error(`[bytedcli] 命令配置读取失败，已跳过本地配置上下文（bytedcli 执行仍由宿主严格校验）：${(error as Error)?.message ?? error}`);
  }
}
export function withBytedcliRegistry<T>(registry: BytedcliCommandRegistry, work: () => T): T {
  return registryContext.run(registry, work);
}
