import type { AgentAlias } from '../../core/agent-template-selector.js';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CONNECTOR_INSTRUCTION_MAX_LENGTH } from '../connector-limits.js';
import { CreateActionButton, DropdownMenu, FieldTitle, LoadingState, dropdownLabel } from './dashboard-components.js';
import { jget, jsend } from './dashboard-api.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { ModalDialog } from './modal-dialog.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { WebhookLogsContent } from './webhook-logs-page.js';
import { copyText } from './clipboard.js';
import { confirm } from './confirm-modal.js';
import {
  CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH,
  isValidConnectorLifecycleGroupNameTemplate,
} from '../../services/connector-lifecycle-group-name.js';
import { SearchableGroupPicker } from './searchable-group-picker.js';
import { buildGroupLabelMap, formatDisambiguatedGroupLabel } from './group-disambiguation.js';
import type { EntryAgent } from '../../core/entry-agent.js';
import { EntryAgentField, entryAgentKey } from './entry-agent-field.js';
import { EntryAgentStats } from './entry-agent-stats.js';
import { BotPickerChips } from './bot-picker-chips.js';

interface Connector {
  id: string;
  name: string;
  enabled: boolean;
  verify?: { type: 'token' | 'hmac-sha256' };
  target: {
    mode: 'dynamic' | 'fixed' | 'new-group';
    kind: 'turn' | 'workflow';
    botId: string;
    botIds?: string[];
    chatId?: string;
    allowChats?: string[];
    workflowId?: string;
    agent?: EntryAgent | null;
    agentAliases?: AgentAlias[];
    agentAliasPath?: string | null;
  };
  promptEnvelope: { sourceName: string; instruction?: string; trustPayload?: boolean };
  topicMessage?: {
    mode: 'default' | 'custom' | 'template' | 'none';
    text?: string;
    extractors?: Record<string, ConnectorTopicMessageExtractor>;
  };
  suppressFinalOutput?: boolean;
  hideThinking?: boolean;
  loggingPolicy?: { storePayload: boolean; storeHeaders: boolean; retentionDays: number };
  lifecycleExtractors?: { dedupKey: string } | null;
  lifecycleGroupName?: {
    mode: 'default' | 'fixed' | 'template';
    text?: string;
  };
}

interface ConnectorTopicMessageExtractor {
  path: string;
  kind: 'text' | 'mention';
  identityPath?: string;
  namePath?: string;
}

interface BotOpt {
  larkAppId: string;
  botName: string;
}

interface GroupOpt {
  chatId: string;
  name: string;
  bots: string[];
}

interface CreateForm {
  agent?: EntryAgent | null;
  agentAliases?: AgentAlias[];
  agentAliasPath?: string | null;
  name: string;
  botId: string;
  additionalBotIds: string[];
  kind: 'turn' | 'workflow';
  workflowId: string;
  mode: 'dynamic' | 'fixed' | 'new-group';
  chatId: string;
  manualChat: boolean;
  manualChatId: string;
  allowChats: string[];
  deduplicate: boolean;
  dedup: string;
  groupNameMode: 'default' | 'fixed' | 'template';
  groupNameText: string;
  instruction: string;
  topicMessageMode: 'default' | 'custom' | 'template' | 'none';
  topicMessageText: string;
  topicMessageExtractors: string;
  suppressFinalOutput: boolean;
  hideThinking: boolean;
  trustPayload: boolean;
  verify: 'token' | 'hmac-sha256';
  secret: string;
  storePayload: boolean;
}

interface CreatedConnector {
  name: string;
  mode: CreateForm['mode'];
  chatId?: string;
  url: string;
  secret?: string;
  isToken: boolean;
  isDynamic: boolean;
  exampleChat: string;
  rotated?: boolean;
}

type ConnectorsTab = 'webhooks' | 'logs';

export function replaceConnectorById<T extends { id: string }>(connectors: T[], updated: T): T[] {
  return connectors.map(connector => connector.id === updated.id ? updated : connector);
}

const emptyForm: CreateForm = {
  name: '',
  botId: '',
  additionalBotIds: [],
  kind: 'turn',
  workflowId: '',
  mode: 'dynamic',
  chatId: '',
  manualChat: false,
  manualChatId: '',
  allowChats: [],
  deduplicate: false,
  dedup: '',
  groupNameMode: 'default',
  groupNameText: '',
  instruction: '',
  topicMessageMode: 'default',
  topicMessageText: '',
  topicMessageExtractors: '{}',
  suppressFinalOutput: false,
  hideThinking: false,
  trustPayload: false,
  verify: 'token',
  secret: '',
  storePayload: true,
};

const CONNECTOR_TOPIC_MESSAGE_MAX_LENGTH = 200;
const CONNECTOR_TOPIC_EXTRACTORS_MAX_COUNT = 20;
const CONNECTOR_TOPIC_EXTRACTOR_ALIAS_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const CONNECTOR_TOPIC_EXTRACTOR_PATH_PATTERN = /^(?:\$\.)?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export interface ConnectorLoadPayload {
  bots: BotOpt[];
  groups: GroupOpt[];
  connectors: Connector[];
}

export type ConnectorLoadResolution =
  | { ok: true; data: ConnectorLoadPayload }
  | { ok: false; error: string };

function isApiResultOk(result: { status: number; body: any }): boolean {
  return result.status >= 200 && result.status < 300 && result.body?.ok !== false;
}

function apiResultError(result: { status: number; body: any }): string {
  const err = result.body?.error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  return `HTTP ${result.status}`;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'network_error';
}

export function resolveConnectorLoadResult(
  botsRes: { status: number; body: any },
  connectorsRes: { status: number; body: any },
  groupsRes: { status: number; body: any },
): ConnectorLoadResolution {
  for (const res of [botsRes, connectorsRes, groupsRes]) {
    if (!isApiResultOk(res)) {
      return { ok: false, error: apiResultError(res) };
    }
  }
  const nextBots = (Array.isArray(botsRes.body?.bots) ? botsRes.body.bots : []).map((b: any) => ({
    larkAppId: b.larkAppId,
    botName: b.botName || b.larkAppId,
  })) as BotOpt[];
  const nextGroups = (Array.isArray(groupsRes.body?.chats) ? groupsRes.body.chats : []).map((c: any) => ({
    chatId: c.chatId,
    name: c.name || '',
    bots: (c.memberBots || []).filter((mb: any) => mb.inChat).map((mb: any) => mb.larkAppId),
  })) as GroupOpt[];
  const nextConnectors = Array.isArray(connectorsRes.body?.connectors)
    ? (connectorsRes.body.connectors as Connector[])
    : [];
  return { ok: true, data: { bots: nextBots, groups: nextGroups, connectors: nextConnectors } };
}

