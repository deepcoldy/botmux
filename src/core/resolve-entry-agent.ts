import { defaultAgentProfilesPath, readAgentProfilesSync } from '../dashboard/agent-profiles-store.js';
import { lookupCliSelection } from '../setup/cli-selection.js';
import { cliModelSupportsReasoningEffort, isCodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { SessionCliLaunchSnapshotV1 } from '../types.js';
import { cliSupportsConfigDir } from './cli-config-dir.js';
import { cliSelectionSnapshot } from './cli-selection-snapshot.js';
import { EntryAgentConfigError, type EntryAgent, type EntryAgentChoice } from './entry-agent.js';

export { EntryAgentConfigError };

function readTemplates(agentId: string, path?: string) {
  try {
    const doc = readAgentProfilesSync(path ?? defaultAgentProfilesPath());
    return new Map(doc.agents.map(agent => [agent.id, agent.exec]));
  } catch (cause) {
    throw new EntryAgentConfigError(`Cannot read Agent template ${agentId}`, { cause });
  }
}

/** Called for new sessions only. A template may have been edited or deleted since the rule was saved. */
export function resolveEntryAgent(agent: EntryAgentChoice, profilesPath?: string): SessionCliLaunchSnapshotV1 {
  const templates = agent.kind === 'template' ? readTemplates(agent.agentId, profilesPath) : undefined;
  return resolveChoice(agent, templates);
}

/** Saving a rule validates every referenced template against a single reading of agents.json. */
export function validateEntryAgent(rule: EntryAgent, profilesPath?: string): void {
  const choices = rule.kind === 'weighted'
    ? [...rule.candidates, ...(rule.groups ?? []).flatMap(group => group.candidates)].map(candidate => candidate.agent)
    : [rule];
  const firstTemplate = choices.find(choice => choice.kind === 'template');
  const templates = firstTemplate?.kind === 'template' ? readTemplates(firstTemplate.agentId, profilesPath) : undefined;
  for (const choice of choices) resolveChoice(choice, templates);
}

function templateExecution(agentId: string, templates: ReturnType<typeof readTemplates> | undefined) {
  const exec = templates?.get(agentId);
  if (!exec) throw new EntryAgentConfigError(`Agent template ${agentId} is missing or has no execution configuration`);
  return exec;
}

function resolveChoice(agent: EntryAgentChoice, templates?: ReturnType<typeof readTemplates>): SessionCliLaunchSnapshotV1 {
  const exec = agent.kind === 'template'
    ? templateExecution(agent.agentId, templates)
    : { cliId: agent.selectionKey, model: '', reasoningEffort: '', configDir: '' };
  const key = exec.cliId;
  const option = lookupCliSelection(key);
  if (!option) throw new EntryAgentConfigError(`Unknown entry Agent CLI: ${key}`);
  const effort = exec.reasoningEffort || null;
  if (effort !== null && (!isCodexReasoningEffort(effort) || !cliModelSupportsReasoningEffort(option.cliId, exec.model, effort))) {
    throw new EntryAgentConfigError(`Invalid reasoning effort for entry Agent ${key}: ${effort}`);
  }
  if (exec.configDir && !cliSupportsConfigDir(option.cliId)) throw new EntryAgentConfigError(`Unsupported CLI config directory for ${key}`);
  return {
    ...cliSelectionSnapshot(option.cliId),
    entryAgent: agent,
    entryId: key,
    wrapperCli: option.wrapperCli ?? null,
    cliLaunchMode: option.cliLaunchMode ?? null,
    model: exec.model || null,
    reasoningEffort: effort,
    cliConfigDir: exec.configDir || null,
  };
}
