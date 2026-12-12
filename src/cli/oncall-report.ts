import { traceCommandHelp, tracePromptDefaults } from '../utils/oncall-trace-prompts.js';

const usage = traceCommandHelp + '\n' + tracePromptDefaults.guidance;

const errors: Record<string, string> = {
  missing_origin: '没有可用的原始信号。不要把后续对话假定为原始告警。',
  stale_origin: '原始信号或问题描述已更新，请重新运行 botmux oncall origin 核对。',
  quote_not_in_origin: '可省略 --quote。若引用，请从 origin 的 text 字段逐字摘录。',
  missing_signal: '先用 --signal 记录当时观察到的现象，可以暂时不写实际问题。',
  invalid_report: '请提供要更新的内容，每项最多 4096 字节。',
};

export async function oncallReportCommand(args: string[], send: (body: Record<string, unknown>) => Promise<Response>) {
  const [operation, ...rest] = args;
  if (!operation || args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  if (operation !== 'origin' && operation !== 'report' || operation === 'origin' && rest.length) {
    console.error(usage);
    return 2;
  }
  const fields: Record<string, string> = {};
  let clearFinding = false;
  for (let i = 0; i < rest.length;) {
    const flag = rest[i++]!;
    if (flag === '--clear-finding' && !clearFinding) { clearFinding = true; continue; }
    if (!/^--(?:revision|quote|signal|finding|problem|notes)$/.test(flag)
      || !rest[i]?.trim() || Object.hasOwn(fields, flag.slice(2))) {
      console.error(usage);
      return 2;
    }
    fields[flag.slice(2)] = rest[i++]!;
  }
  const { revision, ...report } = fields;
  if (operation === 'report' && (!revision || (clearFinding ? !!report.finding : !Object.keys(report).length))) {
    console.error(usage);
    return 2;
  }
  try {
    const response = await send(operation === 'origin' ? { operation } : { operation, revision, report, clearFinding });
    const result = await response.json();
    if (response.ok && result?.ok) {
      if (operation === 'origin') console.log(JSON.stringify({ ...result, guidance: result.guidance ?? usage }, null, 2));
      else console.log('本会话的 Oncall 总结已保存。');
      return 0;
    }
    if (Object.hasOwn(errors, result?.error)) { console.error(errors[result.error]); return 1; }
  } catch { /* Never echo raw transport failures or request payloads. */ }
  console.error('当前会话无法访问 Oncall Trace。请确认会话仍在运行且已开启记录。');
  return 1;
}
