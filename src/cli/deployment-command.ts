import { dirname } from 'node:path';
import { globalConfigPath } from '../global-config.js';
import { isStandaloneBinary, resolveCliSpawn } from '../core/self-spawn.js';
import { verifyDeploymentValidation, type DeploymentValidationPermit } from '../core/deployment-validation.js';
import { runtimeBuildIdentity } from '../utils/runtime-build-id.js';

export function verifyCurrentDeployment(phase: 'start' | 'restart' | 'verify', cliPath: string): Promise<DeploymentValidationPermit> {
  return verifyDeploymentValidation({ configFile: globalConfigPath(), phase, candidate: () => {
    const identity = runtimeBuildIdentity();
    if (identity.status !== 'known') throw new Error('deployment_validation_candidate_unknown');
    const command = resolveCliSpawn(cliPath, []);
    return { command: [command.command, ...command.args], buildId: identity.id,
      ...(!isStandaloneBinary() ? { root: dirname(dirname(cliPath)) } : {}) };
  } });
}

export async function cmdDeployment(args: readonly string[], cliPath: string): Promise<number> {
  const [action, format, ...extra] = args;
  if (!['identity','verify'].includes(action ?? '') || format !== '--json' || extra.length > 0) {
    console.error('用法: botmux deployment identity|verify --json');
    return 2;
  }
  if (action === 'identity') {
    const identity = runtimeBuildIdentity();
    console.log(JSON.stringify({ schemaVersion: 1, ...identity, ...(identity.status === 'known' ? { buildId: identity.id } : {}) }));
    return identity.status === 'known' ? 0 : 1;
  }
  try {
    const permit = await verifyCurrentDeployment('verify',cliPath);
    console.log(JSON.stringify(permit.report)); return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const errorCode = /^deployment_validation_[a-z_]+(?::[a-z][a-z0-9._-]*)?$/.test(message) ? message : 'deployment_validation_failed';
    console.log(JSON.stringify({ schemaVersion: 1, status: 'failed', errorCode })); return 1;
  }
}
