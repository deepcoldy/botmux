import type {
  DingtalkConfigPatchDto, DingtalkConfigPatchResultDto, DingtalkConfigViewDto,
  DingtalkConnectionAction, DingtalkConnectionDto, DingtalkLogsDto, DingtalkLogSource,
} from '../../im/dingtalk/contract/dashboard-dto.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { requestJson } from './dashboard-api.js';

export interface DingtalkApi {
  list(): Promise<{ connections: DingtalkConnectionDto[] }>;
  config(id: string): Promise<DingtalkConfigViewDto>;
  patch(id: string, patch: DingtalkConfigPatchDto): Promise<DingtalkConfigPatchResultDto>;
  action(id: string, action: DingtalkConnectionAction): Promise<{ connection: DingtalkConnectionDto }>;
  logs(id: string, source: DingtalkLogSource, lines: number): Promise<DingtalkLogsDto>;
}

/** Use the dashboard's guarded fetch path; inject it explicitly in transport tests. */
export function createDingtalkApi(
  request: typeof requestJson = requestJson,
  csrf: typeof controlCsrfHeaders = controlCsrfHeaders,
): DingtalkApi {
  const base = (id: string) => `/api/dingtalk/connections/${encodeURIComponent(id)}`;
  return {
    list: () => request('/api/dingtalk/connections', { cache: 'no-store' }),
    config: id => request(`${base(id)}/config`, { cache: 'no-store' }),
    patch: (id, patch) => request(`${base(id)}/config`, {
      method: 'PATCH', cache: 'no-store', headers: csrf(), body: JSON.stringify(patch),
    }),
    action: (id, action) => request(`${base(id)}/${action}`, {
      method: 'POST', cache: 'no-store', headers: csrf(),
    }),
    logs: (id, source, lines) => request(`${base(id)}/logs?source=${source}&lines=${lines}`, { cache: 'no-store' }),
  };
}
