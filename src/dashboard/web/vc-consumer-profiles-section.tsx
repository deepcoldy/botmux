/**
 * 「会议角色预设」编辑面（settings 页 · 会议 agent 区块内）。
 *
 * 数据面：私有 API GET/PUT /api/vc-meeting/consumer-profiles。
 *
 * 2026-08 起这份预设目录是**全 fleet 共享**的：不再按 bot 分开配置，也不再让用户
 * 手选「会议事件接收 Bot」。预设条目不带执行方——谁被拉进会议就由谁执行；
 * 「哪些 bot 能接会议事件、能不能会中发言」改成下方按 bot 一行的开关。
 *
 * revision 乐观并发：PUT 带 expectedRevision，409 → 提示刷新（不覆盖他人修改）；
 * 422 → fieldErrors 按 `profiles[i].field` / `defaultConsumerIds` 定位到输入项。
 * permissionPreset 是 UI 概念：custom 只对「已保存的同 id 预设」可选（服务端
 * 只允许沿用既有 policy），新预设必须先选一个模板档。
 */
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DropdownMenu, FieldTitle, InfoTip, dropdownLabel } from './dashboard-components.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { ModalDialog } from './modal-dialog.js';
import type {
  VcMeetingAgentOptionDto,
  VcMeetingConsumerProfileDto,
  VcMeetingPermissionPreset,
} from '../vc-consumer-profiles-api.js';
import type {
  VcMeetingConsumerProfileTemplate,
  VcMeetingConsumerProfileTemplateCatalog,
} from '../../services/vc-meeting-consumer-profile-templates.js';

const ACTIVITY_TYPES = [
  'transcript_received',
  'chat_received',
  'participant_joined',
  'participant_left',
  'magic_share_started',
  'magic_share_ended',
] as const;

const INSTRUCTIONS_MAX = 8000;
const PROFILE_ID_MAX_LEN = 64;
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_QR_DATA_URL_LENGTH = 2 * 1024 * 1024;
const MAX_QR_HTTP_URL_LENGTH = 4096;
const RASTER_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const ALLOWED_FEISHU_QR_DOMAINS = [
  'feishu.cn',
  'larksuite.com',
  'larkoffice.com',
  'feishucdn.com',
] as const;
const VALID_PERMISSION_PRESETS = new Set<VcMeetingPermissionPreset>([
  'observe_only',
  'meeting_text',
  'meeting_voice',
  'meeting_text_voice',
  'custom',
]);
const VALID_LISTENER_PLACEMENTS = new Set<NonNullable<VcMeetingConsumerProfileDto['listenerPlacement']>>([
  'auto',
  'chat',
  'topic',
]);

export type FieldErrorMap = Record<string, string>;

export interface CatalogValidationMessages {
  idInvalid: string;
  duplicateId: (id: string) => string;
  instructionsTooLong: string;
  defaultConsumerRequired: string;
  defaultConsumerMissing: (id: string) => string;
  botDefaultConsumerMissing: (id: string) => string;
}

/**
 * 仅放行安全图片源给 `<img src>` 展示登录二维码：
 * 1. 严格栅格图片 base64 Data URI（png/jpeg/jpg/webp，≤ 2MB，禁止 svg/html）；
 * 2. 同源相对路径（单 `/` 开头，禁止 `//`、反斜杠与控制字符）；
 * 3. `https:` 飞书/Lark 官方域名白名单（禁止凭据、http、javascript/vbscript 与任意外域）。
 * 其他一律 fail-close 返回 null。
 */
export function sanitizeFeishuLoginQr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QR_DATA_URL_LENGTH) return null;

  const dataMatch = RASTER_DATA_URI_RE.exec(trimmed);
  if (dataMatch) {
    const payload = dataMatch[2].replace(/\s+/g, '');
    if (!payload || !BASE64_PAYLOAD_RE.test(payload)) return null;
    return `data:image/${dataMatch[1].toLowerCase()};base64,${payload}`;
  }

  if (trimmed.length > MAX_QR_HTTP_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\') || /\s/.test(trimmed)) return null;
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = ALLOWED_FEISHU_QR_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
  return allowed ? parsed.toString() : null;
}

/** 从模板生成去重后的合法预设 ID，动态扣减后缀长度，保证始终满足 PROFILE_ID_RE（≤ 64 字符）。 */
export function buildTemplateProfileId(
  suggestedId: string,
  usedIds: ReadonlySet<string>,
): string {
  const cleaned = suggestedId
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '');
  const base = (cleaned || 'profile').slice(0, PROFILE_ID_MAX_LEN);
  if (!usedIds.has(base) && PROFILE_ID_RE.test(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const maxPrefixLen = Math.max(1, PROFILE_ID_MAX_LEN - tail.length);
    let prefix = base.slice(0, maxPrefixLen);
    if (!/^[A-Za-z0-9]/.test(prefix)) prefix = 'p';
    const candidate = `${prefix}${tail}`;
    if (candidate.length <= PROFILE_ID_MAX_LEN && PROFILE_ID_RE.test(candidate) && !usedIds.has(candidate)) {
      return candidate;
    }
  }
}

export interface DraftProfile extends VcMeetingConsumerProfileDto {
  /** 本地列表 key；与 id 解耦，id 编辑期间列表不重挂载。 */
  uiKey: string;
  /** 尚未保存过的新预设：id 可编辑、custom 档不可选。 */
  isNew: boolean;
}

type OutputPolicyValue = 'allow' | 'approval' | 'deny';

export interface BotPolicyDraft {
  appId: string;
  label: string;
  cliId?: string;
  online: boolean;
  /** 结构上能不能真的执行一个会议角色（工作目录 / 可靠回执 / 沙盒可交付）。 */
  workingDirReady: boolean;
  reliableTurnTerminal: boolean;
  managedSideEffectEligible: boolean;
  sandboxIsolated: boolean;
  /** apiOnly（无飞书连接）→ 结构上收不到会议事件，开关禁用。 */
  vcEligible: boolean;
  vcEnabled: boolean;
  inviterManagementEnabled: boolean;
  textOutputPolicy: OutputPolicyValue | null;
  voiceOutputPolicy: OutputPolicyValue | null;
  realtimeVoiceEnabled: boolean;
  /** per-bot 从共享目录挑的默认角色 id；null = 跟随全局默认。 */
  catalogDefaultConsumerId: string | null;
  /** Serialized loaded state — save only submits rows whose current values differ. */
  baseline: string;
}

function policyBaseline(
  vcEnabled: boolean,
  text: OutputPolicyValue | null,
  voice: OutputPolicyValue | null,
  rtv: boolean,
  catalogDefaultConsumerId: string | null,
  inviterManagementEnabled = false,
): string {
  return `${vcEnabled ? '1' : '0'}|${text ?? ''}|${voice ?? ''}|${rtv ? '1' : '0'}|${catalogDefaultConsumerId ?? ''}|${inviterManagementEnabled ? '1' : '0'}`;
}

function rowBaseline(row: BotPolicyDraft): string {
  return policyBaseline(row.vcEnabled, row.textOutputPolicy, row.voiceOutputPolicy, row.realtimeVoiceEnabled, row.catalogDefaultConsumerId, row.inviterManagementEnabled);
}

function toBotPolicyDrafts(agentOptions: VcMeetingAgentOptionDto[]): BotPolicyDraft[] {
  return agentOptions.map(agent => {
    const text = agent.textOutputPolicy ?? null;
    const voice = agent.voiceOutputPolicy ?? null;
    const rtv = agent.realtimeVoiceEnabled === true;
    const catalogDefaultConsumerId = agent.catalogDefaultConsumerId ?? null;
    const vcEligible = agent.vcEligible !== false;
    const vcEnabled = vcEligible && agent.vcEnabled !== false;
    return {
      appId: agent.appId,
      label: agent.label || agent.appId,
      ...(agent.cliId ? { cliId: agent.cliId } : {}),
      online: agent.online,
      workingDirReady: agent.workingDirReady,
      reliableTurnTerminal: agent.reliableTurnTerminal,
      managedSideEffectEligible: agent.managedSideEffectEligible,
      sandboxIsolated: agent.sandboxIsolated,
      vcEligible,
      vcEnabled,
      inviterManagementEnabled: agent.inviterManagementEnabled === true,
      textOutputPolicy: text,
      voiceOutputPolicy: voice,
      realtimeVoiceEnabled: rtv,
      catalogDefaultConsumerId,
      baseline: policyBaseline(vcEnabled, text, voice, rtv, catalogDefaultConsumerId, agent.inviterManagementEnabled === true),
    };
  });
}

