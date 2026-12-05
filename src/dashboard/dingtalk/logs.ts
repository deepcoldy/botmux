import { fleetLogDir } from '../../core/fleet-runtime.js';
import { detectSandboxContext, type SandboxContext } from '../../cli/sandbox-host-hint.js';
import { readDingtalkLogStreams } from '../../im/dingtalk/config/logs.js';
import type { DingtalkLogsDto } from '../../im/dingtalk/contract/dashboard-dto.js';
import { dingtalkError, registeredDingtalkConnection } from './config.js';

export function dingtalkDashboardLogs(id:string,query:URLSearchParams,options:{
  root?:string;logDir?:string;sandbox?:()=>SandboxContext;
}={}):DingtalkLogsDto {
  if([...query.keys()].some(key=>key!=='source'&&key!=='lines')
    || query.getAll('source').length>1 || query.getAll('lines').length>1) return dingtalkError(400,'dingtalk_invalid_log_query');
  const source=query.get('source')??'gateway', rawLines=query.get('lines')??'100';
  if((source!=='gateway'&&source!=='core') || !/^\d+$/.test(rawLines))return dingtalkError(400,'dingtalk_invalid_log_query');
  const lines=Number(rawLines);
  if(!Number.isInteger(lines)||lines<1||lines>2000)return dingtalkError(400,'dingtalk_invalid_log_query');
  const target=registeredDingtalkConnection(id,options.root);
  try {
    const streams=readDingtalkLogStreams({
      file:target.file,root:target.root,logDir:options.logDir??fleetLogDir(),source,lines,
    });
    return {id,source,lines,streams,sandboxHint:(options.sandbox??detectSandboxContext)().inSandbox};
  }catch{return dingtalkError(409,'dingtalk_log_target_invalid');}
}
