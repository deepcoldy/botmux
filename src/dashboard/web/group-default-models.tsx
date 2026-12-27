import React, { useEffect, useRef, useState } from 'react';
import { isGroupModelCliId, groupModelSettings, type GroupModelCliId, type GroupDefaultModels, type GroupModelSettings } from '../../core/group-default-models.js';
import { isCodexReasoningEffort, reasoningEffortsForCliModel } from '../../services/codex-reasoning-effort.js';
import { isCodexServiceTier, type CodexServiceTier } from '../../services/codex-service-tier.js';
import { useT } from './react-hooks.js';
import { DropdownField, ModelPickerField } from './field-controls.js';
import { fetchCliOptions, fetchDetectedModels, liveLinboReasoningEfforts, mergeModelCandidates, modelSuggestionsForOption, selectedCliOption, catalogModelLabels, type ModelCapabilities } from './bot-defaults.js';

type Props = {
  chatId: string;
  appId: string;
  botName: string;
  cliId?: string;
  botModel?: string;
  botEffort?: string;
  botServiceTier?: string;
  models?: GroupDefaultModels;
  disabled?: boolean;
  onSaved(): Promise<unknown>;
};

/** The CLI is display-only and always follows the bot's Agent configuration. */
export function GroupDefaultModelsRow(props: Props) {
  if (!isGroupModelCliId(props.cliId)) {
    return <p className="group-default-models-cli">CLI：{props.cliId ?? '未加载'}（暂不支持群级模型配置）</p>;
  }
  return <GroupAgentDefaults key={`${props.appId}:${props.cliId}`} {...props} cliId={props.cliId} />;
}

