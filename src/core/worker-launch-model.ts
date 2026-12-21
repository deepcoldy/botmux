import type { CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { QoderReasoningEffort } from '../services/qoder-model-catalog.js';
import type { ClaudeAdvisorLaunch } from '../services/claude-advisor-session.js';
/** Wire tri-state: absent retains a snapshot; null explicitly removes a flag. */
export function applyWorkerLaunchModel(
  snapshot: { model?: string; reasoningEffort?: CodexReasoningEffort; qoderReasoningEffort?: QoderReasoningEffort; codexAppResumePin?: 'model' | 'model-effort'; reasoningEffortOptional?: boolean; claudeAdvisor?: ClaudeAdvisorLaunch; codexModelPinApply?: import('../services/codex-model-selection.js').CodexModelPinApply } | undefined,
  message: { model?: string | null; reasoningEffort?: CodexReasoningEffort | null; qoderReasoningEffort?: QoderReasoningEffort | null; codexAppResumePin?: 'model' | 'model-effort' | null; reasoningEffortOptional?: boolean; claudeAdvisor?: ClaudeAdvisorLaunch | null; codexModelPinApply?: import('../services/codex-model-selection.js').CodexModelPinApply | null },
): void {
  if (!snapshot) return;
  if (message.codexAppResumePin !== undefined) snapshot.codexAppResumePin = message.codexAppResumePin ?? undefined;
  if (message.model !== undefined) snapshot.model = message.model ?? undefined;
  if (message.reasoningEffort !== undefined) snapshot.reasoningEffort = message.reasoningEffort ?? undefined;
  if (message.qoderReasoningEffort !== undefined) snapshot.qoderReasoningEffort = message.qoderReasoningEffort ?? undefined;
  if (message.reasoningEffortOptional !== undefined) snapshot.reasoningEffortOptional = message.reasoningEffortOptional;
  if (message.claudeAdvisor !== undefined) snapshot.claudeAdvisor = message.claudeAdvisor ?? undefined;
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
