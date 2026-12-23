import { expect, it } from 'vitest';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import { getBytedcliOperationCatalog } from '../src/core/bytedcli-operation-catalog.js';
import { bytedcliConfigCommands } from '../src/dashboard/web/bytedcli-config-model.js';

it('shows the same execution adapters as the runtime catalog for every configured command type',()=>{
  const registry=createBytedcliRegistrySeed();
  withBytedcliRegistrySync(registry,()=>{
    const catalog=getBytedcliOperationCatalog();
    for(const row of bytedcliConfigCommands(registry)) {
      expect(row.execution,row.id).toBe(catalog.find(entry=>entry.id===row.id)!.execution);
    }
  });
});

it('derives base execution from the declared effect rather than the command name',()=>{
  const registry=structuredClone(createBytedcliRegistrySeed()) as any;
  const entry=registry.grammar.entries.find((row:any)=>row.effect==='read');
  for(const effect of ['auth','help','read','write']) {
    entry.effect=effect;
    const rows=bytedcliConfigCommands(registry);
    expect(rows.find(row=>row.id===entry.id)!.execution).toBe(effect==='auth'||effect==='help'?'host-api':'audited-native');
    expect(rows.find(row=>row.id==='git.push')!.execution).toBe('host-git');
  }
});