/** Edit per-group model and effort defaults while following the Bot’s CLI. */
function GroupAgentDefaults(props: Props & { cliId: GroupModelCliId }) {
  const tr = useT();
  const [settings, setSettings] = useState<GroupModelSettings>(() => groupModelSettings(props.models?.[props.cliId]));
  const [options, setOptions] = useState<string[]>([]);
  const [modelCapabilities, setModelCapabilities] = useState<ModelCapabilities[]>([]);
  const [reasoningEffortsByModel, setReasoningEffortsByModel] = useState<Record<string, string[]> | undefined>(undefined);
  const [strictCatalogue, setStrictCatalogue] = useState(false);
  const [detectedCount, setDetectedCount] = useState(0);
  const [detecting, setDetecting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const dirty = useRef(false);
  const savingRef = useRef(false);
  useEffect(() => {
    if (!dirty.current && !savingRef.current) setSettings(groupModelSettings(props.models?.[props.cliId]));
  }, [props.models, props.cliId]);
  useEffect(() => {
    let stale = false;
    Promise.all([fetchCliOptions(), fetchDetectedModels(props.cliId, props.appId)]).then(([catalog, detected]) => {
      if (stale) return;
      setOptions(mergeModelCandidates(modelSuggestionsForOption(selectedCliOption(catalog.options, props.cliId), catalog), detected?.models ?? null));
      setModelCapabilities(detected?.modelCapabilities ?? []);
      setReasoningEffortsByModel(detected?.reasoningEffortsByModel);
      setDetectedCount(detected?.source === 'live' ? detected.models.length : 0);
      setStrictCatalogue(detected?.claudePickerReplace === true);
      setDetecting(false);
    });
    return () => { stale = true; };
  }, [props.cliId, props.appId]);

  const effortsFor = (targetModel: string | undefined) => {
    if (props.cliId === 'linbo' && targetModel) {
      const live = liveLinboReasoningEfforts(reasoningEffortsByModel, targetModel);
      if (live !== undefined) return live.filter(isCodexReasoningEffort);
    }
    return reasoningEffortsForCliModel(props.cliId, targetModel);
  };
  const effectiveModel = settings.model || props.botModel;
  const efforts = effortsFor(effectiveModel);
  const serviceTiersForModel = (model: string | undefined): CodexServiceTier[] => {
    const key = model?.trim().toLowerCase();
    if (!key) return [];
    const cap = modelCapabilities.find(item => item.slug.toLowerCase() === key);
    return (cap?.serviceTiers ?? []).filter((t): t is CodexServiceTier => t === 'priority' || t === 'ultrafast');
  };
  const declaredTiers = props.cliId === 'codex' ? serviceTiersForModel(effectiveModel) : [];
  const tierValues: CodexServiceTier[] = settings.serviceTier && settings.serviceTier !== 'default' && !declaredTiers.includes(settings.serviceTier)
    ? [...declaredTiers, settings.serviceTier]
    : declaredTiers;
  const tierLabel = (value: string) => value === 'default'
    ? tr('botDefaults.agentServiceTierDefault')
    : value === 'priority'
      ? tr('botDefaults.agentServiceTierPriority')
      : value === 'ultrafast'
        ? tr('botDefaults.agentServiceTierUltrafast')
        : value;
  function changeModel(model: string) {
    dirty.current = true;
    const nextModel = model || props.botModel;
    const allowed = effortsFor(nextModel);
    let nextServiceTier = settings.serviceTier;
    if (props.cliId === 'codex' && nextServiceTier && nextServiceTier !== 'default' && modelCapabilities.length > 0) {
      if (!serviceTiersForModel(nextModel).includes(nextServiceTier)) nextServiceTier = undefined;
    }
    setSettings({
      model,
      reasoningEffort: settings.reasoningEffort && allowed.includes(settings.reasoningEffort) ? settings.reasoningEffort : undefined,
      ...(props.cliId === 'codex' ? { serviceTier: nextServiceTier } : {}),
    });
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (savingRef.current || props.disabled) return;
    savingRef.current = true;
    setSaving(true);
    setStatus('保存中…');
    try {
      const next = { ...props.models, [props.cliId]: settings };
      const response = await fetch(`/api/groups/${encodeURIComponent(props.chatId)}/default-models/${encodeURIComponent(props.appId)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next),
      });
      const body = await response.json();
      if (!response.ok || body.ok !== true) throw new Error(body.error || body.reason || `HTTP ${response.status}`);
      dirty.current = false;
      setSettings(groupModelSettings(body.models?.[props.cliId]));
      setStatus('已保存，仅对新话题生效');
      try { await props.onSaved(); }
      catch { setStatus('已保存，列表刷新失败，请刷新页面确认'); }
    } catch (error) {
      setStatus(`保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally { savingRef.current = false; setSaving(false); }
  }

  const id = `group-${props.appId}`;
  const modelLabels = catalogModelLabels(options, modelCapabilities, props.cliId);
  // 「继承 Agent 模型」芯片里的 Agent 当前模型也优先用人类可读名，缺目录标签时回退 slug。
  // 标签表是 null 原型且这里显式 hasOwn，避免 botModel 为 constructor/toString 时读到原型成员。
  const inheritedModelLabel = props.botModel
    ? (Object.hasOwn(modelLabels, props.botModel) ? modelLabels[props.botModel]
      : modelCapabilities.find(item => item.slug === props.botModel)?.displayName
      ?? props.botModel)
    : '';
  return <form onSubmit={save} className="group-default-models-row">
    <small className="group-default-models-cli">CLI：{props.cliId === 'antigravity' ? 'Antigravity' : props.cliId === 'codex' ? 'Codex' : props.cliId === 'onlyloops' ? 'OnlyLoops' : props.cliId === 'linbo' ? 'Linbo' : 'Claude'}（跟随 Agent 配置）</small>
    <div className="group-default-models-field"><span>模型</span>
      <ModelPickerField value={settings.model ?? ''} onChange={changeModel} options={options}
        modelLabels={modelLabels}
        disabled={props.disabled || saving} busy={detecting} dataInput={`${id}-model`}
        ariaLabel={`${props.botName} 模型`} defaultLabel={`继承 Agent 模型${inheritedModelLabel ? `（${inheritedModelLabel}）` : ''}`}
        customLabel="自定义模型…" includeDefault menuClassName="bd-field-menu"
        detectedCount={detectedCount} detectedLabel={`已探测 ${detectedCount} 个可用模型`}
        strictCatalogue={strictCatalogue} />
    </div>
    <div className="group-default-models-field"><span>思考强度</span>
      <DropdownField dataInput={`${id}-effort`} ariaLabel={`${props.botName} 思考强度`}
        value={settings.reasoningEffort ?? ''} disabled={props.disabled || saving || efforts.length === 0}
        options={[{ value: '', label: efforts.length === 0 ? '当前模型不支持思考强度' : `继承 Agent 思考强度${props.botEffort ? `（${props.botEffort}）` : ''}` }, ...efforts.map(value => ({ value, label: tr(`botDefaults.agentReasoningEffort${value === 'xhigh' ? 'Xhigh' : value[0]!.toUpperCase() + value.slice(1)}`) }))]}
        onChange={value => { dirty.current = true; setSettings({ ...settings, reasoningEffort: efforts.find(e => e === value) }); }} />
    </div>
    {props.cliId === 'codex' && <div className="group-default-models-field"><span>{tr('botDefaults.agentServiceTier')}</span>
      <DropdownField dataInput={`${id}-service-tier`} ariaLabel={`${props.botName} ${tr('botDefaults.agentServiceTier')}`}
        value={settings.serviceTier ?? ''} disabled={props.disabled || saving}
        options={[
          { value: '', label: `继承 Agent 速度档位${props.botServiceTier ? `（${tierLabel(props.botServiceTier)}）` : ''}` },
          { value: 'default', label: tr('botDefaults.agentServiceTierDefault') },
          ...tierValues.map(value => ({ value, label: tierLabel(value) })),
        ]}
        onChange={value => { dirty.current = true; setSettings({ ...settings, serviceTier: isCodexServiceTier(value) ? value : undefined }); }} />
    </div>}
    <button type="submit" disabled={props.disabled || saving}>保存</button>
    <small role="status">{status}</small>
  </form>;
}
