/** This asset is used only to initialize a missing registry and by legacy APIs. */
import grammar from './bytedcli-operation-catalog.json' with { type: 'json' };
import business from './bytedcli-business-command-seed.json' with { type: 'json' };
import apis from './bytedcli-api-command-seed.json' with { type: 'json' };
import { parseBytedcliCommandRegistry } from './bytedcli-command-registry.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';

export function createBytedcliRegistrySeed(): BytedcliCommandRegistry {
  return parseBytedcliCommandRegistry({schema:'botmux.bytedcli-command-registry.v3',cliVersion:grammar.cliVersion,
    catalogVersion:grammar.catalogVersion,grammar:{...grammar,adapters:[{id:'git.push',path:['git','push'],aliases:[['botmux-git','push']],
      effect:'write',allowedFlags:['--repo','--branch','--commit','--body-file'],cliVersion:grammar.cliVersion,execution:'host-git'}]},business,apis,custom:[],unmatched:{effect:'unknown',identity:'actor'}});
}
