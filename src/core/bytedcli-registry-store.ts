import { constants, closeSync, existsSync, fsyncSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { ensureBytedcliPrivateDirectory } from './bytedcli-broker-audit.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { BYTEDCLI_REGISTRY_MAX_BYTES, parseBytedcliCommandRegistry, bytedcliRegistryCatalog } from './bytedcli-command-registry.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';

export interface BytedcliRegistryVersion {
  readonly registry: BytedcliCommandRegistry;
  readonly revision: string;
  readonly createdAt: string;
  readonly migration: {readonly state:'migrated'|'configured';readonly source?:string};
}
export interface BytedcliRegistrySnapshot extends BytedcliRegistryVersion {
  readonly activationGeneration: number;
  readonly activationRevision: string;
}
export interface BytedcliRegistryHistoryEntry {
  readonly revision: string;
  /** Empty when the private version envelope cannot be safely read. */
  readonly createdAt: string;
  readonly valid: boolean;
}
interface Version extends BytedcliRegistryVersion { readonly schema:'botmux.bytedcli-registry-version.v1' }
interface Active { schema:'botmux.bytedcli-registry-active.v1';revision:string;generation?:number }
interface ActiveSnapshot { revision:string;generation:number;activationRevision:string }
/** Instance-scoped synchronous IO makes crash interleavings testable without module mocks. */
export interface BytedcliRegistryStoreIo {
  readonly openSync: typeof openSync;
  readonly writeFileSync: typeof writeFileSync;
  readonly fsyncSync: typeof fsyncSync;
  readonly renameSync: typeof renameSync;
  readonly unlinkSync: typeof unlinkSync;
  readonly withFileLockSync: typeof withFileLockSync;
}
const nodeRegistryStoreIo: BytedcliRegistryStoreIo = { openSync, writeFileSync, fsyncSync, renameSync, unlinkSync, withFileLockSync };
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validRevision=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function statOwned(path:string,maxBytes:number) {
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||(stat.mode&0o777)!==0o600
    ||process.getuid&&stat.uid!==process.getuid()||stat.size>maxBytes)throw new Error('unsafe_registry_file');
  return stat;
}
function readPrivate(path:string,maxBytes:number,io:BytedcliRegistryStoreIo,captureIdentity?:(identity:string)=>void):unknown {
  const observed=statOwned(path,maxBytes);
  const fd=io.openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const before=fstatSync(fd); if(!before.isFile()||before.size>maxBytes||before.nlink!==1||(before.mode&0o777)!==0o600
      ||process.getuid&&before.uid!==process.getuid()||before.ino!==observed.ino||before.dev!==observed.dev)throw new Error('unsafe_registry_file');
    const bytes=readFileSync(fd);const after=fstatSync(fd);
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||bytes.length!==before.size)throw new Error('registry_changed');
    captureIdentity?.(hash([after.dev,after.ino,after.size,after.mtimeMs,after.ctimeMs]));
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }finally{closeSync(fd);}
}
function syncDirectory(path:string,io:BytedcliRegistryStoreIo) {const fd=io.openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{io.fsyncSync(fd);}finally{closeSync(fd);}}
function writePrivate(path:string,value:unknown,io:BytedcliRegistryStoreIo) {
  const pending=join(dirname(path),'.'+randomUUID()+'.pending');
  const fd=io.openSync(pending,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{io.writeFileSync(fd,JSON.stringify(value)+'\n');io.fsyncSync(fd);}finally{closeSync(fd);}
  io.renameSync(pending,path);syncDirectory(dirname(path),io);
}
/** Candidates and active pointer share a private root; a committed pointer is last. */
export class BytedcliRegistryStore {
  private readonly cache=new Map<string,{identity:string;version:Version}>();
  readonly directory:string; readonly versions:string;readonly active:string;
  private readonly io:BytedcliRegistryStoreIo;
  constructor(readonly privateRoot:string,readonly seed:()=>BytedcliCommandRegistry,io:Partial<BytedcliRegistryStoreIo>={}) {
    this.io={...nodeRegistryStoreIo,...io};
    if(!isAbsolute(privateRoot)||resolve(privateRoot)!==privateRoot)throw new Error('unsafe_registry_root');
    this.directory=join(privateRoot,'registry');this.versions=join(this.directory,'versions');this.active=join(this.directory,'active.json');
  }
  private prepare() {
    ensureBytedcliPrivateDirectory(this.privateRoot,this.io.fsyncSync,this.io.openSync);
    ensureBytedcliPrivateDirectory(this.directory,this.io.fsyncSync,this.io.openSync);
    ensureBytedcliPrivateDirectory(this.versions,this.io.fsyncSync,this.io.openSync);
  }
  private locked<T>(work:()=>T):T {
    this.prepare();const before=lstatSync(this.directory),versions=lstatSync(this.versions);
    return this.io.withFileLockSync(this.active,()=>{
      this.prepare();const after=lstatSync(this.directory),currentVersions=lstatSync(this.versions);
      if(before.dev!==after.dev||before.ino!==after.ino||versions.dev!==currentVersions.dev||versions.ino!==currentVersions.ino)throw new Error('registry_changed');
      return work();
    },{maxWaitMs:2000});
  }
  private activeState():ActiveSnapshot|undefined {
    try{
      let identity='';const p=readPrivate(this.active,4096,this.io,value=>identity=value) as Active;
      const generation=p.generation===undefined?0:p.generation;
      if(p.schema!=='botmux.bytedcli-registry-active.v1'||!validRevision(p.revision)
        ||!Number.isSafeInteger(generation)||generation<0)throw new Error('invalid_registry_pointer');
      // The persistent generation survives reconstruction. File identity also
      // detects legacy writers or an operator restoring an older pointer.
      return {revision:p.revision,generation,activationRevision:hash([p.revision,generation,identity])};
    }
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e;}
  }
  private snapshot(active:ActiveSnapshot):BytedcliRegistrySnapshot {
    return Object.freeze({...this.version(active.revision),activationGeneration:active.generation,activationRevision:active.activationRevision});
  }
  private activate(revision:string,current?:ActiveSnapshot):ActiveSnapshot {
    const generation=(current?.generation??0)+1;
    if(!Number.isSafeInteger(generation))throw new Error('invalid_registry_pointer');
    writePrivate(this.active,{schema:'botmux.bytedcli-registry-active.v1',revision,generation},this.io);
    const published=this.activeState();
    if(!published||published.revision!==revision||published.generation!==generation)throw new Error('registry_changed');
    return published;
  }
  private assertActiveUnchanged(current:ActiveSnapshot):void {
    if(this.activeState()?.activationRevision!==current.activationRevision)throw new Error('config_changed');
  }
  private consumeCommittedBootstrap():void {
    const journal=join(this.directory,'bootstrap.json');
    if(!existsSync(journal)||!this.activeState())return;
    const row=readPrivate(journal,BYTEDCLI_REGISTRY_MAX_BYTES+4096,this.io) as Version;
    if(row.schema!=='botmux.bytedcli-registry-version.v1'||row.migration?.state!=='migrated'
      ||row.revision!==hash(parseBytedcliCommandRegistry(row.registry)))throw new Error('invalid_registry_bootstrap');
    this.io.unlinkSync(journal);syncDirectory(this.directory,this.io);
  }
  private version(revision:string):Version {
    if(!validRevision(revision))throw new Error('invalid_registry_revision');
    const file=join(this.versions,revision+'.json'),stat=statOwned(file,BYTEDCLI_REGISTRY_MAX_BYTES+4096);
    const identity=[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
    const cached=this.cache.get(revision);if(cached?.identity===identity)return cached.version;
    const raw=readPrivate(file,BYTEDCLI_REGISTRY_MAX_BYTES+4096,this.io) as Version;
    if(raw.schema!=='botmux.bytedcli-registry-version.v1'||raw.revision!==revision||typeof raw.createdAt!=='string'
      ||!['migrated','configured'].includes(raw.migration?.state))throw new Error('invalid_registry_version');
    const registry=parseBytedcliCommandRegistry(raw.registry);
    if(hash(registry)!==revision)throw new Error('invalid_registry_digest');
    const version=Object.freeze({...raw,registry});this.cache.set(revision,{identity,version});return version;
  }
  read():BytedcliRegistrySnapshot {
    this.prepare();let active=this.activeState();
    if(active&&existsSync(join(this.directory,'bootstrap.json')))this.locked(()=>{this.consumeCommittedBootstrap();active=this.activeState();});
    if(!active) {
      this.locked(()=>{
        active=this.activeState();if(active)return;
        const journal=join(this.directory,'bootstrap.json');
        let version:Version;
        if(existsSync(journal)){
          version=readPrivate(journal,BYTEDCLI_REGISTRY_MAX_BYTES+4096,this.io) as Version;
          const registry=parseBytedcliCommandRegistry(version.registry);
          if(version.schema!=='botmux.bytedcli-registry-version.v1'||version.revision!==hash(registry)||version.migration?.state!=='migrated')throw new Error('invalid_registry_bootstrap');
          version={...version,registry};
        }else{
          // A removed committed pointer is not an instruction to reset the host.
          if(readdirSync(this.versions).some(n=>/^[a-f0-9]{64}\.json$/.test(n)))throw new Error('registry_pointer_missing');
          const registry=parseBytedcliCommandRegistry(this.seed());
          version={schema:'botmux.bytedcli-registry-version.v1',registry,revision:hash(registry),createdAt:new Date().toISOString(),
            migration:{state:'migrated',source:'legacy-equivalent'}};
          writePrivate(journal,version,this.io);
        }
        writePrivate(join(this.versions,version.revision+'.json'),version,this.io);
        active=this.activate(version.revision);
        this.io.unlinkSync(journal);syncDirectory(this.directory,this.io);
      });
    }
    return this.snapshot(active!);
  }
  history():BytedcliRegistryHistoryEntry[] {this.prepare();return readdirSync(this.versions).filter(n=>/^[a-f0-9]{64}\.json$/.test(n)).map(n=>{
    const revision=n.slice(0,-5);
    try {
      const row=this.version(revision);return {revision,createdAt:row.createdAt,valid:true};
    } catch {
      // Historical content may no longer satisfy current validation. Keep its
      // identity visible without weakening active reads or rollback validation.
      let createdAt='';
      try {
        const row=readPrivate(join(this.versions,n),BYTEDCLI_REGISTRY_MAX_BYTES+4096,this.io) as Partial<Version>|null;
        if(row?.schema==='botmux.bytedcli-registry-version.v1'&&row.revision===revision
          &&typeof row.createdAt==='string'&&row.createdAt.length<=64&&Number.isFinite(Date.parse(row.createdAt)))createdAt=row.createdAt;
      } catch { /* Unsafe or unreadable history remains visible without metadata. */ }
      return {revision,createdAt,valid:false};
    }
  }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));}
  inspectVersion(revision:string):BytedcliRegistryVersion {this.prepare();return this.version(revision);}
  apply(raw:unknown,expectedRevision:string,beforeActivate?:()=>void,expectedActivationRevision?:string):BytedcliRegistrySnapshot {
    const registry=parseBytedcliCommandRegistry(raw);
    return this.locked(()=>{
      this.consumeCommittedBootstrap();
      const current=this.activeState();if(!current||current.revision!==expectedRevision
        ||expectedActivationRevision!==undefined&&current.activationRevision!==expectedActivationRevision)throw new Error('config_changed');
      const revision=hash(registry);if(revision===current.revision){beforeActivate?.();this.assertActiveUnchanged(current);return this.snapshot(current);}
      const version:Version={schema:'botmux.bytedcli-registry-version.v1',registry,revision,createdAt:new Date().toISOString(),migration:{state:'configured'}};
      const file=join(this.versions,revision+'.json');if(!existsSync(file))writePrivate(file,version,this.io);else this.version(revision);
      beforeActivate?.();
      this.assertActiveUnchanged(current);
      return this.snapshot(this.activate(revision,current));
    });
  }
  rollback(revision:string,expectedRevision:string,beforeActivate?:()=>void,expectedActivationRevision?:string):BytedcliRegistrySnapshot {
    return this.locked(()=>{this.consumeCommittedBootstrap();const current=this.activeState();
      if(!current||current.revision!==expectedRevision||expectedActivationRevision!==undefined&&current.activationRevision!==expectedActivationRevision)throw new Error('config_changed');
      this.version(revision);
      // Restoring the already-active content is a no-op activation, mirroring
      // apply(): do not rotate generation/identity and invalidate in-flight calls.
      if(revision===current.revision){beforeActivate?.();this.assertActiveUnchanged(current);return this.snapshot(current);}
      beforeActivate?.();this.assertActiveUnchanged(current);
      return this.snapshot(this.activate(revision,current));});
  }
}

