import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { applySessionOwnerEnv, scrubSessionTurnMarkerEnv } from '../utils/child-env.js';
import { parseDeploymentValidationConfig, type DeploymentValidationConfig, type DeploymentValidationProvider } from './deployment-validation-config.js';
export { parseDeploymentValidationConfig } from './deployment-validation-config.js';
export type { DeploymentValidationConfig, DeploymentValidationProvider } from './deployment-validation-config.js';

export type DeploymentCheckStatus = 'passed' | 'failed' | 'blocked';
export interface DeploymentCandidate { command: string[]; buildId: string; root?: string }
export interface DeploymentValidationReport {
  schemaVersion: 1;
  runId: string;
  candidateBuildId?: string;
  status: 'passed' | 'skipped';
  providers: { id: string; status: DeploymentCheckStatus; errorCode?: string }[];
}
export interface DeploymentValidationPermit { report: DeploymentValidationReport; assertCurrent(): void }

const ID = /^[a-z][a-z0-9._-]{0,95}$/;
const MAX_OUTPUT_BYTES = 256 * 1024;
function fail(code: string): never { throw new Error(code); }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function argument(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !value.includes('\0');
}

function readConfig(path: string): DeploymentValidationConfig | undefined {
  let content: string;
  try { content = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; fail('deployment_validation_config_unreadable'); }
  try {
    const raw: unknown = JSON.parse(content);
    if (!record(raw)) fail('deployment_validation_config_invalid');
    return parseDeploymentValidationConfig(raw.deploymentValidation);
  } catch { fail('deployment_validation_config_invalid'); }
}

function fingerprint(path: string, content = false): string {
  try {
    const actual = realpathSync(path), stat = statSync(actual, { bigint: true });
    if (!stat.isFile()) fail('deployment_validation_file_invalid');
    return [actual,stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,
      content ? createHash('sha256').update(readFileSync(actual)).digest('hex') : ''].join(':');
  } catch { fail('deployment_validation_file_unavailable'); }
}

function resolveRunner(command: string, env: NodeJS.ProcessEnv): string {
  if (isAbsolute(command)) return realpathSync(command);
  if (command.includes('/') || command.includes('\\')) fail('deployment_validation_runner_invalid');
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    for (const extension of process.platform === 'win32' ? ['.exe','.cmd',''] : ['']) {
      const candidate = join(directory, command + extension);
      try { if (statSync(candidate).isFile()) return realpathSync(candidate); } catch { /* next */ }
    }
  }
  fail('deployment_validation_runner_unavailable');
}

interface ProcessResult { code: number | null; stdout: string; errorCode?: string }
/** A report is awaited; a timeout kills the entire group, including a nested CLI. */
function executeProvider(provider: DeploymentValidationProvider, input: string, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let bytes = 0, errorCode: string | undefined, done = false;
    const grouped = process.platform !== 'win32';
    const child = spawn(provider.runner[0]!, [...provider.runner.slice(1), provider.suiteFile], {
      cwd: provider.cwd, env, shell: false, detached: grouped, stdio: ['pipe','pipe','ignore'],
    });
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals): void => {
      try { if (grouped && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* already exited */ }
    };
    const finish = (code: number | null): void => {
      if (done) return; done = true;
      clearTimeout(timer); if (forceTimer) clearTimeout(forceTimer);
      process.removeListener('SIGTERM', cancel); process.removeListener('SIGINT', cancel);
      resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), ...(errorCode ? { errorCode } : {}) });
    };
    const abort = (reason: string): void => {
      if (errorCode) return; errorCode = reason;
      kill('SIGTERM');
      // Do not resolve on the parent's close: descendants may ignore SIGTERM.
      forceTimer = setTimeout(() => { kill('SIGKILL'); finish(null); }, 5_000);
    };
    const cancel = (): void => abort('deployment_validation_cancelled');
    process.on('SIGTERM',cancel); process.on('SIGINT',cancel);
    const timer = setTimeout(() => abort('deployment_validation_timeout'), provider.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) abort('deployment_validation_output_limit');
      else chunks.push(Buffer.from(chunk));
    });
    child.once('error', () => { errorCode = 'deployment_validation_spawn_failed'; finish(null); });
    child.once('close', code => {
      if (forceTimer) return;
      // A suite cannot leave a candidate/CLI in its process group after exit.
      let remaining = false;
      try { if (grouped && child.pid) { process.kill(-child.pid, 0); remaining = true; } } catch { /* empty group */ }
      if (!remaining) finish(code);
      else {
        kill('SIGTERM');
        forceTimer = setTimeout(() => { kill('SIGKILL'); finish(code); }, 250);
      }
    });
    child.stdin.on('error', () => { /* EPIPE is diagnosed from exit/report */ });
    child.stdin.end(input);
  });
}

function reportPassed(stdout: string, runId: string, buildId: string): { status: DeploymentCheckStatus; errorCode?: string } {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return { status: 'failed', errorCode: 'deployment_validation_report_invalid' }; }
  if (!record(value) || value.schemaVersion !== 1 || value.runId !== runId || value.candidateBuildId !== buildId
    || !['passed','failed','blocked'].includes(String(value.status)) || !Array.isArray(value.cases) || value.cases.length === 0 || value.cases.length > 256) {
    return { status: 'failed', errorCode: 'deployment_validation_report_invalid' };
  }
  const ids = new Set<string>();
  for (const entry of value.cases) {
    if (!record(entry) || typeof entry.id !== 'string' || !ID.test(entry.id) || ids.has(entry.id)
      || !['passed','failed','blocked'].includes(String(entry.status))) return { status: 'failed', errorCode: 'deployment_validation_report_invalid' };
    ids.add(entry.id);
  }
  const cases = value.cases as { status: DeploymentCheckStatus }[];
  if (value.status === 'passed' && cases.every(entry => entry.status === 'passed')) return { status: 'passed' };
  return { status: value.status === 'blocked' || cases.some(entry => entry.status === 'blocked') ? 'blocked' : 'failed', errorCode: 'deployment_validation_checks_failed' };
}

