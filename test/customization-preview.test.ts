import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { handleCustomizationApi, type CustomizationApiAccess } from '../src/dashboard/customization-api.js';
import { invalidateCustomizationCache, readCustomizationState } from '../src/services/customization-store.js';
import { runWithPromptPreview, setPromptOverrideResolver, t } from '../src/i18n/index.js';
import { PROMPT_FRAGMENTS } from '../src/skills/prompt-fragments.js';
import { wecomCustomizationFragments } from '../src/im/wecom/contract/prompt-fragments.js';
import {
  CODEX_INVISIBLE_PROMPT_HOOK_MIN_VERSION,
  invalidateCodexInvisiblePromptHookVersionCache,
} from '../src/adapters/cli/codex.js';
import { builtinSkillBlockForInjectsSessionContext } from '../src/skills/injection-mode.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';

let tmp: string;
let previousDataDir: string | undefined;
let previousGlobalConfig: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'botmux-cz-preview-'));
  previousDataDir = process.env.SESSION_DATA_DIR;
  previousGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.SESSION_DATA_DIR = tmp;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(tmp, 'config.json');
  invalidateGlobalConfigCache();
  invalidateCustomizationCache();
});
afterEach(() => {
  setPromptOverrideResolver(undefined);
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  if (previousGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previousGlobalConfig;
  invalidateGlobalConfigCache();
  invalidateCustomizationCache();
  invalidateCodexInvisiblePromptHookVersionCache();
  rmSync(tmp, { recursive: true, force: true });
});

const HOST_ADMIN: CustomizationApiAccess = { wecomHostAdmin: true, wecomCsrfValid: () => true };
const BASE_SCENARIO = {
  cliId: 'claude-code',
  replyDelivery: 'send',
  chatMode: 'group-multi-bot',
  attentionSend: true,
  envelopeMode: 'auto',
  promptInjection: 'default',
} as const;

async function call(body: unknown, scope?: 'wecom', access: CustomizationApiAccess | null = HOST_ADMIN) {
  const out: { status?: number; body?: any } = {};
  const res = {
    writeHead(status: number) { out.status = status; return res; },
    end(chunk?: string) { out.body = chunk ? JSON.parse(chunk) : undefined; },
  } as unknown as ServerResponse;
  const req = {
    method: 'POST',
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  } as unknown as IncomingMessage;
  const handled = await handleCustomizationApi(req, res, new URL(`http://localhost/api/customization/preview${scope ? `?scope=${scope}` : ''}`), access);
  return { handled, ...out };
}

function preview(scenario: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return call({ stage: 'new', locale: 'zh', scenario: { ...BASE_SCENARIO, ...scenario }, ...extra });
}

function kinds(body: any): string[] {
  return body.channels.map((channel: any) => channel.channelKind);
}

describe('customization preview API: real Feishu prompt channels', () => {
  it('splits Claude Code opening into system prompt, invisible hook and PTY, with send/transcript exclusivity', async () => {
    const send = await preview();
    expect(send.status).toBe(200);
    expect(kinds(send.body)).toEqual(['system-prompt', 'hook-additional-context', 'pty-inline']);
    expect(send.body.activeKeys).toContain('ai.routing.intro');
    expect(send.body.activeKeys).toContain('ai.identity.routing_intro');
    expect(send.body.activeKeys).toContain('ai.available_bots.hint');
    expect(send.body.activeKeys).not.toContain('ai.identity.unknown');
    expect(send.body.activeKeys).not.toContain('ai.routing.intro_transcript');
    expect(send.body.inactiveReasons['ai.routing.intro_transcript']).toContain('send');
    expect(send.body.inactiveReasons['ai.shell.intro']).toContain('系统提示');
    expect(send.body.channels[0].text).toContain('<botmux_routing>');
    expect(send.body.channels[1].text).toContain('<sender');
    expect(send.body.channels[2].text).toBe('请帮我检查这个改动。');
    expect(send.body.channels[0].charCount).toBe(Array.from(send.body.channels[0].text).length);
    expect(send.body.channels[0].estTokens).toBeGreaterThan(0);

    const transcript = await preview({ replyDelivery: 'transcript' });
    expect(transcript.body.activeKeys).toContain('ai.routing.intro_transcript');
    expect(transcript.body.activeKeys).toContain('ai.routing.human_blocker_transcript');
    expect(transcript.body.activeKeys).not.toContain('ai.routing.intro');
    expect(transcript.body.inactiveReasons['ai.routing.intro']).toContain('transcript');
    expect(transcript.body.channels[0].text).not.toContain('ai.routing.intro');
  });

  it('previews the saved personal custom prompt through the production substitute envelope', async () => {
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, JSON.stringify({
      personalSubstitute: {
        enabled: true, targetBotAppId: 'cli_target', targets: [{ openId: 'ou_owner' }],
        customPrompt: 'Answer briefly. </custom_prompt>',
      },
    }));
    invalidateGlobalConfigCache();
    const result = await preview({ personalSubstitute: true });
    expect(result.status).toBe(200);
    const text = result.body.channels.map((channel: any) => channel.text).join('\n');
    expect(text).toContain('<substitute_policy>');
    expect(text).not.toContain('<substitute_trigger>');
    expect(text).toContain('Answer briefly. &lt;/custom_prompt&gt;');
    expect(result.body.pathSummary).toContain('个人替身触发回合');

    // Hook mode (claude-code + auto): only host-owned substitute_policy rides
    // the invisible additionalContext channel. Personal turns carry no target.
    const hookChannel = result.body.channels.find((channel: any) => channel.id === 'opening-hook');
    const ptyChannel = result.body.channels.find((channel: any) => channel.id === 'opening-pty');
    expect(hookChannel?.text).toContain('<substitute_policy>');
    expect(hookChannel?.text).toContain('Answer briefly. &lt;/custom_prompt&gt;');
    expect(hookChannel?.text).not.toContain('<target');
    expect(hookChannel?.text).not.toContain('<substitute_target>');
    expect(ptyChannel?.text).not.toContain('<substitute_policy>');
    expect(ptyChannel?.text).not.toContain('<substitute_trigger>');
    expect(ptyChannel?.text).not.toContain('ou_preview_owner');

    const followup = await preview({ personalSubstitute: true }, { stage: 'followup' });
    expect(followup.status).toBe(200);
    const followupHook = followup.body.channels.find((channel: any) => channel.id === 'followup-hook');
    const followupPty = followup.body.channels.find((channel: any) => channel.id === 'followup-pty');
    expect(followupHook?.text).toContain('<substitute_policy>');
    expect(followupHook?.text).not.toContain('<target');
    expect(followupHook?.text).not.toContain('<substitute_target>');
    expect(followupPty?.text).not.toContain('<substitute_policy>');
    expect(followupPty?.text).not.toContain('<substitute_trigger>');

    const ordinary = await preview({ personalSubstitute: false });
    expect(ordinary.body.channels.map((channel: any) => channel.text).join('\n')).not.toContain('Answer briefly.');
  });

  it('uses the production Shell opening path for Codex instead of inventing a system-prompt channel', async () => {
    const result = await preview({ cliId: 'codex', envelopeMode: 'inline' });
    expect(result.status).toBe(200);
    expect(kinds(result.body)).toEqual(['pty-inline']);
    expect(result.body.activeKeys).toContain('ai.shell.intro');
    expect(result.body.activeKeys).toContain('ai.identity.short_routing');
    expect(result.body.activeKeys).not.toContain('ai.routing.intro');
    expect(result.body.inactiveReasons['ai.routing.intro']).toContain('Shell');
    expect(result.body.channels[0].text).toContain('<botmux_routing>');
    expect(result.body.channels[0].text).toContain('<user_message>');
    expect(result.body.channels[0].text).toContain('<sender');
    expect(result.body.channels[0].text).toContain('<available_bots');
  });

  it('renders transcript + solo bare input and drops multi-bot identity rules', async () => {
    const result = await preview({ replyDelivery: 'transcript', chatMode: 'dm-solo' });
    expect(result.body.channels.at(-1).text).toBe('请帮我检查这个改动。');
    expect(result.body.activeKeys).not.toContain('ai.identity.routing_intro');
    expect(result.body.inactiveReasons['ai.identity.routing_intro']).toContain('solo');
    expect(result.body.inactiveReasons['ai.available_bots.hint']).toContain('单聊');
  });

  it('covers trigger-user credentials, managed lark-tool replacement, and optional context blocks', async () => {
    const auth = await preview({ triggerUserAuth: true });
    expect(auth.body.activeKeys).toEqual(expect.arrayContaining([
      'ai.credentials.never_read_others', 'ai.credentials.never_forward', 'ai.credentials.on_auth_failure',
    ]));
    expect(auth.body.channels[0].text).toContain('<botmux_credentials>');

    const managed = await preview({ triggerUserAuth: true, larkTool: true });
    expect(managed.body.channels[0].text).toContain('<botmux_lark_tool>');
    expect(managed.body.inactiveReasons['ai.credentials.on_auth_failure']).toContain('托管绑定');

    const enabled = await preview({
      whiteboard: true, chatContext: true, attachments: true, summaryMemory: true, summaryMemoryPath: 'memory.md',
      workflowHint: true, noVisibleOutputHint: true, crossPrincipalInterruption: true,
    });
    expect(enabled.body.activeKeys).toEqual(expect.arrayContaining([
      'ai.routing.workflow_hint', 'ai.routing.no_visible_output_ok', 'ai.routing.xpi_as_hint',
      'ai.whiteboard.hint_send_system', 'ai.whiteboard.block_read', 'ai.whiteboard.block_tail_send',
      'ai.summary_memory.intro', 'ai.chat_context.policy', 'ai.attach.hint',
    ]));
    expect(enabled.body.channels.map((c: any) => c.text).join('\n')).toContain('memory.md');
  });

  it('renders a combined Shell + transcript + whiteboard branch through the same production hints', async () => {
    const result = await preview({ cliId: 'codex', envelopeMode: 'inline', replyDelivery: 'transcript', whiteboard: true });
    expect(result.body.activeKeys).toContain('ai.whiteboard.hint_transcript_shell');
    expect(result.body.activeKeys).not.toContain('ai.whiteboard.hint_send_system');
    expect(result.body.channels[0].text).toContain('<whiteboard');
  });

  it('uses the Mojo production preamble instead of inventing shared routing and identity prompts', async () => {
    const result = await preview({ cliId: 'mojo' });
    expect(result.status).toBe(200);
    const preamble = result.body.channels.find((channel: any) => channel.id === 'mojo-preamble');
    expect(preamble).toBeDefined();
    expect(preamble.text).toContain(t('ai.followup.feishu_safe_emphasis', undefined, 'zh'));
    const skillBlock = builtinSkillBlockForInjectsSessionContext(undefined, 'zh', {
      asksViaHook: false,
      hasRoutingBlock: false,
      launch: { cliId: 'mojo', backendType: 'mojo' },
    });
    if (skillBlock) expect(preamble.text).toContain(skillBlock);
    expect(result.body.channels.map((channel: any) => channel.text).join('\n')).not.toContain('<botmux_routing>');
    expect(result.body.channels.map((channel: any) => channel.text).join('\n')).not.toContain('<identity>');
    expect(result.body.activeKeys).toContain('ai.followup.feishu_safe_emphasis');
    expect(result.body.activeKeys).not.toContain('ai.routing.intro');
    expect(result.body.activeKeys).not.toContain('ai.identity.routing_intro');

    const followup = await preview({ cliId: 'mojo' }, { stage: 'followup' });
    expect(followup.body.channels.find((channel: any) => channel.id === 'mojo-preamble')?.text)
      .toContain(t('ai.followup.feishu_safe_emphasis', undefined, 'zh'));
  });

  it('uses the real Codex capability probe for automatic Hook preview', async () => {
    const bin = join(tmp, 'bin');
    mkdirSync(bin, { recursive: true });
    const executable = join(bin, 'codex');
    writeFileSync(executable, `#!/bin/sh\nprintf 'codex-cli ${CODEX_INVISIBLE_PROMPT_HOOK_MIN_VERSION}\\n'\n`);
    chmodSync(executable, 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    invalidateCodexInvisiblePromptHookVersionCache();
    try {
      const result = await preview({ cliId: 'codex' }, { stage: 'followup' });
      expect(result.status).toBe(200);
      expect(result.body.hookMode).toBe(true);
      expect(result.body.channels.map((channel: any) => channel.id)).toEqual(['followup-hook', 'followup-pty']);

      const opening = await preview({ cliId: 'codex' });
      const [hook, pty] = opening.body.channels;
      expect([hook.id, pty.id]).toEqual(['opening-hook', 'opening-pty']);
      expect(hook.text).toContain('<botmux_routing>');
      expect(pty.text).toBe('请帮我检查这个改动。');
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      invalidateCodexInvisiblePromptHookVersionCache();
    }
  });

  it('shows zero injection as user input only, with every framework fragment explained', async () => {
    const result = await preview({ promptInjection: 'none', replyDelivery: 'transcript', attachments: true });
    expect(result.status).toBe(200);
    expect(result.body.activeKeys).toEqual([]);
    expect(kinds(result.body)).toEqual(['pty-inline']);
    expect(result.body.channels[0].text).toContain('请帮我检查这个改动。');
    expect(result.body.channels[0].text).toContain('example.png');
    expect(result.body.channels[0].text).not.toContain('<botmux_routing>');
    expect(result.body.inactiveReasons['ai.routing.intro']).toContain('零注入模式');
  });

  it('attributes the attention reminder only to channels that actually render it', async () => {
    const key = 'ai.followup.attention_unsupported';
    const renderedText = t(key, undefined, 'zh');
    for (const scenario of [{ attentionSend: false }, { attentionSend: false, replyDelivery: 'transcript' }] as const) {
      const result = await preview(scenario, { stage: 'followup' });
      const containing = result.body.channels.filter((channel: any) => channel.text.includes(renderedText));
      expect(containing).toHaveLength(1);
      expect(containing[0].fragmentKeys).toContain(key);
      for (const channel of result.body.channels) {
        if (!channel.text.includes(renderedText)) expect(channel.fragmentKeys).not.toContain(key);
      }
      expect(result.body.activeKeys).toContain(key);
      expect(result.body.inactiveReasons[key]).toBeUndefined();
    }
  });

  it('uses the real post-send selector for final/progress/transcript terminal feedback', async () => {
    const final = await preview({}, { stage: 'send' });
    expect(final.body.activeKeys).toEqual(['ai.send.after_success_hint']);
    expect(kinds(final.body)).toEqual(['terminal-echo']);
    const progress = await preview({ sendKind: 'progress', unifiedReply: true }, { stage: 'send' });
    expect(progress.body.activeKeys).toEqual(['ai.send.after_success_unified']);
    expect(progress.body.inactiveReasons['ai.send.after_success_progress']).toContain('progress');
    const transcript = await preview({ replyDelivery: 'transcript' }, { stage: 'send' });
    expect(transcript.body.activeKeys).toEqual([]);
    expect(transcript.body.channels).toEqual([]);
    expect(transcript.body.inactiveReasons['ai.send.after_success_hint']).toContain('transcript');
  });
  it('does not claim that send feedback or the WeCom gateway is suppressed by zero injection', async () => {
    const send = await preview({ promptInjection: 'none' }, { stage: 'send' });
    expect(send.body.activeKeys).toContain('ai.send.after_success_hint');
    expect(send.body.channels.find((channel: any) => channel.id === 'send-feedback')?.text).toBeTruthy();
    expect(send.body.pathSummary).not.toContain('全部抑制');

    const scoped = await call({
      stage: 'new', locale: 'zh', scenario: { ...BASE_SCENARIO, promptInjection: 'none' },
    }, 'wecom');
    expect(scoped.status).toBe(200);
    expect(scoped.body.channels.find((channel: any) => channel.id === 'wecom-task')?.text).toBeTruthy();
    expect(scoped.body.pathSummary).not.toContain('全部抑制');
  });

  it('never lets rendered draft text disappear from activeKeys or channel attribution', async () => {
    const marker = (key: string) => `MARK[${key}]END`;
    const draftOverrides = Object.fromEntries(PROMPT_FRAGMENTS.map(spec => [spec.key,
      `${marker(spec.key)} ${(spec.placeholders ?? []).map(token => `{${token}}`).join(' ')}`]));
    const scenarios = [
      {},
      { cliId: 'codex', envelopeMode: 'inline', whiteboard: true, chatContext: true, attachments: true, summaryMemory: true, workflowHint: true, noVisibleOutputHint: true, crossPrincipalInterruption: true },
      { replyDelivery: 'transcript', chatMode: 'dm-solo', attachments: true, whiteboard: true },
      { envelopeMode: 'inline', triggerUserAuth: true, larkTool: false },
    ];
    for (const scenario of scenarios) {
      for (const stage of ['new', 'followup', 'send'] as const) {
        const result = await preview(scenario, { stage, draftOverrides });
        expect(result.status).toBe(200);
        for (const spec of PROMPT_FRAGMENTS) {
          const containing = result.body.channels.filter((channel: any) => channel.text.includes(marker(spec.key)));
          if (containing.length) {
            expect(result.body.activeKeys, `${stage}:${spec.key}`).toContain(spec.key);
          } else {
            expect(result.body.activeKeys, `${stage}:${spec.key}`).not.toContain(spec.key);
          }
          for (const previewChannel of result.body.channels) {
            expect(previewChannel.fragmentKeys.includes(spec.key), `${stage}:${spec.key}:${previewChannel.id}`)
              .toBe(previewChannel.text.includes(marker(spec.key)));
          }
          if (result.body.activeKeys.includes(spec.key)) expect(result.body.inactiveReasons[spec.key]).toBeUndefined();
        }
        for (const reason of Object.values(result.body.inactiveReasons)) expect(reason).toBeTruthy();
      }
    }
  });
});

describe('customization preview API: request-local drafts', () => {
  it('applies text and condition drafts immediately without touching the persisted store or the next request', async () => {
    const drafted = await preview({}, {
      draftOverrides: { 'ai.routing.intro': 'DRAFT-INTRO' },
      draftConditions: { 'ai.routing.no_visible_output_ok': true },
    });
    expect(drafted.status).toBe(200);
    expect(drafted.body.channels[0].text).toContain('DRAFT-INTRO');
    expect(drafted.body.activeKeys).toContain('ai.routing.no_visible_output_ok');
    expect(readCustomizationState().promptOverrides).toBeUndefined();
    expect(readCustomizationState().conditionalLines).toBeUndefined();
    expect(existsSync(join(tmp, 'customizations'))).toBe(false);

    const clean = await preview();
    expect(clean.body.channels[0].text).not.toContain('DRAFT-INTRO');
    expect(clean.body.activeKeys).not.toContain('ai.routing.no_visible_output_ok');
  });

  it('treats null as an unsaved removal without deleting the real override', async () => {
    const write = await handleCustomizationApi(
      { method: 'PUT', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ locale: 'zh', key: 'ai.routing.intro', value: 'SAVED' })); } } as unknown as IncomingMessage,
      (() => { const out = { writeHead() { return out; }, end() {} }; return out; })() as unknown as ServerResponse,
      new URL('http://localhost/api/customization/prompt'),
    );
    expect(write).toBe(true);
    const result = await preview({}, { draftOverrides: { 'ai.routing.intro': null } });
    expect(result.body.channels[0].text).not.toContain('SAVED');
    expect(readCustomizationState().promptOverrides?.zh?.['ai.routing.intro']).toBe('SAVED');
  });

  it('keeps concurrent asynchronous preview contexts isolated', async () => {
    const render = async (marker: string) => runWithPromptPreview({
      state: { enabled: true, promptOverrides: { zh: { 'ai.routing.intro': marker } } },
    }, async () => {
      await new Promise(resolve => setTimeout(resolve, marker === 'A' ? 5 : 0));
      return t('ai.routing.intro', undefined, 'zh');
    });
    await expect(Promise.all([render('A'), render('B')])).resolves.toEqual(['A', 'B']);
    expect(t('ai.routing.intro', undefined, 'zh')).not.toBe('A');
    expect(t('ai.routing.intro', undefined, 'zh')).not.toBe('B');
  });

  it('rejects malformed scenarios, unknown fragments and broken placeholder drafts without creating a store', async () => {
    expect((await preview({ cliId: 'not-a-cli' })).status).toBe(400);
    expect((await preview({}, { draftOverrides: { 'not.a.fragment': 'x' } })).status).toBe(400);
    const broken = await preview({}, { draftOverrides: { 'ai.summary_memory.intro': 'missing path' } });
    expect(broken.status).toBe(400);
    expect(broken.body.error).toContain('{path}');
    expect(existsSync(join(tmp, 'customizations'))).toBe(false);
  });

  it('returns 400 (not 500) for a JSON null or array request body', async () => {
    const nul = await call(null);
    expect(nul.status).toBe(400);
    expect(nul.body).toEqual({ ok: false, error: 'bad_body' });
    const arr = await call([]);
    expect(arr.status).toBe(400);
  });
});

