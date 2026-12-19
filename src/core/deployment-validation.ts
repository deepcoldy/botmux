import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { applySessionOwnerEnv, scrubSessionTurnMarkerEnv } from '../utils/child-env.js';
import { parseDeploymentValidationConfig, type DeploymentValidationConfig, type DeploymentValidationProvider } from './deployment-validation-config.js';
import { DeploymentValidationClaim } from './deployment-validation-claim.js';
import { snapshotDeploymentBotConfig, assertDeploymentBotConfigCurrent, type DeploymentBotConfigInput } from './deployment-bot-config.js';
export { parseDeploymentValidationConfig } from './deployment-validation-config.js';
export type { DeploymentValidationConfig, DeploymentValidationProvider } from './deployment-validation-config.js';

export type DeploymentCheckStatus = 'passed' | 'failed' | 'blocked';
export interface DeploymentCandidate { command: string[]; buildId: string; root?: string }
export interface DeploymentValidationReport {
  schemaVersion: 1;
  runId: string;
  candidateBuildId?: string;
  status: 'passed' | 'skipped';
  reusedFromRunId?: string;
  durationMs?: number;
  providers: { id: string; status: DeploymentCheckStatus; errorCode?: string; durationMs?: number }[];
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

function validationEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  scrubSessionTurnMarkerEnv(env);
  applySessionOwnerEnv(env, undefined);
  delete env.BUN_BE_BUN;
  // Bun/npm decorate each script differently. Do not expose these labels to
  // providers, so claim and activation genuinely receive the same environment.
  delete env.npm_lifecycle_event;
  delete env.npm_lifecycle_script;
  delete env._;
  return env;
}
const envStamp = (env: NodeJS.ProcessEnv): string => JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));

