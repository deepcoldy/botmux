import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupDefaultModelsRow } from '../src/dashboard/web/group-default-models.js';
import { ModelPickerField, DropdownField } from '../src/dashboard/web/field-controls.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { setDefaultModelsForGroup, type GroupsActionDeps } from '../src/dashboard/groups-action-helpers.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());
function mockRequests(fail = false) {
  const writes: Array<{url: string; body: any}> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string); writes.push({url,body});
      return new Response(JSON.stringify(fail ? {ok:false,error:'offline'} : {ok:true,models:body}), {status:fail ? 503 : 200});
    }
    return new Response(JSON.stringify(url.includes('/models?')
      ? {models:['gpt-5.6-sol','custom-live'],source:'live',modelCapabilities:[{slug:'gpt-5.6-sol',serviceTiers:['priority','ultrafast']},{slug:'custom-live',serviceTiers:[]}]}
      : {options:[{id:'codex',label:'Codex',modelChoices:['static-model']}]}));
  }));
  return writes;
}
const props = {chatId:'oc_demo',appId:'app-a',botName:'Assistant',cliId:'codex',onSaved:async()=>undefined};
it('uses Agent CLI model candidates, saves effort and serviceTier, and never writes the CLI', async () => {
  const writes=mockRequests();let renderer!: TestRenderer.ReactTestRenderer;
  await act(async()=>{renderer=TestRenderer.create(React.createElement(GroupDefaultModelsRow,{...props,models:{'claude-code':'sonnet'}}));});
  expect(globalThis.fetch).toHaveBeenCalledWith('/api/cli-options/models?key=codex&bot=app-a');
  expect(renderer.root.findByType(ModelPickerField).props.options).toContain('custom-live');
  expect(renderer.root.findAllByType(ModelPickerField)).toHaveLength(1);
  const effortField = () => renderer.root.findByProps({ dataInput: 'group-app-a-effort' });
  const tierField = () => renderer.root.findByProps({ dataInput: 'group-app-a-service-tier' });
  await act(async()=>renderer.root.findByType(ModelPickerField).props.onChange('gpt-5.6-sol'));
  expect(effortField().props.options.map((o:any)=>o.value)).toContain('ultra');
  expect(tierField().props.options.map((o:any)=>o.value)).toEqual(['','default','priority','ultrafast']);
  await act(async()=>effortField().props.onChange('ultra'));
  await act(async()=>tierField().props.onChange('default'));
  await act(async()=>renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));
  expect(writes[0]).toEqual({url:'/api/groups/oc_demo/default-models/app-a',body:{'claude-code':'sonnet',codex:{model:'gpt-5.6-sol',reasoningEffort:'ultra',serviceTier:'default'}}});
  await act(async()=>tierField().props.onChange('priority'));
  await act(async()=>renderer.root.findByType(ModelPickerField).props.onChange('custom-live'));
  expect(tierField().props.value).toBe('');
  await act(async()=>renderer.root.findByType(ModelPickerField).props.onChange(''));
  expect(effortField().props.value).toBe('');
  await act(async()=>renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));
  expect(writes[1].body.codex).toEqual({model:''});
  await act(async()=>renderer.unmount());
});
it('preserves drafts across refresh/failure and follows a changed Agent CLI', async()=>{
  const writes=mockRequests(true);let renderer!: TestRenderer.ReactTestRenderer;
  await act(async()=>{renderer=TestRenderer.create(React.createElement(GroupDefaultModelsRow,props));});
  await act(async()=>renderer.root.findByType(ModelPickerField).props.onChange('draft'));
  await act(async()=>renderer.update(React.createElement(GroupDefaultModelsRow,{...props,models:{codex:'remote'}})));
  expect(renderer.root.findByType(ModelPickerField).props.value).toBe('draft');
  await act(async()=>renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));
  expect(renderer.root.findByProps({role:'status'}).children.join('')).toContain('offline');
  await act(async()=>renderer.update(React.createElement(GroupDefaultModelsRow,{...props,cliId:'claude-code',models:{'claude-code':'haiku'},disabled:true})));
  expect(renderer.root.findByType(ModelPickerField).props.value).toBe('haiku');
  expect(renderer.root.findByType(DropdownField).props.disabled).toBe(true);
  await act(async()=>renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));
  expect(writes).toHaveLength(1);
  await act(async()=>renderer.unmount());
});