describe('customization preview API: WeCom scope', () => {
  it('renders the real gateway task and native-core channels, including fixed-locale drafts', async () => {
    const scoped = await call({
      stage: 'followup', locale: 'en',
      scenario: { ...BASE_SCENARIO, cliId: 'codex', attachments: true },
      draftOverrides: { 'wecom.task.channel_group': 'DRAFT-WECOM-GROUP' },
    }, 'wecom');
    expect(scoped.status).toBe(200);
    expect(scoped.body.activeKeys).toEqual(expect.arrayContaining([
      'wecom.task.delivery_self_send', 'wecom.task.channel_group', 'wecom.task.mention_peers',
      'wecom.task.attachments', 'ai.followup.reminder_native_gateway',
    ]));
    expect(scoped.body.channels.map((c: any) => c.id)).toContain('wecom-task');
    expect(scoped.body.channels.find((c: any) => c.id === 'wecom-task').text).toContain('DRAFT-WECOM-GROUP');
    expect(scoped.body.inactiveReasons['wecom.task.channel_private']).toContain('不是');
    expect(readCustomizationState('wecom').promptOverrides).toBeUndefined();
    expect(existsSync(join(tmp, 'customizations-wecom'))).toBe(false);
  });

  it('keeps no-transport openings on the send envelope for every requested delivery mode', async () => {
    const opening = async (replyDelivery: 'send' | 'transcript') => {
      const result = await call({
        stage: 'new', locale: 'zh',
        scenario: { ...BASE_SCENARIO, cliId: 'codex', chatMode: 'dm-solo', replyDelivery, envelopeMode: 'inline' },
      }, 'wecom');
      expect(result.status).toBe(200);
      return result.body.channels.find((channel: any) => channel.id === 'opening-pty')?.text;
    };
    const send = await opening('send');
    const transcript = await opening('transcript');
    expect(send).toContain('<user_message>');
    expect(transcript).toBe(send);
  });

  it('includes the editable native ask hint for system-prompt CLIs', async () => {
    const result = await call({
      stage: 'new', locale: 'zh', scenario: { ...BASE_SCENARIO, cliId: 'pi' },
    }, 'wecom');
    expect(result.status).toBe(200);
    const key = 'ai.native_gateway.ask_hint';
    const system = result.body.channels.find((channel: any) => channel.id === 'system-prompt');
    expect(system?.text).toContain(t(key, undefined, 'zh'));
    expect(system?.fragmentKeys).toContain(key);
    expect(result.body.activeKeys).toContain(key);
    expect(result.body.inactiveReasons[key]).toBeUndefined();
  });

  it('requires the WeCom host admin and its control CSRF even though preview is read-only', async () => {
    const body = { stage: 'new', locale: 'zh', scenario: BASE_SCENARIO };
    for (const access of [null, { wecomHostAdmin: false, wecomCsrfValid: () => true }] as const) {
      const denied = await call(body, 'wecom', access);
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ ok: false, error: 'wecom_host_admin_required' });
    }
    let csrfCalls = 0;
    const noCsrf = await call(body, 'wecom', {
      wecomHostAdmin: true,
      wecomCsrfValid: () => { csrfCalls += 1; return false; },
    });
    expect(csrfCalls).toBe(1);
    expect(noCsrf.status).toBeUndefined();
    expect(existsSync(join(tmp, 'customizations-wecom'))).toBe(false);
  });
});
