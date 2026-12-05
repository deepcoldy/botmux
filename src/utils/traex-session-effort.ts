import { traexReadyComposerModelCell, traexViewportFooterBusy } from '../adapters/cli/traex-footer.js';
import { sameModelIdentity } from './codex-effort-menu.js';
import { reasoningEffortsForCliModel, type CodexReasoningEffort } from '../services/codex-reasoning-effort.js';

export interface TraexTopicEffortRestart {
  model: string;
  effort: CodexReasoningEffort;
  nativeSessionId: string;
}

/** Native 0.213 footer. A MAX suffix belongs to the model, never its slug. */
export function readTraexEffortComposer(screen: string): { model: string; effort?: string; variant: 'standard' | 'max' } | undefined {
  let model = traexReadyComposerModelCell(screen);
  if (!model || traexViewportFooterBusy(screen)) return;
  const effort = /\s+(low|medium|high|xhigh|max|ultra)$/.exec(model)?.[1];
  if (effort) model = model.slice(0, -(effort.length + 1));
  const max = /\s*\(MAX\)$/.test(model);
  model = model.replace(/\s*\(MAX\)$/, '').trim();
  return model ? { model, effort, variant: max ? 'max' : 'standard' } : undefined;
}

export function validateTraexTopicEffortRestart(
  cfg: { cliId?: string; cliSessionId?: string; wrapperCli?: string; adoptMode?: boolean; workflowNodeSession?: boolean; traexAutoModel?: { enabled?: boolean } },
  requested: TraexTopicEffortRestart,
  screen: string,
): ReturnType<typeof readTraexEffortComposer> {
  if (cfg.cliId !== 'traex' || cfg.wrapperCli || cfg.adoptMode || cfg.workflowNodeSession || cfg.traexAutoModel?.enabled
    || !cfg.cliSessionId || cfg.cliSessionId !== requested.nativeSessionId
    || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(requested.model)) return;
  const current = readTraexEffortComposer(screen);
  if (!current || !sameModelIdentity(current.model, requested.model)
    || !reasoningEffortsForCliModel('traex', requested.model).includes(requested.effort)) return;
  return current;
}
