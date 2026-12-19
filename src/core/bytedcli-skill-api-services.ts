import { BYTEDCLI_API_COMMAND_SEED, describeConfiguredSkillApi, SKILL_API_OPERATIONS, type SkillApiDescriptor } from './bytedcli-skill-api.js';
import type { BytedcliConfiguredApiCommand } from './bytedcli-config-types.js';
import { currentBytedcliRegistry } from './bytedcli-registry-context.js';

/** Compatibility exports; all service contracts are interpreted from data. */
export const SERVICE_SKILL_OPERATIONS = SKILL_API_OPERATIONS;
export function describeServiceSkillApi(id: string, value: unknown, definitions: readonly BytedcliConfiguredApiCommand[] = currentBytedcliRegistry()?.apis ?? BYTEDCLI_API_COMMAND_SEED): SkillApiDescriptor | undefined {
  return definitions.some(entry => entry.id === id) ? describeConfiguredSkillApi(id, value, definitions) : undefined;
}