export async function verifyDeploymentValidation(options: {
  configFile: string;
  phase: 'claim' | 'start' | 'restart' | 'verify';
  candidate: DeploymentCandidate | (() => DeploymentCandidate);
}): Promise<DeploymentValidationPermit> {
  let cancelled=false;
  const cancel=():void=>{cancelled=true;};
  process.on('SIGTERM',cancel);process.on('SIGINT',cancel);
  try{
  const configGeneration = existsSync(options.configFile) ? fingerprint(options.configFile,true) : 'missing';
  const initialConfig = readConfig(options.configFile), configStamp = JSON.stringify(initialConfig);
  const runId = randomUUID();
  const snapshots = new Map<string, { stamp: string; content: boolean }>();
  let runtimeInventory: (() => string) | undefined;
  let inventoryStamp: string | undefined;
  const remember = (path: string, content = false): void => { snapshots.set(path, { stamp: fingerprint(path, content), content }); };
  const assertCurrent = (): void => {
    if(cancelled)fail('deployment_validation_cancelled');
    try {
      if (JSON.stringify(readConfig(options.configFile)) !== configStamp) fail('deployment_validation_changed');
      for (const [path,snapshot] of snapshots) if (fingerprint(path,snapshot.content) !== snapshot.stamp) fail('deployment_validation_changed');
      if (runtimeInventory && runtimeInventory() !== inventoryStamp) fail('deployment_validation_changed');
    } catch { fail('deployment_validation_changed'); }
  };
  if (!initialConfig?.providers.length) {
    return { report: { schemaVersion: 1, runId, status: 'skipped', providers: [] }, assertCurrent };
  }
  snapshots.set(options.configFile,{stamp:configGeneration,content:true});
  assertCurrent();
  const candidate = typeof options.candidate === 'function' ? options.candidate() : options.candidate;
  if (!/^[a-f0-9]{64}$/.test(candidate.buildId) || candidate.command.length === 0 || !candidate.command.every(argument)
    || !isAbsolute(candidate.command[0]!) || candidate.root !== undefined && !isAbsolute(candidate.root)) fail('deployment_validation_candidate_invalid');
  for (const path of candidate.command) if (isAbsolute(path)) remember(path, true);
  if (candidate.root && existsSync(join(candidate.root,'dist','.runtime-build-id'))) remember(join(candidate.root,'dist','.runtime-build-id'), true);
  // A stale build-id file must not conceal an edited compiled module.
  if (candidate.root && existsSync(join(candidate.root, 'dist'))) {
    const runtimeRoot = join(candidate.root, 'dist');
    const inventory = (): string => {
      const files: string[] = [];
      const scan = (directory: string): void => {
        for (const item of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory,item.name);
          if (item.isDirectory()) scan(path);
          else if (/\.(js|json)$/.test(item.name)) files.push(path);
        }
      };
      scan(runtimeRoot); return JSON.stringify(files.sort());
    };
    runtimeInventory = inventory; inventoryStamp = inventory();
    const visit = (directory: string): void => {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, item.name);
        if (item.isDirectory()) visit(path);
        else if (item.isFile() && /\.(js|json)$/.test(item.name)) remember(path, true);
      }
    };
    visit(runtimeRoot);
  }
  const env = { ...process.env };
  scrubSessionTurnMarkerEnv(env);
  applySessionOwnerEnv(env, undefined);
  delete env.BUN_BE_BUN;
  const report: DeploymentValidationReport = { schemaVersion: 1, runId, candidateBuildId: candidate.buildId, status: 'passed', providers: [] };
  for (const configuredProvider of initialConfig.providers) {
    let provider: DeploymentValidationProvider;
    try {
      const suiteFile = realpathSync(configuredProvider.suiteFile), cwd = realpathSync(configuredProvider.cwd);
      if (!statSync(cwd).isDirectory()) fail('deployment_validation_file_invalid');
      const runner = [resolveRunner(configuredProvider.runner[0]!,env), ...configuredProvider.runner.slice(1)];
      remember(configuredProvider.suiteFile,true); remember(runner[0]!,true);
      for (const inputFile of configuredProvider.inputFiles) remember(inputFile, true);
      provider = { ...configuredProvider, suiteFile, cwd, runner };
    } catch {
      if (configuredProvider.required) fail(`deployment_validation_file_unavailable:${configuredProvider.id}`);
      report.providers.push({ id: configuredProvider.id, status: 'blocked', errorCode: 'deployment_validation_file_unavailable' });
      continue;
    }
    const input = JSON.stringify({ schemaVersion: 1, runId, phase: options.phase, candidate, parameters: provider.parameters });
    const result = await executeProvider(provider,input,env);
    if(cancelled || result.errorCode==='deployment_validation_cancelled')fail('deployment_validation_cancelled');
    const verdict = result.errorCode ? { status: 'failed' as const, errorCode: result.errorCode }
      : result.code !== 0 ? { status: 'failed' as const, errorCode: 'deployment_validation_exit_failed' }
      : reportPassed(result.stdout,runId,candidate.buildId);
    report.providers.push({ id: provider.id, ...verdict });
    assertCurrent();
    if (provider.required && verdict.status !== 'passed') fail(`${verdict.errorCode ?? 'deployment_validation_failed'}:${provider.id}`);
  }
  assertCurrent();
  return { report, assertCurrent };
  }finally{process.removeListener('SIGTERM',cancel);process.removeListener('SIGINT',cancel);}
}
