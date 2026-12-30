import { useEffect, useRef, useState } from 'react';
import type { GroupSerialInput } from '../../core/group-serial-input.js';
import { useT } from './react-hooks.js';

type Props = {
  chatId: string;
  appId: string;
  botName: string;
  /** 可见标题；按 bot 分栏展示时传设置名，缺省显示 botName。 */
  label?: string;
  enabled: GroupSerialInput;
  disabled?: boolean;
  onSaved(): Promise<unknown>;
};

export function GroupSerialInputRow(props: Props) {
  const tr = useT();
  const [enabled, setEnabled] = useState(props.enabled);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const savingRef = useRef(false);
  useEffect(() => { if (!savingRef.current) setEnabled(props.enabled); }, [props.enabled]);
  async function save(enabled: GroupSerialInput) {
    if (savingRef.current || props.disabled) return;
    savingRef.current = true;
    setSaving(true);
    setStatus(tr('groups.serialInputSaving'));
    try {
      const response = await fetch(`/api/groups/${encodeURIComponent(props.chatId)}/serial-input/${encodeURIComponent(props.appId)}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
      });
      const body = await response.json();
      if (!response.ok || body.ok !== true) throw new Error(body.error || body.reason || `HTTP ${response.status}`);
      setEnabled(body.enabled === 'others' ? 'others' : body.enabled === true);
      setStatus(tr('groups.serialInputSaved'));
      try { await props.onSaved(); }
      catch { setStatus(tr('groups.serialInputRefreshFailed')); }
    } catch (error) {
      setStatus(tr('groups.serialInputFailed', { error: error instanceof Error ? error.message : String(error) }));
    } finally { savingRef.current = false; setSaving(false); }
  }
  return <div className="group-serial-input-row">
    <label>{props.label ?? props.botName} <select value={String(enabled)} disabled={props.disabled || saving}
      onChange={event => { const value = event.target.value; void save(value === 'others' ? 'others' : value === 'true'); }}>
      <option value="false">{tr('groups.serialInputOff')}</option>
      <option value="others">{tr('groups.serialInputOthers')}</option>
      <option value="true">{tr('groups.serialInputAll')}</option>
    </select></label>
    <small role="status">{status}</small>
  </div>;
}
