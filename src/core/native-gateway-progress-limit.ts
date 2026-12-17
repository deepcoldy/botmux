/** Shared by the gateway and Dashboard. Only standalone progress and auxiliary sends count. */
export const DEFAULT_PROGRESS_MESSAGE_LIMIT = 20;

export function isProgressMessageLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
