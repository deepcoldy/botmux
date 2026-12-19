import {describe,it,expect} from 'vitest';
import {snapshotDeploymentBotConfig,assertDeploymentBotConfigCurrent} from '../src/core/deployment-bot-config.js';

const input={path:'/fixture/bots.json',primaryAppId:'cli_primary',testAppId:'cli_test'};
const fixture=()=>[
  {larkAppId:'cli_primary',defaultOncall:{enabled:true,workingDir:'~/work'},allowedUsers:['owner@example.test'],
    oncallChats:[{chatId:'oc_existing',workingDir:'/chosen'}],defaultOncallAutoboundChats:['oc_tombstone']},
  {larkAppId:'cli_test',allowedUsers:['owner@example.test'],plugins:['fixture'],disabled:false},
  {larkAppId:'cli_other',model:'fixture'},
];
const binding=(bots:ReturnType<typeof fixture>)=>{
  bots[0]!.oncallChats!.push({chatId:'oc_new',workingDir:'~/work'});
  bots[0]!.defaultOncallAutoboundChats!.push('oc_new');return bots;
};

describe('deployment Bot configuration boundary',()=>{
  it('permits automatic additions without changing the captured snapshot, including repeated checks and atomic JSON formatting',()=>{
    const before=fixture(),snapshot=snapshotDeploymentBotConfig(before,input),next=binding(structuredClone(before));
    const current=JSON.parse(JSON.stringify(next,null,2));
    expect(()=>assertDeploymentBotConfigCurrent(snapshot,current,input)).not.toThrow();
    current[0].oncallChats.push({chatId:'oc_second',workingDir:'~/work'});
    current[0].defaultOncallAutoboundChats.push('oc_second');
    expect(()=>assertDeploymentBotConfigCurrent(snapshot,current,input)).not.toThrow();
    expect(snapshot).toEqual(before);expect(next[0]!.oncallChats).toHaveLength(2);
  });

  it.each([
    ['no matching tombstone',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncallAutoboundChats!.pop();}],
    ['unmatched tombstone',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncallAutoboundChats!.push('oc_unbound');}],
    ['equal-count mismatched tombstone',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncallAutoboundChats![1]='oc_unbound';}],
    ['manual directory',(b:ReturnType<typeof fixture>)=>{b[0]!.oncallChats![1]!.workingDir='/manual';}],
    ['changed existing directory',(b:ReturnType<typeof fixture>)=>{b[0]!.oncallChats![0]!.workingDir='/manual';}],
    ['removed existing binding',(b:ReturnType<typeof fixture>)=>{b[0]!.oncallChats!.shift();}],
    ['removed old tombstone',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncallAutoboundChats!.shift();}],
    ['reintroduced tombstoned group',(b:ReturnType<typeof fixture>)=>{b[0]!.oncallChats![1]!.chatId='oc_tombstone';}],
    ['duplicate chat',(b:ReturnType<typeof fixture>)=>{b[0]!.oncallChats!.push(b[0]!.oncallChats![1]!);}],
    ['duplicate tombstone',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncallAutoboundChats!.push('oc_new');}],
    ['primary permission',(b:ReturnType<typeof fixture>)=>{b[0]!.allowedUsers=['other@example.test'];}],
    ['test permission',(b:ReturnType<typeof fixture>)=>{b[1]!.allowedUsers=['other@example.test'];}],
    ['test disabled',(b:ReturnType<typeof fixture>)=>{b[1]!.disabled=true;}],
    ['test plugin',(b:ReturnType<typeof fixture>)=>{b[1]!.plugins=['other'];}],
    ['another Bot changed',(b:ReturnType<typeof fixture>)=>{b[2]!.model='other';}],
    ['primary default disabled',(b:ReturnType<typeof fixture>)=>{b[0]!.defaultOncall!.enabled=false;}],
    ['removed Bot',(b:ReturnType<typeof fixture>)=>{b.pop();}],
  ] as const)('rejects %s even when accompanied by a valid automatic addition',(_name,mutate)=>{
    const before=fixture(),next=binding(structuredClone(before));mutate(next);
    expect(()=>assertDeploymentBotConfigCurrent(snapshotDeploymentBotConfig(before,input),next,input)).toThrow();
  });

  it('requires enabled defaults and uniquely identified primary and test Bots',()=>{
    const before=fixture();before[0]!.defaultOncall!.enabled=false;
    expect(()=>assertDeploymentBotConfigCurrent(snapshotDeploymentBotConfig(before,input),binding(structuredClone(before)),input)).toThrow();
    for(const value of [{},[],[fixture()[0]], [...fixture(),fixture()[0]], [{larkAppId:'cli_test'},{}]])
      expect(()=>snapshotDeploymentBotConfig(value,input)).toThrow();
  });
});
