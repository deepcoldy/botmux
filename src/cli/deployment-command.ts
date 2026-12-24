import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { globalConfigPath } from '../global-config.js';
import { isStandaloneBinary, resolveCliSpawn } from '../core/self-spawn.js';
import { verifyDeploymentValidation, type DeploymentValidationPermit } from '../core/deployment-validation.js';
import { runtimeBuildIdentity } from '../utils/runtime-build-id.js';
import { assertPersistentRuntime, guardPersistentDeployment, isPersistentRuntime, stagePersistentRuntime } from '../core/persistent-runtime.js';

/** Re-exec before validation and before touching the live fleet. The child
 * validates the generation that its supervisor will actually execute. */
export async function runFromPersistentRuntime(cliPath: string, args: readonly string[], options: {
  claimEpoch?: number;
  afterCopy?: (source: string) => void;
} = {}): Promise<number | null> {
  if (isStandaloneBinary()) return null;
  const sourceRoot = dirname(dirname(cliPath));
  if (isPersistentRuntime(sourceRoot)) { assertPersistentRuntime(sourceRoot); return null; }
  const { root } = stagePersistentRuntime({ sourceRoot, afterCopy: options.afterCopy });
  // Native synchronous copies queue OS signals until the event loop resumes.
  // Yield before spawning so a queued cancellation terminates this command
  // instead of leaving a re-exec'd child running after the parent exits.
  await new Promise<void>(resolve => setImmediate(resolve));
  const command = resolveCliSpawn(join(root, 'dist/cli.js'), [...args]);
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.BOTMUX_PERSISTENT_CLAIM_EPOCH;
    if (options.claimEpoch !== undefined) env.BOTMUX_PERSISTENT_CLAIM_EPOCH = String(options.claimEpoch);
    const child = spawn(command.command, command.args, { stdio: 'inherit', env });
    const term = () => { child.kill('SIGTERM'); };
    const interrupt = () => { child.kill('SIGINT'); };
    process.on('SIGTERM', term); process.on('SIGINT', interrupt);
    const cleanup = () => { process.removeListener('SIGTERM', term); process.removeListener('SIGINT', interrupt); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', code => { cleanup(); resolve(code ?? 1); });
  });
}

export async function verifyCurrentDeployment(phase: 'start' | 'restart' | 'verify', cliPath: string): Promise<DeploymentValidationPermit> {
  const permit = await verifyDeploymentValidation({ configFile: globalConfigPath(), phase, candidate: () => {
    const identity = runtimeBuildIdentity();
    if (identity.status !== 'known') throw new Error('deployment_validation_candidate_unknown');
    const command = resolveCliSpawn(cliPath, []);
    return { command: [command.command, ...command.args], buildId: identity.id,
      ...(!isStandaloneBinary() ? { root: dirname(dirname(cliPath)) } : {}) };
  } });
  return guardPersistentDeployment(permit, dirname(dirname(cliPath)));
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
