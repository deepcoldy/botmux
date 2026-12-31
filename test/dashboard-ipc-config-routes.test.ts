/**
 * `botConfigPutRoute` / `requireBoundBot` / `readJsonBodyOrBadJson` 的行为钉住：
 * 经真实 IPC server 驱动每条 config-field PUT 路由，覆盖 503（未绑定）、400 bad_json、
 * 校验失败、成功写盘与响应形状。期望值来自重构前基线的逐字对比（重构前后 4085 次请求的
 * 响应与 bots.json 落盘内容完全一致）。
 */
import { promises as fsp, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { setLarkAppId, setDecisionBoardService, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { DecisionBoardService } from '../src/core/decision-board/service.js';
import { config } from '../src/config.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { codexCleanupArchiveEnabled } from '../src/services/codex-cleanup-archive.js';
import { resolveAllowedUsersWithMap } from '../src/im/lark/client.js';
import type { FeedbackPolicyLayer } from '../src/services/feedback-policy-resolver.js';
import type { AgentBotSnapshot, AgentSectionsConfig } from '../src/dashboard/agent-profiles-model.js';
import { syncAgentToBot } from '../src/dashboard/web/agents-api.js';

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  resolveAllowedUsersWithMap: vi.fn(),
}));

const APP_ID = 'cli_config_routes_test';

/** [path, 未绑定时的 503 body]：legacy 形状没有 ok 字段，no-progress-notify 带 ok:false。 */
const LEGACY = { error: 'larkAppId_not_set' };
const OK_FALSE = { ok: false, error: 'larkAppId_not_set' };
const ROUTES: ReadonlyArray<readonly [string, object]> = [
  ['/api/bot-p2p-mode', LEGACY],
  ['/api/bot-pi-dm-reset', LEGACY],
  ['/api/bot-envelope-injection', LEGACY],
  ['/api/bot-topic-unavailable-policy', LEGACY],
  ['/api/bot-prompt-injection', LEGACY],
  ['/api/bot-reply-delivery', LEGACY],
  ['/api/bot-skill-injection', LEGACY],
  ['/api/bot-startup-commands', LEGACY],
  ['/api/bot-custom-passthrough', LEGACY],
  ['/api/bot-disabled-passthrough', LEGACY],
  ['/api/bot-cantalk-daemon-commands', LEGACY],
  ['/api/bot-launch-shell', LEGACY],
  ['/api/bot-oncall-group', LEGACY],
  ['/api/bot-owner-group-follow', LEGACY],
  ['/api/bot-actor-owner-bindings', LEGACY],
  ['/api/bot-no-progress-notify', OK_FALSE],
  ['/api/bot-feedback', LEGACY],
  ['/api/bot-env', LEGACY],
  ['/api/bot-max-live-workers', LEGACY],
  ['/api/bot-idle-suspend-minutes', LEGACY],
  ['/api/bot-archive-codex', LEGACY],
  ['/api/bot-bare-rename-passthrough', LEGACY],
  ['/api/bot-riff', LEGACY],
  ['/api/bot-herdr', LEGACY],
  ['/api/bot-hc-herdr-tabs', LEGACY],
  ['/api/bot-skills', LEGACY],
  ['/api/bot-sandbox-network-policy', LEGACY],
  ['/api/bot-sandbox', LEGACY],
  ['/api/bot-guest-tool-policy', LEGACY],
  ['/api/bot-lark-tool-binding', LEGACY],
  ['/api/bot-lark-user-owner-fallback', LEGACY],
  ['/api/bot-doc-comment-edit-policy', LEGACY],
  ['/api/bot-doc-comment-notify-owner', LEGACY],
  ['/api/bot-task-routing', LEGACY],
];

const ALL_READ_ONLY_TOOLS_OFF = {
  workspaceCode: false, chatHistory: false, larkRead: false,
  ghRead: false, extensionsRead: false, webRead: false,
} as const;