export function compareBytedcliRegistries(before:BytedcliCommandRegistry,after:BytedcliCommandRegistry) {
  const old=new Map(bytedcliRegistryCatalog(before).map(r=>[r.id,r]));const next=new Map(bytedcliRegistryCatalog(after).map(r=>[r.id,r]));
  const changes:{kind:string;id:string;detail:string}[]=[];
  for(const [id,value] of old)if(!next.has(id))changes.push({kind:'removed',id,detail:'声明移除'});else if(JSON.stringify(value)!==JSON.stringify(next.get(id)))changes.push({kind:'changed',id,detail:'命令参数、分类或执行方式变化'});
  for(const id of next.keys())if(!old.has(id))changes.push({kind:'added',id,detail:'新增声明'});
  const business=new Map(before.business.map(r=>[r.id,r]));for(const r of after.business)if(business.has(r.id)&&JSON.stringify(business.get(r.id))!==JSON.stringify(r)&&!changes.some(c=>c.id===r.id))changes.push({kind:'changed',id:r.id,detail:'校验或参数约束变化'});
  const apis=new Map(before.apis.map(r=>[r.id,r]));for(const r of after.apis)if(apis.has(r.id)&&JSON.stringify(apis.get(r.id))!==JSON.stringify(r)&&!changes.some(c=>c.id===r.id))changes.push({kind:'changed',id:r.id,detail:'请求模板或输入约束变化'});
  if(JSON.stringify(before.custom??[])!==JSON.stringify(after.custom??[]))changes.push({kind:'changed',id:'custom',detail:'登记命令或机器人身份规则变化'});
  if(JSON.stringify(before.unmatched)!==JSON.stringify(after.unmatched))changes.push({kind:'changed',id:'unmatched',detail:'未匹配命令策略变化'});
  if(JSON.stringify(before.grammar)!==JSON.stringify(after.grammar))changes.push({kind:'changed',id:'grammar',detail:'基础命令、别名或参数校验变化'});
  if(before.cliVersion!==after.cliVersion||before.catalogVersion!==after.catalogVersion)changes.push({kind:'changed',id:'compatibility',detail:'CLI或目录兼容版本变化'});
  return changes;
}
