import { applyLaunchSettingsFromIpc } from '../src/core/worker-lifecycle-seams.js';
import { afterEach, onTestFinished, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as registry from '../src/bot-registry.js';
import { parseCodexModelRoute } from '../src/core/codex-route-config.js';
import { rememberRoutedPin, routeMenu, scheduleRoute, stampRoute, workerRoute } from '../src/core/codex-model-route.js';
import { resolveSessionLaunchModel } from '../src/core/session-model.js';
import { codexRouteArgs } from '../src/services/codex-route-args.js';
import { authorizeSessionPinModel, defaultModelChoices, sessionModelPickerData } from '../src/im/lark/session-model-picker.js';

const app = 'cli_example';
const rule = {
  model: 'extra/model', provider: 'primary', port: 9123, excludeKeywords: ['OnCall'],
  excludeChats: ['alerts'], defaultChats: ['review'], defaultTasks: ['weekly'],
};

function fixture() {
  const users = ['operator'];
  const config = {
    larkAppId: app, cliId: 'codex' as const, backendType: 'tmux', codexRpcInput: false,
    customModelsOnly: true, customModels: ['base/a', 'base/b'], codexModelRoute: parseCodexModelRoute(rule),
  };
  vi.spyOn(registry, 'getBot').mockReturnValue({ config, resolvedAllowedUsers: users } as any);
  const session: any = {
    larkAppId: app, cliId: 'codex', chatType: 'group', creationSource: 'ordinary-feishu',
    chatId: 'normal', creatorOpenId: 'guest', sessionId: 'sid', status: 'active', scope: 'thread',
  };
  const ds: any = { session, larkAppId: app, chatId: session.chatId };
  return { users, config, session, ds, launch: () => resolveSessionLaunchModel(ds, config) };
}

afterEach(() => vi.restoreAllMocks());

it('separates the topic picker from the default and checks the operator again on resume', async () => {
  const { session, ds, launch, config, users } = fixture();
  expect(await defaultModelChoices(app)).toEqual(config.customModels);
  expect((await sessionModelPickerData(ds)).models).toEqual([...config.customModels, rule.model]);
  expect(launch()).toBeUndefined();
  expect(workerRoute(session)).toEqual({ model: rule.model, provider: rule.provider, port: rule.port });
  for (const [source, setBy] of [['topic-header', 'operator'], ['card', 'guest'], ['command', 'guest']]) {
    session.modelPin = { model: rule.model, source, setBy };
    expect(launch()).toBe('base/a');
  }
  for (const source of ['command', 'card']) {
    session.modelPin = { model: rule.model, source, setBy: 'operator' };
    expect(launch()).toBe(rule.model);
  }
  users.pop();
  expect(launch()).toBe('base/a');
  users.push('operator');
  session.modelPin.model = 'base/b';
  expect(launch()).toBe('base/b');
  delete session.modelPin;
  expect(launch()).toBeUndefined();
  session.chatId = 'review';
  expect(launch()).toBe(rule.model);
  const previous = await sessionModelPickerData(ds);
  stampRoute(session, '<user_message>ONCALL example</user_message>');
  expect(previous.canApply()).toBe(false);
  expect(authorizeSessionPinModel(ds, rule.model)).toBeTruthy();
  expect(launch()).toBeUndefined();
  expect(workerRoute(session)).toBeUndefined();
});

it('keeps direct-message and schedule eligibility independent', () => {
  const { session, launch } = fixture();
  session.chatType = 'p2p';
  expect(routeMenu(app, session)?.models).not.toContain(rule.model);
  session.creatorOpenId = 'operator';
  expect(routeMenu(app, session)?.models).toContain(rule.model);
  expect(launch()).toBeUndefined();
  session.creationSource = 'schedule';
  session.codexRouteTaskId = scheduleRoute(app, 'weekly', 'report');
  expect(launch()).toBe(rule.model);
  for (const [id, prompt] of [['weekly', 'oncall'], ['unknown', 'report']]) {
    session.codexRouteTaskId = scheduleRoute(app, id, prompt);
    expect(launch()).toBeUndefined();
    expect(workerRoute(session)).toBeUndefined();
  }
});

it('leaves unrelated backends and sessions untouched', () => {
  const { session, config } = fixture();
  for (const change of [
    { cliId: 'claude-code' }, { adoptedFrom: {} }, { existingAppServerEndpoint: 'ws://localhost' },
    { creationSource: 'http' }, { wrapperCli: 'wrapper' }, { sharedServer: {} }, { codexProfile: 'testing' },
    { cliLaunchSnapshot: { cliId: 'codex', wrapperCli: 'wrapper' } },
  ]) expect(routeMenu(app, { ...session, ...change })).toBeUndefined();
  expect(routeMenu(app, { ...session, chatId: 'alerts' })?.models).toEqual(config.customModels);
  config.codexRpcInput = true;
  expect(routeMenu(app, session)).toBeUndefined();
  config.codexRpcInput = false;
  config.codexModelRoute = undefined;
  expect(routeMenu(app, session)).toBeUndefined();
});

it('validates the opt-in route and keeps provider identity and credentials out of the switch', () => {
  for (const bad of [{ provider: 'x.y' }, { model: 'two words' }, { port: 0 }, { excludeChats: 'ignored' }]) {
    expect(() => parseCodexModelRoute({ ...rule, ...bad })).toThrow();
  }
  const dir = mkdtempSync(join(tmpdir(), 'codex-route-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const toml = 'model_provider="primary"\n[model_providers.primary]\nwire_api="responses"\nauth={command="cat",args=["primary.key"]}\n';
  writeFileSync(join(dir, 'config.toml'), toml);
  expect(() => codexRouteArgs(rule, dir)).toThrow();
  writeFileSync(join(dir, 'botmux-route.key'), 'dummy-value');
  writeFileSync(join(dir, 'botmux-route-models.json'), '{}');
  const args = codexRouteArgs(rule, dir);
  expect(args.join(' ')).toContain('model_providers.primary.base_url="http://127.0.0.1:9123/v1"');
  expect(args.join(' ')).not.toMatch(/model_provider=|dummy-value|primary.key/);
  writeFileSync(join(dir, 'config.toml'), toml + 'env_key="OTHER"\n');
  expect(() => codexRouteArgs(rule, dir)).toThrow();
});

it.each(['restart', 'message'] as const)('refreshes or revokes the gateway at respawn (%s)', type => {
  const { session, config, launch } = fixture();
  session.modelPin = { model: rule.model, source: 'command', setBy: 'operator', codexAlternate: true };
  const snapshot = { workingDir: '/tmp', model: launch(), codexModelRoute: workerRoute(session) };
  expect(snapshot.model).toBe(rule.model);
  config.codexModelRoute!.port = 1111;
  const refresh = () => applyLaunchSettingsFromIpc(snapshot, {
    type, model: launch() ?? null, codexModelRoute: workerRoute(session) ?? null,
  }, { parkedRespawnPending: true });
  refresh();
  expect(snapshot.codexModelRoute?.port).toBe(1111);
  config.codexModelRoute = undefined;
  refresh();
  expect(snapshot.codexModelRoute).toBeUndefined();
  expect(snapshot.model).toBeUndefined();
});

it('excludes an ordinary birth before the CLI freezes', () => {
  const { session, launch } = fixture();
  session.chatId = 'review';
  delete session.cliId;
  stampRoute(session, '<user_message>OnCall initial</user_message>');
  session.cliId = 'codex';
  expect(session.codexRouteExcluded).toBe(true);
  expect(launch()).toBeUndefined();
  stampRoute(session, 'later');
  expect(workerRoute(session)).toBeUndefined();
});

it('keeps legacy defaults, group choices and native overrides outside the picker', () => {
  const { config, session, launch } = fixture();
  Object.assign(config, { model: 'legacy/default' });
  expect(launch()).toBe('legacy/default');
  session.groupDefaultModels = { codex: { model: 'group/default' } };
  expect(launch()).toBe('group/default');
  session.cliSessionId = 'native';
  session.codexModelSelection = { nativeSessionId: 'native', override: 'native/choice' };
  session.modelPin = { model: 'base/b', source: 'card', setBy: 'operator' };
  expect(launch()).toBe('native/choice');
});

it('never falls back to the excluded gateway ID from a group preference', () => {
  const { session, launch } = fixture();
  session.groupDefaultModels = { codex: { model: rule.model } };
  session.modelPin = { model: rule.model, source: 'card', setBy: 'operator', codexAlternate: true };
  expect(launch()).toBe(rule.model);
  session.title = 'OnCall';
  expect(workerRoute(session)).toBeUndefined();
  expect(launch()).toBe('base/a');
});

it('recognizes a legacy pin after its first routed launch without rewriting the stored pin', () => {
  const { session, config, launch } = fixture();
  Object.assign(config, { model: 'legacy/default' });
  session.modelPin = Object.freeze({ model: rule.model, source: 'card', setBy: 'operator', setAt: '2026-01-01T00:00:00Z' });
  expect(launch()).toBe(rule.model);
  expect(rememberRoutedPin(session, launch())).toBe(true);
  config.codexModelRoute = undefined;
  expect(launch()).toBe('legacy/default');
  session.modelPin = { ...session.modelPin, setAt: '2026-01-02T00:00:00Z' };
  expect(launch()).toBe(rule.model);
});
