import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleDingtalkConnectionsApi, type DingtalkApiContext } from './api.js';
import { dingtalkConnectionCount, DingtalkDashboardConfig } from './config.js';
import { DingtalkDashboardManager, type DingtalkDashboardManagerOptions } from './manager.js';
import { dingtalkDashboardLogs } from './logs.js';

/** Thin, lazy filesystem facade: constructing Dashboard must not read a
 * platform's configuration, spawn anything, or fail another platform's boot. */
export class DingtalkDashboard {
  private readonly manager:DingtalkDashboardManager;
  private readonly configuration:DingtalkDashboardConfig;
  constructor(private readonly options:DingtalkDashboardManagerOptions={}){
    this.manager=new DingtalkDashboardManager(options);
    this.configuration=new DingtalkDashboardConfig({root:options.root});
  }
  connectionCount():number{return dingtalkConnectionCount(this.options.root);}
  handleConnectionsApi(req:IncomingMessage,res:ServerResponse,url:URL,context:DingtalkApiContext):Promise<boolean>{
    return handleDingtalkConnectionsApi(req,res,url,context,{
      manager:this.manager,configuration:this.configuration,sandbox:this.options.sandbox,
      logs:(id,query)=>dingtalkDashboardLogs(id,query,this.options),
    });
  }
}
