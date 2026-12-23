import type { IncomingMessage, ServerResponse } from 'node:http';
import { BYTEDCLI_REGISTRY_MAX_BYTES } from '../core/bytedcli-command-registry.js';
import { readBytedcliRegistryControl, validateBytedcliRegistryControl, applyBytedcliRegistryControl, rollbackBytedcliRegistryControl } from '../core/bytedcli-registry-control.js';
import type { BytedcliRegistryStore } from '../core/bytedcli-registry-store.js';

export async function handleBytedcliConfigApi(req:IncomingMessage,res:ServerResponse,url:URL,options:{
  hostAdmin:boolean;csrfValid:boolean;readBody:(req:IncomingMessage,maxBytes?:number)=>Promise<unknown>;store?:BytedcliRegistryStore;
}):Promise<void> {
  const answer=(status:number,value:unknown)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
  if(!options.hostAdmin)return answer(403,{error:'bytedcli_config_admin_required'});
  if(req.method!=='GET'&&!options.csrfValid)return answer(403,{error:'csrf_required'});
  try {
    if(req.method==='GET'&&url.pathname==='/api/bytedcli-config')return answer(200,readBytedcliRegistryControl(options.store));
    const raw=await options.readBody(req,BYTEDCLI_REGISTRY_MAX_BYTES+8192);
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return answer(400,{error:'invalid_command_registry'});
    const body=raw as Record<string,unknown>;
    if(req.method==='POST'&&url.pathname==='/api/bytedcli-config/validate')return answer(200,validateBytedcliRegistryControl(body.registry,options.store));
    if(req.method==='PUT'&&url.pathname==='/api/bytedcli-config')return answer(200,applyBytedcliRegistryControl(body.registry,body.expectedRevision,options.store));
    if(req.method==='POST'&&url.pathname==='/api/bytedcli-config/rollback')return answer(200,rollbackBytedcliRegistryControl(body.revision,body.expectedRevision,options.store));
    answer(405,{error:'method_not_allowed'});
  }catch(error){
    const message=error instanceof Error?error.message:'registry_unavailable';
    const conflict=message==='config_changed'||message==='registry_changed';
    const storage=/unsafe_|registry_pointer_missing|invalid_registry_(?:version|digest|pointer|bootstrap)|ENOENT|EIO|ENOSPC|lock/i.test(message);
    answer(conflict?409:storage?503:400,{error:conflict?'config_changed':storage?'registry_unavailable':'invalid_command_registry',details:[message.slice(0,256)]});
  }
}
