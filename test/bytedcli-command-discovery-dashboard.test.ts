import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import { expect, it } from 'vitest';
import { BytedcliCommandRuleEditor } from '../src/dashboard/web/bytedcli-command-rule-editor.js';
import { BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, type BytedcliCommandDiscovery } from '../src/core/bytedcli-command-discovery-protocol.js';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const discovered: BytedcliCommandDiscovery = {schema: BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, cliVersion: '0.199.0',
  path: ['new-service', 'inspect'], description: 'Inspect a resource', parameters: {flags: [{name: '--id', type: 'integer', required: true, min: 1}], positionals: []},
  warnings: [{code: 'short_alias', parameter: '--id'}]};
async function form(onDiscover: (path: readonly string[], signal: AbortSignal) => Promise<BytedcliCommandDiscovery>) {
  const saves: any[] = [];
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {renderer = TestRenderer.create(React.createElement(BytedcliCommandRuleEditor, {
    disabled: false, supported: true, declarationsSupported: true, discoverySupported: true, onDiscover,
    onSave: async (_previous: any, command: any) => {saves.push(command); return true;}, children: () => null,
  } as any));});
  const control = (action: string) => renderer.root.findByProps({'data-action': action});
  await act(async () => control('bytedcli-rule-add').props.onClick());
  const typePath = async (value: string) => act(async () => control('bytedcli-rule-command').props.onChange({currentTarget: {value}}));
  await typePath('new-service inspect');
  return {renderer, control, saves, typePath, close: () => act(async () => renderer.unmount())};
}
it('imports into the editable draft, resets effect for review and saves through the existing declaration path', async () => {
  const p = await form(async () => discovered);
  try {
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    await act(async () => p.control('bytedcli-rule-discover').props.onClick());
    expect(p.control('bytedcli-parameter-flag-0-name').props.value).toBe('--id');
    expect(p.control('bytedcli-parameter-flag-0-required').props.checked).toBe(true);
    expect(p.control('bytedcli-parameter-flag-0-min').props.value).toBe('1');
    expect(p.control('bytedcli-rule-effect').props.value).toBe('unknown');
    expect(p.control('bytedcli-rule-discovery-result').props.role).toBe('status');
    expect(p.saves).toEqual([]);
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toEqual([{path: discovered.path, rule: 'actor', parameters: discovered.parameters, effect: 'read'}]);
  } finally {await p.close();}
});
it('keeps manual draft parameters after failed native discovery', async () => {
  const p = await form(async () => {throw Error('command_not_found');});
  try {
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget: {value: '--manual'}}));
    await act(async () => p.control('bytedcli-rule-discover').props.onClick());
    expect(p.control('bytedcli-rule-discovery-error').props.role).toBe('alert');
    expect(p.control('bytedcli-parameter-flag-0-name').props.value).toBe('--manual');
    expect(p.control('bytedcli-rule-command').props.value).toBe('new-service inspect');
    expect(p.saves).toEqual([]);
  } finally {await p.close();}
});
it('preserves native enum values containing commas when the imported draft is saved', async () => {
  const parameters = {flags: [{name:'--label', type:'string' as const, choices:['a,b', 'plain']}], positionals:[]};
  const p = await form(async () => ({...discovered, parameters}));
  try {
    await act(async () => p.control('bytedcli-rule-discover').props.onClick());
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves[0].parameters).toEqual(parameters);
  } finally {await p.close();}
});
it('aborts discovery when the path changes and ignores a late response for the previous path', async () => {
  let finish!: (value: BytedcliCommandDiscovery) => void, signal!: AbortSignal;
  const pending = new Promise<BytedcliCommandDiscovery>(resolve => {finish = resolve;});
  const p = await form(async (_path, nextSignal) => {signal = nextSignal; return pending;});
  try {
    await act(async () => {void p.control('bytedcli-rule-discover').props.onClick();});
    expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
    await p.typePath('new-service future');
    expect(signal.aborted).toBe(true);
    await act(async () => finish(discovered));
    expect(p.renderer.root.findAllByProps({'data-action': 'bytedcli-rule-discovery-result'})).toHaveLength(0);
    expect(p.renderer.root.findAllByProps({'data-action': 'bytedcli-parameter-flag-0-name'})).toHaveLength(0);
    expect(p.control('bytedcli-rule-command').props.value).toBe('new-service future');
  } finally {await p.close();}
});
it('cancels a pending import without letting its late result populate a newly opened form', async () => {
  let finish!: (value: BytedcliCommandDiscovery) => void;
  const p = await form(async () => new Promise(resolve => {finish = resolve;}));
  try {
    await act(async () => {void p.control('bytedcli-rule-discover').props.onClick();});
    await act(async () => p.control('bytedcli-rule-cancel').props.onClick());
    await act(async () => p.control('bytedcli-rule-add').props.onClick());
    await act(async () => finish(discovered));
    expect(p.control('bytedcli-rule-command').props.value).toBe('');
    expect(p.control('bytedcli-rule-parameters').props.checked).toBe(false);
    expect(p.saves).toEqual([]);
  } finally {await p.close();}
});

