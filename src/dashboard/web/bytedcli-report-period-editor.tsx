import { reportLocalDate, reportPeriodLabel, resolveReportRanges, type BytedcliReportPeriod } from '../../core/bytedcli-report-period.js';
import { useState } from 'react';

export function BytedcliReportPeriodEditor({ value, timezone, onChange, disabled, label, locale }: {
  value: BytedcliReportPeriod; timezone: string; onChange(value: BytedcliReportPeriod): void; disabled: boolean; label: string; locale: string;
}) {
  const text = (zh: string, en: string) => locale === 'en' ? en : zh;
  const [customDays, setCustomDays] = useState(value.kind === 'recent-days' && ![1, 3, 7, 30].includes(value.days));
  const mode = value.kind === 'recent-days' ? customDays || ![1, 3, 7, 30].includes(value.days) ? 'days:custom' : `days:${value.days}` : value.kind;
  let anchor: string, preview = '';
  try { anchor = reportLocalDate(Date.now(), timezone); preview = reportPeriodLabel(resolveReportRanges(value, anchor)); }
  catch { anchor = new Date().toISOString().slice(0, 10); }
  const previous = anchor;
  return <>
    <fieldset className="bytedcli-period-editor" disabled={disabled}>
    <legend>{label}</legend>
    <select aria-label={label} value={mode} onChange={event => {
      const selected = event.currentTarget.value;
      setCustomDays(selected === 'days:custom');
      if (selected.startsWith('days:')) onChange({ kind: 'recent-days', days: selected === 'days:custom' ? 3 : Number(selected.slice(5)) });
      else if (selected === 'previous-month') onChange({ kind: 'previous-month' });
      else onChange({ kind: 'custom', ranges: value.kind === 'custom' ? value.ranges : [{ start: previous, end: previous }] });
    }}>
      {[1, 3, 7, 30].map(days => <option key={days} value={`days:${days}`}>{days === 1 ? text('今天', 'Today') : text(`最近 ${days} 天（含今天）`, `Last ${days} days including today`)}</option>)}
      <option value="previous-month">{text('上一个自然月', 'Previous calendar month')}</option>
      <option value="days:custom">{text('自定义连续天数', 'Custom number of days')}</option>
      <option value="custom">{text('自定义多个日期段', 'Custom date ranges')}</option>
    </select>
    </fieldset>
    <div className="bytedcli-period-details">
    {mode === 'days:custom' && value.kind === 'recent-days' ? <label className="bytedcli-period-days">{text('连续天数（1–366）', 'Consecutive days (1–366)')}
      <input type="number" min={1} max={366} value={value.days} aria-label={`${label}: ${text('天数', 'Days')}`}
        onChange={event => onChange({ kind: 'recent-days', days: Number(event.currentTarget.value) })} /></label> : null}
    {value.kind === 'custom' ? <>
      {value.ranges.map((range, index) => <div className="bytedcli-period-range" key={index}>
        <label>{text('开始日期', 'Start date')}<input type="date" value={range.start} max={previous}
          aria-label={`${label}: ${text('开始日期', 'Start date')} ${index + 1}`}
          onChange={event => onChange({ kind: 'custom', ranges: value.ranges.map((row, n) => n === index ? { ...row, start: event.currentTarget.value } : row) })} /></label>
        <label>{text('结束日期', 'End date')}<input type="date" value={range.end} max={previous}
          aria-label={`${label}: ${text('结束日期', 'End date')} ${index + 1}`}
          onChange={event => onChange({ kind: 'custom', ranges: value.ranges.map((row, n) => n === index ? { ...row, end: event.currentTarget.value } : row) })} /></label>
        <button type="button" disabled={disabled || value.ranges.length === 1} aria-label={`${label}: ${text('移除日期段', 'Remove range')} ${index + 1}`}
          onClick={() => onChange({ kind: 'custom', ranges: value.ranges.filter((_, n) => n !== index) })}>{text('移除', 'Remove')}</button>
      </div>)}
      <button type="button" disabled={disabled || value.ranges.length >= 12} aria-label={`${label}: ${text('添加日期段', 'Add range')}`}
        onClick={() => onChange({ kind: 'custom', ranges: [...value.ranges, { start: previous, end: previous }] })}>{text('添加日期段', 'Add range')}</button>
    </> : null}
    <p className="bytedcli-period-preview">{preview ? `${text('统计期间', 'Report period')}: ${preview}` : text('请检查日期范围。', 'Check the date ranges.')}
      <span>{text('按当前时区统计完整自然日，多个日期段合并去重。', 'Complete calendar days in the current timezone; overlapping ranges are counted once.')}</span></p>
    </div>
  </>;
}
