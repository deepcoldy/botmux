import { deriveSessionTaskStatus, type SessionTaskStatus } from '../core/session-task-status.js';

export type SessionTaskStatusRow<T extends object> = T & { taskStatus?: SessionTaskStatus };

export function includesSessionTaskStatus(params: URLSearchParams): boolean {
  return params.getAll('include')
    .flatMap(value => value.split(','))
    .some(value => value.trim() === 'taskStatus');
}

export function attachSessionTaskStatus<T extends object>(
  rows: T[],
  include: boolean,
): Array<SessionTaskStatusRow<T>> {
  if (!include) return rows;
  return rows.map(row => ({ ...row, taskStatus: deriveSessionTaskStatus(row as Readonly<Record<string, unknown>>) }));
}
