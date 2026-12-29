import { useState } from 'react';
import { parseModelPriceEdit, type ModelPriceEdit } from '../../services/model-price-edit.js';
import { formatReplyCost, type ReplyFooterCost } from '../../services/reply-turn-cost.js';
import { ToggleRow } from './dashboard-components.js';
import { useT } from './react-hooks.js';

const defaults: ReplyFooterCost = { enabled: false, mode: 'compact', currency: 'usd', showSessionTotal: false };

export function ReplyCostSettings(props: {
  value?: ReplyFooterCost;
  visible: boolean;
  disabled: boolean;
  onChange(settings: ReplyFooterCost): void;
  savePrice?(edit: ModelPriceEdit): Promise<boolean>;
}) {
  const tr = useT();
  const value = props.value ?? defaults;
  const change = (patch: Partial<ReplyFooterCost>) => props.onChange({ ...value, ...patch });
  const preview = formatReplyCost({
    mode: value.mode, currency: value.currency, input: 8000, output: 500, cacheRead: 6000,
    amount: value.currency === 'usd' ? 0.04 : 0.28,
    ...(value.showSessionTotal ? { sessionAmount: value.currency === 'usd' ? 0.16 : 1.12 } : {}),
  }, { turn: tr('botDefaults.turnLabel'), cache: tr('botDefaults.turnCache'), total: tr('botDefaults.turnTotal') });

  return <div className="bd-turn-cost">
    <ToggleRow dataAction="toggle-replyFooterCost" title={tr('botDefaults.replyFooterCost')}
      description={tr('botDefaults.turnCostHelp')} checked={value.enabled} disabled={props.disabled}
      onChange={enabled => change({ enabled })} />
    {value.enabled && <>
      {!props.visible && <p className="hint">{tr('botDefaults.turnCostHidden')}</p>}
      <div className="bd-turn-fields">
        <label><span>{tr('botDefaults.turnCostMode')}</span>
          <select data-input="turn-mode" value={value.mode} disabled={props.disabled}
            onChange={e => change({ mode: e.currentTarget.value === 'detailed' ? 'detailed' : 'compact' })}>
            <option value="compact">{tr('botDefaults.turnCompact')}</option>
            <option value="detailed">{tr('botDefaults.turnDetailed')}</option>
          </select>
        </label>
        <label><span>{tr('botDefaults.turnCurrency')}</span>
          <select data-input="turn-currency" value={value.currency} disabled={props.disabled}
            onChange={e => change({ currency: e.currentTarget.value === 'cny' ? 'cny' : 'usd' })}>
            <option value="usd">USD ($)</option>
            <option value="cny">CNY (¥)</option>
          </select>
        </label>
      </div>
      <ToggleRow dataAction="toggle-turn-total" title={tr('botDefaults.turnSession')} checked={value.showSessionTotal}
        disabled={props.disabled} onChange={showSessionTotal => change({ showSessionTotal })} />
      <div className="bd-turn-preview"><span>{tr('botDefaults.turnPreview')}</span>
        <output aria-live="polite">{preview}</output>
      </div>
    </>}
    {props.savePrice && <ModelPriceEditor save={props.savePrice} />}
  </div>;
}

const priceFieldKeys = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

function ModelPriceEditor({ save }: { save(edit: ModelPriceEdit): Promise<boolean> }) {
  const tr = useT();
  const priceLabels = {
    input: tr('botDefaults.turnPrice_input'),
    output: tr('botDefaults.turnPrice_output'),
    cacheRead: tr('botDefaults.turnPrice_cacheRead'),
    cacheWrite: tr('botDefaults.turnPrice_cacheWrite'),
  } as const;
  const [model, setModel] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<'busy' | 'saved' | 'failed'>();
  const busy = status === 'busy';
  const price = Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim()).map(([k, v]) => [k, Number(v)]));
  const edit = parseModelPriceEdit({ model, price });
  const removal = parseModelPriceEdit({ model, price: null });
  async function submit(request?: ModelPriceEdit) {
    if (busy || !request || (!request.price && !window.confirm(tr('botDefaults.turnPriceConfirm')))) return;
    setStatus('busy');
    if (!await save(request).catch(() => false)) return setStatus('failed');
    setStatus('saved');
    setValues({});
    setModel('');
  }
  return <details>
    <summary>{tr('botDefaults.turnPrices')}</summary>
    <p className="hint">{tr('botDefaults.turnPriceHelp')}</p>
    <label>{tr('botDefaults.turnModel')}
      <input value={model} disabled={busy} autoComplete="off" placeholder="example-model"
        onChange={e => { setModel(e.currentTarget.value); setStatus(undefined); }} />
    </label>
    <div className="bd-turn-fields">
      {priceFieldKeys.map(key => <label key={key}>
        {priceLabels[key]}
        <input type="number" min="0" step="any" disabled={busy} value={values[key] ?? ''}
          onChange={e => { setValues({ ...values, [key]: e.currentTarget.value }); setStatus(undefined); }} />
      </label>)}
    </div>
    <div className="bd-turn-fields">
      <button type="button" className="btn primary" disabled={busy || !edit} onClick={() => void submit(edit)}>{tr('botDefaults.turnPriceSave')}</button>
      <button type="button" className="btn" disabled={busy || !removal} onClick={() => void submit(removal)}>{tr('botDefaults.turnPriceRemove')}</button>
    </div>
    {status && !busy && <p role="status">{tr(status === 'saved' ? 'botDefaults.turnSaved' : 'botDefaults.turnFailed')}</p>}
  </details>;
}
