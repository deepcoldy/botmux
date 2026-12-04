import { defaultAgentProfilesPath, readAgentProfilesSync } from '../dashboard/agent-profiles-store.js';
import { lookupCliSelection } from '../setup/cli-selection.js';
import { cliModelSupportsReasoningEffort, isCodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { SessionCliLaunchSnapshotV1 } from '../types.js';
import { cliSupportsConfigDir } from './cli-config-dir.js';
import { cliSelectionSnapshot } from './cli-selection-snapshot.js';
import { EntryAgentConfigError, type EntryAgent } from './entry-agent.js';

export { EntryAgentConfigError };

function templateExecution(agentId: string, path: string) {
  let doc;
  try {
    doc = readAgentProfilesSync(path);
  } catch (cause) {
    throw new EntryAgentConfigError(`Cannot read Agent template ${agentId}`, { cause });
  }
  const exec = doc.agents.find(agent => agent.id === agentId)?.exec;
  if (!exec) throw new EntryAgentConfigError(`Agent template ${agentId} is missing or has no execution configuration`);
  return exec;
}

/** Called for new sessions only. A template may have been edited or deleted since the rule was saved. */
export function resolveEntryAgent(agent: EntryAgent, profilesPath?: string): SessionCliLaunchSnapshotV1 {
  const exec = agent.kind === 'template'
    ? templateExecution(agent.agentId, profilesPath ?? defaultAgentProfilesPath())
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