function isSafeExtractorPath(path: string): boolean {
  if (!CONNECTOR_TOPIC_EXTRACTOR_PATH_PATTERN.test(path)) return false;
  const normalized = path.startsWith('$.') ? path.slice(2) : path;
  return normalized.split('.').every(segment => !UNSAFE_OBJECT_KEYS.has(segment));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function escapePosixSingleQuoted(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function encodeChatIdForUrl(value: string): string {
  // API-written chat IDs are normally ASCII, but a lone surrogate can reach
  // the stored connector and make encodeURIComponent throw. Replace invalid
  // code units so the one-time credential panel can still render.
  const wellFormed = Array.from(value, character => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint >= 0xd800 && codePoint <= 0xdfff ? '\uFFFD' : character;
  }).join('');
  return encodeURIComponent(wellFormed);
}

function normalizeFormForDirtyCheck(form: CreateForm): unknown {
  return {
    agent: entryAgentKey(form.agent),
    agentAliases: form.agentAliases ?? null,
    agentAliasPath: form.agentAliasPath || null,
    name: form.name,
    botId: form.botId,
    additionalBotIds: [...form.additionalBotIds],
    kind: form.kind,
    workflowId: form.workflowId,
    mode: form.mode,
    chatId: form.chatId,
    manualChat: form.manualChat,
    manualChatId: form.manualChatId,
    allowChats: [...form.allowChats],
    deduplicate: form.deduplicate,
    dedup: form.dedup,
    groupNameMode: form.groupNameMode,
    groupNameText: form.groupNameText,
    instruction: form.instruction,
    topicMessageMode: form.topicMessageMode,
    topicMessageText: form.topicMessageText,
    topicMessageExtractors: form.topicMessageExtractors,
    suppressFinalOutput: form.suppressFinalOutput,
    hideThinking: form.hideThinking,
    trustPayload: form.trustPayload,
    verify: form.verify,
    secret: form.secret,
    storePayload: form.storePayload,
  };
}

export function isConnectorFormDirty(baseline: CreateForm | null, current: CreateForm): boolean {
  if (!baseline) return false;
  return JSON.stringify(normalizeFormForDirtyCheck(baseline))
    !== JSON.stringify(normalizeFormForDirtyCheck(current));
}

export function buildConnectorTopicMessageConfig(
  mode: CreateForm['topicMessageMode'],
  rawText: string,
  rawExtractors: string,
):
  | { ok: true; value: NonNullable<Connector['topicMessage']> }
  | { ok: false; error: 'connectors.errTopicExtractors' | 'connectors.errTopicMessageTooLong' } {
  const text = rawText.trim();
  if ((mode === 'custom' || mode === 'template') && Array.from(text).length > CONNECTOR_TOPIC_MESSAGE_MAX_LENGTH) {
    return { ok: false, error: 'connectors.errTopicMessageTooLong' };
  }
  if (mode !== 'template') {
    return {
      ok: true,
      value: mode === 'custom' ? { mode, text } : { mode },
    };
  }

  try {
    const parsed = JSON.parse(rawExtractors) as unknown;
    if (!isPlainRecord(parsed)) {
      return { ok: false, error: 'connectors.errTopicExtractors' };
    }
    const keys = Object.getOwnPropertyNames(parsed);
    if (keys.length > CONNECTOR_TOPIC_EXTRACTORS_MAX_COUNT) {
      return { ok: false, error: 'connectors.errTopicExtractors' };
    }
    const extractors: Record<string, ConnectorTopicMessageExtractor> = {};
    for (const alias of keys) {
      if (!CONNECTOR_TOPIC_EXTRACTOR_ALIAS_PATTERN.test(alias)) {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      const entry = parsed[alias];
      if (!isPlainRecord(entry)) {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      const kind = entry.kind;
      if (kind !== 'text' && kind !== 'mention') {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      const path = typeof entry.path === 'string' ? entry.path.trim() : '';
      if (!isSafeExtractorPath(path)) {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      const identityPath = typeof entry.identityPath === 'string' ? entry.identityPath.trim() : undefined;
      const namePath = typeof entry.namePath === 'string' ? entry.namePath.trim() : undefined;
      if (kind === 'text' && (identityPath || namePath)) {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      if ((identityPath && !isSafeExtractorPath(identityPath)) || (namePath && !isSafeExtractorPath(namePath))) {
        return { ok: false, error: 'connectors.errTopicExtractors' };
      }
      extractors[alias] = {
        path,
        kind,
        ...(identityPath ? { identityPath } : {}),
        ...(namePath ? { namePath } : {}),
      };
    }
    return { ok: true, value: { mode, text, extractors } };
  } catch {
    return { ok: false, error: 'connectors.errTopicExtractors' };
  }
}

export function trimConnectorLifecycleGroupNameInput(text: string): string {
  return Array.from(text).slice(0, CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH).join('');
}

export function buildConnectorLifecycleGroupNameConfig(
  mode: CreateForm['groupNameMode'],
  rawText: string,
):
  | { ok: true; value: NonNullable<Connector['lifecycleGroupName']> }
  | { ok: false; error: 'connectors.errGroupName' | 'connectors.errGroupNameTemplate' } {
  const text = rawText.trim();
  if (mode === 'default') return { ok: true, value: { mode } };
  if (!text || Array.from(text).length > CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH) {
    return { ok: false, error: 'connectors.errGroupName' };
  }
  if (mode === 'template' && !isValidConnectorLifecycleGroupNameTemplate(text)) {
    return { ok: false, error: 'connectors.errGroupNameTemplate' };
  }
  return { ok: true, value: { mode, text } };
}

export function buildConnectorKindOptions(
  tr: (key: string) => string,
): Array<{ value: 'turn' | 'workflow'; label: string; disabled?: boolean }> {
  return [
    { value: 'turn', label: tr('connectors.kindTurn') },
    {
      value: 'workflow',
      label: tr('connectors.kindWorkflowRetiring'),
      disabled: true,
    },
  ];
}

export function normalizeConnectorBotIds(triggerBotId: string, extraBotIds: string[]): string[] {
  return Array.from(new Set([triggerBotId, ...extraBotIds].map(id => id.trim()).filter(Boolean)));
}

export function additionalConnectorBotIds(triggerBotId: string, botIds: string[] | undefined): string[] {
  return normalizeConnectorBotIds(triggerBotId, botIds ?? []).filter(id => id !== triggerBotId);
}

export function buildConnectorTargetBody(form: Pick<CreateForm,
  'kind' | 'mode' | 'botId' | 'additionalBotIds' | 'chatId' | 'allowChats' | 'workflowId' | 'agent' | 'agentAliases' | 'agentAliasPath'
>): Connector['target'] {
  const target: Connector['target'] = { kind: form.kind, mode: form.mode, botId: form.botId };
  if (form.kind === 'turn' && form.agentAliases !== undefined) target.agentAliases = form.agentAliases;
  if (form.kind === 'turn' && form.agentAliasPath !== undefined) target.agentAliasPath = form.agentAliasPath || null;
  if (form.kind === 'turn' && form.agent !== undefined) target.agent = form.agent;
  if (form.mode === 'fixed' && form.chatId) target.chatId = form.chatId;
  if (form.mode === 'dynamic') target.allowChats = form.allowChats;
  if (form.kind === 'workflow' && form.workflowId) target.workflowId = form.workflowId;
  if (form.mode === 'new-group') {
    target.botIds = normalizeConnectorBotIds(form.botId, form.additionalBotIds);
  } else {
    target.botIds = [];
  }
  return target;
}

function webhookUrl(id: string): string {
  const origin = typeof location !== 'undefined' && location?.origin && /^https?:\/\//i.test(location.origin)
    ? location.origin
    : '';
  return `${origin}/webhook/${encodeURIComponent(id)}`;
}

export function sanitizeWebhookUrl(rawUrl: string | undefined, fallbackId: string): string {
  const fallback = webhookUrl(fallbackId);
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!candidate || /[\u0000-\u001f\u007f\s]/.test(candidate)) return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

export function buildWebhookCurlCommand(
  url: string,
  isDynamic: boolean,
  exampleChat: string,
): string {
  let callUrl = url;
  if (isDynamic) {
    const trimmedChat = exampleChat.trim();
    const encodedChat = !trimmedChat || trimmedChat === '<chatId>'
      ? '<chatId>'
      : encodeChatIdForUrl(trimmedChat);
    const sep = callUrl.includes('?') ? '&' : '?';
    callUrl = `${callUrl}${sep}chatId=${encodedChat}`;
  }
  return `curl -X POST '${escapePosixSingleQuoted(callUrl)}' -H 'content-type: application/json' -d '{}'`;
}

function ConnectorDropdown<T extends string>(props: {
  id: string;
  label: string;
  value: T;
  options: Array<{ value: T; label: ReactNode; disabled?: boolean }>;
  onChange(value: T): void;
}): React.JSX.Element {
  return (
    <DropdownMenu
      id={props.id}
      className="connector-form-menu"
      ariaLabel={props.label}
      value={props.value}
      label={dropdownLabel(props.options, props.value)}
      options={props.options}
      onChange={props.onChange}
    />
  );
}

function botGroups(groups: GroupOpt[], botId: string): GroupOpt[] {
  return groups.filter(g => g.bots.includes(botId));
}

function buildAllowlistGroups(
  editingConnector: Connector | null,
  botId: string,
  groupsForBot: GroupOpt[],
  tr: (key: string, params?: Record<string, string | number>) => string,
): Array<{ chatId: string; name: string }> {
  const savedTarget = editingConnector?.target;
  if (savedTarget?.mode !== 'dynamic' || savedTarget.botId !== botId) return groupsForBot;
  const listed = new Set(groupsForBot.map(group => group.chatId));
  const storedOnly = [...new Set(savedTarget.allowChats ?? [])].filter(chatId => !listed.has(chatId));
  return [...groupsForBot, ...storedOnly.map(chatId => ({
    chatId,
    name: tr('connectors.allowSavedGroupUnavailable', { id: chatId }),
  }))];
}

function formFromConnector(connector: Connector, groups: GroupOpt[]): CreateForm {
  const chatId = connector.target.chatId || '';
  const knownChat = chatId && botGroups(groups, connector.target.botId).some(group => group.chatId === chatId);
  return {
    agent: connector.target.agent,
    agentAliases: connector.target.agentAliases,
    agentAliasPath: connector.target.agentAliasPath,
    name: connector.name,
    botId: connector.target.botId,
    additionalBotIds: additionalConnectorBotIds(connector.target.botId, connector.target.botIds),
    kind: connector.target.kind,
    workflowId: connector.target.workflowId || '',
    mode: connector.target.mode,
    chatId: knownChat ? chatId : '',
    manualChat: Boolean(chatId && !knownChat),
    manualChatId: knownChat ? '' : chatId,
    allowChats: connector.target.allowChats || [],
    deduplicate: Boolean(connector.lifecycleExtractors?.dedupKey),
    dedup: connector.lifecycleExtractors?.dedupKey || '',
    groupNameMode: connector.lifecycleGroupName?.mode || 'default',
    groupNameText: connector.lifecycleGroupName?.text || '',
    instruction: connector.promptEnvelope?.instruction || '',
    topicMessageMode: connector.topicMessage?.mode || 'default',
    topicMessageText: connector.topicMessage?.text || '',
    topicMessageExtractors: JSON.stringify(connector.topicMessage?.extractors || {}, null, 2),
    suppressFinalOutput: connector.suppressFinalOutput === true,
    hideThinking: connector.hideThinking === true,
    trustPayload: connector.promptEnvelope?.trustPayload === true,
    verify: connector.verify?.type || 'token',
    secret: '',
    storePayload: connector.loggingPolicy?.storePayload !== false,
  };
}

function ConnectorsSubNav(props: { active: ConnectorsTab }): React.JSX.Element {
  const tr = useT();
  const isWebhooks = props.active === 'webhooks';
  const isLogs = props.active === 'logs';
  return (
    <nav className="connectors-subnav-slot connectors-subnav insight-tabs" role="tablist" aria-label={tr('nav.connectors')}>
      <a href="#/connectors" className={`itab${isWebhooks ? ' on' : ''}`} role="tab" aria-selected={isWebhooks}>{tr('connectors.tabWebhooks')}</a>
      <a href="#/connectors/logs" className={`itab${isLogs ? ' on' : ''}`} role="tab" aria-selected={isLogs}>{tr('connectors.tabLogs')}</a>
    </nav>
  );
}

export function ConnectorsPage(props: { tab: ConnectorsTab }) {
  const tr = useT();
  // useT returns the stable module-level t; subscribe to the locale so the
  // translated synthetic group names built inside allowlistGroups recompute
  // after a dashboard language switch instead of keeping the old language.
  const locale = useDashboardLocale();
  const mountedRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeqRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const createOpenRef = useRef(false);
  const editingConnectorRef = useRef<Connector | null>(null);
  const formBaselineRef = useRef<CreateForm | null>(null);
  const formRef = useRef<CreateForm>(emptyForm);
  const createdRef = useRef<CreatedConnector | null>(null);
  const submittingRef = useRef(false);
  const closeConfirmingRef = useRef(false);
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const prevBotIdRef = useRef(emptyForm.botId);
  const [bots, setBots] = useState<BotOpt[]>([]);
  const [groups, setGroups] = useState<GroupOpt[]>([]);
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<CreateForm>(emptyForm);
  const [createMsg, setCreateMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [created, setCreated] = useState<CreatedConnector | null>(null);
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingConnector, setEditingConnector] = useState<Connector | null>(null);
  const [editMsg, setEditMsg] = useState<{ id: string; text: string; error?: boolean } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());

  formRef.current = form;
  createdRef.current = created;
  createOpenRef.current = createOpen;
  editingConnectorRef.current = editingConnector;

  const instruction = form.instruction.trim();
  const instructionTooLong = instruction.length > CONNECTOR_INSTRUCTION_MAX_LENGTH;
  const groupsForBot = useMemo(() => botGroups(groups, form.botId), [groups, form.botId]);
  const allowlistGroups = useMemo(
    () => buildAllowlistGroups(editingConnector, form.botId, groupsForBot, tr),
    [editingConnector, form.botId, groupsForBot, tr, locale],
  );
  const additionalBotOptions = useMemo(() => bots.filter(bot => bot.larkAppId !== form.botId), [bots, form.botId]);
  const additionalBotGroups = useMemo(
    () => additionalBotOptions.map(bot => ({ chatId: bot.larkAppId, name: bot.botName || bot.larkAppId, bots: [] })),
    [additionalBotOptions],
  );
  const additionalBotChips = useMemo(() => {
    const selected = form.additionalBotIds
      .map(id => additionalBotOptions.find(bot => bot.larkAppId === id))
      .filter((bot): bot is BotOpt => Boolean(bot));
    if (!selected.length) return undefined;
    return (
      <BotPickerChips
        bots={selected}
        onRemove={larkAppId => setForm(cur => ({ ...cur, additionalBotIds: cur.additionalBotIds.filter(id => id !== larkAppId) }))}
      />
    );
  }, [additionalBotOptions, form.additionalBotIds]);
  const botOptions = useMemo(
    () => bots.length
      ? bots.map(bot => ({ value: bot.larkAppId, label: bot.botName }))
      : [{ value: '', label: tr('connectors.noOnlineBots') }],
    [bots, tr],
  );
  const kindOptions = useMemo(() => buildConnectorKindOptions(tr), [tr]);
  const modeOptions = useMemo(() => [
    { value: 'dynamic' as const, label: tr('connectors.modeDynamic') },
    { value: 'fixed' as const, label: tr('connectors.modeFixed') },
    { value: 'new-group' as const, label: tr('connectors.modeNewGroup') },
  ], [tr]);
  const verifyOptions = useMemo(() => [
    { value: 'token' as const, label: tr('connectors.verifyToken') },
    { value: 'hmac-sha256' as const, label: tr('connectors.verifyHmac') },
  ], [tr]);
  // Mirrors the server gate (connectorPayloadTrustBlocker): a trusted payload is
  // only offered on a verified connector. The server re-checks on save and at
  // dispatch, so this is presentation, not the boundary.
  const trustPayloadAllowed = form.kind === 'turn' && (form.verify === 'token' || form.verify === 'hmac-sha256');

  const groupLabelMap = useMemo(() => buildGroupLabelMap(groups), [groups]);
  const groupName = useCallback(
    (chatId: string): string => formatDisambiguatedGroupLabel(groupLabelMap, chatId),
    [groupLabelMap],
  );

  const normalizeFormForLoadedData = useCallback((
    nextBots: BotOpt[],
    nextGroups: GroupOpt[],
    options: { syncBaseline?: boolean } = {},
  ) => {
    setForm(cur => {
      const botId = cur.botId && nextBots.some(b => b.larkAppId === cur.botId)
        ? cur.botId
        : (nextBots[0]?.larkAppId ?? '');
      const availableGroups = botGroups(nextGroups, botId);
      const chatId = cur.chatId && availableGroups.some(g => g.chatId === cur.chatId)
        ? cur.chatId
        : (availableGroups[0]?.chatId ?? '');
      const botSet = new Set(nextBots.map(b => b.larkAppId));
      const next = {
        ...cur,
        botId,
        additionalBotIds: cur.additionalBotIds.filter(id => id !== botId && botSet.has(id)),
        chatId,
      };
      // Automatic selection while the user has not edited the form must not
      // make the untouched draft look dirty when it is closed.
      if (options.syncBaseline) formBaselineRef.current = next;
      return next;
    });
  }, []);

  const load = useCallback(async (options?: { silent?: boolean }): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    if (!options?.silent) setLoading(true);
    try {
      const [bl, cl, gl] = await Promise.all([jget('/api/bots'), jget('/api/connectors'), jget('/api/groups')]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return false;
      const resolved = resolveConnectorLoadResult(bl, cl, gl);
      if (!resolved.ok) {
        setLoadError(resolved.error);
        return false;
      }
      hasLoadedOnceRef.current = true;
      setHasLoaded(true);
      setLoadError(null);
      setBots(resolved.data.bots);
      setGroups(resolved.data.groups);
      setConnectors(resolved.data.connectors);
      const isPristineCreate = createOpenRef.current
        && editingConnectorRef.current === null
        && !formRef.current.botId
        && !isConnectorFormDirty(formBaselineRef.current, formRef.current);
      const canNormalizeForm = !createOpenRef.current
        || isPristineCreate
        || (editingConnectorRef.current === null && !formRef.current.botId);
      if (canNormalizeForm) {
        normalizeFormForLoadedData(resolved.data.bots, resolved.data.groups, {
          syncBaseline: isPristineCreate,
        });
      }
      return true;
    } catch (error) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return false;
      setLoadError(formatErrorMessage(error));
      return false;
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [normalizeFormForLoadedData]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [load]);

  useEffect(() => {
    const botChanged = prevBotIdRef.current !== form.botId;
    prevBotIdRef.current = form.botId;
    if (createOpenRef.current && !botChanged) return;
    if (!hasLoadedOnceRef.current && !botChanged) return;
    const valid = new Set(groupsForBot.map(g => g.chatId));
    const allowlistIds = new Set(allowlistGroups.map(group => group.chatId));
    setForm(cur => ({
      ...cur,
      additionalBotIds: cur.additionalBotIds.filter(id => id !== cur.botId),
      chatId: cur.chatId && valid.has(cur.chatId) ? cur.chatId : (groupsForBot[0]?.chatId ?? ''),
      allowChats: cur.allowChats.filter(id => allowlistIds.has(id)),
    }));
  }, [allowlistGroups, form.botId, groupsForBot]);

  function acquirePending(id: string): boolean {
    if (pendingIdsRef.current.has(id)) return false;
    pendingIdsRef.current.add(id);
    setPendingIds(new Set(pendingIdsRef.current));
    return true;
  }

  function releasePending(id: string): void {
    if (!pendingIdsRef.current.delete(id)) return;
    if (mountedRef.current) setPendingIds(new Set(pendingIdsRef.current));
  }

  function resetAndCloseModal(): void {
    createOpenRef.current = false;
    editingConnectorRef.current = null;
    createdRef.current = null;
    formBaselineRef.current = null;
    setCreateOpen(false);
    setCreateMsg(null);
    setCreated(null);
    setEditingConnector(null);
  }

  function modeLabel(m: string): string {
    return m === 'fixed'
      ? tr('connectors.modeLabelFixed')
      : m === 'new-group'
        ? tr('connectors.modeLabelNewGroup')
        : tr('connectors.modeLabelDynamic');
  }

  function kindLabel(k: string): string {
    return k === 'workflow' ? tr('connectors.kindLabelWorkflow') : tr('connectors.kindLabelTurn');
  }

  function patchForm(patch: Partial<CreateForm>): void {
    setForm(cur => {
      const next = { ...cur, ...patch };
      formRef.current = next;
      return next;
    });
  }

  function openCreateModal(): void {
    setCreateMsg(null);
    createdRef.current = null;
    setCreated(null);
    editingConnectorRef.current = null;
    setEditingConnector(null);
    const botId = formRef.current.botId || bots[0]?.larkAppId || '';
    const initialForm: CreateForm = {
      ...emptyForm,
      botId,
      chatId: botGroups(groups, botId)[0]?.chatId || '',
    };
    prevBotIdRef.current = initialForm.botId;
    formBaselineRef.current = initialForm;
    formRef.current = initialForm;
    setForm(initialForm);
    createOpenRef.current = true;
    setCreateOpen(true);
  }

  function openEditModal(connector: Connector): void {
    if (pendingIdsRef.current.has(connector.id)) return;
    setCreateMsg(null);
    createdRef.current = null;
    setCreated(null);
    setEditMsg(null);
    editingConnectorRef.current = connector;
    setEditingConnector(connector);
    const initialForm = formFromConnector(connector, groups);
    prevBotIdRef.current = initialForm.botId;
    formBaselineRef.current = initialForm;
    formRef.current = initialForm;
    setForm(initialForm);
    createOpenRef.current = true;
    setCreateOpen(true);
  }

  async function closeCreateModal(source: 'explicit' | 'dismiss' = 'explicit'): Promise<void> {
    if (submittingRef.current || creating) return;
    if (createdRef.current) {
      if (source === 'dismiss') return;
      resetAndCloseModal();
      return;
    }
    if (isConnectorFormDirty(formBaselineRef.current, formRef.current)) {
      if (closeConfirmingRef.current) return;
      closeConfirmingRef.current = true;
      try {
        const discard = await confirm({
          title: tr('workspaceAgents.discardTitle'),
          message: tr('workspaceAgents.discard'),
          confirmLabel: tr('workspaceAgents.discardConfirm'),
          cancelLabel: tr('common.cancel'),
          danger: true,
        });
        if (!discard || !mountedRef.current) return;
      } finally {
        closeConfirmingRef.current = false;
      }
    }
    resetAndCloseModal();
  }

  async function submitConnector(): Promise<void> {
    if (submittingRef.current) return;
    setCreateMsg(null);
    createdRef.current = null;
    setCreated(null);
    const name = form.name.trim();
    const botId = form.botId;
    if (!name) { setCreateMsg({ text: tr('connectors.errName'), error: true }); return; }
    if (!botId) { setCreateMsg({ text: tr('connectors.errBot'), error: true }); return; }
    if (form.kind === 'workflow') {
      setCreateMsg({ text: tr('connectors.errLegacyWorkflowRetired'), error: true });
      return;
    }
    if (instructionTooLong) {
      setCreateMsg({
        text: tr('connectors.errInstructionTooLong', { max: CONNECTOR_INSTRUCTION_MAX_LENGTH }),
        error: true,
      });
      return;
    }
    const topicMessageText = form.topicMessageText.trim();
    if ((form.topicMessageMode === 'custom' || form.topicMessageMode === 'template') && !topicMessageText) {
      setCreateMsg({ text: tr('connectors.errTopicMessage'), error: true });
      return;
    }
    const topicMessage = buildConnectorTopicMessageConfig(
      form.topicMessageMode,
      topicMessageText,
      form.topicMessageExtractors,
    );
    if (!topicMessage.ok) {
      setCreateMsg({ text: tr(topicMessage.error, { max: CONNECTOR_TOPIC_MESSAGE_MAX_LENGTH }), error: true });
      return;
    }

    const chatId = form.manualChat ? form.manualChatId.trim() : form.chatId;
    if (form.mode === 'fixed' && !chatId) {
      setCreateMsg({ text: tr('connectors.errChat'), error: true });
      return;
    }
    const body: any = {
      name,
      enabled: editingConnector?.enabled ?? true,
      target: buildConnectorTargetBody({ ...form, chatId,
        agentAliases: JSON.stringify(form.agentAliases) === JSON.stringify(editingConnector?.target.agentAliases) ? undefined : form.agentAliases,
        agentAliasPath: form.agentAliasPath === editingConnector?.target.agentAliasPath ? undefined : form.agentAliasPath,
        agent: editingConnector && entryAgentKey(form.agent) === entryAgentKey(editingConnector.target.agent) ? undefined : form.agent,
      }),
      promptEnvelope: { sourceName: name, instruction, trustPayload: form.trustPayload && trustPayloadAllowed },
      topicMessage: topicMessage.value,
      suppressFinalOutput: form.suppressFinalOutput,
      ...(form.kind === 'turn' ? { hideThinking: form.hideThinking } : {}),
      verify: { type: form.verify },
      // The form owns only body recording. Let the server preserve other
      // policy fields, and an unchanged checkbox, on an existing connector.
      ...(!editingConnector || form.storePayload !== (editingConnector.loggingPolicy?.storePayload !== false)
        ? { loggingPolicy: { storePayload: form.storePayload } } : {}),
    };
    if (form.mode === 'new-group') {
      const dedup = form.dedup.trim();
      if (form.deduplicate && !dedup) { setCreateMsg({ text: tr('connectors.errDedup'), error: true }); return; }
      body.lifecycleExtractors = form.deduplicate ? { dedupKey: dedup } : null;
      const lifecycleGroupName = buildConnectorLifecycleGroupNameConfig(
        form.groupNameMode,
        form.groupNameText,
      );
      if (!lifecycleGroupName.ok) {
        setCreateMsg({ text: tr(lifecycleGroupName.error), error: true });
        return;
      }
      body.lifecycleGroupName = lifecycleGroupName.value;
    } else {
      body.lifecycleExtractors = null;
    }
    if (form.secret.trim()) body.secret = form.secret.trim();

    submittingRef.current = true;
    setCreating(true);
    setCreateMsg({ text: tr(editingConnector ? 'connectors.saving' : 'connectors.creating') });
    try {
      const r = await jsend(
        editingConnector ? 'PUT' : 'POST',
        editingConnector ? `/api/connectors/${encodeURIComponent(editingConnector.id)}` : '/api/connectors',
        body,
      );
      if (!mountedRef.current) return;
      if ((r.status === 201 || r.status === 200) && r.body?.ok) {
        if (editingConnector) {
          const editedId = editingConnector.id;
          const updated = r.body.connector as Connector;
          setConnectors(current => replaceConnectorById(current, updated));
          // A changed secret/token is shown only once. `body.secret` holds the
          // value the user typed this edit; `r.body.secret` is present when the
          // server auto-generated one. Either way, surface it in the same
          // one-time panel new connectors use — otherwise the new token is lost
          // and a token-mode connector can never be triggered again.
          const rotatedSecret = r.body.secret ?? body.secret;
          if (rotatedSecret) {
            const editUrl = sanitizeWebhookUrl(r.body.webhookUrl, updated.id);
            const editIsToken = (updated.verify?.type ?? 'token') === 'token';
            const editIsDynamic = updated.target.mode === 'dynamic';
            const editExampleChat = editIsDynamic
              ? (updated.target.allowChats?.[0] || '<chatId>')
              : '';
            const nextCreated: CreatedConnector = {
              name,
              mode: updated.target.mode,
              chatId: updated.target.chatId,
              url: editUrl,
              secret: rotatedSecret,
              isToken: editIsToken,
              isDynamic: editIsDynamic,
              exampleChat: editExampleChat,
              rotated: true,
            };
            setCreateMsg(null);
            createdRef.current = nextCreated;
            setCreated(nextCreated);
            formBaselineRef.current = null;
            // Keep editingConnector set so the modal header still reads "edit";
            // closeCreateModal clears it when the user dismisses the panel.
            await load({ silent: true });
            return;
          }
          setEditMsg({ id: editedId, text: tr('connectors.updated') });
          resetAndCloseModal();
          return;
        }
        const url = sanitizeWebhookUrl(r.body.webhookUrl, r.body.connector.id);
        const isToken = (r.body.connector?.verify?.type ?? 'token') === 'token';
        const isDynamic = form.mode === 'dynamic';
        const exampleChat = isDynamic ? (body.target.allowChats?.[0] || '<chatId>') : '';
        const nextCreated: CreatedConnector = {
          name,
          mode: form.mode,
          chatId: body.target.chatId,
          url,
          secret: r.body.secret,
          isToken,
          isDynamic,
          exampleChat,
        };
        setCreateMsg(null);
        createdRef.current = nextCreated;
        setCreated(nextCreated);
        formBaselineRef.current = null;
        setForm(cur => {
          const reset: CreateForm = {
            ...emptyForm,
            agent: undefined,
            agentAliases: undefined,
            agentAliasPath: undefined,
            botId: cur.botId,
            mode: cur.mode,
            chatId: cur.chatId,
            verify: cur.verify,
          };
          formRef.current = reset;
          return reset;
        });
        await load({ silent: true });
      } else {
        const code = r.body?.error;
        const e = code === 'instruction_too_long'
          ? tr('connectors.errInstructionTooLong', { max: CONNECTOR_INSTRUCTION_MAX_LENGTH })
          : code === 'trust_payload_requires_verification'
            ? tr('connectors.errTrustPayloadVerify')
            : code === 'trust_payload_requires_turn_target'
              ? tr('connectors.errTrustPayloadTurn')
              : code ?? r.status;
        setCreateMsg({ text: tr(editingConnector ? 'connectors.saveFailed' : 'connectors.createFailed', { error: String(e) }), error: true });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setCreateMsg({
        text: tr(editingConnector ? 'connectors.saveFailed' : 'connectors.createFailed', { error: formatErrorMessage(error) }),
        error: true,
      });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setCreating(false);
    }
  }

  async function toggleConnector(connector: Connector): Promise<void> {
    if (!acquirePending(connector.id)) return;
    setEditMsg({ id: connector.id, text: tr(connector.enabled ? 'connectors.disabling' : 'connectors.enabling') });
    try {
      const r = await jsend('PATCH', `/api/connectors/${encodeURIComponent(connector.id)}`, { enabled: !connector.enabled });
      if (!mountedRef.current) return;
      if (r.status === 200 && r.body?.ok) {
        setEditMsg(null);
        await load({ silent: true });
      } else {
        const e = r.body?.error || r.status;
        setEditMsg({ id: connector.id, text: tr('connectors.toggleFailed', { error: String(e) }), error: true });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setEditMsg({ id: connector.id, text: tr('connectors.toggleFailed', { error: formatErrorMessage(error) }), error: true });
    } finally {
      releasePending(connector.id);
    }
  }

  async function togglePayloadLogging(connector: Connector): Promise<void> {
    if (!acquirePending(connector.id)) return;
    const current = connector.loggingPolicy?.storePayload !== false;
    setEditMsg({ id: connector.id, text: tr('connectors.saving') });
    try {
      const r = await jsend('PUT', `/api/connectors/${encodeURIComponent(connector.id)}`, {
        loggingPolicy: { storePayload: !current },
      });
      if (!mountedRef.current) return;
      if (r.status === 200 && r.body?.ok) {
        setEditMsg(null);
        await load({ silent: true });
      } else {
        const e = r.body?.error || r.status;
        setEditMsg({ id: connector.id, text: tr('connectors.saveFailed', { error: String(e) }), error: true });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setEditMsg({ id: connector.id, text: tr('connectors.saveFailed', { error: formatErrorMessage(error) }), error: true });
    } finally {
      releasePending(connector.id);
    }
  }

  async function deleteConnector(connector: Connector): Promise<void> {
    if (!acquirePending(connector.id)) return;
    try {
      if (!await confirm({ title: tr('connectors.deleteTitle'), message: tr('connectors.delConfirm'), danger: true })) return;
      if (!mountedRef.current) return;
      setEditMsg({ id: connector.id, text: tr('connectors.deleting') });
      const r = await jsend('DELETE', `/api/connectors/${encodeURIComponent(connector.id)}`);
      if (!mountedRef.current) return;
      if (r.status === 200 && r.body?.ok) {
        setEditMsg(null);
        setConnectors(current => current.filter(item => item.id !== connector.id));
        if (editingConnectorRef.current?.id === connector.id) {
          resetAndCloseModal();
        }
        await load({ silent: true });
      } else {
        const e = r.body?.error || r.status;
        setEditMsg({ id: connector.id, text: tr('connectors.deleteFailed', { error: String(e) }), error: true });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setEditMsg({ id: connector.id, text: tr('connectors.deleteFailed', { error: formatErrorMessage(error) }), error: true });
    } finally {
      releasePending(connector.id);
    }
  }

  function copyConnectorUrl(connector: Connector): void {
    void copyText(webhookUrl(connector.id), tr('connectors.copy')).then(copied => {
      if (!copied || !mountedRef.current) return;
      setCopiedId(connector.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedId(null);
      }, 1200);
    });
  }

  return (
    <section className="page connectors-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('nav.connectors')}</p>
          <h1>{tr('nav.connectors')}</h1>
        </div>
        <div className="page-heading-actions">
          {props.tab === 'webhooks' ? (
            <CreateActionButton className="page-primary-action connector-create-trigger" onClick={openCreateModal}>
              {tr('connectors.createTitle')}
            </CreateActionButton>
          ) : (
            <a className="button page-primary-action" href="#/connectors">{tr('webhookLogs.manage')}</a>
          )}
        </div>
      </div>

      <ConnectorsSubNav active={props.tab} />

      {props.tab === 'webhooks' ? (
        <>
          <ModalDialog
            open={createOpen}
            backdropClose={false}
            className="connector-create-modal"
            onRequestClose={() => void closeCreateModal('dismiss')}
            onOpen={dialog => {
              const body = dialog.querySelector<HTMLElement>('.connector-modal-body');
              if (body) body.scrollTop = 0;
            }}
          >
            <article className="connector-modal-card">
              <header className="connector-modal-header">
                <h3>{tr(editingConnector ? 'connectors.editTitle' : 'connectors.createTitle')}</h3>
                <button
                  type="button"
                  className="connector-modal-close"
                  aria-label={tr('connectors.close')}
                  title={tr('connectors.close')}
                  disabled={creating}
                  onClick={() => void closeCreateModal('explicit')}
                >
                  <span aria-hidden="true">&times;</span>
                </button>
              </header>
              <div className="connector-modal-body">
              {created ? <CreatedPanel created={created} groupName={groupName} /> : (
                <>
                <div className="cn-form">
          <label className="cn-field" htmlFor="cn-name">
            <FieldTitle>{tr('connectors.fName')}</FieldTitle>
            <input id="cn-name" value={form.name} onChange={e => patchForm({ name: e.currentTarget.value })} placeholder={tr('connectors.fNamePh')} />
          </label>

          <div className="cn-field">
            <FieldTitle>{tr('connectors.fBot')}</FieldTitle>
            <ConnectorDropdown
              id="cn-bot"
              label={tr('connectors.fBot')}
              value={form.botId}
              options={botOptions}
              onChange={botId => setForm(cur => {
                if (botId === cur.botId) return cur;
                // Stored-only selections belong to the original bot. When a
                // user changes bots, keep only groups seen in both rosters.
                const visible = new Set(botGroups(groups, cur.botId).map(group => group.chatId));
                const nextGroups = botGroups(groups, botId);
                const nextValid = new Set(nextGroups.map(group => group.chatId));
                const nextAllowlist = new Set(
                  buildAllowlistGroups(editingConnector, botId, nextGroups, tr).map(group => group.chatId),
                );
                const next: CreateForm = {
                  ...cur,
                  botId,
                  chatId: cur.chatId && nextValid.has(cur.chatId) ? cur.chatId : (nextGroups[0]?.chatId ?? ''),
                  allowChats: cur.allowChats.filter(id => visible.has(id) && nextAllowlist.has(id)),
                  additionalBotIds: cur.additionalBotIds.filter(id => id !== botId),
                };
                formRef.current = next;
                return next;
              })}
            />
          </div>

          {form.kind === 'turn' && <div className={form.agent?.kind === 'weighted' ? 'cn-field-wide' : 'cn-field'}>
            <EntryAgentField label={tr('entryAgent.webhook')} dataInput="connectorEntryAgent" menuClassName="connector-form-menu"
              aliases={form.agentAliases} onAliasesChange={agentAliases => patchForm({ agentAliases })}
              aliasPath={form.agentAliasPath ?? ''} onAliasPathChange={agentAliasPath => patchForm({ agentAliasPath })}
              value={form.agent} onChange={agent => patchForm({ agent })} />
          </div>}

          {editingConnector?.target.kind === 'turn' && editingConnector.target.botId === form.botId && form.kind === 'turn' &&
            <div className="cn-field-wide"><EntryAgentStats appId={form.botId} connectorId={editingConnector.id} /></div>}

          <div className="cn-field">
            <FieldTitle>{tr('connectors.fKind')}</FieldTitle>
            <ConnectorDropdown
              id="cn-kind"
              label={tr('connectors.fKind')}
              value={form.kind}
              options={kindOptions}
              onChange={kind => patchForm({ kind })}
            />
          </div>

          {form.kind === 'workflow' ? (
            <label className="cn-field" htmlFor="cn-wf">
              <FieldTitle>{tr('connectors.fWf')}</FieldTitle>
              <input id="cn-wf" value={form.workflowId} onChange={e => patchForm({ workflowId: e.currentTarget.value })} placeholder="workflowId" />
            </label>
          ) : null}

          <div className="cn-field">
            <FieldTitle>{tr('connectors.fMode')}</FieldTitle>
            <ConnectorDropdown
              id="cn-mode"
              label={tr('connectors.fMode')}
              value={form.mode}
              options={modeOptions}
              onChange={mode => patchForm({ mode })}
            />
          </div>

          {form.mode === 'fixed' ? (
            <div className="cn-field cn-field-wide">
              <FieldTitle>{tr('connectors.fFixedChat')}</FieldTitle>
              <div className="connector-chat-control">
                {form.manualChat ? (
                  <input
                    id="cn-chat"
                    value={form.manualChatId}
                    onChange={e => patchForm({ manualChatId: e.currentTarget.value })}
                    placeholder={tr('connectors.fChatManualPh')}
                  />
                ) : (
                  <SearchableGroupPicker
                    id="cn-chat-sel"
                    label={tr('connectors.fFixedChat')}
                    groups={groupsForBot}
                    value={form.chatId}
                    placeholder={tr('connectors.groupPickerPlaceholder')}
                    searchPlaceholder={tr('connectors.groupSearchPlaceholder')}
                    emptyLabel={tr('connectors.groupNoMatches')}
                    selectedCountLabel={count => tr('connectors.groupSelectedCount', { count })}
                    onChange={chatId => patchForm({ chatId: chatId as string })}
                  />
                )}
                <button
                  type="button"
                  className="ghost connector-inline-link"
                  onClick={() => patchForm({ manualChat: !form.manualChat })}
                >
                  {form.manualChat ? tr('connectors.chatListLink') : tr('connectors.chatManualLink')}
                </button>
              </div>
            </div>
          ) : form.mode === 'dynamic' ? (
            <div className="cn-field cn-field-wide">
              <FieldTitle help={tr('connectors.allowHint')}>
                {tr('connectors.fAllow')}<span className="muted cn-optional">{tr('connectors.optional')}</span>
              </FieldTitle>
              <SearchableGroupPicker
                id="cn-allow-chats"
                label={tr('connectors.fAllow')}
                groups={allowlistGroups}
                value={form.allowChats}
                multiple
                allLabel={tr('connectors.allowAll')}
                placeholder={tr('connectors.allowAllHint')}
                searchPlaceholder={tr('connectors.groupSearchPlaceholder')}
                emptyLabel={tr('connectors.groupNoMatches')}
                selectedCountLabel={count => tr('connectors.groupSelectedCount', { count })}
                onChange={allowChats => patchForm({ allowChats: allowChats as string[] })}
              />
            </div>
          ) : null}

          {form.mode === 'dynamic' ? (
            <div className="cn-field-wide">
              <div
                className="muted connector-form-hint"
                dangerouslySetInnerHTML={{ __html: tr('connectors.dynamicHint') }}
              />
            </div>
          ) : null}

          {form.mode === 'new-group' ? (
            <div className="cn-field cn-field-wide connector-extra-bots-field">
              <FieldTitle help={tr('connectors.fExtraBotsHelp')}>
                {tr('connectors.fExtraBots')}<span className="muted cn-optional">{tr('connectors.optional')}</span>
              </FieldTitle>
              <SearchableGroupPicker
                id="cn-extra-bots"
                className="connector-bot-picker"
                label={tr('connectors.fExtraBots')}
                groups={additionalBotGroups}
                value={form.additionalBotIds}
                multiple
                placeholder={additionalBotOptions.length ? tr('botPicker.searchPlaceholder') : tr('botPicker.empty')}
                selectedContent={additionalBotChips}
                searchPlaceholder={tr('botPicker.searchPlaceholder')}
                emptyLabel={additionalBotOptions.length ? tr('botPicker.noMatch') : tr('botPicker.empty')}
                selectedCountLabel={count => tr('botPicker.selectedCount', { n: String(count) })}
                onChange={additionalBotIds => patchForm({ additionalBotIds: additionalBotIds as string[] })}
              />
            </div>
          ) : null}

          {form.mode === 'new-group' ? (
            <div className="cn-field cn-field-wide connector-new-group-config">
              <FieldTitle>{tr('connectors.newGroupStrategy')}</FieldTitle>
              <div className="connector-strategy-options" role="radiogroup" aria-label={tr('connectors.newGroupStrategy')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={!form.deduplicate}
                  className={`connector-strategy-option${!form.deduplicate ? ' selected' : ''}`}
                  onClick={() => patchForm({ deduplicate: false })}
                >
                  <span className="connector-strategy-radio" aria-hidden="true" />
                  <span><b>{tr('connectors.newGroupFresh')}</b><small>{tr('connectors.newGroupFreshHint')}</small></span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.deduplicate}
                  className={`connector-strategy-option${form.deduplicate ? ' selected' : ''}`}
                  onClick={() => patchForm({ deduplicate: true })}
                >
                  <span className="connector-strategy-radio" aria-hidden="true" />
                  <span><b>{tr('connectors.newGroupReuse')}</b><small>{tr('connectors.newGroupReuseHint')}</small></span>
                </button>
              </div>
              {form.deduplicate ? (
                <label className="connector-dedup-field" htmlFor="cn-dedup">
                  <FieldTitle help={<span dangerouslySetInnerHTML={{ __html: tr('connectors.dedupHint') }} />}>
                    {tr('connectors.fDedup')}
                  </FieldTitle>
                  <input id="cn-dedup" value={form.dedup} onChange={e => patchForm({ dedup: e.currentTarget.value })} placeholder={tr('connectors.fDedupPh')} />
                </label>
              ) : null}
              <div className="connector-group-name-config">
                <FieldTitle help={tr('connectors.groupNameHint')}>
                  {tr('connectors.groupName')}
                </FieldTitle>
                <div className="connector-group-name-options" role="radiogroup" aria-label={tr('connectors.groupName')}>
                  {(['default', 'fixed', 'template'] as const).map(mode => {
                    const labelSuffix = mode === 'default' ? 'Default' : mode === 'fixed' ? 'Fixed' : 'Template';
                    return (
                      <button
                        key={mode}
                        type="button"
                        role="radio"
                        aria-checked={form.groupNameMode === mode}
                        className={`connector-group-name-option${form.groupNameMode === mode ? ' selected' : ''}`}
                        onClick={() => patchForm({ groupNameMode: mode })}
                      >
                        <span className="connector-strategy-radio" aria-hidden="true" />
                        <span>
                          <b>{tr(`connectors.groupName${labelSuffix}`)}</b>
                          <small>{tr(`connectors.groupName${labelSuffix}Hint`)}</small>
                        </span>
                      </button>
                    );
                  })}
                </div>
                {form.groupNameMode === 'fixed' || form.groupNameMode === 'template' ? (
                  <label className="connector-group-name-input" htmlFor="cn-group-name">
                    <input
                      id="cn-group-name"
                      type="text"
                      value={form.groupNameText}
                      onChange={event => patchForm({ groupNameText: trimConnectorLifecycleGroupNameInput(event.currentTarget.value) })}
                      placeholder={tr(form.groupNameMode === 'template'
                        ? 'connectors.groupNameTemplatePh'
                        : 'connectors.groupNameFixedPh')}
                    />
                    <small>
                      {tr(form.groupNameMode === 'template'
                        ? 'connectors.groupNameTemplateHelp'
                        : 'connectors.groupNameFixedHelp')}
                      <span>{Array.from(form.groupNameText).length}/{CONNECTOR_LIFECYCLE_GROUP_NAME_MAX_LENGTH}</span>
                    </small>
                  </label>
                ) : null}
              </div>
              <p className="connector-new-group-note">{tr('connectors.newGroupNotice')}</p>
            </div>
          ) : null}

          <label className="cn-field cn-field-wide" htmlFor="cn-instruction">
            <FieldTitle help={tr('connectors.fInstructionPh')}>
              {tr('connectors.fInstruction')}<span className="muted cn-optional">{tr('connectors.optional')}</span>
            </FieldTitle>
            <textarea
              id="cn-instruction"
              aria-describedby={instructionTooLong ? 'cn-instruction-length cn-instruction-error' : 'cn-instruction-length'}
              aria-invalid={instructionTooLong}
              rows={3}
              value={form.instruction}
              onChange={e => patchForm({ instruction: e.currentTarget.value })}
              placeholder={tr('connectors.fInstructionPh')}
            />
            <small id="cn-instruction-length" className={instructionTooLong ? 'form-error' : undefined}>
              {instruction.length}/{CONNECTOR_INSTRUCTION_MAX_LENGTH}
            </small>
            {instructionTooLong ? (
              <small id="cn-instruction-error" className="form-error">
                {tr('connectors.errInstructionTooLong', { max: CONNECTOR_INSTRUCTION_MAX_LENGTH })}
              </small>
            ) : null}
          </label>

          <div className="cn-field cn-field-wide connector-topic-message-config">
            <FieldTitle help={tr('connectors.topicMessageHint')}>{tr('connectors.topicMessage')}</FieldTitle>
            <div className="connector-topic-message-options" role="radiogroup" aria-label={tr('connectors.topicMessage')}>
              {(['default', 'custom', 'template', 'none'] as const).map(mode => {
                const labelSuffix = mode === 'default'
                  ? 'Default'
                  : mode === 'custom'
                    ? 'Custom'
                    : mode === 'template'
                      ? 'Template'
                      : 'None';
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={form.topicMessageMode === mode}
                    className={`connector-topic-message-option${form.topicMessageMode === mode ? ' selected' : ''}`}
                    onClick={() => patchForm({ topicMessageMode: mode })}
                  >
                    <span className="connector-strategy-radio" aria-hidden="true" />
                    <span>
                      <b>{tr(`connectors.topicMessage${labelSuffix}`)}</b>
                      <small>{tr(`connectors.topicMessage${labelSuffix}Hint`)}</small>
                    </span>
                  </button>
                );
              })}
            </div>
            {form.topicMessageMode === 'custom' || form.topicMessageMode === 'template' ? (
              <div className="connector-topic-message-input">
                <input
                  id="cn-topic-message"
                  type="text"
                  maxLength={200}
                  value={form.topicMessageText}
                  onChange={event => patchForm({ topicMessageText: event.currentTarget.value })}
                  aria-label={tr(form.topicMessageMode === 'template'
                    ? 'connectors.topicMessageTemplate'
                    : 'connectors.topicMessageCustom')}
                  placeholder={tr(form.topicMessageMode === 'template'
                    ? 'connectors.topicMessageTemplatePh'
                    : 'connectors.topicMessageCustomPh')}
                />
                <small>
                  {tr(form.topicMessageMode === 'template'
                    ? 'connectors.topicMessageTemplateHelp'
                    : 'connectors.topicMessageCustomHelp')}
                  <span>{Array.from(form.topicMessageText).length}/200</span>
                </small>
                {form.topicMessageMode === 'template' ? (
                  <>
                    <textarea
                      id="cn-topic-message-extractors"
                      className="connector-topic-message-extractors"
                      rows={8}
                      value={form.topicMessageExtractors}
                      onChange={event => patchForm({ topicMessageExtractors: event.currentTarget.value })}
                      placeholder={tr('connectors.topicMessageExtractorsPh')}
                      aria-label={tr('connectors.topicMessageExtractors')}
                    />
                    <small>{tr('connectors.topicMessageExtractorsHelp')}</small>
                  </>
                ) : null}
              </div>
            ) : (
              <p className={`connector-topic-message-preview${form.topicMessageMode === 'none' ? ' muted' : ''}`}>
                {form.topicMessageMode === 'none'
                  ? tr('connectors.topicMessageNonePreview')
                  : tr('connectors.topicMessagePreview', { source: form.name.trim() || tr('connectors.topicMessageSourceFallback') })}
              </p>
            )}
          </div>

          <label className="connector-log-policy cn-field-wide" htmlFor="cn-store-payload">
            <input id="cn-store-payload" type="checkbox" checked={form.storePayload} onChange={e => patchForm({ storePayload: e.currentTarget.checked })} />
            <span>
              <strong>{tr('connectors.storePayload')}</strong>
              <small>{tr('connectors.storePayloadHint')}</small>
            </span>
          </label>

          {form.kind === 'turn' ? (
            <label className="connector-log-policy cn-field-wide" htmlFor="cn-hide-thinking">
              <input id="cn-hide-thinking" type="checkbox" checked={form.hideThinking}
                aria-labelledby="cn-hide-thinking-label" aria-describedby="cn-hide-thinking-hint"
                onChange={e => patchForm({ hideThinking: e.currentTarget.checked })} />
              <span>
                <strong id="cn-hide-thinking-label">{tr('connectors.hideThinking')}</strong>
                <small id="cn-hide-thinking-hint">{tr('connectors.hideThinkingHint')}</small>
              </span>
            </label>
          ) : null}

          <label className="connector-log-policy cn-field-wide" htmlFor="cn-suppress-final">
            <input id="cn-suppress-final" type="checkbox" checked={form.suppressFinalOutput} onChange={e => patchForm({ suppressFinalOutput: e.currentTarget.checked })} />
            <span>
              <strong>{tr('connectors.suppressFinalOutput')}</strong>
              <small>{tr('connectors.suppressFinalOutputHint')}</small>
            </span>
          </label>

          <label className="connector-log-policy connector-trust-payload cn-field-wide" htmlFor="cn-trust-payload">
            <input
              id="cn-trust-payload"
              type="checkbox"
              checked={form.trustPayload && trustPayloadAllowed}
              disabled={!trustPayloadAllowed}
              aria-describedby="cn-trust-payload-hint cn-trust-payload-risk"
              onChange={e => patchForm({ trustPayload: e.currentTarget.checked })}
            />
            <span>
              <strong>{tr('connectors.trustPayload')}</strong>
              <small id="cn-trust-payload-hint">
                {tr(trustPayloadAllowed
                  ? 'connectors.trustPayloadHint'
                  : form.kind !== 'turn' ? 'connectors.errTrustPayloadTurn' : 'connectors.errTrustPayloadVerify')}
              </small>
              {trustPayloadAllowed
                ? <small id="cn-trust-payload-risk" className="connector-trust-payload-risk" role="note">{tr('connectors.trustPayloadRisk')}</small>
                : null}
            </span>
          </label>

          <div className="cn-field">
            <FieldTitle>{tr('connectors.fVerify')}</FieldTitle>
            <ConnectorDropdown
              id="cn-verify"
              label={tr('connectors.fVerify')}
              value={form.verify}
              options={verifyOptions}
              onChange={verify => patchForm({ verify })}
            />
          </div>

          <label className="cn-field" htmlFor="cn-secret">
            <FieldTitle>{tr('connectors.fSecret')}</FieldTitle>
            <input id="cn-secret" value={form.secret} onChange={e => patchForm({ secret: e.currentTarget.value })} placeholder={tr(editingConnector ? 'connectors.fSecretEditPh' : 'connectors.fSecretPh')} />
          </label>
            </div>
            {createMsg ? <p className={`connector-create-message${createMsg.error ? ' err' : ''}`}>{createMsg.text}</p> : null}
            </>
          )}
              </div>
              <footer className="connector-modal-actions">
                {created ? (
                  // The one-time credential panel commits server-side before it
                  // shows. A "cancel" here would not roll anything back — it would
                  // only dismiss the shown-once token and lose it. Offer just
                  // "close" so the credential can't be discarded by a misleading
                  // button. This footer is shared by create + edit success paths.
                  <button type="button" className="primary" onClick={() => void closeCreateModal('explicit')}>{tr('connectors.close')}</button>
                ) : (
                  <>
                    <button type="button" disabled={creating} onClick={() => void closeCreateModal('explicit')}>
                      {tr('connectors.cancel')}
                    </button>
                    <button id="cn-create" type="button" className="primary" disabled={creating} onClick={() => void submitConnector()}>
                      {tr(editingConnector ? 'connectors.btnSave' : 'connectors.btnCreate')}
                    </button>
                  </>
                )}
              </footer>
            </article>
          </ModalDialog>

          <section className="overview-block connector-section connector-list-section">
            <div className="card connector-list-card">
            {loadError ? (
              <div className="connector-load-error" role="alert">
                <span className="err">
                  {tr(hasLoaded ? 'docWatches.loadFailedStale' : 'docWatches.loadFailed', { error: loadError })}
                </span>
                <button
                  type="button"
                  className="ghost connector-retry-button"
                  disabled={loading}
                  onClick={() => void load()}
                >
                  {tr('pageError.retry')}
                </button>
              </div>
            ) : null}
            {loading && !hasLoaded ? (
              <LoadingState className="connector-list-loading" label={tr('connectors.loading')} compact />
            ) : loadError && !hasLoaded ? null : (
              <ConnectorList
                connectors={connectors}
                bots={bots}
                copiedId={copiedId}
                editMsg={editMsg}
                pendingIds={pendingIds}
                groupName={groupName}
                modeLabel={modeLabel}
                kindLabel={kindLabel}
                onCopy={copyConnectorUrl}
                onEdit={openEditModal}
                onToggle={connector => void toggleConnector(connector)}
                onTogglePayloadLogging={connector => void togglePayloadLogging(connector)}
                onDelete={connector => void deleteConnector(connector)}
              />
            )}
            </div>
          </section>
        </>
      ) : (
        <WebhookLogsContent embedded />
      )}
    </section>
  );
}

function CreatedPanel(props: { created: CreatedConnector; groupName(chatId: string): string }) {
  const tr = useT();
  const c = props.created;
  const curlCommand = buildWebhookCurlCommand(c.url, c.isDynamic, c.exampleChat);
  const dynamicGroupName = c.exampleChat !== '<chatId>' ? `（${props.groupName(c.exampleChat)}）` : '';

  return (
    <div className="connector-created-wrap">
      <div className="card connector-created-card">
        <p className="connector-created-title ok">
          {tr(c.rotated ? 'connectors.rotatedPrefix' : 'connectors.createdPrefix', { name: c.name })}
          {c.mode === 'fixed' && c.chatId ? (
            <span className="muted"> · {tr('connectors.createdDest', { name: props.groupName(c.chatId) })}</span>
          ) : null}
        </p>
        <p className="connector-created-line"><span className="muted">{tr('connectors.webhookUrl')}</span><code>{c.url}</code></p>
        {c.secret ? (
          <p className="connector-created-line">
            <span className="muted">{c.isToken ? tr('connectors.tokenLabel') : tr('connectors.signLabel')}{tr('connectors.secretOnce')}</span><code>{c.secret}</code>
          </p>
        ) : null}
        {c.isToken && c.isDynamic ? (
          <>
            <p className="muted connector-created-help">{tr('connectors.usageDynamicLede', { gn: dynamicGroupName })}</p>
            <pre><code>{curlCommand}</code></pre>
            <p className="muted connector-created-help" dangerouslySetInnerHTML={{ __html: tr('connectors.usageDynamicNote') }} />
          </>
        ) : c.isToken && c.mode === 'new-group' ? (
          <>
            <p className="muted connector-created-help">{tr('connectors.usageNewGroupLede')}</p>
            <pre><code>{curlCommand}</code></pre>
            <p className="muted connector-created-help" dangerouslySetInnerHTML={{ __html: tr('connectors.usageNewGroupNote') }} />
          </>
        ) : c.isToken ? (
          <>
            <p className="muted connector-created-help">{tr('connectors.usageTokenLede')}</p>
            <pre><code>{curlCommand}</code></pre>
            <p className="muted connector-created-help" dangerouslySetInnerHTML={{ __html: tr('connectors.usageTokenNote') }} />
          </>
        ) : (
          <p className="muted connector-created-help" dangerouslySetInnerHTML={{ __html: tr('connectors.usageHmac') + (c.isDynamic ? tr('connectors.usageHmacDynamic') : '') }} />
        )}
      </div>
    </div>
  );
}

function ConnectorList(props: {
  connectors: Connector[];
  bots: BotOpt[];
  copiedId: string | null;
  editMsg: { id: string; text: string; error?: boolean } | null;
  pendingIds: ReadonlySet<string>;
  groupName(chatId: string): string;
  modeLabel(mode: string): string;
  kindLabel(kind: string): string;
  onCopy(connector: Connector): void;
  onEdit(connector: Connector): void;
  onToggle(connector: Connector): void;
  onTogglePayloadLogging(connector: Connector): void;
  onDelete(connector: Connector): void;
}) {
  const tr = useT();
  if (!props.connectors.length) return <p className="muted connector-list-empty">{tr('connectors.empty')}</p>;

  return (
    <>
      {props.connectors.map(c => {
        const bot = props.bots.find(b => b.larkAppId === c.target.botId);
        const targetBotIds = normalizeConnectorBotIds(c.target.botId, c.target.botIds ?? []);
        const url = webhookUrl(c.id);
        const isToken = (c.verify?.type ?? 'token') === 'token';
        const verifyBadge = isToken ? tr('connectors.badgeToken') : tr('connectors.badgeSign');
        const destLabel = c.target.mode === 'fixed' && c.target.chatId ? tr('connectors.dest', { name: props.groupName(c.target.chatId) }) : '';
        const editMsg = props.editMsg?.id === c.id ? props.editMsg : null;
        const copied = props.copiedId === c.id;
        const isPending = props.pendingIds.has(c.id);
        return (
          <div key={c.id} className="card connector-item-card">
            <div className="connector-item-head">
              <div className="connector-item-main">
                <div className="connector-item-title">
                  <b>{c.name}</b>
                  <span className={c.enabled ? 'connector-status-pill ok' : 'connector-status-pill muted'}>{c.enabled ? tr('connectors.enabled') : tr('connectors.disabled')}</span>
                </div>
                <div className="connector-item-meta">
                  <span>{bot?.botName || c.target.botId}</span>
                  <span>{props.kindLabel(c.target.kind)}</span>
                  <span>{props.modeLabel(c.target.mode)}</span>
                  {c.target.mode === 'new-group' && targetBotIds.length > 1 ? (
                    <span>{tr('connectors.botCount', { count: String(targetBotIds.length) })}</span>
                  ) : null}
                  {destLabel ? <span>{destLabel}</span> : null}
                  <span>{verifyBadge}</span>
                  {c.loggingPolicy?.storePayload === false ? <span>{tr('connectors.metadataOnly')}</span> : null}
                </div>
              </div>
              <button className={`ghost connector-copy-button${copied ? ' copied' : ''}`} type="button" onClick={() => props.onCopy(c)}>{copied ? tr('connectors.copied') : tr('connectors.copy')}</button>
            </div>
            <div className="connector-url-row">
              <span className="muted">{tr('connectors.webhookUrl')}</span>
              <code>{url}{isToken ? '/<token>' : ''}</code>
            </div>
            {isToken ? <div className="muted connector-item-note" dangerouslySetInnerHTML={{ __html: tr('connectors.tokenHint') }} /> : null}
            {c.target.kind === 'workflow' ? <div className="muted connector-item-note">{tr('connectors.legacyWorkflowNote')}</div> : null}
            {c.target.mode === 'dynamic' ? <div className="muted connector-item-note" dangerouslySetInnerHTML={{ __html: tr('connectors.dynamicReqHint') }} /> : null}
            {c.target.mode === 'new-group' && c.lifecycleGroupName?.mode && c.lifecycleGroupName.mode !== 'default' ? (
              <div className="muted connector-item-note">
                {tr(c.lifecycleGroupName.mode === 'template'
                  ? 'connectors.groupNameListTemplate'
                  : 'connectors.groupNameListFixed', { text: c.lifecycleGroupName.text || '' })}
              </div>
            ) : null}
            {c.promptEnvelope?.instruction ? <div className="muted connector-item-note">{tr('connectors.instructionPrefix')}{c.promptEnvelope.instruction}</div> : null}
            {c.promptEnvelope?.trustPayload ? <div className="muted connector-item-note">{tr('connectors.trustPayloadListNote')}</div> : null}
            <div className="muted connector-item-note">
              {c.topicMessage?.mode === 'none'
                ? tr('connectors.topicMessageListNone')
                : c.topicMessage?.mode === 'custom' || c.topicMessage?.mode === 'template'
                  ? tr('connectors.topicMessageListCustom', { text: c.topicMessage.text || '' })
                  : tr('connectors.topicMessageListDefault')}
            </div>
            {editMsg ? <div className={editMsg.error ? 'err connector-item-note' : 'muted connector-item-note'}>{editMsg.text}</div> : null}
            <div className="connector-item-actions">
              <button className="ghost" type="button" disabled={isPending} onClick={() => props.onEdit(c)}>{tr('connectors.btnEdit')}</button>
              <button className="ghost" type="button" disabled={isPending} onClick={() => props.onTogglePayloadLogging(c)}>{c.loggingPolicy?.storePayload !== false ? tr('connectors.btnDisablePayloadLog') : tr('connectors.btnEnablePayloadLog')}</button>
              <button className="ghost" type="button" disabled={isPending} onClick={() => props.onToggle(c)}>{c.enabled ? tr('connectors.btnDisable') : tr('connectors.btnEnable')}</button>
              <button className="ghost" type="button" disabled={isPending} onClick={() => props.onDelete(c)}>{tr('connectors.btnDel')}</button>
            </div>
          </div>
        );
      })}
    </>
  );
}

export function renderConnectorsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <ConnectorsPage tab="webhooks" />);
}

export function renderConnectorsLogsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <ConnectorsPage tab="logs" />);
}