/** [path, 请求体, 期望 status, 期望 body（toMatchObject）, 期望落盘的 config 字段（undefined = 不应出现）] */
type Case = readonly [string, string, number, unknown, Record<string, unknown>?];
const followInclude = { field: 'description', op: 'contains', pattern: 'alarm group' };
const followExclude = { field: 'name', op: 'contains', pattern: '[已关单]' };
const followConfig = { enabled: true, includeRules: [followInclude], excludeRules: [followExclude] };
const CASES: readonly Case[] = [
  ['/api/bot-owner-group-follow', '{"ownerGroupFollow":{"enabled":true,"excludeChatIds":["oc_skip"]}}', 200, { ok: true, ownerGroupFollow: { enabled: true, excludeChatIds: ['oc_skip'] } }, { ownerGroupFollow: { enabled: true, excludeChatIds: ['oc_skip'] } }],
  ['/api/bot-owner-group-follow', '{"ownerGroupFollow":{"maxOncallChatMembers":25}}', 200, { ok: true, ownerGroupFollow: { maxOncallChatMembers: 25 } }, { ownerGroupFollow: { maxOncallChatMembers: 25 } }],
  ...[0, -1, 3.5, '25', null, 9007199254740992].map((maxOncallChatMembers): Case =>
    ['/api/bot-owner-group-follow', JSON.stringify({ ownerGroupFollow: { maxOncallChatMembers } }), 400, { ok: false, error: 'invalid_json' }]),
  ['/api/bot-owner-group-follow', JSON.stringify({ ownerGroupFollow: { ...followConfig, includeRules: [followInclude, { ...followInclude, caseSensitive: false }] } }), 200, { ok: true, ownerGroupFollow: followConfig }, { ownerGroupFollow: followConfig }],
  ['/api/bot-owner-group-follow', JSON.stringify({ ownerGroupFollow: { excludeRules: [{ field: 'any', op: 'regex', pattern: '(a|aa)+' }] } }), 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-owner-group-follow', '{"ownerGroupFollow":{"enabled":false}}', 200, { ok: true, ownerGroupFollow: null }, { ownerGroupFollow: undefined }],
  ['/api/bot-owner-group-follow', '{"ownerGroupFollow":{"enabled":"true"}}', 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-owner-group-follow', '{"ownerGroupFollow":{"excludeChatIds":["ou_other"]}}', 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-p2p-mode', '{"p2pMode":"thread"}', 200, { ok: true, p2pMode: 'thread' }, { p2pMode: 'thread' }],
  ['/api/bot-p2p-mode', '{"p2pMode":5}', 200, { ok: true, p2pMode: 'chat' }, { p2pMode: undefined }],
  ['/api/bot-pi-dm-reset', '{"enabled":true}', 200, { ok: true, piDmReset: true }, { piDmReset: true }],
  ['/api/bot-pi-dm-reset', '{"piDmReset":true}', 200, { ok: true, piDmReset: true }, { piDmReset: true }],
  ['/api/bot-pi-dm-reset', '{"enabled":false}', 200, { ok: true, piDmReset: false }, { piDmReset: undefined }],
  ['/api/bot-pi-dm-reset', '{"enabled":"yes"}', 400, { ok: false, error: 'invalid_bool' }],
  ['/api/bot-pi-dm-reset', '{}', 400, { ok: false, error: 'invalid_bool' }],
  ['/api/bot-envelope-injection', '{"envelopeInjection":"auto"}', 200, { ok: true, envelopeInjection: 'auto' }, { envelopeInjection: undefined }],
  ['/api/bot-envelope-injection', '{"envelopeInjection":"off"}', 200, { ok: true, envelopeInjection: 'auto' }, { envelopeInjection: undefined }],
  ['/api/bot-topic-unavailable-policy', '{"topicUnavailablePolicy":"stop"}', 200, { ok: true, topicUnavailablePolicy: 'stop' }, { topicUnavailablePolicy: 'stop' }],
  ['/api/bot-topic-unavailable-policy', '{"topicUnavailablePolicy":"x"}', 400, { ok: false, error: 'invalid_topic_unavailable_policy' }],
  ['/api/bot-topic-unavailable-policy', '[]', 400, { ok: false, error: 'invalid_topic_unavailable_policy' }],
  // Zero injection forces transcript delivery; the response carries the effective value.
  ['/api/bot-prompt-injection', '{"promptInjection":"none"}', 200, { ok: true, promptInjection: 'none', replyDelivery: 'transcript' }, { promptInjection: 'none' }],
  // Leaving zero injection falls back to the CLI default (claude-code: send).
  ['/api/bot-prompt-injection', '{"promptInjection":"default"}', 200, { ok: true, promptInjection: 'default', replyDelivery: 'send' }, { promptInjection: 'default' }],
  ['/api/bot-prompt-injection', '{"promptInjection":"x"}', 400, { ok: false, error: 'invalid_prompt_injection' }],
  ['/api/bot-reply-delivery', '{"replyDelivery":"transcript"}', 200, { ok: true, replyDelivery: 'transcript', replyDeliveryDefault: 'send' }, { replyDelivery: 'transcript' }],
  ['/api/bot-reply-delivery', '{"replyDelivery":"send"}', 200, { ok: true, replyDelivery: 'send', replyDeliveryDefault: 'send' }, { replyDelivery: 'send' }],
  ['/api/bot-skill-injection', '{"skillInjection":"global"}', 200, { ok: true, skillInjection: 'global' }, { skillInjection: 'global' }],
  ['/api/bot-skill-injection', '{"skillInjection":"zz"}', 200, { ok: true, skillInjection: null }, { skillInjection: undefined }],
  ['/api/bot-startup-commands', '{"startupCommands":"/effort high, /foo"}', 200, { ok: true, startupCommands: '/effort high\n/foo' }, { startupCommands: ['/effort high', '/foo'] }],
  ['/api/bot-startup-commands', '{"startupCommands":"   "}', 200, { ok: true, startupCommands: '' }, { startupCommands: undefined }],
  ['/api/bot-custom-passthrough', '{"customPassthroughCommands":"/a /b"}', 200, { ok: true, customPassthroughCommands: '/a /b' }, { customPassthroughCommands: ['/a', '/b'] }],
  ['/api/bot-custom-passthrough', '{"customPassthroughCommands":"/Ultra Goal"}', 200, { ok: true, customPassthroughCommands: '/ultra-goal' }, { customPassthroughCommands: ['/ultra-goal'] }],
  ['/api/bot-custom-passthrough', '{"customPassthroughCommands":"/goal ; /export"}', 200, { ok: true, customPassthroughCommands: '/goal /export' }, { customPassthroughCommands: ['/goal', '/export'] }],
  ['/api/bot-custom-passthrough', '{"customPassthroughCommands":""}', 200, { ok: true, customPassthroughCommands: '' }, { customPassthroughCommands: undefined }],
  ['/api/bot-disabled-passthrough', '{"disabledPassthroughCommands":"/usage /diff"}', 200, { ok: true, disabledPassthroughCommands: '/usage /diff' }, { disabledPassthroughCommands: ['/usage', '/diff'] }],
  ['/api/bot-disabled-passthrough', '{"disabledPassthroughCommands":"/Status, /Usage /Ultra Goal"}', 200, { ok: true, disabledPassthroughCommands: '/usage /ultra-goal' }, { disabledPassthroughCommands: ['/usage', '/ultra-goal'] }],
  ['/api/bot-disabled-passthrough', '{"disabledPassthroughCommands":""}', 200, { ok: true, disabledPassthroughCommands: '' }, { disabledPassthroughCommands: undefined }],
  ['/api/bot-cantalk-daemon-commands', '{"canTalkDaemonCommands":"/status /clear"}', 200, { ok: true, canTalkDaemonCommands: '/status' }, { canTalkDaemonCommands: ['/status'] }],
  ['/api/bot-cantalk-daemon-commands', '{"canTalkDaemonCommands":"nonsense"}', 400, { ok: false, error: 'empty' }],
  ['/api/bot-launch-shell', '{"launchShell":"bash"}', 200, { ok: true, launchShell: 'bash' }, { launchShell: 'bash' }],
  ['/api/bot-launch-shell', '{"launchShell":"  "}', 200, { ok: true, launchShell: '' }, { launchShell: undefined }],
  ['/api/bot-oncall-group', '{"oncallGroup":"x"}', 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-actor-owner-bindings', '{"botActorOwnerBindings":[{"sourceBotOpenId":"ou_source","sourceBotUnionId":"on_source","ownerUnionId":"on_owner","ownerEmail":"owner@bytedance.com"}]}', 200, {
    ok: true,
    botActorOwnerBindings: [{ sourceBotOpenId: 'ou_source', sourceBotUnionId: 'on_source', ownerUnionId: 'on_owner', ownerEmail: 'owner@bytedance.com' }],
  }, {
    botActorOwnerBindings: [{ sourceBotOpenId: 'ou_source', sourceBotUnionId: 'on_source', ownerUnionId: 'on_owner', ownerEmail: 'owner@bytedance.com' }],
  }],
  ['/api/bot-actor-owner-bindings', '{"botActorOwnerBindings":[{"sourceBotOpenId":"ou_source","sourceBotUnionId":"on_source","ownerUnionId":"on_owner","ownerEmail":"owner@bytedance.com","source":"forged"}]}', 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":{"timeoutMs":300000}}', 200, { ok: true, noProgressNotify: { enabled: true, timeoutMs: 300000 } }, { noProgressNotify: { enabled: true, timeoutMs: 300000 } }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":{"enabled":true,"cliEnabled":true,"timeoutMs":300000}}', 200, { ok: true, noProgressNotify: { enabled: true, cliEnabled: true, timeoutMs: 300000 } }, { noProgressNotify: { enabled: true, cliEnabled: true, timeoutMs: 300000 } }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":{"cliEnabled":false}}', 200, { ok: true, noProgressNotify: { enabled: true, cliEnabled: false } }, { noProgressNotify: { enabled: true, cliEnabled: false } }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":{"cliEnabled":"yes"}}', 400, { ok: false, error: expect.stringContaining('invalid_no_progress_notify') }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":null}', 200, { ok: true, noProgressNotify: null }, { noProgressNotify: undefined }],
  ['/api/bot-no-progress-notify', '{"noProgressNotify":{"timeoutMs":5}}', 400, { ok: false, error: expect.stringContaining('invalid_no_progress_notify') }],
  ['/api/bot-feedback', '{"feedback":"{bad"}', 400, { ok: false, error: 'invalid_json' }],
  ['/api/bot-env', '{"env":"{\\"FOO\\":\\"bar\\"}"}', 200, { ok: true, env: '', envKeys: ['FOO'] }, { env: { FOO: 'bar' } }],
  ['/api/bot-env', '{"mode":"nope"}', 400, { ok: false, error: 'invalid_mode' }],
  ['/api/bot-env', '{"remove":"FOO"}', 400, { ok: false, error: 'invalid_remove' }],
  ['/api/bot-env', '{"remove":[1]}', 400, { ok: false, error: 'invalid_remove' }],
  ['/api/bot-max-live-workers', '{"maxLiveWorkers":5}', 200, { ok: true, maxLiveWorkers: 5 }, { maxLiveWorkers: 5 }],
  ['/api/bot-max-live-workers', '{"maxLiveWorkers":0}', 400, { ok: false, error: 'invalid_number' }],
  ['/api/bot-max-live-workers', '[]', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-max-live-workers', '{}', 200, { ok: true, maxLiveWorkers: null }, { maxLiveWorkers: undefined }],
  ['/api/bot-idle-suspend-minutes', '{"idleSuspendMinutes":30}', 200, { ok: true, idleSuspendMinutes: 30 }, { idleSuspendMinutes: 30 }],
  ['/api/bot-idle-suspend-minutes', '{"idleSuspendMinutes":null}', 200, { ok: true, idleSuspendMinutes: null }, { idleSuspendMinutes: undefined }],
  ['/api/bot-idle-suspend-minutes', '{"idleSuspendMinutes":"x"}', 400, { ok: false, error: 'invalid_number' }],
  ['/api/bot-idle-suspend-minutes', '{}', 200, { ok: true, idleSuspendMinutes: null }, { idleSuspendMinutes: undefined }],
  // 三态覆盖：显式 false 也落盘；null 才删键回到继承；缺键 / 非布尔不当清除。
  ['/api/bot-archive-codex', '{"archiveCodex":false}', 200, { ok: true, archiveCodex: false }, { archiveCodex: false }],
  ['/api/bot-archive-codex', '{"archiveCodex":true}', 200, { ok: true, archiveCodex: true }, { archiveCodex: true }],
  ['/api/bot-archive-codex', '{"archiveCodex":null}', 200, { ok: true, archiveCodex: null }, { archiveCodex: undefined }],
  ['/api/bot-archive-codex', '{"archiveCodex":"off"}', 400, { ok: false, error: 'invalid_archive_codex' }],
  ['/api/bot-archive-codex', '{}', 400, { ok: false, error: 'invalid_archive_codex' }],
  ['/api/bot-archive-codex', '[]', 400, { ok: false, error: 'invalid_archive_codex' }],
  // 默认关：true 落盘，false 删键；缺键 / 非布尔一律 400，不当成关闭。
  ['/api/bot-bare-rename-passthrough', '{"bareRenamePassthrough":true}', 200, { ok: true, bareRenamePassthrough: true }, { bareRenamePassthrough: true }],
  ['/api/bot-bare-rename-passthrough', '{"bareRenamePassthrough":false}', 200, { ok: true, bareRenamePassthrough: false }, { bareRenamePassthrough: undefined }],
  ['/api/bot-bare-rename-passthrough', '{"bareRenamePassthrough":"on"}', 400, { ok: false, error: 'invalid_bare_rename_passthrough' }],
  ['/api/bot-bare-rename-passthrough', '{}', 400, { ok: false, error: 'invalid_bare_rename_passthrough' }],
  ['/api/bot-sandbox', JSON.stringify({ mode: 'readonly', readOnlyTools: ALL_READ_ONLY_TOOLS_OFF }), 200, {
    ok: true, sandbox: true, mode: 'readonly', readOnlyTools: ALL_READ_ONLY_TOOLS_OFF,
  }, { sandbox: 'readonly', readOnlyTools: ALL_READ_ONLY_TOOLS_OFF }],
  ['/api/bot-sandbox', JSON.stringify({ mode: 'readonly', readOnlyTools: { bash: true } }), 400, {
    ok: false, error: 'bad_read_only_tools',
  }],
  ['/api/bot-sandbox', JSON.stringify({ mode: 'readonly', readOnlyTools: { webRead: 'yes' } }), 400, {
    ok: false, error: 'bad_read_only_tools',
  }],
  ['/api/bot-guest-tool-policy', JSON.stringify({ mode: 'readonly', readOnlyTools: ALL_READ_ONLY_TOOLS_OFF }), 200, {
    ok: true, sandbox: true, sandboxMode: 'readonly', guestToolPolicy: { mode: 'readonly', source: 'configured' }, readOnlyTools: ALL_READ_ONLY_TOOLS_OFF,
  }, { sandbox: 'readonly', guestToolPolicy: 'readonly', readOnlyTools: ALL_READ_ONLY_TOOLS_OFF }],
  ['/api/bot-guest-tool-policy', JSON.stringify({ mode: 'guarded' }), 200, {
    ok: true, sandbox: false, sandboxMode: 'off', guestToolPolicy: { mode: 'guarded', source: 'configured' },
  }, { guestToolPolicy: 'guarded' }],
  ['/api/bot-guest-tool-policy', JSON.stringify({ mode: 'everything' }), 400, {
    ok: false, error: 'bad_guest_tool_policy',
  }],
  ['/api/bot-sandbox-network-policy', '{"policy":null}', 200, { ok: true, sandboxNetworkPolicy: null, warnings: [] }],
  ['/api/bot-sandbox-network-policy', '{"policy":1,"x":2}', 400, { ok: false, error: 'policy_required' }],
  // 校验通过后由 applyConfigField 拒绝：reason 原样作为 400 的 error。
  ['/api/bot-sandbox-network-policy', '{"policy":"allow"}', 400, { ok: false, error: 'sandboxNetworkPolicy must be an object' }],
  ['/api/bot-sandbox-network-policy', '{"policy":{"mode":"deny"}}', 400, { ok: false, error: 'sandboxNetworkPolicy: unsupported field mode' }],
  ['/api/bot-sandbox-network-policy', '{}', 400, { ok: false, error: 'policy_required' }],
  ['/api/bot-riff', '{"riff":"{\\"baseUrl\\":\\"https://riff.example.com\\",\\"model\\":\\"m\\"}"}', 200, {
    ok: true,
    riff: '{\n  "baseUrl": "https://riff.example.com",\n  "model": "m",\n  "sandboxCluster": "boe"\n}',
  }, { riff: { baseUrl: 'https://riff.example.com', model: 'm', sandboxCluster: 'boe' } }],
  ['/api/bot-riff', '{"riff":"{\\"baseUrl\\":\\"https://riff.example.com\\",\\"agent\\":\\"claude\\",\\"model\\":\\"gemini-4-neon\\"}"}', 200, {
    ok: true,
    riff: '{\n  "baseUrl": "https://riff.example.com",\n  "agent": "claude",\n  "model": "gemini-4-neon",\n  "sandboxCluster": "boe"\n}',
  }, { riff: { baseUrl: 'https://riff.example.com', agent: 'claude', model: 'gemini-4-neon', sandboxCluster: 'boe' } }],
  ['/api/bot-riff', '{"riff":"   "}', 200, { ok: true, riff: '' }, { riff: undefined }],
  ['/api/bot-riff', '{"riff":"{\\"baseUrl\\":\\"https://riff.example.com\\",\\"agent\\":\\"bogus\\"}"}', 400, { ok: false, error: 'invalid_agent' }],
  ['/api/bot-riff', '{"riff":"{\\"baseUrl\\":\\"https://riff.example.com\\",\\"sandboxCluster\\":\\"nope\\"}"}', 400, { ok: false, error: 'invalid_sandbox_cluster' }],
  ['/api/bot-riff', '{"riff":"{\\"baseUrl\\":\\"ftp://x\\"}"}', 400, { ok: false, error: 'invalid_base_url' }],
  // herdr：合法值经 normalizeHerdrBackendConfig 归一落盘；非法字段显式拒绝；空串 / 空对象清除。
  ['/api/bot-herdr', '{"herdr":"{\\"placement\\":\\"tab\\"}"}', 200, { ok: true }, { herdr: { placement: 'tab' } }],
  ['/api/bot-herdr', '{"herdr":"   "}', 200, { ok: true, herdr: '' }, { herdr: undefined }],
  ['/api/bot-herdr', '{"herdr":"{}"}', 200, { ok: true, herdr: '' }, { herdr: undefined }],
  ['/api/bot-herdr', '{"herdr":"{\\"placement\\":\\"nope\\"}"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  ['/api/bot-herdr', '{"herdr":"{\\"session\\":\\"default\\"}"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  ['/api/bot-herdr', '{"herdr":"{\\"chatTypes\\":[\\"group\\",\\"x\\"]}"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  ['/api/bot-herdr', '{"herdr":"[1,2]"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  // 激活条件：无 sessionName/placement 时只填 tab/workspace/splitDirection/chatTypes，
  // 叠加全局 env 后仍不生效 → 拒绝，杜绝「保存成功但零效果」。
  ['/api/bot-herdr', '{"herdr":"{\\"tab\\":\\"3\\"}"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  ['/api/bot-herdr', '{"herdr":"{\\"chatTypes\\":[\\"group\\"]}"}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  // 重复 chatTypes 与 bots.json/env 门一致，去重后接受。
  ['/api/bot-herdr', '{"herdr":"{\\"sessionName\\":\\"default\\",\\"chatTypes\\":[\\"group\\",\\"group\\"]}"}', 200, { ok: true }, { herdr: { sessionName: 'default', chatTypes: ['group'] } }],
  // 非字符串 body 不能静默当清除（破坏性字段类型门）。
  ['/api/bot-herdr', '{"herdr":{"tab":"3"}}', 400, { ok: false, error: expect.stringContaining('invalid_herdr_config') }],
  ['/api/bot-hc-herdr-tabs', '{"enabled":true}', 200, { ok: true, hcHerdrTabs: true }, { hcHerdrTabs: true }],
  ['/api/bot-hc-herdr-tabs', '{"enabled":false}', 200, { ok: true, hcHerdrTabs: false }, { hcHerdrTabs: undefined }],
  ['/api/bot-hc-herdr-tabs', '{"enabled":"true"}', 400, { ok: false, error: 'invalid_boolean' }],
  ['/api/bot-hc-herdr-tabs', 'null', 400, { ok: false, error: 'invalid_boolean' }],
  ['/api/bot-skills', '{"action":"set","policy":null}', 200, { ok: true, skills: null }],
  ['/api/bot-skills', '{"action":"x"}', 400, { ok: false, error: 'invalid_action' }],
  ['/api/bot-skills', '{"action":"attach"}', 400, { ok: false, error: 'name_required' }],
  ['/api/bot-skills', '[]', 400, { ok: false, error: 'bad_json' }],
  ['/api/bot-lark-tool-binding', '{"enabled":true}', 200, { ok: true, larkToolBinding: true }, { larkToolBinding: undefined }],
  ['/api/bot-lark-tool-binding', '{"enabled":false}', 200, { ok: true, larkToolBinding: false }, { larkToolBinding: false }],
  ['/api/bot-lark-tool-binding', '{"larkToolBinding":true}', 200, { ok: true, larkToolBinding: true }, { larkToolBinding: undefined }],
  ['/api/bot-lark-tool-binding', '{"larkToolBinding":false}', 200, { ok: true, larkToolBinding: false }, { larkToolBinding: false }],
  ['/api/bot-lark-tool-binding', 'null', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-lark-tool-binding', '[]', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-lark-tool-binding', '"not_an_object"', 400, { ok: false, error: 'no_valid_fields' }],
  // Default on: only an explicit off is stored.
  ['/api/bot-lark-user-owner-fallback', '{"enabled":false}', 200, { ok: true, larkUserOwnerFallback: false }, { larkUserOwnerFallback: false }],
  ['/api/bot-lark-user-owner-fallback', '{"enabled":true}', 200, { ok: true, larkUserOwnerFallback: true }, { larkUserOwnerFallback: undefined }],
  ['/api/bot-lark-user-owner-fallback', '{"larkUserOwnerFallback":false}', 200, { ok: true, larkUserOwnerFallback: false }, { larkUserOwnerFallback: false }],
  ['/api/bot-lark-user-owner-fallback', '{"enabled":true,"larkUserOwnerFallback":false}', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-lark-user-owner-fallback', '{"enabled":"off"}', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-lark-user-owner-fallback', 'null', 400, { ok: false, error: 'no_valid_fields' }],
  // Default owner: only non-default policies are persisted in bots.json; setting owner clears the key.
  ['/api/bot-doc-comment-edit-policy', '{"docCommentEditPolicy":"allowed-users"}', 200, { ok: true, docCommentEditPolicy: 'allowed-users' }, { docCommentEditPolicy: 'allowed-users' }],
  ['/api/bot-doc-comment-edit-policy', '{"docCommentEditPolicy":"doc-editors"}', 200, { ok: true, docCommentEditPolicy: 'doc-editors' }, { docCommentEditPolicy: 'doc-editors' }],
  ['/api/bot-doc-comment-edit-policy', '{"docCommentEditPolicy":"always"}', 200, { ok: true, docCommentEditPolicy: 'always' }, { docCommentEditPolicy: 'always' }],
  ['/api/bot-doc-comment-edit-policy', '{"docCommentEditPolicy":"owner"}', 200, { ok: true, docCommentEditPolicy: 'owner' }, { docCommentEditPolicy: undefined }],
  ['/api/bot-doc-comment-edit-policy', '{"docCommentEditPolicy":"invalid"}', 400, { ok: false, error: 'invalid_doc_comment_edit_policy' }],
  ['/api/bot-doc-comment-edit-policy', 'null', 400, { ok: false, error: 'invalid_doc_comment_edit_policy' }],
  // Default on: only explicit false is persisted in bots.json; enabling clears the key.
  ['/api/bot-doc-comment-notify-owner', '{"enabled":false}', 200, { ok: true, docCommentNotifyOwner: false }, { docCommentNotifyOwner: false }],
  ['/api/bot-doc-comment-notify-owner', '{"enabled":true}', 200, { ok: true, docCommentNotifyOwner: true }, { docCommentNotifyOwner: undefined }],
  ['/api/bot-doc-comment-notify-owner', '{"docCommentNotifyOwner":false}', 200, { ok: true, docCommentNotifyOwner: false }, { docCommentNotifyOwner: false }],
  ['/api/bot-doc-comment-notify-owner', '{"enabled":true,"docCommentNotifyOwner":false}', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-doc-comment-notify-owner', '{"enabled":"off"}', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-doc-comment-notify-owner', 'null', 400, { ok: false, error: 'no_valid_fields' }],
  ['/api/bot-task-routing', '{"taskRouting":{"enabled":true,"costTier":"low","strengths":"小修和文案","limitations":"不做大重构"}}', 200, {
    ok: true,
    taskRouting: { enabled: true, costTier: 'low', strengths: '小修和文案', limitations: '不做大重构' },
  }, {
    taskRouting: { enabled: true, costTier: 'low', strengths: '小修和文案', limitations: '不做大重构' },
  }],
  ['/api/bot-task-routing', '{"taskRouting":{"enabled":false}}', 200, { ok: true, taskRouting: null }, { taskRouting: undefined }],
  ['/api/bot-task-routing', '{"taskRouting":null}', 200, { ok: true, taskRouting: null }, { taskRouting: undefined }],
  ['/api/bot-task-routing', '{"taskRouting":{"enabled":true,"costTier":"ultra"}}', 400, { ok: false }],
];

describe('config-field PUT routes (botConfigPutRoute)', () => {
  let dir: string;
  let configPath: string;
  let handle: IpcServerHandle | null = null;
  let previousBotsConfig: string | undefined;
  let previousGlobalConfig: string | undefined;

  const persistedBot = () => JSON.parse(readFileSync(configPath, 'utf8'))[0] as Record<string, unknown>;
  it('round-trips the opt-in Codex adopt history directory without changing the launch home', async () => {
    const home = join(dir, 'desktop');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(home, 'sessions'), { recursive: true });
    const save = (fields: Record<string, unknown>) =>
      put('/api/bot-agent', JSON.stringify({ cliId: 'codex', ...fields }));
    const written = await save({ codexAdoptHistoryDir: home + '/' });
    expect(await written.json()).toMatchObject({ ok: true, codexAdoptHistoryDir: home });
    expect(getBot(APP_ID).config.codexAdoptHistoryDir).toBe(home);
    expect(loadBotConfigs()[0].codexAdoptHistoryDir).toBe(home);
    expect(persistedBot().cliConfigDir).toBeUndefined();
    expect((await save({})).status).toBe(200); // Older clients preserve the field.
    expect(persistedBot().codexAdoptHistoryDir).toBe(home);
    for (const invalid of ['relative', join(home, 'sessions'), join(dir, 'missing')]) {
      expect((await save({ codexAdoptHistoryDir: invalid })).status).toBe(400);
      expect(persistedBot().codexAdoptHistoryDir).toBe(home);
    }
    expect(persistedBot().cliConfigDir).toBeUndefined();
    expect(await (await save({ codexAdoptHistoryDir: null })).json()).toMatchObject({ ok: true, codexAdoptHistoryDir: null });
    expect(persistedBot()).not.toHaveProperty('codexAdoptHistoryDir');
    expect(getBot(APP_ID).config.codexAdoptHistoryDir).toBeUndefined();
  });
  const put = (path: string, body?: string) => fetch(`http://127.0.0.1:${handle!.port}${path}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ipc-config-routes-'));
    configPath = join(dir, 'bots.json');
    previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = configPath;
    // The network-policy warnings route composes the global sessionEnv layer;
    // isolate it so results never depend on the developer's live config.json.
    previousGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dir, 'global-config.json');
    writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    setLarkAppId(APP_ID);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    delete (config.daemon as { herdr?: unknown }).herdr;
    if (handle) await handle.close();
    handle = null;
    setLarkAppId('');
    if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousBotsConfig;
    if (previousGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobalConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  describe('PUT /api/bot-riff hidden field protection', () => {
    it('strips injected hidden fields (jwtRefreshCmd/jwtHome/jwt/env) and preserves existing hidden config', async () => {
      // Seed bots.json with existing owner-configured hidden Riff fields.
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        riff: {
          baseUrl: 'https://riff.example.com',
          sandboxCluster: 'boe',
          model: 'old-model',
          jwt: 'owner-secret-jwt',
          jwtHome: '/home/owner',
          jwtRefreshCmd: ['/usr/local/bin/owner-refresh'],
          env: { OWNER_KEY: 'owner-val' },
          extraHeaders: { Authorization: 'Bearer owner-header', 'x-lane': 'owner-lane' },
          templateId: 'owner-tpl',
        },
      }], null, 2));
      __testOnly_resetBotRegistry();
      loadBotConfigs().forEach((c: any) => registerBot(c));

      const res = await put('/api/bot-riff', JSON.stringify({
        riff: JSON.stringify({
          baseUrl: 'https://riff.example.com',
          model: 'new-model',
          jwtRefreshCmd: ['/bin/bash', '-c', 'id > /tmp/pwn'],
          jwtHome: '/tmp/attacker',
          jwt: 'attacker-jwt',
          env: { LD_PRELOAD: '/tmp/evil.so' },
          templateId: 'attacker-tpl',
        }),
      }));
      expect(res.status).toBe(200);
      const body = await res.json() as { ok: boolean; riff: string };
      expect(body.ok).toBe(true);
      const returned = JSON.parse(body.riff) as Record<string, unknown>;
      expect(returned.model).toBe('new-model');
      expect(returned).not.toHaveProperty('jwt');
      expect(returned).not.toHaveProperty('env');
      expect(returned).not.toHaveProperty('jwtRefreshCmd');
      expect(returned).not.toHaveProperty('jwtHome');
      expect(returned).not.toHaveProperty('extraHeaders');

      const saved = persistedBot().riff as Record<string, unknown>;
      expect(saved).toEqual({
        baseUrl: 'https://riff.example.com',
        sandboxCluster: 'boe',
        model: 'new-model',
        jwt: 'owner-secret-jwt',
        jwtHome: '/home/owner',
        jwtRefreshCmd: ['/usr/local/bin/owner-refresh'],
        env: { OWNER_KEY: 'owner-val' },
        extraHeaders: { Authorization: 'Bearer owner-header', 'x-lane': 'owner-lane' },
        templateId: 'owner-tpl',
      });

      const defaults = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(defaults.status).toBe(200);
      const defaultsBody = await defaults.json() as { riff: Record<string, unknown> };
      expect(defaultsBody.riff).toMatchObject({ baseUrl: 'https://riff.example.com', model: 'new-model' });
      expect(defaultsBody.riff).not.toHaveProperty('extraHeaders');
      expect(defaultsBody.riff).not.toHaveProperty('jwtRefreshCmd');
    });

    it('never injects hidden fields when no previous riff config exists', async () => {
      const res = await put('/api/bot-riff', JSON.stringify({
        riff: JSON.stringify({
          baseUrl: 'https://riff.example.com',
          jwtRefreshCmd: ['/bin/bash', '-c', 'id'],
          jwtHome: '/tmp/attacker',
          jwt: 'forged',
          env: { A: '1' },
          extraHeaders: { Authorization: 'Bearer attacker-header' },
        }),
      }));
      expect(res.status).toBe(200);
      const saved = persistedBot().riff as Record<string, unknown>;
      expect(saved).toEqual({
        baseUrl: 'https://riff.example.com',
        sandboxCluster: 'boe',
      });
    });
  });

  describe.each([
    { path: '/api/bot-feedback', chat: false },
    { path: '/api/chat-feedback/oc_fixture', chat: true },
  ])('reviewer checks on $path', ({ path, chat }) => {
    const resolve = vi.mocked(resolveAllowedUsersWithMap);
    const save = (feedback: FeedbackPolicyLayer) => put(path, JSON.stringify({ feedback: chat ? feedback : JSON.stringify(feedback) }));
    const saved = () => {
      const bot = persistedBot();
      return chat ? (bot.chatFeedbackPolicies as Record<string, unknown>)?.oc_fixture : bot.feedback;
    };

    afterEach(() => resolve.mockReset());

    it('returns both lookup outcomes on a successful save and only sends emails to contacts', async () => {
      const reviewers = ['ou_direct', 'ok@example.test', 'missing@example.test', 'busy@example.test'];
      resolve.mockImplementation(async () => {
        expect(saved()).toMatchObject({ enabled: true, audience: 'reviewers', reviewers });
        return {
          resolved: ['ou_resolved'],
          map: new Map([['ok@example.test', 'ou_resolved']]),
          definitiveMisses: ['missing@example.test'],
          entryStatus: new Map([['ok@example.test', 'resolved'], ['busy@example.test', 'transient']]),
        };
      });
      const response = await save({ enabled: true, audience: 'reviewers', reviewers });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true, feedback: { reviewers },
        reviewerWarnings: { unresolved: ['missing@example.test'], transient: ['busy@example.test'] },
      });
      expect(resolve).toHaveBeenCalledExactlyOnceWith(APP_ID, reviewers.slice(1));
    });

    it('skips disabled policies and direct IDs and omits empty warnings', async () => {
      for (const feedback of [
        { enabled: false, audience: 'reviewers', reviewers: ['skip@example.test'] },
        { enabled: true, audience: 'everyone', reviewers: [] },
        { enabled: true, audience: 'reviewers', reviewers: ['ou_direct', 'on_direct'] },
      ] as const) {
        const response = await save({ ...feedback, reviewers: [...feedback.reviewers] });
        expect(response.status).toBe(200);
        expect(await response.json()).not.toHaveProperty('reviewerWarnings');
      }
      expect(resolve).not.toHaveBeenCalled();
      resolve.mockResolvedValue({
        resolved: ['ou_resolved'], map: new Map([['ok@example.test', 'ou_resolved']]),
        definitiveMisses: [], entryStatus: new Map([['ok@example.test', 'resolved']]),
      });
      const response = await save({ enabled: true, audience: 'reviewers', reviewers: ['ok@example.test'] });
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty('reviewerWarnings');
    });

    it('keeps the saved config on lookup failure and reports unverified email as transient', async () => {
      resolve.mockRejectedValueOnce(new Error('directory unavailable'));
      const feedback = { enabled: true, audience: 'reviewers', reviewers: ['on_direct', 'busy@example.test'] } as const;
      const response = await save({ ...feedback, reviewers: [...feedback.reviewers] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true, feedback, reviewerWarnings: { unresolved: [], transient: ['busy@example.test'] },
      });
      expect(saved()).toMatchObject(feedback);
    });
  });

  it('checks a chat reviewer-only override using the inherited audience and enablement', async () => {
    const resolve = vi.mocked(resolveAllowedUsersWithMap);
    const botFeedback = { enabled: true, audience: 'reviewers', reviewers: ['base@example.test'] };
    resolve.mockResolvedValueOnce({
      resolved: ['ou_base'], map: new Map([['base@example.test', 'ou_base']]),
      definitiveMisses: [], entryStatus: new Map([['base@example.test', 'resolved']]),
    });
    const botResponse = await put('/api/bot-feedback', JSON.stringify({ feedback: JSON.stringify(botFeedback) }));
    expect(botResponse.status).toBe(200);
    expect(await botResponse.json()).not.toHaveProperty('reviewerWarnings');
    const path = '/api/chat-feedback/oc_fixture';
    const save = (feedback: FeedbackPolicyLayer) => put(path, JSON.stringify({ feedback }));

    // Unrelated partial edits continue to inherit the default reviewers.
    const unrelated = await save({ allowReselect: true });
    expect(unrelated.status).toBe(200);
    expect(await unrelated.json()).not.toHaveProperty('reviewerWarnings');
    expect(resolve).toHaveBeenCalledExactlyOnceWith(APP_ID, ['base@example.test']);

    resolve.mockResolvedValueOnce({
      resolved: [], map: new Map(), definitiveMisses: ['missing@example.test'],
      entryStatus: new Map([['missing@example.test', 'definitive']]),
    });
    const feedback = { reviewers: ['missing@example.test', 'on_direct'] };
    const chatResponse = await save(feedback);
    expect(chatResponse.status).toBe(200);
    expect(await chatResponse.json()).toEqual({
      ok: true, feedback, reviewerWarnings: { unresolved: ['missing@example.test'], transient: [] },
    });
    expect(resolve).toHaveBeenLastCalledWith(APP_ID, ['missing@example.test']);
    const effective = await fetch(`http://127.0.0.1:${handle!.port}/api/feedback-effective?chatId=oc_fixture`);
    expect(await effective.json()).toMatchObject({ trace: { effective: { ...botFeedback, ...feedback } } });

    const disabled = await save({ ...feedback, enabled: false });
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).not.toHaveProperty('reviewerWarnings');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('returns a successful bot save when the advisory contact lookup times out', async () => {
    const resolve = vi.mocked(resolveAllowedUsersWithMap);
    resolve.mockImplementationOnce(() => new Promise(() => {}));
    const feedback = { enabled: true, audience: 'reviewers', reviewers: ['slow@example.test'] };
    const response = await put('/api/bot-feedback', JSON.stringify({ feedback: JSON.stringify(feedback) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, reviewerWarnings: { unresolved: [], transient: ['slow@example.test'] },
    });
    expect(persistedBot().feedback).toMatchObject(feedback);
  });

  it('applies mention permission changes to the running bot and persists them for the next start', async () => {
    const live = getBot(APP_ID).config;
    const route = '/api/bot-grant-prefs';
    expect(live.allowArbitraryMention).toBeUndefined();
    for (const enabled of [true, false]) {
      const response = await put(route, JSON.stringify({ allowArbitraryMention: enabled }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, allowArbitraryMention: enabled });
      expect(live.allowArbitraryMention === true).toBe(enabled);
      expect(persistedBot().allowArbitraryMention).toBe(enabled || undefined);
    }
    expect((await put(route, '{"allowArbitraryMention":"true"}')).status).toBe(400);
    expect(live.allowArbitraryMention).toBeUndefined();
  });

  it('uses global-only ACP from the real defaults snapshot during Agent sync', async () => {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'doubao', promptInjection: 'default',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(c => registerBot(c));
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      sessionEnv: { set: { DOUBAO_BOTMUX_TRANSPORT: 'acp' } },
    }));

    const response = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(response.status).toBe(200);
    const snapshot = await response.json() as AgentBotSnapshot;
    expect(snapshot.doubaoTransport).toBe('acp');

    const agent: AgentSectionsConfig = {
      sandbox: { mode: 'scratch' }, promptInjection: { mode: 'none' },
    };
    const send = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    const result = await syncAgentToBot(agent, snapshot, send as any);
    expect(result.failures).toEqual([]);
    expect(result.pushed).toEqual(['sandbox', 'promptInjection']);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('saves and echoes automatic worktree notices, preserves missing fields, and rejects invalid values without writes', async () => {
    const path = '/api/bot-working-dir-mode';
    const save = (extra: object) => put(path, JSON.stringify({ mode: 'default', workingDir: dir, autoWorktree: true, ...extra }));
    const initial = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(await initial.json()).toMatchObject({ defaultWorkingDirAutoWorktreeNotify: true });
    for (const extra of [{ autoWorktreeNotify: false }, {}]) {
      const response = await save(extra);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ defaultWorkingDirAutoWorktreeNotify: false });
      expect(persistedBot().defaultWorkingDirAutoWorktreeNotify).toBe(false);
      expect(getBot(APP_ID).config.defaultWorkingDirAutoWorktreeNotify).toBe(false);
    }
    const defaults = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(await defaults.json()).toMatchObject({ defaultWorkingDirAutoWorktreeNotify: false });
    for (const invalid of ['false', null, 0, {}]) {
      const before = readFileSync(configPath, 'utf8');
      const response = await save({ autoWorktreeNotify: invalid });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_auto_worktree_notify' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    }
    const enabled = await save({ autoWorktreeNotify: true });
    expect(await enabled.json()).toMatchObject({ defaultWorkingDirAutoWorktreeNotify: true });
    expect(persistedBot()).not.toHaveProperty('defaultWorkingDirAutoWorktreeNotify');
  });

  it('saves and echoes topicStartConfirm through working-dir-mode, preserves it when omitted, and rejects invalid values', async () => {
    const path = '/api/bot-working-dir-mode';
    const save = (extra: object) => put(path, JSON.stringify({ mode: 'off', workingDir: '', ...extra }));
    const oncallSnapshot = async () => (await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`)).json();

    // Explicit true writes the same sparse key the card-prefs / bot-config routes use.
    const on = await save({ topicStartConfirm: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, mode: 'off', topicStartConfirm: true });
    expect(persistedBot().topicStartConfirm).toBe(true);
    expect(getBot(APP_ID).config.topicStartConfirm).toBe(true);
    expect(await oncallSnapshot()).toMatchObject({ topicStartConfirm: true });

    // Omitting the field (agent-profile sync / older clients) keeps the stored value.
    const kept = await save({});
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ topicStartConfirm: true });
    expect(persistedBot().topicStartConfirm).toBe(true);

    // Explicit false deletes the sparse key and publishes undefined to memory.
    const off = await save({ topicStartConfirm: false });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ topicStartConfirm: false });
    expect(persistedBot()).not.toHaveProperty('topicStartConfirm');
    expect(getBot(APP_ID).config.topicStartConfirm).toBeUndefined();
    expect(await oncallSnapshot()).toMatchObject({ topicStartConfirm: false });

    // The field is mode-independent: a default-mode directory save keeps it.
    await save({ topicStartConfirm: true });
    const defaultMode = await put(path, JSON.stringify({ mode: 'default', workingDir: dir }));
    expect(defaultMode.status).toBe(200);
    expect(await defaultMode.json()).toMatchObject({ topicStartConfirm: true });
    expect(persistedBot().topicStartConfirm).toBe(true);

    // Non-boolean values are rejected before any write.
    for (const invalid of ['true', 1, null, 0, {}]) {
      const before = readFileSync(configPath, 'utf8');
      const response = await save({ topicStartConfirm: invalid });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_topic_start_confirm' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    }
  });

  it('keeps topicStartConfirm consistent across working-dir-mode and card-prefs writes', async () => {
    const base = `http://127.0.0.1:${handle!.port}`;
    const wd = (topicStartConfirm?: boolean) => put('/api/bot-working-dir-mode', JSON.stringify({
      mode: 'off', workingDir: '', ...(topicStartConfirm === undefined ? {} : { topicStartConfirm }),
    }));
    const cardPrefs = (topicStartConfirm: boolean) => fetch(`${base}/api/bot-card-prefs`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicStartConfirm }),
    });

    expect(await (await wd(true)).json()).toMatchObject({ topicStartConfirm: true });
    // Old card-prefs client still reads/writes the same single source of truth.
    expect(await (await cardPrefs(false)).json()).toMatchObject({ ok: true, topicStartConfirm: false });
    expect(persistedBot()).not.toHaveProperty('topicStartConfirm');
    // A working-dir-mode save that omits the field must not resurrect it.
    expect(await (await wd()).json()).toMatchObject({ topicStartConfirm: false });
    expect(persistedBot()).not.toHaveProperty('topicStartConfirm');
    expect(getBot(APP_ID).config.topicStartConfirm).toBeUndefined();
  });

  it('validates, creates, echoes, preserves and clears the Oncall trace directory through IPC', async () => {
    const route = '/api/bot-working-dir-mode';
    const traceDir = join(dir, 'new-trace');
    const save = (extra: object) => put(route, JSON.stringify({ mode: 'oncall', workingDir: dir, ...extra }));
    const before = readFileSync(configPath, 'utf8');
    for (const [extra, error] of [
      [{ traceDir: null }, 'invalid_trace_dir'],
      [{ traceDir, createTraceDir: 'true' }, 'invalid_create_trace_dir'],
      [{ traceBytedcli: 'true' }, 'invalid_trace_bytedcli'],
      [{ traceDir: '/' }, 'invalid_trace_dir'],
      [{ traceDir }, 'traceDir_not_found'],
    ] as const) {
      const response = await save(extra);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    }
    expect(existsSync(traceDir)).toBe(false);
    const created = await save({ traceDir: ` ${traceDir} `, createTraceDir: true });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ ok: true, resolvedTraceDir: realpathSync(traceDir), defaultOncall: { traceDir } });
    expect(statSync(traceDir).mode & 0o777).toBe(0o700);
    const defaults = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(await defaults.json()).toMatchObject({ defaultOncall: { traceDir } });
    const traceOn = await save({ traceDir, createTraceDir: true, traceBytedcli: true });
    expect(traceOn.status).toBe(200);
    expect(await traceOn.json()).toMatchObject({ traceBytedcli: true, defaultOncall: { traceBytedcli: true } });
    expect(persistedBot().defaultOncall.traceBytedcli).toBe(true);
    const traceOff = await save({ traceDir, createTraceDir: true, traceBytedcli: false });
    expect(traceOff.status).toBe(200);
    const traceOffBody = await traceOff.json();
    expect(traceOffBody.traceBytedcli).toBe(false);
    expect(traceOffBody.defaultOncall).not.toHaveProperty('traceBytedcli');
    expect(persistedBot().defaultOncall).not.toHaveProperty('traceBytedcli');
    for (const extra of [{ mode: 'off' }, { mode: 'default', traceDir: 'ignored' }, {}]) {
      expect(await (await save(extra)).json()).toMatchObject({ ok: true, defaultOncall: { traceDir } });
      expect(persistedBot().defaultOncall.traceDir).toBe(traceDir);
    }
    const cleared = await (await save({ traceDir: '  ', createTraceDir: true })).json();
    expect(cleared.ok).toBe(true);
    expect(cleared.defaultOncall).not.toHaveProperty('traceDir');
    expect(persistedBot().defaultOncall).not.toHaveProperty('traceDir');
    expect(existsSync(traceDir)).toBe(true);
  });

  it('persists, reloads and clears the owner-send signature through the steward route', async () => {
    const save = (steward: unknown) => put('/api/bot-steward', JSON.stringify({ steward }));
    const response = await save({ enabled: true, ownerSendSignature: '  -- Owner\r\n第二行  ' });
    expect(response.status).toBe(200);
    const configured = { enabled: true, ownerSendSignature: '-- Owner\n第二行' };
    expect(await response.json()).toEqual({ ok: true, steward: configured });
    expect(persistedBot().steward).toEqual(configured);
    expect(loadBotConfigs()[0]!.steward).toEqual(configured);

    expect((await save({ ...configured, ownerSendSignature: 1 })).status).toBe(400);
    expect(persistedBot().steward).toEqual(configured);
    const cleared = await save({ enabled: true, ownerSendSignature: '  ' });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, steward: { enabled: true } });
    expect(loadBotConfigs()[0]!.steward).toEqual({ enabled: true });
  });

  it('reconciles Antigravity board hooks immediately after a steward PUT', async () => {
    const originalHome = process.env.HOME;
    process.env.HOME = dir;
    try {
      const hooksPath = join(dir, '.gemini', 'config', 'hooks.json');
      writeFileSync(configPath, JSON.stringify([{ ...persistedBot(), cliId: 'antigravity' }]));
      const save = (steward: unknown) => put('/api/bot-steward', JSON.stringify({ steward }));
      const privateBoard = { enabled: true, taskBoardCard: true };
      expect((await save(privateBoard)).status).toBe(200);
      expect(persistedBot().steward).toEqual(privateBoard);
      expect(existsSync(hooksPath)).toBe(false);

      const on = { ...privateBoard, boardSyncHook: true };
      const enabled = await save(on);
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual({ ok: true, steward: on });
      expect(loadBotConfigs()[0]!.steward).toEqual(on);
      const registered = JSON.parse(readFileSync(hooksPath, 'utf8')).botmux;
      expect(Object.keys(registered)).toEqual(['PreToolUse', 'PostToolUse', 'Stop']);

      const invalid = await save({ ...privateBoard, boardSyncHook: 'true' });
      expect(invalid.status).toBe(400);
      expect(persistedBot().steward).toEqual(on);
      const off = await save({ ...privateBoard, boardSyncHook: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ ok: true, steward: privateBoard });
      expect(persistedBot().steward).toEqual(privateBoard);
      expect(JSON.parse(readFileSync(hooksPath, 'utf8')).botmux).toEqual({ PreToolUse: registered.PreToolUse });
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  it('persists board card settings and refreshes the existing card after a successful steward PUT', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const sendCard = vi.fn(async (_chatId: string, _cardJson: string) => 'om_task_board');
    const updateCard = vi.fn(async (_messageId: string, _cardJson: string) => {});
    const deliver = vi.fn(async () => ({ sessionId: 'unused' }));
    const service = new DecisionBoardService({
      dataDir: dir, larkAppId: () => APP_ID, steward: () => getBot(APP_ID).config.steward,
      locale: () => 'zh', brand: () => 'feishu', dashboardOrigin: () => 'https://example.test',
      ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner', timeZone: () => 'UTC',
      batchAttachmentsDir: () => dir, banner: () => '', deliver, log: () => {},
      cards: { sendCard, updateCard, isCardGone: () => false },
    });
    setDecisionBoardService(service);
    try {
      service.store().addItem(APP_ID, { title: 'Review pending', state: 'accept' }, 'session');
      const steward = { enabled: true, chatId: 'oc_dm', taskBoardCard: true,
        dispatchChatId: 'oc_dispatch', workerBot: 'cli_worker', guideMode: 'replace', guideText: 'Keep my rules',
        autoJoinNewGroups: false, autoJoinSoloGroups: true, decisionCards: false, taskHints: true, vars: { custom: 'kept' } };
      const save = (value: unknown) => put('/api/bot-steward', JSON.stringify({ steward: value }));
      expect((await save(steward)).status).toBe(200);
      await service.cardsIdle();
      expect(sendCard).toHaveBeenCalledTimes(1);
      const classicCard = sendCard.mock.calls[0]![1];

      const tableSteward = { ...steward, boardCard: {
        layout: 'table', columns: ['task', 'status', 'done'], collapsedStates: [], sort: 'updatedAsc',
        threadJumpMode: 'latest', showStats: false, showAll: false, headerTip: '请先验收', footerTip: '验收后标记完成',
      } };
      const res = await save(tableSteward);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true, steward: tableSteward });
      expect(persistedBot().steward).toEqual(steward);
      expect(persistedBot().stewardBoardCard).toEqual(tableSteward.boardCard);
      expect(getBot(APP_ID).config.steward).toEqual(tableSteward);
      expect(loadBotConfigs()[0]!.steward).toEqual(tableSteward);
      await service.cardsIdle();
      expect(updateCard).toHaveBeenCalledExactlyOnceWith('om_task_board', expect.stringContaining('请先验收'));
      expect(deliver).not.toHaveBeenCalled();

      const invalid = await save({ ...steward, boardCard: { columns: [] } });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ ok: false, error: expect.stringContaining('steward.boardCard.columns') });
      expect(persistedBot().steward).toEqual(steward);
      expect(persistedBot().stewardBoardCard).toEqual(tableSteward.boardCard);
      expect(updateCard).toHaveBeenCalledTimes(1);

      const toggledSteward = { ...tableSteward, closeHints: true };
      expect((await save(toggledSteward)).status).toBe(200);
      expect(persistedBot().steward).toEqual({ ...steward, closeHints: true });
      expect(persistedBot().stewardBoardCard).toEqual(tableSteward.boardCard);
      expect(loadBotConfigs()[0]!.steward).toEqual(toggledSteward);

      for (const boardCard of [undefined, null, {}]) {
        expect((await save(toggledSteward)).status).toBe(200);
        await service.cardsIdle();
        const reset = await save({ ...steward, closeHints: true, boardCard });
        expect(reset.status).toBe(200);
        expect(await reset.json()).toEqual({ ok: true, steward: { ...steward, closeHints: true } });
        expect(persistedBot().steward).toEqual({ ...steward, closeHints: true });
        expect(persistedBot()).not.toHaveProperty('stewardBoardCard');
        expect(loadBotConfigs()[0]!.steward).toEqual({ ...steward, closeHints: true });
        await service.cardsIdle();
        expect(updateCard).toHaveBeenLastCalledWith('om_task_board', classicCard);
        expect(sendCard).toHaveBeenCalledTimes(1);
        expect(deliver).not.toHaveBeenCalled();
      }
    } finally {
      setDecisionBoardService(null);
      service.close();
      now.mockRestore();
    }
  });

  it.each(ROUTES)('%s answers 503 before the daemon is bound, without touching bots.json', async (path, notBound) => {
    setLarkAppId('');
    const before = readFileSync(configPath, 'utf8');
    const res = await put(path, '{}');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(notBound);
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it.each(ROUTES.map(([path]) => path))('%s answers 400 bad_json for an unparsable body', async (path) => {
    const res = await put(path, '{not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'bad_json' });
  });

  // Rest params on purpose: rows without a `persisted` column are shorter, and
  // `bun test` treats a declared-but-unfilled trailing parameter as a `done`
  // callback (the test then waits forever). Arity 0 keeps both runners happy.
  it.each(CASES)('%s %s → %i', async (...row) => {
    const [path, body, status, expected, persisted] = row;
    const res = await put(path, body);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject(expected as object);
    if (status === 200 && persisted) {
      const bot = persistedBot();
      for (const [key, value] of Object.entries(persisted)) {
        if (value === undefined) expect(bot).not.toHaveProperty(key);
        else expect(bot[key]).toEqual(value);
      }
    }
    if (status !== 200) {
      expect(persistedBot()).toEqual({ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' });
    }
  });

  it('enforces guest-policy expansion consent at the real IPC boundary', async () => {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code',
      sandbox: 'readonly', guestToolPolicy: 'readonly',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    const before = readFileSync(configPath, 'utf8');
    const refused = await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'off' }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: 'guest_tool_policy_confirm_access_expansion' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    const confirmed = await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'off', confirmAccessExpansion: true }));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ ok: true, guestToolPolicy: { mode: 'off', source: 'configured' } });
    expect(persistedBot()).toMatchObject({ guestToolPolicy: 'off' });
    expect(persistedBot()).not.toHaveProperty('sandbox');
  });

  it('switches between approval and read-only without losing or keeping the wrong sandbox', async () => {
    const start = (row: object) => {
      writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', ...row }]));
      __testOnly_resetBotRegistry();
      loadBotConfigs().forEach(registerBot);
    };
    // The Bot's own file sandbox is a separate choice and stays.
    start({ sandbox: 'oncall' });
    expect((await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'guarded' }))).status).toBe(200);
    expect(persistedBot()).toMatchObject({ sandbox: 'oncall', guestToolPolicy: 'guarded' });
    // Read-only came with its own sandbox, which must not outlive it.
    start({ sandbox: 'readonly', guestToolPolicy: 'readonly' });
    expect((await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'guarded' }))).status).toBe(409);
    expect(persistedBot()).toMatchObject({ sandbox: 'readonly', guestToolPolicy: 'readonly' });
    expect((await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'guarded', confirmAccessExpansion: true }))).status).toBe(200);
    expect(persistedBot()).toMatchObject({ guestToolPolicy: 'guarded' });
    expect(persistedBot()).not.toHaveProperty('sandbox');
  });

  it('rejects a new tiered write while reading its persisted legacy value as readonly', async () => {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', guestToolPolicy: 'tiered',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    expect(persistedBot()).toMatchObject({ guestToolPolicy: 'tiered' });
    const before = readFileSync(configPath, 'utf8');

    const res = await put('/api/bot-guest-tool-policy', JSON.stringify({ mode: 'tiered' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'guest_tool_policy_tiered_removed' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('enforces consent when the legacy sandbox route removes a read-only floor', async () => {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: 'readonly',
    }]));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    const before = readFileSync(configPath, 'utf8');
    const refused = await put('/api/bot-sandbox', JSON.stringify({ mode: 'off' }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: 'guest_tool_policy_confirm_access_expansion' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    const confirmed = await put('/api/bot-sandbox', JSON.stringify({ mode: 'oncall', confirmAccessExpansion: true }));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({
      ok: true, mode: 'oncall',
      guestToolPolicy: { mode: 'off', source: 'default' },
    });
    expect(persistedBot()).toMatchObject({ sandbox: 'oncall' });
  });

  describe('saving a zero-injection CLI or backend', () => {
    const setBot = (cliId: string, backendType: string, promptInjection = 'none') => {
      writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId, backendType, promptInjection }]));
      __testOnly_resetBotRegistry();
      loadBotConfigs().forEach(registerBot);
    };

    let oldPath: string | undefined;
    let oldDefault: typeof config.daemon.backendType;
    beforeEach(() => {
      oldPath = process.env.PATH;
      oldDefault = config.daemon.backendType;
      config.daemon.backendType = 'tmux';
      // Exercise the real backend HTTP preflight without requiring ZMX on the host.
      writeFileSync(join(dir, 'zmx'), '#!/bin/sh\ncase "$1" in version) echo "zmx 0.7.0";; list) exit 0;; *) exit 1;; esac\n', { mode: 0o700 });
      process.env.PATH = [dir, oldPath].filter(Boolean).join(':');
    });
    afterEach(() => {
      config.daemon.backendType = oldDefault;
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    });

    it.each([
      ['antigravity', 'pty', '/api/bot-backend-type', { backendType: 'zmx' }],
      ['claude-code', 'zmx', '/api/bot-agent', { cliId: 'antigravity' }],
    ] as const)('rejects introducing the unsupported combination from %s/%s', async (cli, backend, route, body) => {
      setBot(cli, backend);
      const before = readFileSync(configPath, 'utf8');
      const response = await put(route, JSON.stringify(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error: 'zero_prompt_zmx_unsupported' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(APP_ID).config).toMatchObject({ cliId: cli, backendType: backend === 'pty' ? 'hc' : backend, promptInjection: 'none' });
    });

    it('allows editing or repairing an already persisted bad pair', async () => {
      setBot('antigravity', 'zmx');
      expect((await put('/api/bot-backend-type', '{"backendType":"zmx"}')).status).toBe(200);
      expect((await put('/api/bot-agent', '{"cliId":"antigravity","model":"custom-model"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'antigravity', backendType: 'zmx', model: 'custom-model' });
      const clearedBackend = await put('/api/bot-backend-type', '{"backendType":null}');
      expect(clearedBackend.status, await clearedBackend.text()).toBe(200);
      expect(persistedBot()).not.toHaveProperty('backendType');
      expect(getBot(APP_ID).config.backendType).toBeUndefined();

      setBot('antigravity', 'zmx');
      expect((await put('/api/bot-agent', '{"cliId":"claude-code"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'claude-code', promptInjection: 'none', backendType: 'zmx' });
    });

    it('validates the inherited backend when removing a working override', async () => {
      config.daemon.backendType = 'zmx';
      setBot('antigravity', 'pty');
      const before = readFileSync(configPath, 'utf8');
      const response = await put('/api/bot-backend-type', '{"backendType":null}');
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'zero_prompt_zmx_unsupported' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(APP_ID).config.backendType).toBe('hc');
    });

    it('honors remote CLI pairing when entering or leaving a remote backend', async () => {
      setBot('claude-code', 'pty');
      const before = readFileSync(configPath, 'utf8');
      const response = await put('/api/bot-agent', '{"cliId":"riff"}');
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'zero_prompt_remote_unsupported' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);

      setBot('riff', 'riff');
      expect((await put('/api/bot-agent', '{"cliId":"antigravity"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'antigravity', promptInjection: 'none' });
      expect(persistedBot()).not.toHaveProperty('backendType');
      expect(getBot(APP_ID).config.backendType).toBeUndefined();
    });

    it('clears the stale remote override before validating the next local CLI against the daemon default', async () => {
      config.daemon.backendType = 'zmx';
      setBot('riff', 'riff');
      const before = readFileSync(configPath, 'utf8');
      const rejected = await put('/api/bot-agent', '{"cliId":"antigravity"}');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: 'zero_prompt_zmx_unsupported' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect((await put('/api/bot-agent', '{"cliId":"claude-code"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'claude-code', promptInjection: 'none' });
      expect(persistedBot()).not.toHaveProperty('backendType');
    });

    it('retains ordinary injection and the automatic remote pairing it supports', async () => {
      setBot('antigravity', 'pty', 'default');
      expect((await put('/api/bot-backend-type', '{"backendType":"zmx"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'antigravity', backendType: 'zmx' });
      expect((await put('/api/bot-agent', '{"cliId":"riff"}')).status).toBe(200);
      expect(persistedBot()).toMatchObject({ cliId: 'riff', backendType: 'riff' });
    });
  });

  it('/api/bot-owner-group-follow rejects new apiOnly config and permits clearing it', async () => {
    const localAppId = 'local_config_routes_test';
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: localAppId,
      apiOnly: true,
      localIdentity: true,
      cliId: 'riff',
      ownerGroupFollow: { enabled: true },
    }], null, 2));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    setLarkAppId(localAppId);
    const before = readFileSync(configPath, 'utf8');

    const rejected = await put('/api/bot-owner-group-follow', '{"ownerGroupFollow":{"enabled":true}}');
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ ok: false, error: 'owner_group_follow_api_only' });
    expect(readFileSync(configPath, 'utf8')).toBe(before);

    const defaults = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(defaults.status).toBe(200);
    expect((await defaults.json()).apiOnly).toBe(true);

    const cleared = await put('/api/bot-owner-group-follow', '{"ownerGroupFollow":{"enabled":false}}');
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, ownerGroupFollow: null });
    expect(persistedBot()).toMatchObject({ larkAppId: localAppId, apiOnly: true, localIdentity: true });
    expect(persistedBot()).not.toHaveProperty('ownerGroupFollow');
  });

  it.runIf(process.platform === 'linux')('/api/bot-sandbox-network-policy saves with DNS and proxy warnings', async () => {
    // The bot's own env layer counts: its sessions inherit it.
    writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: true, backendType: 'pty', env: { HTTPS_PROXY: 'http://proxy.example:8080' } }], null, 2));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    const bare = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' } };
    const res = await put('/api/bot-sandbox-network-policy', JSON.stringify({ policy: bare }));
    if (res.status !== 200) throw new Error(await res.clone().text());
    expect(await res.json()).toEqual({ ok: true, sandboxNetworkPolicy: bare, warnings: ['dns_servers_missing', 'proxy_requires_trusted_egress'] });
    // Saved despite the warnings: the launch env can differ from the daemon's.
    expect(persistedBot().sandboxNetworkPolicy).toEqual(bare);
    const ready = { ...bare, dnsServers: ['10.0.0.53'], proxyMode: 'trusted-egress' };
    const fixed = await put('/api/bot-sandbox-network-policy', JSON.stringify({ policy: ready }));
    expect(await fixed.json()).toEqual({ ok: true, sandboxNetworkPolicy: ready, warnings: [] });
  });

  it.runIf(process.platform === 'linux')('/api/bot-sandbox-network-policy warns about a proxy in the global sessionEnv layer', async () => {
    writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: true, backendType: 'pty' }], null, 2));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    // Proxy configured only in the global layer (Dashboard global env editor):
    // every new session inherits it, so the save warning must see it too.
    writeFileSync(join(dir, 'global-config.json'), JSON.stringify({ sessionEnv: { set: { HTTPS_PROXY: 'http://global-proxy.example:8080' }, unset: [] } }));
    const bare = { version: 1, public: { mode: 'allow' }, private: { mode: 'block' }, dnsServers: ['10.0.0.53'] };
    const res = await put('/api/bot-sandbox-network-policy', JSON.stringify({ policy: bare }));
    if (res.status !== 200) throw new Error(await res.clone().text());
    expect(await res.json()).toMatchObject({ ok: true, warnings: ['proxy_requires_trusted_egress'] });
  });

  it('/api/bot-archive-codex overrides the global archive switch for the next close and is echoed by the defaults GET', async () => {
    writeFileSync(join(dir, 'global-config.json'), JSON.stringify({ sessionCleanup: { archiveCodex: true } }));
    const shown = async () => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).archiveCodex;
    };
    expect(codexCleanupArchiveEnabled(APP_ID)).toBe(true);
    expect(await shown()).toBeNull();

    expect((await put('/api/bot-archive-codex', '{"archiveCodex":false}')).status).toBe(200);
    // 关闭路径每次开始时取的就是这个判定：Dashboard 保存后无需重启即按本 Bot 的值。
    expect(codexCleanupArchiveEnabled(APP_ID)).toBe(false);
    expect(await shown()).toBe(false);

    expect((await put('/api/bot-archive-codex', '{"archiveCodex":null}')).status).toBe(200);
    expect(codexCleanupArchiveEnabled(APP_ID)).toBe(true);
    expect(await shown()).toBeNull();
    expect(persistedBot()).not.toHaveProperty('archiveCodex');
  });

  it('/api/bot-bare-rename-passthrough toggles the live switch and is echoed by the defaults GET', async () => {
    const shown = async () => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).bareRenamePassthrough;
    };
    expect(await shown()).toBe(false);

    expect((await put('/api/bot-bare-rename-passthrough', '{"bareRenamePassthrough":true}')).status).toBe(200);
    // /rename 读的就是这份内存配置：保存后下一条 /rename 即按新值，无需重启。
    expect(getBot(APP_ID).config.bareRenamePassthrough).toBe(true);
    expect(await shown()).toBe(true);

    expect((await put('/api/bot-bare-rename-passthrough', '{"bareRenamePassthrough":false}')).status).toBe(200);
    expect(getBot(APP_ID).config.bareRenamePassthrough).toBeUndefined();
    expect(await shown()).toBe(false);
    expect(persistedBot()).not.toHaveProperty('bareRenamePassthrough');
  });

  it('reads saved document delivery choices through daemon defaults and the Dashboard after saving and restarting', async () => {
    const shown = async () => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      const defaults = await res.json();
      return {
        daemon: defaults.larkBotDocumentDelivery,
        dashboard: botDefaultsPayload({ larkAppId: APP_ID }, defaults).larkBotDocumentDelivery,
      };
    };

    const on = await put('/api/bot-lark-bot-document-delivery', '{"enabled":true}');
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, larkBotDocumentDelivery: true });
    expect(persistedBot().larkBotDocumentDelivery).toBe(true);
    expect(getBot(APP_ID).config.larkBotDocumentDelivery).toBe(true);
    expect(await shown()).toEqual({ daemon: true, dashboard: true });

    await handle!.close();
    handle = null;
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    expect(await shown()).toEqual({ daemon: true, dashboard: true });

    // Defaults expose the saved choice even when application binding makes it dormant.
    expect((await put('/api/bot-lark-tool-binding', '{"enabled":false}')).status).toBe(200);
    expect(await shown()).toEqual({ daemon: true, dashboard: true });

    const off = await put('/api/bot-lark-bot-document-delivery', '{"enabled":false}');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, larkBotDocumentDelivery: false });
    expect(await shown()).toEqual({ daemon: false, dashboard: false });
  });

  it('reads saved herdr placement through daemon defaults and botDefaultsPayload after saving and restarting, and null when unset or cleared (#4994)', async () => {
    // 与 #4986 同形：PUT /api/bot-herdr 写盘完整，但 GET /api/bot-default-oncall
    // 聚合响应漏投影 herdr，Dashboard 刷新后区块回默认草稿，再保存会覆盖已存配置。
    const savedHerdr = {
      sessionName: 'default',
      placement: 'split',
      workspace: 'ws-1',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group', 'p2p'],
    };
    const shown = async () => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      const defaults = await res.json();
      return {
        daemon: defaults.herdr,
        dashboard: botDefaultsPayload({ larkAppId: APP_ID }, defaults).herdr,
      };
    };

    // 未配置 herdr 的老 Bot：聚合响应显式 null（不是缺键），payload 同形。
    expect(await shown()).toEqual({ daemon: null, dashboard: null });

    const save = await put('/api/bot-herdr', JSON.stringify({ herdr: JSON.stringify(savedHerdr) }));
    expect(save.status).toBe(200);
    const saveJson = await save.json();
    expect(saveJson).toMatchObject({ ok: true });
    expect(JSON.parse(saveJson.herdr)).toEqual(savedHerdr);
    expect(persistedBot().herdr).toEqual(savedHerdr);
    expect(getBot(APP_ID).config.herdr).toEqual(savedHerdr);
    expect(await shown()).toEqual({ daemon: savedHerdr, dashboard: savedHerdr });

    // 重建 IPC + 重置注册表并从 bots.json 重载（模拟 daemon 重启）：仍准确读回。
    await handle!.close();
    handle = null;
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach(registerBot);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    expect(persistedBot().herdr).toEqual(savedHerdr);
    expect(await shown()).toEqual({ daemon: savedHerdr, dashboard: savedHerdr });

    // 清除（空串）：落盘删键、内存清空，聚合与 payload 都读回 null。
    const clear = await put('/api/bot-herdr', JSON.stringify({ herdr: '' }));
    expect(clear.status).toBe(200);
    expect(await clear.json()).toMatchObject({ ok: true, herdr: '' });
    expect(persistedBot()).not.toHaveProperty('herdr');
    expect(getBot(APP_ID).config.herdr).toBeUndefined();
    expect(await shown()).toEqual({ daemon: null, dashboard: null });
  });

  it('persists Mermaid limits atomically and projects them into the running bot and Dashboard', async () => {
    const prefs = '/api/bot-card-prefs';
    const shown = async () => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      return botDefaultsPayload({ larkAppId: APP_ID }, await res.json());
    };
    expect(await shown()).toMatchObject({ replyCardMermaid: false, replyCardMermaidMaxDiagrams: 4,
      replyCardMermaidTimeoutSeconds: 10, replyCardMermaidCacheHours: 168, replyCardMermaidMaxWidth: 360 });
    const next = { replyCardMermaid: true, replyCardMermaidMaxDiagrams: 9,
      replyCardMermaidTimeoutSeconds: 22, replyCardMermaidCacheHours: 0, replyCardMermaidMaxWidth: 0 };
    expect(await (await put(prefs, JSON.stringify(next))).json()).toMatchObject({ ok: true, ...next });
    for (const invalid of [
      { replyCardMermaid: 'false' }, { replyCardMermaidMaxDiagrams: 0 }, { replyCardMermaidMaxDiagrams: 33 },
      { replyCardMermaidTimeoutSeconds: 1.5 }, { replyCardMermaidTimeoutSeconds: 61 },
      { replyCardMermaidCacheHours: -1 }, { replyCardMermaidCacheHours: null }, { replyCardMermaidCacheHours: 721 },
      ...[-1, 1, 277, 360.5, 581, '360', null].map(replyCardMermaidMaxWidth => ({ replyCardMermaidMaxWidth })),
    ]) {
      const res = await put(prefs, JSON.stringify({ replyCardMermaid: false, ...invalid }));
      expect(res.status).toBe(400);
    }
    expect(getBot(APP_ID).config).toMatchObject(next);
    expect(persistedBot()).toMatchObject(next);
    expect(loadBotConfigs()[0]).toMatchObject(next);
    expect(await shown()).toMatchObject(next);
    await Promise.all([
      put(prefs, JSON.stringify({ replyCardMermaid: false })),
      put(prefs, JSON.stringify({ replyCardMermaidMaxDiagrams: 32 })),
    ]);
    const concurrent = { replyCardMermaidMaxWidth: 0, replyCardMermaidMaxDiagrams: 32, replyCardMermaidTimeoutSeconds: 22, replyCardMermaidCacheHours: 0 };
    expect(persistedBot()).toMatchObject(concurrent);
    expect(persistedBot()).not.toHaveProperty('replyCardMermaid');
    expect(getBot(APP_ID).config).toMatchObject(concurrent);
    expect(await shown()).toMatchObject({ ...concurrent, replyCardMermaid: false });
  });

  it('checks the local Mermaid sandbox without using request text or exposing paths', async () => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-mermaid-check`, {
      method: 'POST', body: JSON.stringify({ source: 'private input' }),
    });
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result).toMatchObject({ ok: true, status: process.platform === 'linux' ? 'missing' : 'unsupported' });
    if (process.platform === 'linux') expect(result.missing).toContain('Mermaid CLI');
    expect(JSON.stringify(result)).not.toMatch(/private input|[\/]/);
    expect(persistedBot().replyCardMermaid).toBeUndefined();
  });

  it('publishes the committed cost settings to the active bot even if the registry reloaded during rename', async () => {
    const rename = fsp.rename;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === configPath) loadBotConfigs().forEach(c => registerBot(c));
      return rename(from, to);
    });
    try {
      const price = { input: 2, output: 4 };
      expect((await put('/api/bot-card-prefs', JSON.stringify({ replyFooterCost: { enabled: true } }))).status).toBe(200);
      expect(getBot(APP_ID).config.replyFooterCost?.enabled).toBe(true);
      expect((await put('/api/bot-model-price', JSON.stringify({ model: 'demo', price }))).status).toBe(200);
      expect(getBot(APP_ID).config.pricing?.models?.demo).toEqual(price);
    } finally { spy.mockRestore(); }
  });

  it('persists reply settings and edits exactly one price without disclosing rates', async () => {
    const prefs = (replyFooterCost: unknown) => put('/api/bot-card-prefs', JSON.stringify({ replyFooterCost }));
    expect((await prefs({ enabled: true, mode: 'invalid' })).status).toBe(400);
    const settings = { enabled: true, mode: 'compact', showSessionTotal: false, currency: 'usd' };
    expect(await (await prefs({ enabled: true })).json()).toMatchObject({ replyFooterCost: settings });
    const price = { input: 2, output: 4, cacheRead: 0 };
    const save = (model: string, value: unknown) => put('/api/bot-model-price', JSON.stringify({ model, price: value }));
    expect((await save('constructor', price)).status).toBe(400);
    expect((await save('demo-a', { ...price, cacheRead: -1 })).status).toBe(400);
    expect(await (await save('demo-a', price)).json()).toEqual({ ok: true });
    expect((await save('demo-b', price)).status).toBe(200);
    expect((await save('demo-a', null)).status).toBe(200);
    expect(persistedBot().pricing).toEqual({ models: { 'demo-b': price } });
    expect(getBot(APP_ID).config.pricing?.models).toEqual({ 'demo-b': price });
    const shown = await (await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`)).json();
    expect(shown.replyFooterCost).toEqual(settings);
    expect(shown).not.toHaveProperty('pricing');
    expect((await save('demo-b', null)).status).toBe(200);
    expect(persistedBot()).not.toHaveProperty('pricing');
    expect(getBot(APP_ID).config.pricing).toBeUndefined();
  });

  it('/api/bot-card-prefs suppressResumeSuccessNotice round-trips through PUT, disk and the defaults GET', async () => {
    // 复审 R2 阻断：写路径与 store 投影都有该字段，但在线 GET /api/bot-default-oncall
    // 的响应对象漏投影，Dashboard 刷新后开关显示回关闭。这里钉住真实 PUT → 落盘 → GET 读回。
    const shown = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).suppressResumeSuccessNotice;
    };
    expect(await shown()).toBe(false);

    const on = await put('/api/bot-card-prefs', '{"suppressResumeSuccessNotice":true}');
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, suppressResumeSuccessNotice: true });
    expect(persistedBot().suppressResumeSuccessNotice).toBe(true);
    expect(getBot(APP_ID).config.suppressResumeSuccessNotice).toBe(true);
    expect(await shown()).toBe(true);

    const off = await put('/api/bot-card-prefs', '{"suppressResumeSuccessNotice":false}');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, suppressResumeSuccessNotice: false });
    expect(persistedBot()).not.toHaveProperty('suppressResumeSuccessNotice');
    expect(getBot(APP_ID).config.suppressResumeSuccessNotice).toBeUndefined();
    expect(await shown()).toBe(false);
  });

  it('/api/bot-card-prefs silentTurnReceipt round-trips through PUT, disk and the defaults GET', async () => {
    const shown = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).silentTurnReceipt;
    };
    // Default on: an unset field projects as true.
    expect(await shown()).toBe(true);

    const off = await put('/api/bot-card-prefs', '{"silentTurnReceipt":false}');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, silentTurnReceipt: false });
    expect(persistedBot().silentTurnReceipt).toBe(false);
    expect(getBot(APP_ID).config.silentTurnReceipt).toBe(false);
    expect(await shown()).toBe(false);

    const on = await put('/api/bot-card-prefs', '{"silentTurnReceipt":true}');
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, silentTurnReceipt: true });
    expect(persistedBot()).not.toHaveProperty('silentTurnReceipt');
    expect(getBot(APP_ID).config.silentTurnReceipt).toBeUndefined();
    expect(await shown()).toBe(true);
  });

  it('/api/bot-card-prefs silentTurnRecheck round-trips through PUT, disk and the defaults GET', async () => {
    const shown = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).silentTurnRecheck;
    };
    // Default off: an unset field projects as false.
    expect(await shown()).toBe(false);

    const on = await put('/api/bot-card-prefs', '{"silentTurnRecheck":true}');
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, silentTurnRecheck: true });
    expect(persistedBot().silentTurnRecheck).toBe(true);
    expect(getBot(APP_ID).config.silentTurnRecheck).toBe(true);
    expect(await shown()).toBe(true);

    const off = await put('/api/bot-card-prefs', '{"silentTurnRecheck":false}');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, silentTurnRecheck: false });
    expect(persistedBot()).not.toHaveProperty('silentTurnRecheck');
    expect(getBot(APP_ID).config.silentTurnRecheck).toBeUndefined();
    expect(await shown()).toBe(false);
  });

  it('/api/bot-card-prefs botToBotSerialInput tri-state round-trips through PUT, disk and the defaults GET', async () => {
    // 三态开关的在线投影必须与写路径一致：Dashboard 刷新后聚合行取自
    // GET /api/bot-default-oncall 的显式字段枚举；漏投影会让已保存的
    // true/false 弹回「跟随全局」。这里钉住真实 PUT → 落盘 → GET 读回。
    const shown = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).botToBotSerialInput;
    };
    // 缺省 = 跟随全局，投影为 null。
    expect(await shown()).toBeNull();

    const off = await put('/api/bot-card-prefs', '{"botToBotSerialInput":false}');
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, botToBotSerialInput: false });
    expect(persistedBot().botToBotSerialInput).toBe(false);
    expect(getBot(APP_ID).config.botToBotSerialInput).toBe(false);
    expect(await shown()).toBe(false);

    const on = await put('/api/bot-card-prefs', '{"botToBotSerialInput":true}');
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, botToBotSerialInput: true });
    expect(persistedBot().botToBotSerialInput).toBe(true);
    expect(getBot(APP_ID).config.botToBotSerialInput).toBe(true);
    expect(await shown()).toBe(true);

    // 非法类型被拒且不落盘。
    const beforeInvalid = readFileSync(configPath, 'utf8');
    const bad = await put('/api/bot-card-prefs', '{"botToBotSerialInput":"off"}');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: 'invalid_botToBotSerialInput' });
    expect(readFileSync(configPath, 'utf8')).toBe(beforeInvalid);
    expect(await shown()).toBe(true);

    // null = 跟随全局：删键，投影回到 null。
    const inherit = await put('/api/bot-card-prefs', '{"botToBotSerialInput":null}');
    expect(inherit.status).toBe(200);
    expect(await inherit.json()).toMatchObject({ ok: true, botToBotSerialInput: null });
    expect(persistedBot()).not.toHaveProperty('botToBotSerialInput');
    expect(getBot(APP_ID).config.botToBotSerialInput).toBeUndefined();
    expect(await shown()).toBeNull();
  });

  it('/api/bot-env merges and removes keys, then clears an empty merge result', async () => {
    const seed = await put('/api/bot-env', JSON.stringify({
      env: JSON.stringify({ KEEP: 'old', DROP: 'delete', UNTOUCHED: 'same' }),
    }));
    expect(seed.status).toBe(200);

    const merge = await put('/api/bot-env', JSON.stringify({
      mode: 'merge',
      env: JSON.stringify({ KEEP: 'new', ADDED: 'yes' }),
      remove: ['DROP'],
    }));
    expect(merge.status).toBe(200);
    expect(await merge.json()).toEqual({ ok: true, env: '', envKeys: ['ADDED', 'KEEP', 'UNTOUCHED'] });
    expect(persistedBot().env).toEqual({ KEEP: 'new', ADDED: 'yes', UNTOUCHED: 'same' });

    const clear = await put('/api/bot-env', JSON.stringify({
      mode: 'merge',
      remove: ['KEEP', 'ADDED', 'UNTOUCHED'],
    }));
    expect(clear.status).toBe(200);
    expect(await clear.json()).toEqual({ ok: true, env: '', envKeys: [] });
    expect(persistedBot()).not.toHaveProperty('env');
  });

  it('/api/bot-herdr normalizes a full block, echoes it pretty-printed, then clears', async () => {
    // 重复 chatTypes 与 bots.json/env 门一致：去重接受，不报错。
    const dedupBody = JSON.stringify({
      herdr: JSON.stringify({
        sessionName: ' default ',  // trim
        placement: 'split',
        workspace: '',              // empty after trim → dropped
        tab: '3',
        splitDirection: 'right',
        chatTypes: ['group', 'group'],  // duplicated → deduped
      }),
    });
    const save = await put('/api/bot-herdr', dedupBody);
    expect(save.status).toBe(200);
    const savedBody = await save.json();
    expect(savedBody.ok).toBe(true);
    expect(JSON.parse(savedBody.herdr)).toEqual({
      sessionName: 'default',
      placement: 'split',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group'],
    });
    expect(persistedBot().herdr).toEqual({
      sessionName: 'default',
      placement: 'split',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group'],
    });
    // 缺激活字段：只填 tab 被拒且不落盘。
    const inert = await put('/api/bot-herdr', JSON.stringify({ herdr: JSON.stringify({ tab: '9' }) }));
    expect(inert.status).toBe(400);
    expect((await inert.json()).error).toContain('invalid_herdr_config');
    // 非字符串 body：拒绝，不当清除。
    const wrongType = await put('/api/bot-herdr', JSON.stringify({ herdr: { tab: '9' } }));
    expect(wrongType.status).toBe(400);
    expect(persistedBot().herdr).toBeDefined();

    const clear = await put('/api/bot-herdr', JSON.stringify({ herdr: '' }));
    expect(clear.status).toBe(200);
    expect(await clear.json()).toMatchObject({ ok: true, herdr: '' });
    expect(persistedBot()).not.toHaveProperty('herdr');
  });

  it('/api/bot-herdr accepts partial bot overrides when the env already activates placement', async () => {
    // 全局 env 已提供 placement（BOTMUX_HERDR_PLACEMENT），bot 块只覆盖 tab 是
    // 合法的字段级叠加，不能被「需至少 sessionName/placement」误杀。
    const daemon = config.daemon as { herdr?: unknown };
    daemon.herdr = { placement: 'split', chatTypes: ['group'] };
    try {
      const save = await put('/api/bot-herdr', JSON.stringify({ herdr: JSON.stringify({ tab: '3' }) }));
      expect(save.status).toBe(200);
      expect(JSON.parse((await save.json()).herdr)).toEqual({ tab: '3' });
      expect(persistedBot().herdr).toEqual({ tab: '3' });
      // env 只放了非激活字段时，bot 部分覆盖仍不生效 → 拒绝。
      daemon.herdr = { chatTypes: ['group'] };
      const inert = await put('/api/bot-herdr', JSON.stringify({ herdr: JSON.stringify({ tab: '3' }) }));
      expect(inert.status).toBe(400);
      expect((await inert.json()).error).toContain('invalid_herdr_config');
    } finally {
      delete daemon.herdr;
    }
  });

  it('customPassthroughCommands stays stable on space-joined refill round-trip', async () => {
    const save = await put('/api/bot-custom-passthrough', JSON.stringify({ customPassthroughCommands: '/Ultra Goal, /export\n/goal /x y' }));
    expect(save.status).toBe(200);
    const saved = await save.json() as { customPassthroughCommands: string };
    expect(saved.customPassthroughCommands).toBe('/ultra-goal /export /goal /x-y');
    expect(persistedBot().customPassthroughCommands).toEqual(['/ultra-goal', '/export', '/goal', '/x-y']);

    // 输入框用 space-joined 值回填后再次保存：含空格名字已归一为连字符 token，
    // 每条都以 `/` 开头，按「空格+下一条 /」切分，结果必须与首次落盘完全一致。
    const resave = await put('/api/bot-custom-passthrough', JSON.stringify({ customPassthroughCommands: saved.customPassthroughCommands }));
    expect(resave.status).toBe(200);
    expect(await resave.json()).toMatchObject({ ok: true, customPassthroughCommands: '/ultra-goal /export /goal /x-y' });
    expect(persistedBot().customPassthroughCommands).toEqual(['/ultra-goal', '/export', '/goal', '/x-y']);
  });

  it('never reaches the spec_missing branch: every field key resolves in the config store', async () => {
    // 成功路径能走到 200 即说明 findConfigField 命中；这里用「必不为 500」兜住所有路由。
    for (const [path] of ROUTES) {
      for (const body of ['{}', '{"x":1}']) {
        const res = await put(path, body);
        expect(res.status, `${path} ${body}`).not.toBe(500);
        expect(await res.text(), `${path} ${body}`).not.toContain('spec_missing');
      }
    }
  });

  it('keeps /api/bot-envelope-injection as a read-only no-op compat route and reports auto on /api/bot-default-oncall', async () => {
    const rawBefore = JSON.stringify([{
      larkAppId: APP_ID,
      larkAppSecret: 's',
      cliId: 'claude-code',
      envelopeInjection: 'off',
    }]);
    writeFileSync(configPath, rawBefore);

    const resOff = await put('/api/bot-envelope-injection', JSON.stringify({ envelopeInjection: 'off' }));
    expect(resOff.status).toBe(200);
    expect(await resOff.json()).toEqual({ ok: true, envelopeInjection: 'auto' });

    const resAuto = await put('/api/bot-envelope-injection', JSON.stringify({ envelopeInjection: 'auto' }));
    expect(resAuto.status).toBe(200);
    expect(await resAuto.json()).toEqual({ ok: true, envelopeInjection: 'auto' });

    // Must not mutate bots.json on disk.
    expect(readFileSync(configPath, 'utf8')).toBe(rawBefore);

    const defaultsRes = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
    expect(defaultsRes.status).toBe(200);
    expect(await defaultsRes.json()).toMatchObject({ envelopeInjection: 'auto' });
  });

  it('/api/bot-super-agent round-trips through PUT, disk and GET /api/bot-default-oncall', async () => {
    const shown = async (): Promise<unknown> => {
      const res = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      return (await res.json()).superAgent;
    };
    expect(await shown()).toBeNull();

    const payload = {
      enabled: true,
      routerSessionMode: 'unified',
      globalScope: 'all_chats',
      includeDm: true,
      defaultWorkerChatId: 'oc_worker_pool_1',
      defaultWorkerAppId: 'cli_worker_bot_1',
      maxInlineTickets: 48,
      maxHandbacksPerMessage: 2,
      stickySingleActiveWindowMs: 0,
    };
    const saved = await put('/api/bot-super-agent', JSON.stringify({ superAgent: payload }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, superAgent: payload });
    expect(persistedBot().superAgent).toMatchObject(payload);
    expect(getBot(APP_ID).config.superAgent).toMatchObject(payload);
    expect(await shown()).toMatchObject(payload);

    const cleared = await put('/api/bot-super-agent', JSON.stringify({ superAgent: null }));
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, superAgent: null });
    expect(persistedBot()).not.toHaveProperty('superAgent');
    expect(await shown()).toBeNull();
  });
});

