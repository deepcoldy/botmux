import { readFileSync } from 'node:fs';
import { parseBytedcliCommandRegistry, bytedcliRegistryCatalog } from '../core/bytedcli-command-registry.js';
import { defaultBytedcliRegistryStore, readBytedcliRegistryControl, validateBytedcliRegistryControl,
  applyBytedcliRegistryControl, rollbackBytedcliRegistryControl } from '../core/bytedcli-registry-control.js';
import type { BytedcliRegistryStore } from '../core/bytedcli-registry-store.js';

export function runBytedcliConfigCommand(argv:readonly string[],write:(text:string)=>void=console.log,store:BytedcliRegistryStore=defaultBytedcliRegistryStore()):number {
  const args=argv.filter(a=>a!=='--json');const action=args.shift()??'inspect';
  const expected=args.indexOf('--expected');const revision=expected<0?undefined:args[expected+1];
  if(expected>=0)args.splice(expected,2);
  try {
    let result:unknown;
    if(action==='migrate'&&args.includes('--dry-run')) {
      const registry=parseBytedcliCommandRegistry(store.seed());result={valid:true,dryRun:true,commands:bytedcliRegistryCatalog(registry).length,
        customCommands:registry.custom?.length??0,migration:{state:'candidate'}};
    }else if(['inspect','migrate'].includes(action))result=readBytedcliRegistryControl(store);
    else if(action==='export')result=readBytedcliRegistryControl(store).registry;
    else if(action==='validate'||action==='apply') {
      if(!args[0])throw new Error('registry_file_required');
      const bytes=readFileSync(args[0]==='-'?0:args[0]);if(bytes.length>4*1024*1024)throw new Error('command_registry_limit');
      const raw=JSON.parse(bytes.toString('utf8'));
      result=action==='validate'?validateBytedcliRegistryControl(raw,store):applyBytedcliRegistryControl(raw,revision,store);
    }else if(action==='rollback')result=rollbackBytedcliRegistryControl(args[0],revision,store);
    else if(action==='--help'||action==='help')result={usage:'botmux bytedcli-config inspect|export|migrate [--dry-run]|validate <file>|apply <file> --expected <revision>|rollback <revision> --expected <current>'};
    else throw new Error('unknown_config_action');
    write(JSON.stringify(result,null,2));return 0;
  }catch(error){write(JSON.stringify({ok:false,error:error instanceof Error?error.message:'registry_unavailable'}));return 1;}
}