it('proxies exact group/bot settings and invalidates the group cache only on success', async () => {
  const proxyToDaemon = vi.fn(async () => new Response(JSON.stringify({ ok: true, models: { codex: 'custom' } })));
  const invalidateGroups = vi.fn();
  const deps = { proxyToDaemon, invalidateGroups } as unknown as GroupsActionDeps;
  expect(await setDefaultModelsForGroup('oc_demo', 'app-a', '{"codex":"custom"}', deps)).toEqual({ status: 200, body: { ok: true, models: { codex: 'custom' } } });
  expect(proxyToDaemon).toHaveBeenCalledWith('app-a', '/api/group-default-models/oc_demo', expect.objectContaining({ method: 'PUT', body: '{"codex":"custom"}' }));
  expect(invalidateGroups).toHaveBeenCalledOnce();
  proxyToDaemon.mockResolvedValue(new Response('{"ok":false}', { status: 503 }));
  await setDefaultModelsForGroup('oc_demo', 'app-a', '{}', deps);
  expect(invalidateGroups).toHaveBeenCalledOnce();
});


it('offers Antigravity live models and saves only verified common effort levels', async () => {
  const writes = mockRequests();
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, {
    ...props, cliId: 'antigravity', models: { codex: 'keep-codex' },
  })); });
  expect(globalThis.fetch).toHaveBeenCalledWith('/api/cli-options/models?key=antigravity&bot=app-a');
  await act(async () => renderer.root.findByType(ModelPickerField).props.onChange('gemini-4-argon'));
  expect(renderer.root.findByType(DropdownField).props.options.map((o: { value: string }) => o.value)).toEqual(['', 'low', 'medium', 'high']);
  await act(async () => renderer.root.findByType(DropdownField).props.onChange('high'));
  await act(async () => renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  expect(writes[0].body).toEqual({ codex: 'keep-codex', antigravity: { model: 'gemini-4-argon', reasoningEffort: 'high' } });
  await act(async () => renderer.unmount());
});

it('does not offer standalone effort levels for an Antigravity tier model', async () => {
  mockRequests();
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, {
    ...props, cliId: 'antigravity', models: { codex: 'keep-codex' },
  })); });
  await act(async () => renderer.root.findByType(ModelPickerField).props.onChange('gemini-4-argon-high'));
  // A tier id encodes the level; no standalone effort is offered.
  expect(renderer.root.findByType(DropdownField).props.options.map((o: { value: string }) => o.value)).toEqual(['']);
  await act(async () => renderer.unmount());
});

it('R19: ModelPickerField strictCatalogue 时不把不在 options 的当前值插回（正对照：非严格保留回灌）', async () => {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ModelPickerField, {
      value: 'opus', onChange: () => undefined, options: ['custom-model'],
      dataInput: 'strict-model', ariaLabel: 'model', defaultLabel: '默认', customLabel: '自定义',
      strictCatalogue: true,
    }));
  });
  const strictValues = (renderer.root.findByType(DropdownMenu).props.options as Array<{ value: string }>).map(o => o.value);
  expect(strictValues).not.toContain('opus');
  expect(strictValues).toContain('custom-model');
  // R20：严格模式下连「自定义模型」入口也移除，选项恰为声明名单。
  expect(strictValues).toEqual(['custom-model']);
  await act(async () => renderer.unmount());

  let loose!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    loose = TestRenderer.create(React.createElement(ModelPickerField, {
      value: 'opus', onChange: () => undefined, options: ['custom-model'],
      dataInput: 'loose-model', ariaLabel: 'model', defaultLabel: '默认', customLabel: '自定义',
    }));
  });
  const looseValues = (loose.root.findByType(DropdownMenu).props.options as Array<{ value: string }>).map(o => o.value);
  expect(looseValues).toContain('opus');
  expect(looseValues).toContain('custom-model');
  await act(async () => loose.unmount());
});