export interface CatalogState {
  revision: string;
  catalogState: 'uninitialized' | 'explicit_empty' | 'profiles';
  defaultMode: 'listenOnly' | 'agents';
  defaultConsumerIds: string[];
  profiles: DraftProfile[];
  agentOptions: VcMeetingAgentOptionDto[];
  botPolicies: BotPolicyDraft[];
  templateCatalog: VcMeetingConsumerProfileTemplateCatalog;
}

/** 删除一条预设时，同步清理全局默认与按 bot 默认角色引用，避免遗留悬空引用或隐藏 422。 */
export function removeProfileFromCatalog(state: CatalogState, uiKey: string): CatalogState {
  const target = state.profiles.find(profile => profile.uiKey === uiKey);
  if (!target) return state;
  const profiles = state.profiles.filter(profile => profile.uiKey !== uiKey);
  const remainingIds = new Set(profiles.map(profile => profile.id).filter(Boolean));
  const defaultConsumerIds = state.defaultConsumerIds.filter(id => remainingIds.has(id));
  const removedIdOrphaned = Boolean(target.id) && !remainingIds.has(target.id);
  const botPolicies = removedIdOrphaned
    ? state.botPolicies.map(row => (row.catalogDefaultConsumerId === target.id
      ? { ...row, catalogDefaultConsumerId: null }
      : row))
    : state.botPolicies;
  return {
    ...state,
    profiles,
    defaultConsumerIds,
    // 删掉的正是那条默认角色时，必须一并退回「仅监听」：agents + 空 ids 是
    // 服务端明确拒绝的组合，留着会让用户在保存时才吃到一个 422。
    defaultMode: defaultConsumerIds.length > 0 ? state.defaultMode : 'listenOnly',
    botPolicies,
  };
}

/**
 * 修改新建预设 ID 时，仅当旧 ID 非空且无其他同 ID 预设时才迁移全局默认与按 bot 默认角色；
 * 避免新建预设短暂输入既有角色 ID 后再改名时劫持既有默认指针。
 */
export function renameProfileIdInCatalog(
  state: CatalogState,
  uiKey: string,
  nextId: string,
): CatalogState {
  const target = state.profiles.find(profile => profile.uiKey === uiKey);
  if (!target) return state;
  const oldId = target.id;
  const profiles = state.profiles.map(candidate => (candidate.uiKey === uiKey
    ? { ...candidate, id: nextId }
    : candidate));
  const otherHasOldId = oldId.length > 0
    && state.profiles.some(candidate => candidate.uiKey !== uiKey && candidate.id === oldId);
  if (!oldId || otherHasOldId) {
    return { ...state, profiles };
  }
  const migratedDefaults = state.defaultConsumerIds
    .map(id => (id === oldId ? nextId : id))
    .filter(Boolean);
  const defaultConsumerIds = [...new Set(migratedDefaults)];
  const botPolicies = state.botPolicies.map(row => (row.catalogDefaultConsumerId === oldId
    ? { ...row, catalogDefaultConsumerId: nextId || null }
    : row));
  return {
    ...state,
    profiles,
    defaultConsumerIds,
    // 清空 id 会让默认角色随之消失；同上，不能留下 agents + 空 ids。
    defaultMode: defaultConsumerIds.length > 0 ? state.defaultMode : 'listenOnly',
    botPolicies,
  };
}

/** 客户端预检：拦截格式错误、重复 ID、无效默认模式组合与待提交 bot 的悬空默认角色。 */
export function validateCatalogDraft(
  catalog: CatalogState,
  messages: CatalogValidationMessages,
): FieldErrorMap {
  const localErrors: FieldErrorMap = {};
  const idCounts = new Map<string, number>();
  for (const profile of catalog.profiles) {
    if (PROFILE_ID_RE.test(profile.id)) {
      idCounts.set(profile.id, (idCounts.get(profile.id) ?? 0) + 1);
    }
  }
  const validProfileIds = new Set(idCounts.keys());

  catalog.profiles.forEach((profile, index) => {
    if (!PROFILE_ID_RE.test(profile.id)) {
      localErrors[`profiles[${index}].id`] = messages.idInvalid;
    } else if ((idCounts.get(profile.id) ?? 0) > 1) {
      localErrors[`profiles[${index}].id`] = messages.duplicateId(profile.id);
    }
    if ((profile.instructions ?? '').length > INSTRUCTIONS_MAX) {
      localErrors[`profiles[${index}].instructions`] = messages.instructionsTooLong;
    }
  });

  if (catalog.defaultMode === 'agents') {
    if (catalog.defaultConsumerIds.length === 0) {
      localErrors.defaultConsumerIds = messages.defaultConsumerRequired;
    } else {
      const missingId = catalog.defaultConsumerIds.find(id => !validProfileIds.has(id));
      if (missingId) {
        localErrors.defaultConsumerIds = messages.defaultConsumerMissing(missingId);
      }
    }
  }

  for (const row of catalog.botPolicies) {
    if (rowBaseline(row) === row.baseline) continue;
    if (row.catalogDefaultConsumerId && !validProfileIds.has(row.catalogDefaultConsumerId)) {
      localErrors[`botOutputPolicies[${row.appId}].catalogDefaultConsumerId`] =
        messages.botDefaultConsumerMissing(row.catalogDefaultConsumerId);
    }
  }

  return localErrors;
}

function normalizeBotPolicyErrorPath(path: string, submittedBotAppIds: readonly string[]): string {
  const match = /^botOutputPolicies\[(\d+)\](.*)$/.exec(path);
  if (!match) return path;
  const appId = submittedBotAppIds[Number(match[1])];
  return appId ? `botOutputPolicies[${appId}]${match[2]}` : path;
}

function extractFieldErrors(
  body: Record<string, unknown>,
  submittedBotAppIds: readonly string[],
): FieldErrorMap {
  const map: FieldErrorMap = {};
  if (!Array.isArray(body?.fieldErrors)) return map;
  for (const err of body.fieldErrors) {
    if (!err || typeof err !== 'object') continue;
    const record = err as Record<string, unknown>;
    if (typeof record.path === 'string' && record.path && typeof record.message === 'string' && record.message) {
      map[normalizeBotPolicyErrorPath(record.path, submittedBotAppIds)] = record.message;
    }
  }
  return map;
}

let uiKeySeq = 0;
function nextUiKey(): string {
  uiKeySeq += 1;
  return `p${uiKeySeq}`;
}

function toDraft(profile: VcMeetingConsumerProfileDto): DraftProfile {
  return {
    ...profile,
    listenerPlacement: profile.listenerPlacement ?? 'auto',
    uiKey: nextUiKey(),
    isNew: false,
  };
}

function toDto(draft: DraftProfile): VcMeetingConsumerProfileDto {
  const { uiKey: _uiKey, isNew: _isNew, ...dto } = draft;
  return dto;
}

/**
 * 一个 bot 只有同时满足「有工作目录 + CLI 支持可靠回执 + 显式沙盒请求在本平台/
 * 后端可交付」才真的能执行一个会议角色。离线是暂态、未开沙盒是知情选择，都不算
 * 结构性阻塞。预设本身与 bot 解耦，所以这个判定只用来在按 bot 那张表上给出提示
 * ——不再拦着用户编辑预设。
 */
function isAgentSelectable(agent: {
  workingDirReady: boolean;
  reliableTurnTerminal: boolean;
  managedSideEffectEligible: boolean;
}): boolean {
  return agent.workingDirReady
    && agent.reliableTurnTerminal
    && agent.managedSideEffectEligible;
}

