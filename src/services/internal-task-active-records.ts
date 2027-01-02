/** Process-local active index rebuilt from durable records on startup and at a
 * low frequency. It is an optimization, never authority: every selected record
 * is reread, writes update it, and missing notifications heal on the next sweep. */
const indexes=new Map<string,{rebuiltAt:number;keys:Set<string>;revision?:string}>();

export function updateInternalActiveRecord(directory:string,key:string,active:boolean):void {
 const index=indexes.get(directory);if(!index)return;
 if(active)index.keys.add(key);else index.keys.delete(key);
}
export function listInternalActiveRecords<T>(input:{directory:string;scan:()=>T[];read:(key:string)=>T|undefined;
 revision?:()=>string|undefined;strong?:boolean;key:(record:T)=>string;active:(record:T)=>boolean;onError?:(key:string,error:unknown)=>void;now?:number;recoveryMs?:number}):T[]{
 const now=input.now??Date.now();let index=indexes.get(input.directory);
 const revision=input.revision?.();
 // An undefined revision means "cannot prove nothing changed", never a match.
 if(!index||input.strong && (revision===undefined||index.revision!==revision)||now<index.rebuiltAt||now-index.rebuiltAt>=(input.recoveryMs??300_000)){
  const records=input.scan();index={rebuiltAt:now,revision,keys:new Set(records.filter(input.active).map(input.key))};indexes.set(input.directory,index);
  return records.filter(input.active);
 }
 const records:T[]=[];
 for(const key of [...index.keys]){
  try{const record=input.read(key);if(!record||!input.active(record)){index.keys.delete(key);continue;}records.push(record);}
  catch(error){if(!input.onError)throw error;input.onError(key,error);}
 }
 return records;
}