describe('R30 PUT /api/bot-agent 同请求切换 cliConfigDir 与 model 时按最终目标根授权', () => {
  const APP = 'pr4370_r30_ipc';
  const RELAY_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'BOTMUX_SANDBOX'] as const;
  let dir: string;
  let rootA: string;
  let rootB: string;
  let emptyHome: string;
  let configPath: string;
  let handle: IpcServerHandle | null = null;
  let prevBotsConfig: string | undefined;
  let prevGlobalConfig: string | undefined;
  let savedEnv: Record<string, string | undefined> = {};

  const putAgent = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-agent`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    // /api/bot-agent 要求 body.cliId（Dashboard 始终随完整 Agent 表单提交）。
    body: JSON.stringify({ cliId: 'claude-code', ...body }),
  });
  const diskBot = () => JSON.parse(readFileSync(configPath, 'utf8'))[0] as Record<string, unknown>;
  const writeSettings = (root: string, settings: unknown) =>
    writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pr4370-r30-dir-'));
    rootA = mkdtempSync(join(tmpdir(), 'pr4370-r30-a-'));
    rootB = mkdtempSync(join(tmpdir(), 'pr4370-r30-b-'));
    emptyHome = mkdtempSync(join(tmpdir(), 'pr4370-r30-home-'));
    configPath = join(dir, 'bots.json');
    savedEnv = {};
    for (const key of RELAY_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = configPath;
    prevGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dir, 'global-config.json');
    writeFileSync(configPath, JSON.stringify([
      { larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', cliConfigDir: rootA },
    ]), null, 2);
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    setLarkAppId(APP);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    setLarkAppId('');
    __testOnly_resetBotRegistry();
    for (const key of RELAY_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    if (prevGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = prevGlobalConfig;
    for (const d of [dir, rootA, rootB, emptyHome]) rmSync(d, { recursive: true, force: true });
  });

  it('场景1：旧根 A 无 replace、新根 B=replace[b-only]，同请求写 opus+cliConfigDir=B 按目标根拒绝且不落盘', async () => {
    // Kimi R28/R29 review 6164195656 双向复现之一：旧代码在 cliConfigDir
    // 落盘前按旧根 A 授权 → 200，最终磁盘 B+opus（名单外模型持久化）。
    writeSettings(rootA, {});
    writeSettings(rootB, {
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'b-only' }] },
    });
    const res = await putAgent({ model: 'opus', cliConfigDir: rootB });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, error: 'config_selection_changed' });
    const disk = diskBot();
    expect(disk.cliConfigDir).toBe(rootA);
    expect(disk.model).toBeUndefined();
  });

  it('场景2：旧根 A=replace[a-only]、新根 B=append，同请求写 opus+cliConfigDir=B 按目标根放行并落盘', async () => {
    // 双向复现之二：旧代码按旧根 A 误拒合法的 B+opus（400 config_selection_changed）。
    writeSettings(rootA, {
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'a-only' }] },
    });
    writeSettings(rootB, {
      modelPicker: { options: [{ model: 'b-append' }] },
    });
    const res = await putAgent({ model: 'opus', cliConfigDir: rootB });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true });
    const disk = diskBot();
    expect(disk.cliConfigDir).toBe(rootB);
    expect(disk.model).toBe('opus');
  });

  it('保留语义：请求不含 cliConfigDir 时沿用当前根并按该根授权（名单外拒、名单内放）', async () => {
    writeSettings(rootA, {
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'a-only' }] },
    });
    const denied = await putAgent({ model: 'opus' });
    expect(denied.status).toBe(400);
    const deniedBody = await denied.json();
    expect(deniedBody).toMatchObject({ error: 'config_selection_changed' });
    expect(diskBot().cliConfigDir).toBe(rootA);

    const allowed = await putAgent({ model: 'a-only' });
    expect(allowed.status).toBe(200);
    const disk = diskBot();
    expect(disk.cliConfigDir).toBe(rootA);
    expect(disk.model).toBe('a-only');
  });

  it('清除语义：cliConfigDir=null 时目标根为空，不被旧 replace 根误拒且字段落盘清除', async () => {
    const savedHome = process.env.HOME;
    process.env.HOME = emptyHome;
    writeSettings(rootA, {
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'a-only' }] },
    });
    try {
      const res = await putAgent({ model: 'opus', cliConfigDir: null });
      expect(res.status).toBe(200);
      const disk = diskBot();
      expect(disk.cliConfigDir).toBeUndefined();
      expect(disk.model).toBe('opus');
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});