/** 字段标题 + hover 帮助气泡：把配置语义讲清，避免用户对着裸表单猜。 */
function FieldHead(props: { title: string; help: string }): React.JSX.Element {
  return (
    <span className="vc-profile-field-head">
      {props.title}
      <InfoTip label={props.title}>
        <span className="vc-profile-help">{props.help}</span>
      </InfoTip>
    </span>
  );
}

function VcProfileDialog(props: {
  title: string;
  eyebrow?: string;
  children: ReactNode;
  onClose(): void;
  className?: string;
}): React.JSX.Element {
  const tr = useT();
  return (
    <ModalDialog
      open
      className={['vc-profile-dialog', props.className].filter(Boolean).join(' ')}
      onClose={props.onClose}
      onRequestClose={props.onClose}
      backdropClose={false}
      onOpenError={(_error, dialog) => dialog.setAttribute('open', '')}
    >
      <header className="vc-profile-dialog-head">
        <div>
          {props.eyebrow ? <span>{props.eyebrow}</span> : null}
          <h3>{props.title}</h3>
        </div>
        <button type="button" className="vc-profile-dialog-close" aria-label={tr('settings.vcProfiles.close')} onClick={props.onClose} />
      </header>
      <div className="vc-profile-dialog-body">{props.children}</div>
    </ModalDialog>
  );
}

/** settings 页挂载门：预设 API 是私有端点，公共只读访客请求必 401——
 * canWrite=false 时完全不挂载编辑器（一次 GET 都不发），只显示提示。 */
export function VcConsumerProfilesGate(props: {
  enabled: boolean;
  canWrite: boolean;
  onFeishuLoginQr?: (qr: string | null) => void;
}) {
  const tr = useT();
  if (!props.enabled) return null;
  if (!props.canWrite) return <p className="hint">{tr('settings.vcProfiles.needAuth')}</p>;
  return <VcConsumerProfilesSection canWrite={props.canWrite} onFeishuLoginQr={props.onFeishuLoginQr} />;
}

