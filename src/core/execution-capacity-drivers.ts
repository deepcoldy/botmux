import type { CapacityRequest } from '../services/execution-capacity.js';
export interface ExecutionCapacitySubjectDriver {
  receiverBot: string;
  allowed(request: CapacityRequest): boolean;
  dispatch(input: { sessionId: string; token: string; request: CapacityRequest }): void;
  rejected?(reason: string): void;
}
// Dispatch readiness, never a quota counter. The SQLite ledger is authoritative.
const drivers = new Map<string, ExecutionCapacitySubjectDriver>();
export function registerExecutionCapacitySubjectDriver(id: string, driver: ExecutionCapacitySubjectDriver): () => void {
  if (drivers.has(id)) throw new Error('execution subject already has a live driver');
  drivers.set(id, driver);
  return () => { if (drivers.get(id) === driver) drivers.delete(id); };
}
export function executionCapacitySubjectDriver(id: string): ExecutionCapacitySubjectDriver | undefined { return drivers.get(id); }
export function executionCapacityDriverReceiver(): string | undefined { return drivers.values().next().value?.receiverBot; }
export function executionCapacitySubjectDrivers(receiverBot: string): Array<[string, ExecutionCapacitySubjectDriver]> {
  return [...drivers].filter(([, driver]) => driver.receiverBot === receiverBot);
}
