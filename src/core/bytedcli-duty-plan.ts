import { BytedcliBrokerError } from './bytedcli-broker-process.js';

const invalid = (): never => { throw new BytedcliBrokerError('upstream_failed'); };
const record = (value: any): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value : invalid();
const strings = (value: any): string[] => Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value] : invalid();
/** Duty details contain an API token. Select business fields at every level;
 * arbitrary metadata must never enter Agent output, even under a new key. */
export function safeDutyPlan(value: unknown, name: string): Record<string, any> {
  const raw = record(value);
  if (raw.name !== name || !Array.isArray(raw.candidate_groups)) invalid();
  const plan: Record<string, any> = { name };
  for (const key of ['id', 'description', 'period', 'start_time_str', 'timezone', 'status']) {
    const item = raw[key];
    if (item === undefined || item === null) continue;
    if (!['string', 'number', 'boolean'].includes(typeof item)) invalid();
    plan[key] = item;
  }
  plan.candidate_groups = raw.candidate_groups.map((value: any) => {
    const group = record(value), sourceTime = record(group.time), time: Record<string, any> = {};
    for (const key of ['type', 'period', 'time', 'value']) {
      const item = sourceTime[key];
      if (item === undefined) continue;
      if (Array.isArray(item)) {
        if (!item.every(value => typeof value === 'string' || typeof value === 'number')) invalid();
        time[key] = [...item];
      } else if (typeof item === 'string' || typeof item === 'number') time[key] = item;
      else invalid();
    }
    if (!Array.isArray(group.candidates)) invalid();
    const candidates = group.candidates.map((value: any) => {
      const candidate = record(value), primary = candidate.primary ?? candidate.primary_user;
      if (typeof primary !== 'string' || !primary) invalid();
      return { primary, backups: strings(candidate.backups ?? candidate.backup_users ?? []) };
    });
    return { time, candidates };
  });
  if (raw.oncall !== undefined && raw.oncall !== null) {
    const source = record(raw.oncall), oncall: Record<string, any> = {};
    if (source.primary_user !== undefined) {
      if (typeof source.primary_user !== 'string') invalid();
      oncall.primary_user = source.primary_user;
    }
    if (source.backup_users !== undefined) oncall.backup_users = strings(source.backup_users);
    plan.oncall = oncall;
  }
  return plan;
}
