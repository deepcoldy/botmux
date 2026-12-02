/** Only the authenticated dashboard mints these IDs. Keep late private output
 * identifiable even after the waiting HTTP caller has timed out. */
export function isDutyTurn(turnId?: string): boolean {
  return turnId?.startsWith('trg_duty_') === true;
}

export function isDutyOwnerTurn(turnId?: string): boolean {
  return turnId?.startsWith('trg_owner_duty_') === true;
}

export function dutyTurnInProgress(ds: { pendingWaitPromises?: Map<string, unknown> }, turnId?: string): boolean {
  if (isDutyTurn(turnId) || isDutyOwnerTurn(turnId)) return true;
  for (const id of ds.pendingWaitPromises?.keys() ?? []) {
    if (isDutyTurn(id)) return true;
  }
  return false;
}

export const privateHistoryDeliveryContext = 'Botmux has selected the private dashboard reply channel for this turn. The Feishu auto-forwarder is disabled for this answer. Respond directly to the operator in your final output. Only an explicit dashboard publish action sends a message to Feishu. Do not call messaging or ask-card tools.';