it('R19: 群默认模型行把 API 的 claudePickerReplace 接到 strictCatalogue，replace 下不回灌 opus', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/models?')) {
      return new Response(JSON.stringify({ models: ['settings-model'], source: 'live', claudePickerReplace: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ options: [{ id: 'claude-code', label: 'Claude', modelChoices: [] }] }), { status: 200 });
  }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, {
      ...props, cliId: 'claude-code', models: { 'claude-code': 'opus' },
    }));
  });
  const picker = renderer.root.findByType(ModelPickerField);
  expect(picker.props.strictCatalogue).toBe(true);
  // 群行还有思考强度 DropdownField（同样渲染 DropdownMenu），在 ModelPickerField 子树内找。
  const values = (picker.findByType(DropdownMenu).props.options as Array<{ value: string }>).map(o => o.value);
  expect(values).not.toContain('opus');
  expect(values).toContain('settings-model');
  await act(async () => renderer.unmount());
});

it('Codex display_name 透传到群默认模型下拉，但选中与保存值仍是原始 slug', async () => {
  const fluxSlug = 'flux-7f7bb751-19f8-46ff-914d-7c393e2e19bb';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/models?')) {
      return new Response(JSON.stringify({
        models: ['gpt-5.5-2026-04-24', fluxSlug],
        source: 'live',
        modelCapabilities: [
          { slug: 'gpt-5.5-2026-04-24', displayName: 'GPT-5.5', serviceTiers: [] },
          { slug: fluxSlug, displayName: 'Flux 创意增强 Pro', serviceTiers: [] },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ options: [{ id: 'codex', label: 'Codex', modelChoices: [] }] }), { status: 200 });
  }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, { ...props }));
    await Promise.resolve();
  });
  const picker = renderer.root.findByType(ModelPickerField);
  expect(picker.props.modelLabels).toMatchObject({
    'gpt-5.5-2026-04-24': 'GPT-5.5',
    [fluxSlug]: 'Flux 创意增强 Pro',
  });
  const menu = picker.findByType(DropdownMenu);
  const fluxOption = (menu.props.options as Array<{ value: string; label: string }>)
    .find(o => o.value === fluxSlug);
  expect(fluxOption?.label).toBe('Flux 创意增强 Pro');
  await act(async () => menu.props.onChange(fluxSlug));
  expect(renderer.root.findByType(ModelPickerField).props.value).toBe(fluxSlug);
  await act(async () => renderer.unmount());
});

it('继承 Agent 模型芯片也用 display_name，缺标签时回退原始 slug', async () => {
  const fluxSlug = 'flux-7f7bb751-19f8-46ff-914d-7c393e2e19bb';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/models?')) {
      return new Response(JSON.stringify({
        models: [fluxSlug], source: 'live',
        modelCapabilities: [{ slug: fluxSlug, displayName: 'Flux 创意增强 Pro', serviceTiers: [] }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ options: [{ id: 'codex', label: 'Codex', modelChoices: [] }] }), { status: 200 });
  }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, { ...props, botModel: fluxSlug }));
    await Promise.resolve();
  });
  const picker = renderer.root.findByType(ModelPickerField);
  expect(picker.props.defaultLabel).toBe('继承 Agent 模型（Flux 创意增强 Pro）');
  expect(picker.props.defaultLabel).not.toContain(fluxSlug);
  await act(async () => renderer.unmount());
});

it('继承模型为 constructor/toString 等原型键且目录缺标签时，回退字面 slug 而非原型成员', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/models?')) {
      return new Response(JSON.stringify({
        models: ['gpt-live'], source: 'live',
        modelCapabilities: [{ slug: 'gpt-live', displayName: 'GPT Live', serviceTiers: [] }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ options: [{ id: 'codex', label: 'Codex', modelChoices: [] }] }), { status: 200 });
  }));
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(GroupDefaultModelsRow, { ...props, botModel: 'constructor' }));
    await Promise.resolve();
  });
  const label = renderer.root.findByType(ModelPickerField).props.defaultLabel as string;
  expect(label).toBe('继承 Agent 模型（constructor）');
  expect(label).not.toContain('function Object');
  await act(async () => renderer.unmount());
});
