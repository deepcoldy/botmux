/** Metadata-only producer-host observation; no requests, paths or credentials. */
export interface InternalHostUsageSummary {
 schema:'botmux.internal-host-usage.v1';hostId:string;sessionId:string;nativeSessionId:string|null;
 snapshotAt:number;from:number|null;modelCalls:null;requestCoverage:'unknown';
 coverage:'ledger_observation_only'|'unavailable';
 observed:{records:number;inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheCreateTokens:number;costCny:number|null}|null;
}
export function validInternalHostUsageSummary(value:unknown):value is InternalHostUsageSummary {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;const p=value as Record<string,unknown>;
 if(Object.keys(p).some(k=>!['schema','hostId','sessionId','nativeSessionId','snapshotAt','from','modelCalls','requestCoverage','coverage','observed'].includes(k))
  ||p.schema!=='botmux.internal-host-usage.v1'||p.modelCalls!==null||p.requestCoverage!=='unknown'
  ||!['ledger_observation_only','unavailable'].includes(p.coverage as string)
  ||!['hostId','sessionId'].every(k=>typeof p[k]==='string'&&/^[A-Za-z0-9_.:-]{1,256}$/.test(p[k] as string))
  ||(p.nativeSessionId!==null&&(typeof p.nativeSessionId!=='string'||!/^[A-Za-z0-9_.:-]{1,256}$/.test(p.nativeSessionId)))
  ||!Number.isSafeInteger(p.snapshotAt)||Number(p.snapshotAt)<1
  ||(p.from!==null&&(!Number.isSafeInteger(p.from)||Number(p.from)<0||Number(p.from)>Number(p.snapshotAt))))return false;
 if(p.observed===null)return true;if(!p.observed||typeof p.observed!=='object'||Array.isArray(p.observed))return false;
 const o=p.observed as Record<string,unknown>;
 return Object.keys(o).every(k=>['records','inputTokens','outputTokens','cacheReadTokens','cacheCreateTokens','costCny'].includes(k))
  && ['records','inputTokens','outputTokens','cacheReadTokens','cacheCreateTokens'].every(k=>Number.isSafeInteger(o[k])&&Number(o[k])>=0)
  && Number(o.records)>0 && (o.costCny===null||(typeof o.costCny==='number'&&Number.isFinite(o.costCny)&&o.costCny>=0));
}
