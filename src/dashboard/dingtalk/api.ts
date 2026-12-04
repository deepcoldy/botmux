import type { IncomingMessage, ServerResponse } from 'node:http';
import { detectSandboxContext, type SandboxContext } from '../../cli/sandbox-host-hint.js';
import { jsonRes } from '../http.js';
import { DingtalkDashboardConfig, DingtalkDashboardError } from './config.js';
import { DingtalkDashboardManager } from './manager.js';
import { dingtalkDashboardLogs } from './logs.js';
import type { DingtalkConnectionAction, DingtalkRestartState } from '../../im/dingtalk/contract/dashboard-dto.js';

export interface DingtalkApiContext {
  hostAdmin:boolean;
  csrfValid:boolean;
  /** The real Dashboard injects readJsonBody(req, 64 * 1024), not an unbounded reader. */
  readBody:()=>Promise<unknown>;
}
export interface DingtalkApiServices {
  configuration:Pick<DingtalkDashboardConfig,'get'|'patch'>;
  manager:Pick<DingtalkDashboardManager,'list'|'connection'|'begin'>;
  logs:(id:string,query:URLSearchParams)=>ReturnType<typeof dingtalkDashboardLogs>;
  sandbox?:()=>SandboxContext;
}
export async function handleDingtalkConnectionsApi(
  req:IncomingMessage,res:ServerResponse,url:URL,context:DingtalkApiContext,services:DingtalkApiServices,
):Promise<boolean> {
  if(!url.pathname.startsWith('/api/dingtalk/'))return false;
  res.setHeader('Cache-Control','no-store');
  if(!context.hostAdmin){jsonRes(res,403,{error:'dingtalk_host_admin_required'});return true;}
  if(req.method!=='GET'&&!context.csrfValid){jsonRes(res,403,{error:'control_csrf_invalid'});return true;}
  if(req.method!=='GET'&&(services.sandbox??detectSandboxContext)().inSandbox){
    jsonRes(res,409,{error:'dingtalk_host_required'});return true;
  }
  try {
    if(req.method==='GET'&&url.pathname==='/api/dingtalk/connections'){
      jsonRes(res,200,{connections:services.manager.list()});return true;
    }
    const route=/^\/api\/dingtalk\/connections\/([a-f0-9]{64})\/(config|logs|start|stop|restart)$/.exec(url.pathname);
    if(route){
      const [,id,op]=route;
      if(op==='config'&&req.method==='GET'){jsonRes(res,200,services.configuration.get(id!));return true;}
      if(op==='config'&&req.method==='PATCH'){
        let body:unknown;
        try{body=await context.readBody();}
        catch(error){
          if(error instanceof DingtalkDashboardError)throw error;
          throw new DingtalkDashboardError(400,'dingtalk_invalid_json');
        }
        const result=await services.configuration.patch(id!,body);
        let restartState:DingtalkRestartState='unknown';
        try{restartState=services.manager.connection(id!)?.restartState??'unknown';}catch{/* persisted config, observation unavailable */}
        jsonRes(res,200,{...result,restartState});return true;
      }
      if(op==='logs'&&req.method==='GET'){jsonRes(res,200,services.logs(id!,url.searchParams));return true;}
      if(['start','stop','restart'].includes(op!)&&req.method==='POST'){
        jsonRes(res,202,{connection:services.manager.begin(op as DingtalkConnectionAction,id!)});return true;
      }
    }
    jsonRes(res,404,{error:'dingtalk_not_found'});
  }catch(error){
    const failure=error instanceof DingtalkDashboardError?error:new DingtalkDashboardError(409,'dingtalk_operation_failed');
    jsonRes(res,failure.status,{error:failure.message});
  }
  return true;
}