export function VcConsumerProfilesSection(props: {
  canWrite: boolean;
  onFeishuLoginQr?: (qr: string | null) => void;
}) {
  const tr = useT();
  const locale = useDashboardLocale();
  const mountedRef = useRef(false);
  const canWriteRef = useRef(props.canWrite);
  canWriteRef.current = props.canWrite;
  const onFeishuLoginQrRef = useRef(props.onFeishuLoginQr);
  onFeishuLoginQrRef.current = props.onFeishuLoginQr;
  /** 同步并发锁：React state 在同 tick 连点时尚未提交，用 ref 锁死单飞互斥。 */
  const savingRef = useRef(false);
  const loadingRef = useRef(false);
  const preflightBusyRef = useRef<string | null>(null);
  /** 统一目录请求代际号：load 与 save 共用同一单调代际，避免跨请求乱序覆写。 */
  const catalogEpochRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const preflightAbortRef = useRef<AbortController | null>(null);

  const [catalog, setCatalog] = useState<CatalogState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [partialWriteWarning, setPartialWriteWarning] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrorMap>({});
  const [savedTick, setSavedTick] = useState(false);
  const [selectedProfileKey, setSelectedProfileKey] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  /** 正在跑开放平台前置配置的 bot（一次只允许一个：automateOpenPlatformSetup 共用
   *  同一份开放平台会话，并发跑会互相抢 csrf/session）。 */
  const [preflightBusyAppId, setPreflightBusyAppId] = useState<string | null>(null);
  const [preflightResults, setPreflightResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [botPolicyQuery, setBotPolicyQuery] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      catalogEpochRef.current += 1;
      loadingRef.current = false;
      savingRef.current = false;
      preflightBusyRef.current = null;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      preflightAbortRef.current?.abort();
      preflightAbortRef.current = null;
    };
  }, []);

  /** 未保存草稿离页防护：避免误关标签页或整页刷新丢失长文本角色提示词与多 bot 策略。 */
  useEffect(() => {
    if (!dirty || saving) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      try {
        event.returnValue = '';
      } catch {
        // 部分测试运行时或只读 Event 实例忽略 returnValue 赋值
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener?.('beforeunload', onBeforeUnload);
    };
  }, [dirty, saving]);

  const load = useCallback(async () => {
    if (savingRef.current) return;
    const epoch = ++catalogEpochRef.current;
    loadAbortRef.current?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    loadAbortRef.current = controller;
    loadingRef.current = true;
    setLoading(true);
    try {
      const r = await fetch(
        '/api/vc-meeting/consumer-profiles',
        controller ? { signal: controller.signal } : undefined,
      );
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current || catalogEpochRef.current !== epoch) return;
      if (!r.ok || body?.ok !== true) {
        setLoadError(typeof body?.error === 'string' ? body.error : `HTTP ${r.status}`);
      } else {
        const parsed = parseCatalogBody(body);
        if (!parsed.ok) {
          setLoadError(parsed.error);
        } else {
          setCatalog(parsed.catalog);
          setLoadError(null);
          setDirty(false);
          setConflict(false);
          setPartialWriteWarning(false);
          setFieldErrors({});
          setSelectedProfileKey(null);
          setSelectedTemplateId(null);
        }
      }
    } catch (e) {
      if (!mountedRef.current || catalogEpochRef.current !== epoch) return;
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      if (catalogEpochRef.current === epoch) {
        loadingRef.current = false;
        if (loadAbortRef.current === controller) loadAbortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback((fn: (state: CatalogState) => CatalogState) => {
    setCatalog(current => (current ? fn(current) : current));
    setDirty(true);
    setSavedTick(false);
  }, []);

  const updateProfile = useCallback((uiKey: string, patch: Partial<DraftProfile>) => {
    mutate(state => ({
      ...state,
      profiles: state.profiles.map(profile =>
        profile.uiKey === uiKey ? { ...profile, ...patch } : profile),
    }));
  }, [mutate]);

  const save = useCallback(async () => {
    if (!canWriteRef.current || !catalog || savingRef.current || loadingRef.current) return;
    // 客户端预检拦截格式、重复 ID、默认模式与待提交 bot 悬空引用；权威校验在服务端。
    const localErrors = validateCatalogDraft(catalog, {
      idInvalid: tr('settings.vcProfiles.idInvalid'),
      duplicateId: (id: string) => (locale === 'en'
        ? `Duplicate profile ID "${id}"`
        : `预设 ID「${id}」重复`),
      instructionsTooLong: tr('settings.vcProfiles.instructionsTooLong'),
      defaultConsumerRequired: locale === 'en'
        ? 'Select a default role or switch default behavior to Listen only.'
        : '启用所选预设时请先指定一个默认角色，或将默认行为切回「仅监听」',
      defaultConsumerMissing: (id: string) => (locale === 'en'
        ? `Default role "${id}" does not exist in the current catalog.`
        : `默认角色「${id}」不在当前预设列表中`),
      botDefaultConsumerMissing: (id: string) => (locale === 'en'
        ? `Selected default role "${id}" does not exist in the current catalog.`
        : `所选默认角色「${id}」不在当前预设列表中`),
    });
    if (Object.keys(localErrors).length > 0) {
      setPartialWriteWarning(false);
      setFieldErrors(localErrors);
      return;
    }

    const submittedBotPolicies = catalog.botPolicies
      .filter(row => rowBaseline(row) !== row.baseline)
      .map(row => ({
        appId: row.appId,
        vcEnabled: row.vcEnabled,
        inviterManagementEnabled: row.inviterManagementEnabled,
        textOutputPolicy: row.textOutputPolicy,
        voiceOutputPolicy: row.voiceOutputPolicy,
        realtimeVoiceEnabled: row.realtimeVoiceEnabled,
        catalogDefaultConsumerId: row.catalogDefaultConsumerId,
      }));
    const submittedBotAppIds = submittedBotPolicies.map(row => row.appId);

    savingRef.current = true;
    const epoch = ++catalogEpochRef.current;
    setSaving(true);
    setConflict(false);
    setPartialWriteWarning(false);
    setFieldErrors({});
    try {
      const r = await fetch('/api/vc-meeting/consumer-profiles', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: catalog.revision,
          defaultMode: catalog.defaultMode,
          defaultConsumerIds: catalog.defaultConsumerIds,
          profiles: catalog.profiles.map(toDto),
          botOutputPolicies: submittedBotPolicies,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current || catalogEpochRef.current !== epoch) return;
      if (r.status === 409) {
        setConflict(true);
        return;
      }
      if (r.status === 422) {
        const map = extractFieldErrors(body as Record<string, unknown>, submittedBotAppIds);
        setFieldErrors(Object.keys(map).length > 0
          ? map
          : { profiles: tr('settings.vcProfiles.validationFailed') });
        return;
      }
      if (!r.ok || body?.ok !== true) {
        const map = extractFieldErrors(body as Record<string, unknown>, submittedBotAppIds);
        const errorCode = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${r.status}`;
        if (r.status === 503 && errorCode === 'bot_policy_write_failed') {
          setPartialWriteWarning(true);
        }
        setFieldErrors({ ...map, profiles: errorCode });
        return;
      }
      const parsed = parseCatalogBody(body);
      if (!parsed.ok) {
        setFieldErrors({ profiles: parsed.error });
        return;
      }
      setCatalog(parsed.catalog);
      setLoadError(null);
      setDirty(false);
      setConflict(false);
      setPartialWriteWarning(false);
      setFieldErrors({});
      setSavedTick(true);
    } catch (e) {
      if (!mountedRef.current || catalogEpochRef.current !== epoch) return;
      setFieldErrors({ profiles: e instanceof Error ? e.message : String(e) });
    } finally {
      if (catalogEpochRef.current === epoch) {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }, [catalog, locale, tr]);

  const updateBotPolicy = useCallback((
    appId: string,
    patch: Partial<Pick<BotPolicyDraft, 'inviterManagementEnabled' | 'vcEnabled' | 'textOutputPolicy' | 'voiceOutputPolicy' | 'realtimeVoiceEnabled' | 'catalogDefaultConsumerId'>>,
  ) => {
    setCatalog(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        botPolicies: prev.botPolicies.map(row => (row.appId === appId ? { ...row, ...patch } : row)),
      };
    });
    setDirty(true);
    setSavedTick(false);
  }, []);

  /** 「配置权限」：给这个 bot 开 VC scope、订阅会议事件、补 larkCliProfile。
   *  刻意不在成功后 reload——preflight 写的是 bots.json，与预设草稿无关，reload 会
   *  把用户还没保存的策略编辑一起冲掉。 */
  const runPreflight = useCallback(async (appId: string) => {
    if (!canWriteRef.current || preflightBusyRef.current !== null) return;
    preflightBusyRef.current = appId;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    preflightAbortRef.current = controller;
    setPreflightBusyAppId(appId);
    setPreflightResults(prev => ({ ...prev, [appId]: { ok: true, text: tr('settings.vcProfiles.botPolicies.preflightRunning') } }));
    try {
      const r = await fetch('/api/vc-meeting/bot-preflight', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (r.ok && body?.ok === true) {
        onFeishuLoginQrRef.current?.(null);
        setPreflightResults(prev => ({ ...prev, [appId]: { ok: true, text: tr('settings.vcProfiles.botPolicies.preflightOk') } }));
        return;
      }
      if (body && typeof body === 'object' && 'feishuLoginQr' in body && body.feishuLoginQr !== undefined) {
        onFeishuLoginQrRef.current?.(sanitizeFeishuLoginQr(body.feishuLoginQr));
      }
      setPreflightResults(prev => ({
        ...prev,
        [appId]: { ok: false, text: typeof body?.error === 'string' ? body.error : `HTTP ${r.status}` },
      }));
    } catch (e) {
      if (!mountedRef.current) return;
      setPreflightResults(prev => ({
        ...prev,
        [appId]: { ok: false, text: e instanceof Error ? e.message : String(e) },
      }));
    } finally {
      if (preflightAbortRef.current === controller) preflightAbortRef.current = null;
      if (preflightBusyRef.current === appId) preflightBusyRef.current = null;
      if (mountedRef.current) setPreflightBusyAppId(null);
    }
  }, [tr]);

  const presetOptions = useCallback((profile: DraftProfile) => {
    const presets: VcMeetingPermissionPreset[] = ['observe_only', 'meeting_text', 'meeting_voice', 'meeting_text_voice'];
    const items = presets.map(preset => ({
      value: preset,
      label: tr(`settings.vcProfiles.preset.${preset}`),
    }));
    if (!profile.isNew || profile.permissionPreset === 'custom') {
      items.push({ value: 'custom', label: tr('settings.vcProfiles.preset.custom') });
    }
    return items;
  }, [tr]);

  const addProfile = useCallback(() => {
    const uiKey = nextUiKey();
    mutate(state => ({
      ...state,
      profiles: [...state.profiles, {
        uiKey,
        isNew: true,
        id: '',
        responseMode: 'silent',
        listenerPlacement: 'auto',
        permissionPreset: 'observe_only',
      }],
    }));
    setSelectedProfileKey(uiKey);
  }, [mutate]);

  const addProfileFromTemplate = useCallback((template: VcMeetingConsumerProfileTemplate) => {
    const uiKey = nextUiKey();
    mutate(state => {
      const usedIds = new Set(state.profiles.map(profile => profile.id));
      const id = buildTemplateProfileId(template.suggestedProfileId, usedIds);
      return {
        ...state,
        profiles: [...state.profiles, {
          uiKey,
          isNew: true,
          id,
          label: template.profileLabel[locale],
          instructions: template.instructions[locale],
          activityTypes: [...template.activityTypes],
          responseMode: template.responseMode,
          listenerPlacement: template.listenerPlacement,
          permissionPreset: template.permissionPreset,
        }],
      };
    });
    setSelectedTemplateId(null);
    setSelectedProfileKey(uiKey);
  }, [locale, mutate]);

  const removeProfile = useCallback((uiKey: string) => {
    mutate(state => removeProfileFromCatalog(state, uiKey));
    setSelectedProfileKey(current => current === uiKey ? null : current);
  }, [mutate]);

  const sortedBotPolicies = useMemo(() => {
    if (!catalog) return [];
    const q = botPolicyQuery.trim().toLowerCase();
    const rows = q
      ? catalog.botPolicies.filter(row =>
          row.label.toLowerCase().includes(q) || row.appId.toLowerCase().includes(q))
      : catalog.botPolicies;
    return [...rows].sort((a, b) => {
      if (a.vcEnabled !== b.vcEnabled) return a.vcEnabled ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
  }, [catalog, botPolicyQuery]);

  /** per-bot 默认角色下拉选项：过滤空 id 并按 id 去重，避免新建空白角色与「跟随全局默认」的 value="" 冲突。 */
  const selectableDefaultProfiles = useMemo(() => {
    if (!catalog) return [];
    const seen = new Set<string>();
    const items: DraftProfile[] = [];
    for (const profile of catalog.profiles) {
      if (!profile.id || seen.has(profile.id)) continue;
      seen.add(profile.id);
      items.push(profile);
    }
    return items;
  }, [catalog]);

  const selectableDefaultProfileIds = useMemo(
    () => new Set(selectableDefaultProfiles.map(profile => profile.id)),
    [selectableDefaultProfiles],
  );

  const err = (path: string): string | undefined => fieldErrors[path];
  // 保存/加载期间冻结全部编辑控件：PUT 用提交时的闭包，成功响应会整份
  // setCatalog + 清 dirty——若允许 pending 窗口内继续编辑，这些修改会被
  // 服务端回包静默覆盖。
  const frozen = !props.canWrite || saving || loading;
  const hasStructurallyEligibleAgent = catalog?.agentOptions.some(isAgentSelectable) ?? false;
  const selectedProfileIndex = catalog?.profiles.findIndex(profile => profile.uiKey === selectedProfileKey) ?? -1;
  const selectedProfile = selectedProfileIndex >= 0 ? catalog?.profiles[selectedProfileIndex] ?? null : null;
  const selectedTemplate = catalog?.templateCatalog.templates.find(template => template.templateId === selectedTemplateId) ?? null;

  /** 汇总弹窗外不可见或按 bot 级校验错误，杜绝静默保存失败。 */
  const summaryErrors = useMemo(() => {
    const items: Array<{ key: string; label: string; message: string; profileUiKey?: string }> = [];
    const botLabelByAppId = new Map((catalog?.botPolicies ?? []).map(row => [row.appId, row.label] as const));
    for (const [path, message] of Object.entries(fieldErrors)) {
      if (!message || path === 'profiles' || path === 'defaultConsumerIds' || path === 'defaultMode') continue;
      const profileMatch = /^profiles\[(\d+)\](?:\.(.+))?$/.exec(path);
      if (profileMatch) {
        const idx = Number(profileMatch[1]);
        if (idx === selectedProfileIndex) continue;
        const profile = catalog?.profiles[idx];
        const title = profile
          ? (profile.label || profile.id || tr('settings.vcProfiles.untitled'))
          : `profiles[${idx}]`;
        items.push({
          key: path,
          label: title,
          message,
          ...(profile ? { profileUiKey: profile.uiKey } : {}),
        });
        continue;
      }
      const botMatch = /^botOutputPolicies\[([^\]]+)\](?:\.(.+))?$/.exec(path);
      if (botMatch) {
        const botKey = botMatch[1];
        items.push({
          key: path,
          label: botLabelByAppId.get(botKey) ?? botKey,
          message,
        });
        continue;
      }
      items.push({ key: path, label: path, message });
    }
    return items;
  }, [catalog, fieldErrors, selectedProfileIndex, tr]);

  const errorsForProfileIndex = (index: number): string[] => {
    const prefix = `profiles[${index}]`;
    const list: string[] = [];
    for (const [path, message] of Object.entries(fieldErrors)) {
      if (message && (path === prefix || path.startsWith(`${prefix}.`))) {
        list.push(message);
      }
    }
    return list;
  };

  const errorsForBotAppId = (appId: string): string[] => {
    const prefix = `botOutputPolicies[${appId}]`;
    const list: string[] = [];
    for (const [path, message] of Object.entries(fieldErrors)) {
      if (message && (path === prefix || path.startsWith(`${prefix}.`))) {
        list.push(message);
      }
    }
    return list;
  };

  /** 默认角色是单选：一个 bot 进会后只跑一个角色（服务端也这么校验），
   *  再点一次已选中的那个即取消，回到「仅监听」。 */
  const setProfileDefault = (profile: DraftProfile): void => {
    if (!profile.id) return;
    mutate(state => {
      const already = state.defaultConsumerIds.length === 1 && state.defaultConsumerIds[0] === profile.id;
      const ids = already ? [] : [profile.id];
      return {
        ...state,
        defaultMode: ids.length > 0 ? 'agents' : 'listenOnly',
        defaultConsumerIds: ids,
      };
    });
  };

  return (
    <div className="vc-profiles-section">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.vcProfiles.help')}>{tr('settings.vcProfiles.title')}</FieldTitle>
      </div>
      <p className="hint vc-profiles-shared">{tr('settings.vcProfiles.sharedNotice')}</p>
      <p className="hint vc-profiles-freeze">{tr('settings.vcProfiles.freezeNotice')}</p>
      {loading ? <p className="hint">{tr('settings.vcProfiles.loading')}</p> : null}
      {loadError ? (
        <p className="hint-warn">
          {tr('settings.vcProfiles.loadFailed')}: {loadError}{' '}
          <button
            type="button"
            className="vc-profiles-link vc-profiles-retry"
            disabled={loading || saving}
            onClick={() => void load()}
          >
            {tr('settings.vcProfiles.reload')}
          </button>
        </p>
      ) : null}
      {conflict ? (
        <p className="hint-warn">
          {tr('settings.vcProfiles.conflict')}{' '}
          <button
            type="button"
            className="vc-profiles-link"
            disabled={loading || saving}
            onClick={() => void load()}
          >
            {tr('settings.vcProfiles.reload')}
          </button>
        </p>
      ) : null}
      {partialWriteWarning ? (
        <p className="hint-warn vc-profiles-partial-warn" role="alert">
          {locale === 'en'
            ? 'The shared catalog may have been saved, but some per-bot switches failed to write. Reload to inspect the latest saved state before retrying.'
            : '共享预设目录可能已保存，但部分 Bot 开关写入失败；请先刷新拉取最新配置后再核对或重试。'}{' '}
          <button
            type="button"
            className="vc-profiles-link vc-profiles-partial-reload"
            disabled={loading || saving}
            onClick={() => void load()}
          >
            {tr('settings.vcProfiles.reload')}
          </button>
        </p>
      ) : null}
      {err('profiles') ? <p className="hint-warn">{err('profiles')}</p> : null}
      {summaryErrors.length > 0 ? (
        <div className="vc-profile-error-summary" role="alert">
          <strong>{tr('settings.vcProfiles.validationFailed')}</strong>
          <ul>
            {summaryErrors.map(item => (
              <li key={item.key}>
                <span>{item.label}: {item.message}</span>
                {item.profileUiKey ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="vc-profiles-link vc-profile-error-locate"
                      disabled={loading || saving}
                      onClick={() => setSelectedProfileKey(item.profileUiKey!)}
                    >
                      {tr('settings.vcProfiles.viewDetails')}
                    </button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {catalog ? (
        <>
          {!hasStructurallyEligibleAgent ? (
            <p className="hint-warn">{tr('settings.vcProfiles.noEligibleDefaultAgent')}</p>
          ) : null}
          <section className="vc-profile-library-section">
            <div className="vc-profile-list-heading">
              <div>
                <strong>{tr('settings.vcProfiles.list.title')}</strong>
                <p>{tr('settings.vcProfiles.list.help')}</p>
              </div>
              {props.canWrite ? (
                <button
                  type="button"
                  className="vc-profiles-link vc-profile-add"
                  disabled={saving || loading}
                  onClick={addProfile}
                >
                  {tr('settings.vcProfiles.add')}
                </button>
              ) : null}
            </div>
            {catalog.profiles.length > 0 ? (
              <div className="vc-profile-card-grid">
                {catalog.profiles.map((profile, profileIndex) => {
                  const isDefault = catalog.defaultMode === 'agents' && catalog.defaultConsumerIds.includes(profile.id);
                  const cardErrors = errorsForProfileIndex(profileIndex);
                  return (
                    <article
                      key={profile.uiKey}
                      className="vc-profile-summary-card"
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedProfileKey(profile.uiKey)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelectedProfileKey(profile.uiKey);
                        }
                      }}
                    >
                      <div className="vc-profile-summary-top">
                        <span className="vc-profile-summary-icon" aria-hidden="true">{(profile.label || profile.id || '?').slice(0, 1)}</span>
                        <div>
                          <strong>{profile.label || profile.id || tr('settings.vcProfiles.untitled')}</strong>
                          <code>{profile.id || tr('settings.vcProfiles.newBadge')}</code>
                        </div>
                        {profile.isNew ? <em>{tr('settings.vcProfiles.newBadge')}</em> : null}
                      </div>
                      <p>{(profile.instructions ?? '').trim() || tr('settings.vcProfiles.noInstructions')}</p>
                      {cardErrors.length > 0 ? (
                        <em className="vc-profile-err vc-profile-card-err">{cardErrors.join('；')}</em>
                      ) : null}
                      <div className="vc-profile-summary-meta">
                        <span>{profile.responseMode === 'listener_thread' ? tr('settings.vcProfiles.responseListener') : tr('settings.vcProfiles.responseSilent')}</span>
                        <span>{tr(`settings.vcProfiles.preset.${profile.permissionPreset}`)}</span>
                      </div>
                      <label className="vc-profile-default-toggle" onClick={event => event.stopPropagation()}>
                        <input
                          type="radio"
                          name="vc-profile-default"
                          checked={isDefault}
                          disabled={frozen || !profile.id}
                          onChange={() => setProfileDefault(profile)}
                          onClick={() => { if (isDefault) setProfileDefault(profile); }}
                        />
                        <span>{tr('settings.vcProfiles.setDefault')}</span>
                      </label>
                    </article>
                  );
                })}
              </div>
            ) : <p className="vc-profile-empty">{tr('settings.vcProfiles.list.empty')}</p>}
            <p className="hint vc-profile-default-single">{tr('settings.vcProfiles.defaultSingleHint')}</p>
          </section>
          {catalog.templateCatalog.templates.length > 0 ? (
            <section className="vc-profile-template-catalog">
              <div className="vc-profile-template-heading">
                <div>
                  <strong>{tr('settings.vcProfiles.templates.title')}</strong>
                  <p>{tr('settings.vcProfiles.templates.help')}</p>
                </div>
                <span>{tr('settings.vcProfiles.templates.builtinBadge')}</span>
              </div>
              <div className="vc-profile-template-grid">
                {catalog.templateCatalog.templates.map(template => (
                  <button
                    type="button"
                    key={`${template.templateId}@${template.version}`}
                    className="vc-profile-template-card"
                    onClick={() => setSelectedTemplateId(template.templateId)}
                  >
                    <span aria-hidden="true">✦</span>
                    <strong>{template.title[locale]}</strong>
                    <p>{template.description[locale]}</p>
                    <em>{tr('settings.vcProfiles.viewDetails')} →</em>
                  </button>
                ))}
              </div>
            </section>
          ) : null}
          <section className="vc-profile-library-section vc-bot-policy-section">
            <div className="vc-profile-list-heading">
              <div>
                <strong>{tr('settings.vcProfiles.botPolicies.title')}</strong>
                <p>{tr('settings.vcProfiles.botPolicies.help')}</p>
              </div>
              <input
                type="search"
                className="vc-bot-policy-search"
                placeholder={tr('settings.vcProfiles.botPolicies.searchPlaceholder')}
                value={botPolicyQuery}
                disabled={frozen}
                onChange={(event) => setBotPolicyQuery(event.target.value)}
              />
            </div>
            <div className="vc-bot-policy-table" style={{ maxHeight: 320, overflowY: 'auto' }}>
              {sortedBotPolicies.length === 0 ? (
                <p className="vc-bot-policy-empty hint">{tr('settings.vcProfiles.botPolicies.noMatch')}</p>
              ) : null}
              {sortedBotPolicies.map(row => {
                const effectiveText = row.textOutputPolicy ?? 'allow';
                const effectiveVoice = !row.realtimeVoiceEnabled ? 'deny' : (row.voiceOutputPolicy ?? 'allow');
                const policyLabel = (value: OutputPolicyValue): string => tr(`settings.vcProfiles.botPolicies.${value}`);
                // 只在这里提示能力缺口：预设与 bot 解耦后，这张表是唯一能解释
                // 「为什么拉这个 bot 进会没反应」的地方。逐条文案很长(尤其沙盒那条),
                // 一行 bot 后面平铺会喧宾夺主——收成一个 ⚠,详情放 hover title。
                const warnings = [
                  row.vcEligible ? undefined : tr('settings.vcProfiles.botPolicies.vcIneligible'),
                  row.online ? undefined : tr('settings.vcProfiles.agentOffline'),
                  row.workingDirReady ? undefined : tr('settings.vcProfiles.agentNoWorkingDir'),
                  row.reliableTurnTerminal ? undefined : tr('settings.vcProfiles.agentNoReliableTerminal'),
                  row.managedSideEffectEligible ? undefined : tr('settings.vcProfiles.agentNoManagedIsolation'),
                  row.managedSideEffectEligible && !row.sandboxIsolated
                    ? tr('settings.vcProfiles.agentUnsandboxedRisk')
                    : undefined,
                ].filter((w): w is string => !!w);
                const rowFrozen = !props.canWrite || saving || loading;
                const renderSelect = (
                  field: 'textOutputPolicy' | 'voiceOutputPolicy',
                  value: OutputPolicyValue | null,
                ): React.JSX.Element => (
                  <select
                    className="vc-bot-policy-select"
                    value={value ?? 'default'}
                    disabled={rowFrozen || !row.vcEnabled}
                    onChange={(event) => {
                      const raw = event.target.value;
                      updateBotPolicy(row.appId, {
                        [field]: raw === 'default' ? null : (raw as OutputPolicyValue),
                      });
                    }}
                  >
                    <option value="default">{tr('settings.vcProfiles.botPolicies.default')}</option>
                    <option value="allow">{policyLabel('allow')}</option>
                    <option value="approval">{policyLabel('approval')}</option>
                    <option value="deny">{policyLabel('deny')}</option>
                  </select>
                );
                const preflight = preflightResults[row.appId];
                const botRowErrors = errorsForBotAppId(row.appId);
                const hasMissingBotDefault = Boolean(row.catalogDefaultConsumerId)
                  && !selectableDefaultProfileIds.has(row.catalogDefaultConsumerId!);
                return (
                  <div key={row.appId} className="vc-bot-policy-row">
                    <span className="vc-bot-policy-name" title={row.appId}>
                      {row.online ? '' : '⚪ '}{row.label}
                      {warnings.length > 0 ? (
                        <InfoTip
                          className="vc-bot-policy-warn-tip"
                          label={warnings.join(' · ')}
                          trigger={<em className="vc-bot-policy-warn" aria-hidden="true">⚠</em>}
                        >
                          <span className="vc-bot-policy-warn-pop">
                            {warnings.map((w, i) => <div key={i}>{w}</div>)}
                          </span>
                        </InfoTip>
                      ) : null}
                      {preflight ? (
                        <em className={preflight.ok ? 'vc-bot-policy-preflight' : 'vc-bot-policy-warn'}>
                          {preflight.text}
                        </em>
                      ) : null}
                      {botRowErrors.length > 0 ? (
                        <em className="vc-profile-err vc-bot-policy-err">{botRowErrors.join('；')}</em>
                      ) : null}
                    </span>
                    <label className="vc-bot-policy-cell vc-bot-policy-enabled">
                      <input
                        type="checkbox"
                        checked={row.vcEnabled}
                        disabled={rowFrozen || !row.vcEligible}
                        onChange={(event) => updateBotPolicy(row.appId, { vcEnabled: event.target.checked })}
                      />
                      <span>{tr('settings.vcProfiles.botPolicies.vcEnabled')}</span>
                    </label>
                    <label className="vc-bot-policy-cell">
                      <span>{tr('settings.vcProfiles.botPolicies.defaultProfile')}</span>
                      <select
                        className="vc-bot-policy-select"
                        value={row.catalogDefaultConsumerId ?? ''}
                        disabled={rowFrozen || !row.vcEnabled}
                        onChange={(event) => {
                          const raw = event.target.value;
                          updateBotPolicy(row.appId, { catalogDefaultConsumerId: raw === '' ? null : raw });
                        }}
                      >
                        <option value="">{tr('settings.vcProfiles.botPolicies.defaultProfileFollowGlobal')}</option>
                        {hasMissingBotDefault ? (
                          <option
                            key={`missing:${row.catalogDefaultConsumerId}`}
                            value={row.catalogDefaultConsumerId!}
                          >
                            {locale === 'en'
                              ? `${row.catalogDefaultConsumerId} (missing)`
                              : `${row.catalogDefaultConsumerId}（已失效）`}
                          </option>
                        ) : null}
                        {selectableDefaultProfiles.map(profile => (
                          <option key={profile.uiKey} value={profile.id}>{profile.label || profile.id}</option>
                        ))}
                      </select>
                    </label>
                    <label className="vc-bot-policy-cell">
                      <span>{tr('settings.vcProfiles.botPolicies.text')}</span>
                      {renderSelect('textOutputPolicy', row.textOutputPolicy)}
                    </label>
                    <label className="vc-bot-policy-cell">
                      <span>{tr('settings.vcProfiles.botPolicies.voice')}</span>
                      {renderSelect('voiceOutputPolicy', row.voiceOutputPolicy)}
                    </label>
                    <label className="vc-bot-policy-cell vc-bot-policy-rtv">
                      <input
                        type="checkbox"
                        checked={row.realtimeVoiceEnabled}
                        disabled={rowFrozen || !row.vcEnabled}
                        onChange={(event) => updateBotPolicy(row.appId, { realtimeVoiceEnabled: event.target.checked })}
                      />
                      <span>{tr('settings.vcProfiles.botPolicies.realtimeVoice')}</span>
                    </label>
                    <label className="vc-bot-policy-cell vc-bot-policy-rtv" title={tr('settings.vcProfiles.botPolicies.inviterManagementHelp')}>
                      <input type="checkbox" checked={row.inviterManagementEnabled}
                        disabled={rowFrozen || !row.vcEligible || !row.vcEnabled}
                        onChange={event => updateBotPolicy(row.appId, { inviterManagementEnabled: event.target.checked })} />
                      <span>{tr('settings.vcProfiles.botPolicies.inviterManagement')}</span>
                    </label>
                    <span className="vc-bot-policy-effective hint">
                      {tr('settings.vcProfiles.botPolicies.effective')}
                      {' '}{row.vcEnabled
                        ? `${policyLabel(effectiveText)} / ${policyLabel(effectiveVoice)}`
                        : tr('settings.vcProfiles.botPolicies.vcOff')}
                    </span>
                    <button
                      type="button"
                      className="bd-btn bd-btn-ghost vc-bot-policy-preflight-btn"
                      disabled={!props.canWrite || !row.vcEligible || preflightBusyAppId !== null}
                      title={tr('settings.vcProfiles.botPolicies.preflightHelp')}
                      onClick={() => void runPreflight(row.appId)}
                    >
                      {preflightBusyAppId === row.appId
                        ? tr('settings.vcProfiles.botPolicies.preflightRunning')
                        : tr('settings.vcProfiles.botPolicies.preflight')}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
          <div className="settings-field-row vc-profile-default-mode-row">
            <FieldTitle help={tr('settings.vcProfiles.defaultModeHelp')}>{tr('settings.vcProfiles.defaultMode')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.vcProfiles.defaultMode')}
              disabled={frozen}
              value={catalog.defaultMode}
              label={catalog.defaultMode === 'agents'
                ? tr('settings.vcProfiles.defaultModeAgents')
                : tr('settings.vcProfiles.defaultModeListenOnly')}
              options={[
                { value: 'listenOnly', label: tr('settings.vcProfiles.defaultModeListenOnly') },
                { value: 'agents', label: tr('settings.vcProfiles.defaultModeAgents') },
              ]}
              onChange={value => mutate(state => ({
                ...state,
                defaultMode: value === 'agents' ? 'agents' : 'listenOnly',
              }))}
            />
          </div>
          {err('defaultConsumerIds') ? <em className="vc-profile-err">{err('defaultConsumerIds')}</em> : null}
          {err('defaultMode') ? <em className="vc-profile-err">{err('defaultMode')}</em> : null}
          {props.canWrite ? (
            <div className="vc-profiles-actions">
              <button
                type="button"
                className="vc-profiles-save"
                disabled={!dirty || saving || loading || conflict}
                onClick={() => void save()}
              >
                {saving ? tr('settings.vcProfiles.saving') : tr('settings.vcProfiles.save')}
              </button>
              {savedTick ? <span className="vc-profile-hint">{tr('settings.vcProfiles.saved')}</span> : null}
              {dirty && !saving ? <span className="vc-profile-hint">{tr('settings.vcProfiles.unsaved')}</span> : null}
            </div>
          ) : null}
          {selectedProfile ? (
            <ProfileEditorDialog
              profile={selectedProfile}
              index={selectedProfileIndex}
              frozen={frozen}
              canWrite={props.canWrite}
              presetOptions={presetOptions(selectedProfile)}
              error={err}
              onClose={() => setSelectedProfileKey(null)}
              onUpdate={patch => updateProfile(selectedProfile.uiKey, patch)}
              onIdChange={(nextId) => {
                mutate(state => renameProfileIdInCatalog(state, selectedProfile.uiKey, nextId));
              }}
              onRemove={() => removeProfile(selectedProfile.uiKey)}
            />
          ) : null}
          {selectedTemplate ? (
            <TemplateDetailsDialog
              template={selectedTemplate}
              locale={locale}
              disabled={frozen}
              onClose={() => setSelectedTemplateId(null)}
              onUse={() => addProfileFromTemplate(selectedTemplate)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** 防御式解析目录接口响应：强校验非空 revision 并过滤畸形数组元素，防止坏响应污染状态。 */
export function parseCatalogBody(
  body: unknown,
): { ok: true; catalog: CatalogState } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_catalog_response' };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.revision !== 'string' || !record.revision.trim()) {
    return { ok: false, error: 'invalid_catalog_response: missing revision' };
  }
  const rawAgents = Array.isArray(record.agentOptions) ? record.agentOptions : [];
  const agentOptions: VcMeetingAgentOptionDto[] = rawAgents.filter(
    (item): item is VcMeetingAgentOptionDto =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item)
      && typeof (item as Record<string, unknown>).appId === 'string'
      && Boolean((item as Record<string, unknown>).appId),
  );
  const rawProfiles = Array.isArray(record.profiles) ? record.profiles : [];
  const profiles: DraftProfile[] = [];
  for (const item of rawProfiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== 'string') continue;
    const responseMode: VcMeetingConsumerProfileDto['responseMode'] =
      p.responseMode === 'listener_thread' ? 'listener_thread' : 'silent';
    const listenerPlacement = typeof p.listenerPlacement === 'string'
      && VALID_LISTENER_PLACEMENTS.has(p.listenerPlacement as NonNullable<VcMeetingConsumerProfileDto['listenerPlacement']>)
      ? (p.listenerPlacement as NonNullable<VcMeetingConsumerProfileDto['listenerPlacement']>)
      : 'auto';
    const permissionPreset = typeof p.permissionPreset === 'string'
      && VALID_PERMISSION_PRESETS.has(p.permissionPreset as VcMeetingPermissionPreset)
      ? (p.permissionPreset as VcMeetingPermissionPreset)
      : 'observe_only';
    const activityTypes = Array.isArray(p.activityTypes)
      ? p.activityTypes.filter((v): v is string => typeof v === 'string')
      : undefined;
    profiles.push(toDraft({
      id: p.id,
      ...(typeof p.label === 'string' ? { label: p.label } : {}),
      ...(typeof p.instructions === 'string' ? { instructions: p.instructions } : {}),
      ...(activityTypes && activityTypes.length > 0 ? { activityTypes } : {}),
      responseMode,
      listenerPlacement,
      permissionPreset,
    }));
  }
  const defaultConsumerIds = Array.isArray(record.defaultConsumerIds)
    ? record.defaultConsumerIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const rawTemplates = record.templateCatalog;
  const templateCatalog: VcMeetingConsumerProfileTemplateCatalog =
    rawTemplates && typeof rawTemplates === 'object' && !Array.isArray(rawTemplates)
    && (rawTemplates as Record<string, unknown>).schemaVersion === 1
    && Array.isArray((rawTemplates as Record<string, unknown>).templates)
      ? (rawTemplates as VcMeetingConsumerProfileTemplateCatalog)
      : { schemaVersion: 1, templates: [] };

  return {
    ok: true,
    catalog: {
      revision: record.revision.trim(),
      catalogState: record.catalogState === 'explicit_empty' || record.catalogState === 'profiles'
        ? record.catalogState
        : 'uninitialized',
      defaultMode: record.defaultMode === 'agents' ? 'agents' : 'listenOnly',
      defaultConsumerIds,
      profiles,
      agentOptions,
      botPolicies: toBotPolicyDrafts(agentOptions),
      templateCatalog,
    },
  };
}

function ProfileEditorDialog(props: {
  profile: DraftProfile;
  index: number;
  frozen: boolean;
  canWrite: boolean;
  presetOptions: Array<{ value: VcMeetingPermissionPreset; label: string }>;
  error(path: string): string | undefined;
  onClose(): void;
  onUpdate(patch: Partial<DraftProfile>): void;
  onIdChange(value: string): void;
  onRemove(): void;
}): React.JSX.Element {
  const tr = useT();
  const { profile, index } = props;
  return (
    <VcProfileDialog
      className="vc-profile-editor-dialog"
      eyebrow={tr('settings.vcProfiles.list.title')}
      title={profile.label || profile.id || tr('settings.vcProfiles.untitled')}
      onClose={props.onClose}
    >
      <div className="vc-profile-grid">
        <label className="vc-profile-field">
          <span><FieldHead title={tr('settings.vcProfiles.fieldId')} help={tr('settings.vcProfiles.idHelp')} /></span>
          <input
            type="text"
            value={profile.id}
            disabled={props.frozen || !profile.isNew}
            placeholder="minutes"
            onChange={event => props.onIdChange(event.currentTarget.value)}
          />
          {props.error(`profiles[${index}].id`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].id`)}</em> : null}
        </label>
        <label className="vc-profile-field">
          <span><FieldHead title={tr('settings.vcProfiles.fieldLabel')} help={tr('settings.vcProfiles.labelHelp')} /></span>
          <input
            type="text"
            value={profile.label ?? ''}
            disabled={props.frozen}
            onChange={event => props.onUpdate({ label: event.currentTarget.value || undefined })}
          />
          {props.error(`profiles[${index}].label`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].label`)}</em> : null}
        </label>
        <div className="vc-profile-field">
          <span><FieldHead title={tr('settings.vcProfiles.fieldResponseMode')} help={tr('settings.vcProfiles.responseModeHelp')} /></span>
          <DropdownMenu
            ariaLabel={tr('settings.vcProfiles.fieldResponseMode')}
            disabled={props.frozen}
            value={profile.responseMode}
            label={profile.responseMode === 'listener_thread' ? tr('settings.vcProfiles.responseListener') : tr('settings.vcProfiles.responseSilent')}
            options={[
              { value: 'silent', label: tr('settings.vcProfiles.responseSilent') },
              { value: 'listener_thread', label: tr('settings.vcProfiles.responseListener') },
            ]}
            onChange={value => props.onUpdate({ responseMode: value as DraftProfile['responseMode'] })}
          />
          {props.error(`profiles[${index}].responseMode`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].responseMode`)}</em> : null}
        </div>
        <div className="vc-profile-field">
          <span><FieldHead title={tr('settings.vcProfiles.fieldListenerPlacement')} help={tr('settings.vcProfiles.listenerPlacementHelp')} /></span>
          <DropdownMenu
            ariaLabel={tr('settings.vcProfiles.fieldListenerPlacement')}
            disabled={props.frozen || profile.responseMode === 'silent'}
            value={profile.listenerPlacement ?? 'auto'}
            label={tr(`settings.vcProfiles.listenerPlacement.${profile.listenerPlacement ?? 'auto'}`)}
            options={['auto', 'chat', 'topic'].map(value => ({ value, label: tr(`settings.vcProfiles.listenerPlacement.${value}`) }))}
            onChange={value => props.onUpdate({ listenerPlacement: value as VcMeetingConsumerProfileDto['listenerPlacement'] })}
          />
          {props.error(`profiles[${index}].listenerPlacement`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].listenerPlacement`)}</em> : null}
        </div>
        <div className="vc-profile-field">
          <span><FieldHead title={tr('settings.vcProfiles.fieldPreset')} help={tr('settings.vcProfiles.presetHelp')} /></span>
          <DropdownMenu
            ariaLabel={tr('settings.vcProfiles.fieldPreset')}
            disabled={props.frozen}
            value={profile.permissionPreset}
            label={dropdownLabel(props.presetOptions, profile.permissionPreset)}
            options={props.presetOptions}
            onChange={value => props.onUpdate({ permissionPreset: value as VcMeetingPermissionPreset })}
          />
          {props.error(`profiles[${index}].permissionPreset`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].permissionPreset`)}</em> : null}
        </div>
      </div>
      <label className="vc-profile-field vc-profile-instructions">
        <span>
          <FieldHead title={tr('settings.vcProfiles.fieldInstructions')} help={tr('settings.vcProfiles.instructionsHelp')} />
          <em className="vc-profile-count">{(profile.instructions ?? '').length}/{INSTRUCTIONS_MAX}</em>
        </span>
        <textarea
          rows={7}
          maxLength={INSTRUCTIONS_MAX}
          value={profile.instructions ?? ''}
          disabled={props.frozen}
          placeholder={tr('settings.vcProfiles.instructionsPlaceholder')}
          onChange={event => props.onUpdate({ instructions: event.currentTarget.value || undefined })}
        />
        {props.error(`profiles[${index}].instructions`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].instructions`)}</em> : null}
      </label>
      <div className="vc-profile-field">
        <span><FieldHead title={tr('settings.vcProfiles.fieldActivityTypes')} help={tr('settings.vcProfiles.activityHelp')} /></span>
        <div className="vc-profile-activity">
          {ACTIVITY_TYPES.map(type => {
            const checked = profile.activityTypes?.includes(type) ?? false;
            return (
              <label key={type} className="vc-profile-check">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={props.frozen}
                  onChange={(event) => {
                    const current = new Set(profile.activityTypes ?? []);
                    if (event.currentTarget.checked) current.add(type);
                    else current.delete(type);
                    props.onUpdate({ activityTypes: current.size > 0 ? [...current] : undefined });
                  }}
                />
                {tr(`settings.vcProfiles.activity.${type}`)}
              </label>
            );
          })}
        </div>
        <em className="vc-profile-hint">{tr('settings.vcProfiles.activityAllHint')}</em>
        {props.error(`profiles[${index}].activityTypes`) ? <em className="vc-profile-err">{props.error(`profiles[${index}].activityTypes`)}</em> : null}
      </div>
      {props.canWrite ? (
        <footer className="vc-profile-dialog-actions">
          <button type="button" className="vc-profiles-link vc-profile-remove" disabled={props.frozen} onClick={props.onRemove}>
            {tr('settings.vcProfiles.remove')}
          </button>
          <button type="button" className="vc-profile-dialog-done" onClick={props.onClose}>{tr('settings.vcProfiles.done')}</button>
        </footer>
      ) : null}
    </VcProfileDialog>
  );
}

function TemplateDetailsDialog(props: {
  template: VcMeetingConsumerProfileTemplate;
  locale: 'zh' | 'en';
  disabled: boolean;
  onClose(): void;
  onUse(): void;
}): React.JSX.Element {
  const tr = useT();
  const template = props.template;
  return (
    <VcProfileDialog
      className="vc-profile-template-dialog"
      eyebrow={tr('settings.vcProfiles.templates.title')}
      title={template.title[props.locale]}
      onClose={props.onClose}
    >
      <p className="vc-profile-template-description">{template.description[props.locale]}</p>
      <div className="vc-profile-template-facts">
        <div><span>{tr('settings.vcProfiles.fieldResponseMode')}</span><strong>{tr(template.responseMode === 'listener_thread' ? 'settings.vcProfiles.responseListener' : 'settings.vcProfiles.responseSilent')}</strong></div>
        <div><span>{tr('settings.vcProfiles.fieldListenerPlacement')}</span><strong>{tr(`settings.vcProfiles.listenerPlacement.${template.listenerPlacement}`)}</strong></div>
        <div><span>{tr('settings.vcProfiles.fieldPreset')}</span><strong>{tr(`settings.vcProfiles.preset.${template.permissionPreset}`)}</strong></div>
      </div>
      <section className="vc-profile-template-prompt">
        <strong>{tr('settings.vcProfiles.fieldInstructions')}</strong>
        <p>{template.instructions[props.locale]}</p>
      </section>
      <section className="vc-profile-template-events">
        <strong>{tr('settings.vcProfiles.fieldActivityTypes')}</strong>
        <div>{template.activityTypes.map(type => <span key={type}>{tr(`settings.vcProfiles.activity.${type}`)}</span>)}</div>
      </section>
      <footer className="vc-profile-dialog-actions">
        <button type="button" className="vc-profile-dialog-secondary" onClick={props.onClose}>{tr('settings.vcProfiles.close')}</button>
        <button type="button" className="vc-profile-template-use" disabled={props.disabled} onClick={props.onUse}>
          {tr('settings.vcProfiles.templates.use')}
        </button>
      </footer>
    </VcProfileDialog>
  );
}
