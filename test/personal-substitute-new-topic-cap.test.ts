import { describe, expect, it } from 'vitest';
import { loadDaemonFunctionUntil } from './helpers/daemon-function-harness.js';
import {
  buildPersonalBridgeWorkflowPrompt,
  capPersonalBridgeExecutionText,
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import { composeEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import { parseEventMessage } from '../src/im/lark/message-parser.js';
import { resolveInboundReplySenderIdentity } from '../src/core/reply-target.js';
import { isTopicHeader, isTopicHeaderError, parseTopicHeader } from '../src/core/topic-header.js';
import { isLegacyTemplateCommand, parseWorkflowGrillTrigger } from '../src/im/lark/workflow-slash-command.js';
import { PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH as CAP } from '../src/core/plugins/im-user-bridge/protocol.js';
import { buildNativeP2pQuoteHint } from '../src/im/lark/quote-hint.js';
import { buildNewTopicCliInput } from '../src/core/session-manager.js';
import {
  buildInboundTopicContext,
  isBareSelfMention,
  resolveBareSelfMentionPromptBody,
} from '../src/im/lark/topic-root-context.js';

const NOW = Date.parse('2026-12-23T00:00:00Z');
const mode = composeEffectiveSubstituteMode('cli_target', {
  enabled: true, targets: [{ userId: 'owner-user', openId: 'ou_owner', name: 'owner' }],
  replyAsOwner: true, readOnlyTools: true,
}, {
  enabled: true, targetBotAppId: 'cli_target', triggerPrefixes: ['/botmux', '/t', '/tw', '/workflow'], dmRequirePrefix: false,
  transport: 'platform', inboundTransport: 'auto', enableDm: true,
} as any) as any;

async function admittedEvent(text: string, eventId: string, quote?: { text?: string; topicRoot?: boolean }) {
  let captured: { data: any; ctx: any } | undefined;
  const deliver = createPersonalSubstituteInboundDelivery({
    larkAppId: 'cli_target', resolveMode: () => mode, ownsSession: () => false,
    handleThreadReply: async () => {},
    handleNewTopic: async (data, ctx) => { captured = { data, ctx }; ctx.ingressAdmission!.admitted = true; },
    admissionDeps: {
      dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW,
      isKnownOwnerEcho: () => false,
    },
    log: { info: () => {} },
  });
  await deliver({
    eventId, providerMessageId: '80001', openMessageId: `om_${eventId}`,
    chatId: 'oc_direct', providerChatId: 'oc_direct', openChatId: 'oc_direct',
    chatType: 'p2p', chatMode: 'direct', isExternal: false,
    ownerSelfChat: { chatId: 'oc_direct', peerOpenId: 'ou_owner' },
    p2pPeer: { chatId: 'oc_direct', peerOpenId: 'ou_owner', isOwnerSelfChat: true, isExternal: false },
    sender: { userId: 'owner-user', openId: 'ou_owner', senderType: 'user', isSelf: true },
    mentions: [], text, hasAttachments: false, createdAtMs: NOW,
    ...(quote ? {
      nativeQuotedMessageId: `om_quote_${eventId}`,
      ...(quote.topicRoot ? {
        rootMessageId: `om_${eventId}`, threadId: `omt_${eventId}`, nativeTopicRoot: true as const,
      } : { parentMessageId: `om_quote_${eventId}` }),
      ...(quote.text !== undefined ? { quotedMessage: {
        messageId: `om_quote_${eventId}`, chatId: 'oc_direct', text: quote.text, senderOpenId: 'ou_peer',
      } } : {}),
    } : {}),
  } as any, { pluginId: 'bridge', nativeP2p: true, self: { userId: 'owner-user', openId: 'ou_owner' } });
  if (!captured) throw new Error(`not admitted: ${eventId}`);
  return captured;
}

const noop = () => {};
const runNewTopic = loadDaemonFunctionUntil('handleNewTopicAdmittedInner', {
  needle: 'const promptContent = newTopicRefusalHint',
  returnSource: '{ content, promptContent, cmdContent, parsedContent: parsed.content, forcePrompt: forceTopic?.prompt }',
}, {
  config: { session: { dataDir: '/tmp/personal-bridge-new-topic-test' }, daemon: { backendType: 'tmux' } },
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  extractMessageTextForRouting: (message: any) => { try { return JSON.parse(message.content).text; } catch { return ''; } },
  replyWithCallbackUrlResult: async () => false,
  feedbackMaintenanceActive: () => false,
  handlePendingForkTopicInput: () => false,
  isCallbackUrl: () => false,
  emitPluginObservationLazy: noop,
  buildImMessageObservation: () => ({}),
  noteInboundSenderUnionId: noop,
  handleDocumentAskTextReply: () => false,
  prepareGroupBackground: async () => {},
  readPublicConversation: async () => ({ body: '', images: [] }),
  getBot: () => ({ config: { cliId: 'claude' }, botOpenId: 'ou_bot', botName: 'bot' }),
  createImgNumberer: () => (name: string) => name,
  resolveNonsupportMessage: async () => {},
  parseEventMessage,
  expandMergeForward: async () => ({ extraResources: [] }),
  mergeMessageMentions: (_seed: any, followup: any) => followup,
  learnFromMentions: noop,
  groupAutoTitleEligible: () => false,
  isSessionGroup: () => false,
  isKnownPeerBot: () => false,
  resolveInboundReplySenderIdentity,
  parseBotSteerDirective: () => ({ requested: false }),
  steerDirectiveMentionNames: () => [],
  feishuTemplateRequest: () => undefined,
  renderCommandTriggerPrompt: () => '',
  composeForwardFollowupContent: (seed: string, followup: string) => [seed, followup].filter(Boolean).join('\n'),
  stripCommandLaneMentions: (text: string) => text,
  stripBotMentions: (text: string) => text,
  parseTopicHeader, isTopicHeader, isTopicHeaderError,
  resolveTopicSpec: async () => ({ ok: true }),
  getProjectScanDirsForBot: () => [],
  trustedCallerForInboundTurn: async () => undefined,
  creatorFactsFromTrustedCaller: () => ({}),
  trustedCallerForTurn: () => undefined,
  senderIsBotTriState: () => false,
  reconcileRetiredInputBeforeBirth: async () => false,
  recordReceiverNativeBirthEvent: () => ({}),
  redactTraeLoginCommand: (text: string) => text,
  stripLeadingMentions: (text: string) => text,
  getActiveCount: () => 0,
  emitHookEvent: noop,
  handleV3SavedWorkflowCommandIfAny: async () => false,
  parseWorkflowGrillTrigger,
  isWorkflowFeatureEnabled: () => true,
  replyGrantRestrictionIfNeeded: async () => false,
  buildPersonalBridgeWorkflowPrompt,
  capPersonalBridgeExecutionText,
  isLegacyTemplateCommand,
  mentionOpeningBotConfig: (config: any) => config,
  prepareSubstituteModeAdmission: async () => undefined,
  validateBarePersonalSubstituteAdmission: async () => undefined,
  validateBotReadOnlyAdmission: () => undefined,
  isTMatesSelection: () => false,
  executeNewTopicSlash: async () => false,
  evaluateBotTalk: () => ({ allowed: true }),
  evaluateTalk: () => ({ allowed: true }),
  collabGateAdmissionDecision: () => ({ block: false }),
  buildCollabRoutingEvent: () => ({}),
  enforceMessageQuotaForCliInput: async () => true,
  tryDispatchSuperAgentInbound: async () => false,
  resolveAssistantSpawn: () => ({ kind: 'default' }),
  downloadResources: async () => ({ attachments: [], needLogin: false }),
  notifyDaemonResourceDownloadRefusal: async () => false,
  formatAttachmentRefusalsHint: () => '',
  formatZeroPromptAttachmentRefusals: () => '',
  groupContextBlocksHistory: () => false,
  zeroPromptInjectionForBot: () => false,
  buildQuoteHint: () => '',
  buildNativeP2pQuoteHint,
  resolveGroupChatNameForOncallTrace: async () => undefined,
  needsGroupNameForTraceScope: () => false,
  vcMeetingApplicationContext: () => '',
  oncallReportHint: () => '',
  ingressGapApplicationContext: () => '',
  dispatchProtocolApplicationContext: async () => '',
  secretaryV2ApplicationContext: async () => '',
  isBareSelfMention,
  buildInboundTopicContext,
  resolveBareSelfMentionPromptBody,
  groupContextReadPolicy: () => 'normal',
  zeroPromptTaskContent: (text: string) => text,
  tr: (key: string) => key,
  localeForBot: () => 'zh-CN',
});

async function runCase(text: string, eventId: string, bridge = true, quote?: { text?: string; topicRoot?: boolean }) {
  const { data, ctx } = await admittedEvent(text, eventId, quote);
  ctx.personalBridgeInbound = bridge;
  const result = await runNewTopic(data, ctx);
  const workerInput = buildNewTopicCliInput(
    result.promptContent, '00000000-0000-4000-8000-000000000001', 'claude',
    undefined, undefined, undefined, [], undefined, undefined, 'zh-CN', undefined,
    { promptInjection: 'none', larkAppId: 'cli_target', substituteTrigger: ctx.substituteTrigger },
  );
  return { result, workerContent: workerInput.content };
}

describe('personal bridge new-topic final model payload cap', () => {
  it('keeps ordinary prompt content capped', async () => {
    const { result } = await runCase(`/botmux ${'P'.repeat(CAP + 500)}`, 'ordinary');
    expect(Array.from(result.promptContent)).toHaveLength(CAP);
  });

  it('injects native P2P quoted text into the real new-topic prompt without a Bot lookup fallback', async () => {
    const quoted = await runCase('/botmux inspect the quote', 'native-quote', true, {
      text: 'colleague quoted <body> & link',
    });
    expect(quoted.result.promptContent).toContain('colleague quoted &lt;body&gt; &amp; link');
    expect(quoted.result.promptContent).toContain('source="native_p2p_user_token"');
    expect(quoted.result.promptContent).toContain('inspect the quote');
    expect(quoted.result.promptContent).not.toContain('botmux quoted');

    const missing = await runCase('/botmux answer without context', 'native-quote-missing', true, {});
    expect(missing.result.promptContent).toContain('answer without context');
    expect(missing.result.promptContent).not.toContain('botmux quoted');
    expect(missing.result.promptContent).not.toContain('<quoted_message');
  });

  it('keeps the original timeline quote after the native request becomes a topic root', async () => {
    const quoted = await runCase('/botmux inspect the root quote', 'native-root-quote', true, {
      text: 'timeline <quote> & context', topicRoot: true,
    });
    expect(quoted.result.promptContent).toContain('message_id="om_quote_native-root-quote"');
    expect(quoted.result.promptContent).toContain('timeline &lt;quote&gt; &amp; context');
    expect(quoted.result.promptContent).toContain('inspect the root quote');
    expect(quoted.result.promptContent).not.toContain('botmux quoted');
  });

  it.each(['/t', '/tw'])('caps %s execution text without changing the full command lane', async (command) => {
    const fullPrompt = 'T'.repeat(CAP + 500);
    const { result, workerContent } = await runCase(`${command} ${fullPrompt}`, `force-${command}`);
    expect(result.forcePrompt).toBe(fullPrompt);
    expect(result.cmdContent).toBe(fullPrompt);
    expect(Array.from(result.promptContent)).toHaveLength(CAP);
    expect(Array.from(workerContent)).toHaveLength(CAP);
  });

  it('caps the complete workflow prompt including its fixed wrapper', async () => {
    const { result, workerContent } = await runCase(`/workflow new ${'W'.repeat(CAP + 500)}`, 'workflow');
    expect(Array.from(result.promptContent)).toHaveLength(CAP);
    expect(Array.from(workerContent)).toHaveLength(CAP);
  });

  it('does not cap force-topic content for non-bridge ingress', async () => {
    const fullPrompt = 'T'.repeat(CAP + 500);
    const { result, workerContent } = await runCase(`/t ${fullPrompt}`, 'force-non-bridge', false);
    expect(Array.from(result.promptContent)).toHaveLength(Array.from(fullPrompt).length);
    expect(Array.from(workerContent)).toHaveLength(Array.from(fullPrompt).length);
  });
});