it('persists an explicit unknown effect when switching read back to unknown, so a global read cannot win', async () => {
  const p = await form(async () => discovered);
  try {
    // A read/write classification requires a closed parameter schema.
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget: {value: '--id'}}));
    await act(async () => p.control('bytedcli-parameter-flag-0-type').props.onChange({currentTarget: {value: 'integer'}}));
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    expect(p.control('bytedcli-rule-save').props.disabled).toBe(false);
    // Switching back to unknown must keep an explicit unknown floor, not omit effect.
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'unknown'}}));
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    expect(p.saves[0]).toMatchObject({path: ['new-service', 'inspect'], effect: 'unknown'});
  } finally {await p.close();}
});

it('drops an imported read classification when the command path is changed afterward', async () => {
  const p = await form(async () => discovered);
  try {
    await act(async () => {void p.control('bytedcli-rule-discover').props.onClick();});
    expect(p.control('bytedcli-parameter-flag-0-name').props.value).toBe('--id');
    // Promote the imported draft to an explicit read classification.
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    // Now point the same form at a different command path.
    await p.typePath('other-service mutate');
    // The carried read must not survive the path change: save an explicit unknown.
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    expect(p.saves[0]).toMatchObject({path: ['other-service', 'mutate'], effect: 'unknown'});
    expect(p.saves[0]).not.toMatchObject({effect: 'read'});
  } finally {await p.close();}
});

it('resets a manually chosen read classification when a brand-new draft path is changed', async () => {
  // No import: build the declaration by hand, then change the path words.
  const p = await form(async () => discovered);
  try {
    await p.typePath('new-service inspect');
    // A closed (here empty) schema enables read/write; pick read manually.
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    // Change the path without ever running discovery.
    await p.typePath('other-service mutate');
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    expect(p.saves[0]).toMatchObject({path: ['other-service', 'mutate'], effect: 'unknown'});
    expect(p.saves[0]).not.toMatchObject({effect: 'read'});
  } finally {await p.close();}
});

it.each([
  ['an empty intermediate draft', (c: (s: string) => Promise<void>) => c('')],
  ['an invalid intermediate draft', (c: (s: string) => Promise<void>) => c('new-service *')],
])('still resets read when the path change passes through %s', async (_label, viaIntermediate) => {
  const p = await form(async () => discovered);
  try {
    await p.typePath('new-service inspect');
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    // Pass through an unparseable/empty draft, which momentarily loses `path`.
    await viaIntermediate(p.typePath);
    // Then land on a different valid command path.
    await p.typePath('other-service mutate');
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    expect(p.saves[0]).toMatchObject({path: ['other-service', 'mutate'], effect: 'unknown'});
    expect(p.saves[0]).not.toMatchObject({effect: 'read'});
  } finally {await p.close();}
});

it('resets read even when the path change happens while the parameter draft is invalid', async () => {
  const p = await form(async () => discovered);
  try {
    await p.typePath('new-service inspect');
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget: {value: '--id'}}));
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    // Add a second row with the same name: duplicate flags make the declaration
    // unparseable, so the outer draft momentarily carries no valid declaration.
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-1-name').props.onChange({currentTarget: {value: '--id'}}));
    expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
    // Change path while the draft is invalid. The latched substantial binding
    // still forces a reset: the editor remounts without the carried schema.
    await p.typePath('other-service mutate');
    expect(p.renderer.root.findAllByProps({'data-action': 'bytedcli-parameter-flag-0-name'})).toHaveLength(0);
    expect(p.control('bytedcli-rule-effect').props.value).toBe('unknown');
    // The new-path draft saves as an explicit unknown floor, never the old read.
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    expect(p.saves[0]).toMatchObject({path: ['other-service', 'mutate'], effect: 'unknown'});
    expect(p.saves[0]).not.toMatchObject({effect: 'read'});
  } finally {await p.close();}
});

it('resets a declaration that was invalid from the start once the path changes', async () => {
  // The declaration never parses successfully before the path moves: two rows
  // are both named --id, so no "ever substantial" latch can fire. A reset must
  // still happen purely because the command path changed.
  const p = await form(async () => discovered);
  try {
    await p.typePath('new-service inspect');
    await act(async () => p.control('bytedcli-rule-parameters').props.onChange({currentTarget: {checked: true}}));
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-add').props.onClick());
    await act(async () => p.control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget: {value: '--id'}}));
    await act(async () => p.control('bytedcli-parameter-flag-1-name').props.onChange({currentTarget: {value: '--id'}}));
    await act(async () => p.control('bytedcli-rule-effect').props.onChange({currentTarget: {value: 'read'}}));
    // Still invalid (duplicate flag), so save is blocked.
    expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
    // Move to a different path while it has never been valid.
    await p.typePath('other-service mutate');
    // Repair into the first valid declaration on the NEW path if a row remains.
    const remove = p.renderer.root.findAllByProps({'data-action': 'bytedcli-parameter-flag-1-remove'});
    if (remove.length) await act(async () => remove[0].props.onClick());
    await act(async () => p.control('bytedcli-rule-form').props.onSubmit({preventDefault() {}}));
    expect(p.saves).toHaveLength(1);
    // New path with a fresh unknown floor, never the read chosen for the old path.
    expect(p.saves[0]).toMatchObject({path: ['other-service', 'mutate'], effect: 'unknown'});
    expect(p.saves[0]).not.toMatchObject({effect: 'read'});
  } finally {await p.close();}
});
