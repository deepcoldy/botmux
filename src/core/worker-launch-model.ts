import type { CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
/** Wire tri-state: absent retains a snapshot; null explicitly removes a flag. */
export function applyWorkerLaunchModel(
  snapshot: { model?: string; reasoningEffort?: CodexReasoningEffort; reasoningEffortOptional?: boolean; codexModelPinApply?: import('../services/codex-model-selection.js').CodexModelPinApply } | undefined,
  message: { model?: string | null; reasoningEffort?: CodexReasoningEffort | null; reasoningEffortOptional?: boolean; codexModelPinApply?: import('../services/codex-model-selection.js').CodexModelPinApply | null },
): void {
  if (!snapshot) return;
  if (message.model !== undefined) snapshot.model = message.model ?? undefined;
  if (message.reasoningEffort !== undefined) snapshot.reasoningEffort = message.reasoningEffort ?? undefined;
  if (message.reasoningEffortOptional !== undefined) snapshot.reasoningEffortOptional = message.reasoningEffortOptional;
  if (message.codexModelPinApply !== undefined) snapshot.codexModelPinApply = message.codexModelPinApply ?? undefined;
}

/** A card action may change the native thread once; later recovery must restore it. */
export function takeCodexModelPinApply(
  snapshot: { codexModelPinApply?: import('../services/codex-model-selection.js').CodexModelPinApply },
): import('../services/codex-model-selection.js').CodexModelPinApply | undefined {
  const intent = snapshot.codexModelPinApply;
  delete snapshot.codexModelPinApply;
  return intent;
}