function claimWindow(config: DeploymentValidationConfig | undefined): number {
  const raw = process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS;
  if (raw === undefined) return config?.reuseClaimForMs ?? 0;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) fail('deployment_validation_config_invalid');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > 300_000) fail('deployment_validation_config_invalid');
  return value;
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
  const started = performance.now();
  const runId = randomUUID();
  let claim: DeploymentValidationClaim | undefined, beganClaim = false;
  let cancelled=false;
  const cancel=():void=>{cancelled=true;};
  process.on('SIGTERM',cancel);process.on('SIGINT',cancel);
  try{
  const configGeneration = existsSync(options.configFile) ? fingerprint(options.configFile,true) : 'missing';
  const initialConfig = readConfig(options.configFile), configStamp = JSON.stringify(initialConfig);
  claim = initialConfig?.providers.length && (initialConfig.reuseClaimForMs
    || process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS !== undefined)
    ? new DeploymentValidationClaim(options.configFile) : undefined;
  if (claim && (options.phase === 'claim' || options.phase === 'verify')) {
    claim.begin(runId); beganClaim = true;
  }
  const reuseClaimForMs = claimWindow(initialConfig);
  const snapshots = new Map<string, { stamp: string; content: boolean }>();
  const directorySnapshots = new Map<string, string>();
  const resolutions: (() => boolean)[] = [];
  const directoryStamp = (path: string): string => {
    const actual = realpathSync(path), stat = statSync(actual, { bigint: true });
    if (!stat.isDirectory()) fail('deployment_validation_file_invalid');
    return [actual, stat.dev, stat.ino, stat.mode].join(':');
  };
  let runtimeInventory: (() => string) | undefined;
  let inventoryStamp: string | undefined;
  let environmentStamp: string | undefined;
  let reusedWindow: { completedAt: number; expiresAt: number; generation: string; generationIdentity: string } | undefined;
  const remember = (path: string, content = false): void => { snapshots.set(path, { stamp: fingerprint(path, content), content }); };
  const botConfigSnapshots: Array<{input: DeploymentBotConfigInput; actualPath: string; snapshot: unknown}> = [];
  const assertCurrent = (): void => {
    if(cancelled)fail('deployment_validation_cancelled');
    if (reusedWindow && (Date.now() < reusedWindow.completedAt || Date.now() >= reusedWindow.expiresAt)) fail('deployment_validation_claim_expired');
    try {
      if (JSON.stringify(readConfig(options.configFile)) !== configStamp) fail('deployment_validation_changed');
      for (const [path,snapshot] of snapshots) if (fingerprint(path,snapshot.content) !== snapshot.stamp) fail('deployment_validation_changed');
      for (const {input,actualPath,snapshot} of botConfigSnapshots) {
        if (realpathSync(input.path) !== actualPath) fail('deployment_validation_changed');
        assertDeploymentBotConfigCurrent(snapshot, JSON.parse(readFileSync(input.path,'utf8')), input);
      }
      for (const [path,stamp] of directorySnapshots) if (directoryStamp(path) !== stamp) fail('deployment_validation_changed');
      if (resolutions.some(current => !current())) fail('deployment_validation_changed');
      if (reusedWindow && !claim?.isCurrent(reusedWindow.generation, reusedWindow.generationIdentity)) fail('deployment_validation_changed');
      if (runtimeInventory && runtimeInventory() !== inventoryStamp) fail('deployment_validation_changed');
      if (environmentStamp !== undefined && envStamp(validationEnv()) !== environmentStamp) fail('deployment_validation_changed');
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
          else files.push(path);
        }
      };
      scan(runtimeRoot); return JSON.stringify(files.sort());
    };
    runtimeInventory = inventory; inventoryStamp = inventory();
    const visit = (directory: string): void => {
      for (const item of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, item.name);
        if (item.isDirectory()) visit(path);
        else remember(path, true);
      }
    };
    visit(runtimeRoot);
  }
  const env = validationEnv();
  environmentStamp = envStamp(env);
  const report: DeploymentValidationReport = { schemaVersion: 1, runId, candidateBuildId: candidate.buildId, status: 'passed', providers: [] };
  const providers: DeploymentValidationProvider[] = [];
  // Bot-config semantic anchors are a host security boundary, not best-effort
  // provider inputs. Snapshot every declared input before provider resolution so
  // a blocked/optional carrier cannot silently drop the anchor and leave drift
  // unmonitored. An unreadable or semantically invalid baseline fails closed.
  for (const configuredProvider of initialConfig.providers) {
    for (const input of configuredProvider.botConfigInputs ?? []) {
      try {
        const actualPath = realpathSync(input.path);
        if (!statSync(actualPath).isFile()) fail('deployment_validation_file_invalid');
        botConfigSnapshots.push({ input, actualPath, snapshot: snapshotDeploymentBotConfig(JSON.parse(readFileSync(actualPath, 'utf8')), input) });
      } catch {
        fail(`deployment_validation_file_unavailable:${configuredProvider.id}`);
      }
    }
  }
  for (const configuredProvider of initialConfig.providers) {
    let provider: DeploymentValidationProvider;
    try {
      const suiteFile = realpathSync(configuredProvider.suiteFile), cwd = realpathSync(configuredProvider.cwd);
      if (!statSync(cwd).isDirectory()) fail('deployment_validation_file_invalid');
      const runner = [resolveRunner(configuredProvider.runner[0]!,env), ...configuredProvider.runner.slice(1)];
      directorySnapshots.set(configuredProvider.cwd, directoryStamp(configuredProvider.cwd));
      resolutions.push(() => resolveRunner(configuredProvider.runner[0]!, validationEnv()) === runner[0]);
      remember(configuredProvider.suiteFile,true); remember(runner[0]!,true);
      for (const inputFile of configuredProvider.inputFiles) remember(inputFile, true);
      provider = { ...configuredProvider, suiteFile, cwd, runner };
    } catch {
      if (configuredProvider.required) fail(`deployment_validation_file_unavailable:${configuredProvider.id}`);
      report.providers.push({ id: configuredProvider.id, status: 'blocked', errorCode: 'deployment_validation_file_unavailable' });
      continue;
    }
    providers.push(provider);
  }
  assertCurrent();
  // The hash binds the exact config generation, every declared input and
  // compiled module, runner, argv, cwd and sanitized environment. No credentials
  // or file contents are persisted in the handoff.
  const key = createHash('sha256').update(JSON.stringify({ candidate: {
    ...candidate, command: candidate.command.map(path => isAbsolute(path) ? realpathSync(path) : path),
    ...(candidate.root ? { root: realpathSync(candidate.root) } : {}),
  }, providers, botConfigs: botConfigSnapshots.map(({input,actualPath,snapshot}) => ({input,actualPath,
    hash:createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')})),
    snapshots: [...snapshots].sort(([a], [b]) => a.localeCompare(b)),
    directories: [...directorySnapshots].sort(([a], [b]) => a.localeCompare(b)), inventoryStamp, environmentStamp })).digest('hex');
  if (claim && reuseClaimForMs && (options.phase === 'start' || options.phase === 'restart')) {
    const reused = claim.take(key, reuseClaimForMs, initialConfig.providers.map(p => p.id));
    if (reused && reused.report.candidateBuildId === candidate.buildId) {
      reusedWindow = { ...reused, generation: reused.report.runId };
      assertCurrent();
      console.error(`部署验收复用已通过的认领结果: ${reused.report.runId}`);
      return { report: { ...reused.report, runId, reusedFromRunId: reused.report.runId,
        durationMs: Math.round(performance.now() - started) }, assertCurrent };
    }
  }
  // A fresh verification invalidates old results before doing any long work.
  // Generation checks keep an older overlapping claim from republishing them.
  if (claim && !beganClaim) { claim.begin(runId); beganClaim = true; }
  for (const provider of providers) {
    const providerStarted = performance.now();
    const input = JSON.stringify({ schemaVersion: 1, runId, phase: options.phase, candidate, parameters: provider.parameters });
    const result = await executeProvider(provider,input,env);
    if(cancelled || result.errorCode==='deployment_validation_cancelled')fail('deployment_validation_cancelled');
    const verdict = result.errorCode ? { status: 'failed' as const, errorCode: result.errorCode }
      : result.code !== 0 ? { status: 'failed' as const, errorCode: 'deployment_validation_exit_failed' }
      : reportPassed(result.stdout,runId,candidate.buildId);
    report.providers.push({ id: provider.id, ...verdict, durationMs: Math.round(performance.now() - providerStarted) });
    assertCurrent();
    if (provider.required && verdict.status !== 'passed') fail(`${verdict.errorCode ?? 'deployment_validation_failed'}:${provider.id}`);
  }
  assertCurrent();
  report.durationMs = Math.round(performance.now() - started);
  if (reuseClaimForMs && options.phase === 'claim' && report.providers.every(p => p.status === 'passed')) claim?.complete(runId, key, report);
  return { report, assertCurrent };
  }catch(error){
    // Activation preflight can fail before reaching take(); it must not leave
    // the previous claim available for a later retry either.
    if (claim && !beganClaim) { try { claim.begin(runId); } catch { /* original failure wins */ } }
    throw error;
  }finally{process.removeListener('SIGTERM',cancel);process.removeListener('SIGINT',cancel);}
}
