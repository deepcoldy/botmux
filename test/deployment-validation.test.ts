import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, symlinkSync, unlinkSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tsEvalArgs, spawnTsScript, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { verifyDeploymentValidation } from '../src/core/deployment-validation.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// Plain deadline polling works on both the Vitest (Node) leg and the Bun leg's
// vitest shim, whose `expect` is bun:test and has no `expect.poll` (the repo
// guard test/bun-runner-selectors.test.ts forbids expect.poll in Bun-leg files).
async function pollUntil(predicate: () => boolean, timeoutMs = 8_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`pollUntil condition not met within ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
async function waitForFile(path: string, timeoutMs = 5_000): Promise<void> {
  await pollUntil(() => existsSync(path), timeoutMs);
}
/** True when the pid is gone (ESRCH) or a Linux zombie awaiting reaping. */
function processReaped(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  if (process.platform === 'linux') {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] === 'Z';
  }
  return false;
}

function fixture(parameters: Record<string, unknown> = {}, body?: string) {
  const root = mkdtempSync(join(tmpdir(), 'deployment-validation-')); roots.push(root);
  const suiteFile = join(root, 'suite.mjs'), configFile = join(root, 'config.json'), executable = join(root, 'candidate.js');
  writeFileSync(executable, 'candidate-v1');
  writeFileSync(suiteFile, body ?? `let input=''; for await (const chunk of process.stdin) input+=chunk;
const context=JSON.parse(input), p=context.parameters;
if (p.changeConfig) { const fs=await import('node:fs'); const c=JSON.parse(fs.readFileSync(p.changeConfig,'utf8')); c.deploymentValidation.providers[0].parameters.changed=true; fs.writeFileSync(p.changeConfig,JSON.stringify(c)); }
const result={schemaVersion:1,runId:context.runId,candidateBuildId:context.candidate.buildId,status:p.status??'passed',cases:p.cases??[{id:'business',status:'passed'}]};
if(p.wrongRun)result.runId='wrong';if(p.wrongBuild)result.candidateBuildId='b'.repeat(64);
if(p.inspectEnv)result.cases=[{id:'clean-env',status:!process.env.BOTMUX_OWNER_OPEN_ID&&!process.env.__OWNER_OPEN_ID&&!process.env.BOTMUX_TURN_ID?'passed':'failed'}];
console.log(JSON.stringify(result)); if(p.exitCode)process.exitCode=p.exitCode;`);
  // The provider is a standalone .mjs fixture; it needs no repository loader.
  const { command } = tsEvalArgs('');
  const config = { deploymentValidation: { providers: [{ id: 'business', suiteFile, runner: [command], cwd: root, required: true, timeoutMs: 5_000, parameters }] } };
  writeFileSync(configFile, JSON.stringify(config));
  const candidate = { command: [command, executable], buildId: 'a'.repeat(64), root };
  return { root, suiteFile, configFile, config, candidate };
}

function handoffFixture() {
  const f = fixture({}, `import { appendFileSync, existsSync } from 'node:fs';
let input='';for await(const chunk of process.stdin)input+=chunk;const c=JSON.parse(input);
appendFileSync(c.parameters.executions,c.phase+'\\n');
const status=c.parameters.failureFile&&existsSync(c.parameters.failureFile)?'failed':'passed';
console.log(JSON.stringify({schemaVersion:1,runId:c.runId,candidateBuildId:c.candidate.buildId,status,cases:[{id:'business',status}]}));`);
  const executions = join(f.root, 'executions');
  f.config.deploymentValidation.providers[0]!.parameters.executions = executions;
  Object.assign(f.config.deploymentValidation, { reuseClaimForMs: 120_000 });
  writeFileSync(f.configFile, JSON.stringify(f.config));
  return { ...f, executions, count: () => readFileSync(executions, 'utf8').trim().split('\n').length };
}

describe('deployment claim handoff', () => {
  it('accepts default automatic chat binding through a semantic Bot config input and still rejects permission changes', async () => {
    const f=fixture();const botsFile=join(f.root,'bots.json');
    const bots=[{larkAppId:'cli_primary',defaultOncall:{enabled:true,workingDir:'~/work'},oncallChats:[],defaultOncallAutoboundChats:[]},
      {larkAppId:'cli_test',allowedUsers:['owner@example.test']}];
    writeFileSync(botsFile,JSON.stringify(bots));
    Object.assign(f.config.deploymentValidation.providers[0]!,{botConfigInputs:[{path:botsFile,primaryAppId:'cli_primary',testAppId:'cli_test'}]});
    writeFileSync(f.configFile,JSON.stringify(f.config));
    const permit=await verifyDeploymentValidation({...f,phase:'verify'});
    bots[0]!.oncallChats!.push({chatId:'oc_new',workingDir:'~/work'} as never);
    bots[0]!.defaultOncallAutoboundChats!.push('oc_new' as never);writeFileSync(botsFile,JSON.stringify(bots,null,2));
    expect(()=>permit.assertCurrent()).not.toThrow();
    bots[1]!.allowedUsers=['other@example.test'];writeFileSync(botsFile,JSON.stringify(bots));
    expect(()=>permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('holds semantic Bot configuration across a provider run and rejects sensitive changes before returning a permit',async()=>{
    for(const permission of [false,true]){
      const f=fixture({permission},`import {readFileSync,writeFileSync} from 'node:fs';
let raw='';for await(const chunk of process.stdin)raw+=chunk;const c=JSON.parse(raw),file=c.parameters.botFile;
const bots=JSON.parse(readFileSync(file));bots[0].oncallChats.push({chatId:'oc_new',workingDir:'~/work'});
bots[0].defaultOncallAutoboundChats.push('oc_new');if(c.parameters.permission)bots[1].allowedUsers=['other@example.test'];
writeFileSync(file,JSON.stringify(bots));console.log(JSON.stringify({schemaVersion:1,runId:c.runId,candidateBuildId:c.candidate.buildId,status:'passed',cases:[{id:'business',status:'passed'}]}));`);
      const botsFile=join(f.root,'bots.json');writeFileSync(botsFile,JSON.stringify([
        {larkAppId:'cli_primary',defaultOncall:{enabled:true,workingDir:'~/work'},oncallChats:[],defaultOncallAutoboundChats:[]},
        {larkAppId:'cli_test',allowedUsers:['owner@example.test']}]));
      Object.assign(f.config.deploymentValidation.providers[0]!,{parameters:{permission,botFile:botsFile},
        botConfigInputs:[{path:botsFile,primaryAppId:'cli_primary',testAppId:'cli_test'}]});
      writeFileSync(f.configFile,JSON.stringify(f.config));
      const result=verifyDeploymentValidation({...f,phase:'verify'});
      if(permission)await expect(result).rejects.toThrow('deployment_validation_changed');
      else expect((await result).report.status).toBe('passed');
    }
  });
  it('keeps watching a Bot config anchor even when its optional carrier provider is blocked', async () => {
    const f = fixture();
    const botsFile = join(f.root, 'bots.json');
    const bots = [
      { larkAppId: 'cli_primary', defaultOncall: { enabled: true, workingDir: '~/work' }, oncallChats: [], defaultOncallAutoboundChats: [] },
      { larkAppId: 'cli_test', allowedUsers: ['owner@example.test'] },
    ];
    writeFileSync(botsFile, JSON.stringify(bots));
    // The carrier provider cannot resolve its suite, so it is recorded blocked
    // because required is false. Its Bot config input is still a security anchor.
    Object.assign(f.config.deploymentValidation.providers[0]!, {
      required: false, suiteFile: join(f.root, 'missing-suite.mjs'),
      botConfigInputs: [{ path: botsFile, primaryAppId: 'cli_primary', testAppId: 'cli_test' }],
    });
    writeFileSync(f.configFile, JSON.stringify(f.config));
    const permit = await verifyDeploymentValidation({ ...f, phase: 'verify' });
    expect(permit.report.providers[0]?.status).toBe('blocked');
    bots[1]!.allowedUsers = ['other@example.test'];
    writeFileSync(botsFile, JSON.stringify(bots));
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });
  it('fails closed when a declared Bot config baseline is invalid even for an optional provider', async () => {
    const f = fixture();
    const botsFile = join(f.root, 'bots.json');
    // Parsable but missing the declared test Bot, so the semantic snapshot rejects it.
    writeFileSync(botsFile, JSON.stringify([{ larkAppId: 'cli_primary' }]));
    Object.assign(f.config.deploymentValidation.providers[0]!, {
      required: false,
      botConfigInputs: [{ path: botsFile, primaryAppId: 'cli_primary', testAppId: 'cli_test' }],
    });
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await expect(verifyDeploymentValidation({ ...f, phase: 'verify' }))
      .rejects.toThrow('deployment_validation_file_unavailable');
  });
  it('supports a bounded deployment-process window without changing the machine config', async () => {
    const f = handoffFixture(), previous = process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS;
    delete (f.config.deploymentValidation as { reuseClaimForMs?: number }).reuseClaimForMs;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    try {
      process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS = '120000';
      await verifyDeploymentValidation({ ...f, phase: 'claim' });
      const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
      expect(f.count()).toBe(1);
      expect(permit.report).toHaveProperty('reusedFromRunId');
      process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS = '300001';
      await expect(verifyDeploymentValidation({ ...f, phase: 'claim' })).rejects.toThrow('deployment_validation_config_invalid');
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS;
      else process.env.BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS = previous;
    }
  });

  it.each(['start', 'restart'] as const)('reuses a completed claim once for %s and validates the following deployment again', async phase => {
    const f = handoffFixture();
    const claim = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    const next = await verifyDeploymentValidation({ ...f, phase });
    expect(f.count()).toBe(1);
    expect(next.report).toMatchObject({ status: 'passed', reusedFromRunId: claim.report.runId });
    expect(() => next.assertCurrent()).not.toThrow();
    await verifyDeploymentValidation({ ...f, phase });
    expect(f.count()).toBe(2);
  });

  it('explicit verification always runs the suite and invalidates the prior handoff', async () => {
    const f = handoffFixture();
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    await verifyDeploymentValidation({ ...f, phase: 'verify' });
    await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(f.count()).toBe(3);
  });

  it.each(['candidate', 'suite', 'input', 'config', 'compiled', 'asset', 'inventory', 'environment'] as const)('runs the suite after %s changes between claim and restart', async change => {
    const f = handoffFixture(), input = join(f.root, 'input.json');
    writeFileSync(input, 'original');
    Object.assign(f.config.deploymentValidation.providers[0]!, { inputFiles: [input] });
    mkdirSync(join(f.root, 'dist'));writeFileSync(join(f.root, 'dist', 'worker.js'), 'v1');
    writeFileSync(join(f.root, 'dist', 'index.html'), 'v1');
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    const originalEnv = process.env.BOTMUX_DEPLOYMENT_TEST_INPUT;
    try {
      if (change === 'candidate') writeFileSync(f.candidate.command[1]!, 'v2');
      if (change === 'suite') writeFileSync(f.suiteFile, readFileSync(f.suiteFile, 'utf8') + '\n// changed');
      if (change === 'input') writeFileSync(input, 'changed');
      if (change === 'config') writeFileSync(f.configFile, JSON.stringify({ ...f.config, plugins: ['new-plugin'] }));
      if (change === 'compiled') writeFileSync(join(f.root, 'dist', 'worker.js'), 'v2');
      if (change === 'asset') writeFileSync(join(f.root, 'dist', 'index.html'), 'v2');
      if (change === 'inventory') writeFileSync(join(f.root, 'dist', 'new.js'), 'new');
      if (change === 'environment') process.env.BOTMUX_DEPLOYMENT_TEST_INPUT = 'changed';
      const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
      expect(f.count()).toBe(2);
      expect(permit.report).not.toHaveProperty('reusedFromRunId');
    } finally {
      if (originalEnv === undefined) delete process.env.BOTMUX_DEPLOYMENT_TEST_INPUT;
      else process.env.BOTMUX_DEPLOYMENT_TEST_INPUT = originalEnv;
    }
  });

  it('expires an old claim and also rejects a reused permit that expires before activation', async () => {
    const f = handoffFixture(), clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      await verifyDeploymentValidation({ ...f, phase: 'claim' });
      clock.mockReturnValue(1_800_000_120_001);
      await verifyDeploymentValidation({ ...f, phase: 'restart' });
      expect(f.count()).toBe(2);
      await verifyDeploymentValidation({ ...f, phase: 'claim' });
      const reused = await verifyDeploymentValidation({ ...f, phase: 'restart' });
      expect(f.count()).toBe(3);
      clock.mockReturnValue(1_800_000_240_002);
      expect(() => reused.assertCurrent()).toThrow('deployment_validation');
    } finally { clock.mockRestore(); }
  });

  it('cannot replay a previously successful claim after a later claim fails', async () => {
    const f = handoffFixture(), failureFile = join(f.root, 'external-failure');
    f.config.deploymentValidation.providers[0]!.parameters.failureFile = failureFile;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    writeFileSync(failureFile, 'external read failed');
    await expect(verifyDeploymentValidation({ ...f, phase: 'claim' })).rejects.toThrow('deployment_validation');
    unlinkSync(failureFile);
    await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(f.count()).toBe(3);
  });

  it('allows only one concurrent restart to consume a claim', async () => {
    const f = handoffFixture();
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    const results = await Promise.all([
      verifyDeploymentValidation({ ...f, phase: 'restart' }),
      verifyDeploymentValidation({ ...f, phase: 'restart' }),
    ]);
    expect(f.count()).toBe(2);
    expect(results.filter(p => 'reusedFromRunId' in p.report)).toHaveLength(1);
  });

  it('invalidates a claim even when explicit verification fails during candidate preflight', async () => {
    const f = handoffFixture();
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    await expect(verifyDeploymentValidation({ ...f, candidate: { ...f.candidate, buildId: 'invalid' }, phase: 'verify' })).rejects.toThrow('deployment_validation_candidate_invalid');
    await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(f.count()).toBe(2);
  });

  it('does not reuse a claim after the provider working-directory symlink changes', async () => {
    const f = handoffFixture(), a = join(f.root, 'a'), b = join(f.root, 'b'), cwd = join(f.root, 'cwd');
    mkdirSync(a);mkdirSync(b);symlinkSync(a, cwd, 'dir');
    f.config.deploymentValidation.providers[0]!.cwd = cwd;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    unlinkSync(cwd);symlinkSync(b, cwd, 'dir');
    const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(f.count()).toBe(2);
    expect(permit.report).not.toHaveProperty('reusedFromRunId');
    unlinkSync(cwd);symlinkSync(a, cwd, 'dir');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('invalidates an outstanding reused permit when a later verification fails', async () => {
    const f = handoffFixture(), failureFile = join(f.root, 'external-failure');
    f.config.deploymentValidation.providers[0]!.parameters.failureFile = failureFile;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await verifyDeploymentValidation({ ...f, phase: 'claim' });
    const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
    writeFileSync(failureFile, 'failed');
    await expect(verifyDeploymentValidation({ ...f, phase: 'verify' })).rejects.toThrow('deployment_validation_checks_failed');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('invalidates before testing even when another process holds the receipt lock', async () => {
    const f = handoffFixture(), failureFile = join(f.root, 'external-failure');
    f.config.deploymentValidation.providers[0]!.parameters.failureFile = failureFile;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lock = f.configFile + '.deployment-claim.json.lock';
    try {
      await verifyDeploymentValidation({ ...f, phase: 'claim' });
      writeFileSync(lock, String(process.pid));writeFileSync(failureFile, 'failed');
      clock.mockImplementation(() => (now += 1000));
      await expect(verifyDeploymentValidation({ ...f, phase: 'verify' })).rejects.toThrow('deployment_validation_checks_failed');
      unlinkSync(lock);unlinkSync(failureFile);
      await verifyDeploymentValidation({ ...f, phase: 'restart' });
      expect(f.count()).toBe(3);
    } finally { clock.mockRestore(); }
  });

  it('cannot publish an older claim after generation replacement fails during a newer verification', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const f = handoffFixture(), gate = join(f.root, 'release-old-claim');
    const originalMode = statSync(f.root).mode & 0o777;
    f.config.deploymentValidation.providers[0]!.parameters.gate = gate;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    writeFileSync(f.suiteFile, readFileSync(f.suiteFile, 'utf8').replace("const status=", `if(c.phase==='claim')while(!existsSync(c.parameters.gate))await new Promise(r=>setTimeout(r,10));\nconst status=`));
    const old = verifyDeploymentValidation({ ...f, phase: 'claim' });
    try {
      await waitForFile(f.executions);
      chmodSync(f.root, 0o555);
      await expect(verifyDeploymentValidation({ ...f, phase: 'verify' })).rejects.toThrow('deployment_validation_claim_unavailable');
    } finally { chmodSync(f.root, originalMode);writeFileSync(gate, 'release'); }
    await old;
    await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(f.count()).toBe(2);
  });
});

describe('deployment validation', () => {
  it('accepts a matching completed business report and exposes a current permit', async () => {
    const f = fixture(); const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
    expect(permit.report).toMatchObject({ status: 'passed', providers: [{ id: 'business', status: 'passed' }] });
    expect(() => permit.assertCurrent()).not.toThrow();
  });

  it('tracks source, helpers and installed skill inputs together and detects a late input edit', async () => {
    const f = fixture();
    const inputs = Array.from({ length: 80 }, (_, i) => join(f.root, `input-${i}.mjs`));
    for (const file of inputs) writeFileSync(file, 'original');
    Object.assign(f.config.deploymentValidation.providers[0]!, { inputFiles: inputs });
    writeFileSync(f.configFile, JSON.stringify(f.config));
    const permit = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    expect(permit.report.status).toBe('passed');
    writeFileSync(inputs.at(-1)!, 'changed installed skill');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it.each([
    { status: 'failed' }, { status: 'blocked' }, { cases: [] },
    { cases: [{ id: 'business', status: 'failed' }] },
    { cases: [{ id: 'business', status: 'blocked' }] },
    { cases: [{ id: 'same', status: 'passed' }, { id: 'same', status: 'passed' }] },
    { wrongRun: true }, { wrongBuild: true }, { exitCode: 1 },
  ])('refuses an unusable report: %j', async parameters => {
    const f = fixture(parameters);
    await expect(verifyDeploymentValidation({ ...f, phase: 'restart' })).rejects.toThrow('deployment_validation');
  });

  it('refuses a missing required suite before activating the candidate', async () => {
    const f = fixture(); rmSync(f.suiteFile);
    await expect(verifyDeploymentValidation({ ...f, phase: 'claim' })).rejects.toThrow('deployment_validation');
  });

  it('does not pass current-session authority to a business test', async () => {
    const f = fixture({ inspectEnv: true });
    const previous = { BOTMUX_OWNER_OPEN_ID: process.env.BOTMUX_OWNER_OPEN_ID, __OWNER_OPEN_ID: process.env.__OWNER_OPEN_ID, BOTMUX_TURN_ID: process.env.BOTMUX_TURN_ID };
    Object.assign(process.env, { BOTMUX_OWNER_OPEN_ID: 'ou_current', __OWNER_OPEN_ID: 'ou_current', BOTMUX_TURN_ID: 'turn-current' });
    try { await expect(verifyDeploymentValidation({ ...f, phase: 'claim' })).resolves.toBeDefined(); }
    finally { for (const [key,value] of Object.entries(previous)) { if(value===undefined)delete process.env[key];else process.env[key]=value; } }
  });

  it('invalidates a permit when the candidate changes after the test', async () => {
    const f = fixture(); const permit = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    writeFileSync(f.candidate.command[1]!, 'candidate-v2');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('invalidates a permit when the suite changes after the test', async () => {
    const f = fixture(); const permit = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    writeFileSync(f.suiteFile, 'different-suite');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('refuses a config edit that happens while the test is running', async () => {
    const f = fixture(); f.config.deploymentValidation.providers[0]!.parameters.changeConfig = f.configFile;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    await expect(verifyDeploymentValidation({ ...f, phase: 'restart' })).rejects.toThrow('deployment_validation_changed');
  });

  it('invalidates a permit when global plugins change without editing the providers', async () => {
    const f=fixture();const permit=await verifyDeploymentValidation({...f,phase:'restart'});
    writeFileSync(f.configFile,JSON.stringify({...f.config,plugins:['untested-plugin']}));
    expect(()=>permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('does not expose subprocess output in an invalid-report error', async () => {
    const f = fixture({}, `process.stdout.write('PRIVATE_PROVIDER_SECRET'); process.stderr.write('PRIVATE_TOKEN');`);
    try { await verifyDeploymentValidation({ ...f, phase: 'restart' }); expect.fail('must reject'); }
    catch(error) { expect(String(error)).toContain('deployment_validation'); expect(String(error)).not.toMatch(/PRIVATE_/); }
  });

  it('keeps an advisory failure visible without blocking mandatory checks', async () => {
    const f = fixture({ status: 'failed' }); f.config.deploymentValidation.providers[0]!.required = false;
    writeFileSync(f.configFile, JSON.stringify(f.config));
    const permit = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    expect(permit.report).toMatchObject({ status: 'passed', providers: [{ id: 'business', status: 'failed' }] });
  });

  it('reports a missing advisory suite without blocking deployment', async () => {
    const f = fixture(); f.config.deploymentValidation.providers[0]!.required = false;
    writeFileSync(f.configFile, JSON.stringify(f.config)); rmSync(f.suiteFile);
    const permit = await verifyDeploymentValidation({ ...f, phase: 'claim' });
    expect(permit.report.providers).toEqual([{ id: 'business', status: 'blocked', errorCode: 'deployment_validation_file_unavailable' }]);
  });

  it('rejects edits to compiled modules even if the build-id file is unchanged', async () => {
    const f = fixture(); mkdirSync(join(f.root,'dist'));
    writeFileSync(join(f.root,'dist','worker.js'), 'v1');
    const permit = await verifyDeploymentValidation({ ...f, phase: 'restart' });
    writeFileSync(join(f.root,'dist','worker.js'), 'v2');
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('rejects compiled modules added after validation', async () => {
    const f = fixture(); mkdirSync(join(f.root,'dist'));writeFileSync(join(f.root,'dist','worker.js'),'v1');
    const permit = await verifyDeploymentValidation({...f,phase:'verify'});
    writeFileSync(join(f.root,'dist','new.js'),'new runtime module');
    expect(()=>permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('decodes JSON containing a split UTF-8 character', async () => {
    const f = fixture({}, `let input='';for await(const c of process.stdin)input+=c;
const x=JSON.parse(input);const b=Buffer.from(JSON.stringify({schemaVersion:1,runId:x.runId,candidateBuildId:x.candidate.buildId,status:'passed',cases:[{id:'business',status:'passed',detail:'值班'}]}));
const n=b.indexOf(Buffer.from('值'));process.stdout.write(b.subarray(0,n+1));setTimeout(()=>process.stdout.end(b.subarray(n+1)),20);`);
    await expect(verifyDeploymentValidation({ ...f, phase: 'verify' })).resolves.toBeDefined();
  });

  it('bounds output and kills a timed-out suite with its descendants', async () => {
    if (process.platform === 'win32') return;
    const f = fixture({}, `import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';
const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
let input='';for await(const c of process.stdin)input+=c;const x=JSON.parse(input);
writeFileSync(x.parameters.pidFile,String(child.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`);
    const pidFile = join(f.root,'child.pid');
    f.config.deploymentValidation.providers[0]!.parameters.pidFile=pidFile;
    f.config.deploymentValidation.providers[0]!.timeoutMs=1_000;
    writeFileSync(f.configFile,JSON.stringify(f.config));
    await expect(verifyDeploymentValidation({...f,phase:'verify'})).rejects.toThrow('deployment_validation_timeout');
    const pid = Number(readFileSync(pidFile,'utf8'));
    await pollUntil(() => processReaped(pid));
    const loud = fixture({}, "process.stdout.write('x'.repeat(300000));setInterval(()=>{},1000);");
    await expect(verifyDeploymentValidation({...loud,phase:'verify'})).rejects.toThrow('deployment_validation_output_limit');
  }, 20_000);

  it('has no child-process requirement when the machine has no providers', async () => {
    const f = fixture(); writeFileSync(f.configFile, '{}');
    const permit = await verifyDeploymentValidation({ ...f, candidate: () => { throw new Error('must not resolve candidate'); }, phase: 'claim' });
    expect(permit.report.status).toBe('skipped');
    writeFileSync(f.configFile, JSON.stringify(f.config));
    expect(() => permit.assertCurrent()).toThrow('deployment_validation_changed');
  });

  it('fails closed on an invalid config rather than treating it as unconfigured', async () => {
    const f = fixture(); writeFileSync(f.configFile, '{broken');
    await expect(verifyDeploymentValidation({ ...f, phase: 'claim' })).rejects.toThrow('deployment_validation_config');
    expect(readFileSync(f.configFile,'utf8')).toBe('{broken');
  });

  it.each(['start','restart'])('refuses an actual %s command before touching the fleet state', async action => {
    const f=fixture({status:'blocked'}),home=join(f.root,'home'),data=join(home,'.botmux','data');
    mkdirSync(data,{recursive:true});writeFileSync(join(home,'.botmux','config.json'),JSON.stringify(f.config));
    const bots=join(home,'.botmux','bots.json');writeFileSync(bots,'[]');
    const stopped=join(home,'.botmux','watchdog-stopped');writeFileSync(stopped,'manual-stop');
    const fleet=join(data,'fleet-state.json');writeFileSync(fleet,'existing fleet state');
    const cli=join(process.cwd(),'dist','cli.js');
    const child=spawnTsScript(cli,[action,'--allow-empty'],{env:{...process.env,HOME:home,SESSION_DATA_DIR:data,BOTS_CONFIG:bots},stdio:['ignore','pipe','pipe']});
    let output='';child.stdout?.on('data',b=>{output+=String(b);});child.stderr?.on('data',b=>{output+=String(b);});
    const status=await new Promise<number|null>((yes,no)=>{child.once('error',no);child.once('close',yes);});
    expect(status,output).toBe(1);expect(output).toContain('deployment_validation_checks_failed');
    expect(readFileSync(fleet,'utf8')).toBe('existing fleet state');expect(readFileSync(stopped,'utf8')).toBe('manual-stop');
    // Each row boots the real CLI and its validation provider. Keep the full
    // safety assertions, but do not use interactive-startup latency as a 20s
    // proxy for correctness when the whole suite shares the host.
  },60_000);

  it.each([true,false])('cancellation rejects validation and cleans descendants even with required=%s',async required=>{
    if(process.platform==='win32')return;
    const f=fixture({},`import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';
let s='';for await(const b of process.stdin)s+=b;const c=JSON.parse(s);
const p=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
writeFileSync(c.parameters.pidFile,JSON.stringify({provider:process.pid,descendant:p.pid}));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`);
    const pidFile=join(f.root,'pids');f.config.deploymentValidation.providers[0]!.parameters.pidFile=pidFile;
    f.config.deploymentValidation.providers[0]!.timeoutMs=60_000;writeFileSync(f.configFile,JSON.stringify(f.config));
    f.config.deploymentValidation.providers[0]!.required=required;writeFileSync(f.configFile,JSON.stringify(f.config));
    const code=`import{verifyDeploymentValidation}from${JSON.stringify(join(process.cwd(),'src/core/deployment-validation.ts'))};
try{await verifyDeploymentValidation(${JSON.stringify({...f,phase:'verify'})});process.exitCode=2;}catch(e){console.log(e.message);}`;
    const child=spawnTsEvalWithRepoImports(code,{env:process.env,stdio:['ignore','pipe','pipe']});let output='';child.stdout?.on('data',b=>{output+=String(b);});
    const closed=new Promise<number|null>((yes,no)=>{child.once('error',no);child.once('close',yes);});
    try{
      await waitForFile(pidFile);
      child.kill('SIGTERM');expect(await closed).toBe(0);expect(output).toContain('deployment_validation_cancelled');
      const pids=JSON.parse(readFileSync(pidFile,'utf8')) as Record<string,string>;
      await pollUntil(()=>Object.values(pids).every(raw=>processReaped(Number(raw))));
    }finally{if(child.exitCode===null)child.kill('SIGKILL');}
  },15_000);
});
