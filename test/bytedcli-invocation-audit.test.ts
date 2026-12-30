import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, fsyncSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnTsScript } from './helpers/ts-runner.js';
import { appendBytedcliInvocation, bytedcliInvocationRoot, existingBytedcliAuditSandboxRoots, queryBytedcliInvocations, type BytedcliInvocationRecord } from '../src/core/bytedcli-invocation-audit.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { bytedcliAuditCommand } from '../src/core/bytedcli-audit-command.js';
import { prepareTriggerUserCliEnv, publishActiveTurn, resolveBytedcliAuditRunnerRuntime, writeSessionIdentity } from '../src/core/cli-identity.js';
import { readDashboardBytedcliAudit, handleBytedcliAuditApi } from '../src/dashboard/bytedcli-audit-api.js';
import { runBytedcliAuditCommand } from '../src/cli/bytedcli-audit.js';
import { assertOpenedBytedcliPrivateDirectory, bytedcliAuditCommitLockRoot, bytedcliAuditLockTarget, ensureBytedcliPrivateDirectory, verifyExistingBytedcliPrivateDirectory, withBytedcliAuditCommitLockSync } from '../src/core/bytedcli-audit-lock.js';
import { buildFsPolicy, compileToSeatbelt } from '../src/adapters/cli/fs-policy.js';
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function root() { const path = realpathSync(mkdtempSync(join(tmpdir(), 'bytedcli-invocation-'))); roots.push(path); return path; }
const row: BytedcliInvocationRecord = { schema: 'botmux.bytedcli-invocation.v1', phase: 'intent', requestId: 'native-call',
  sessionId: 'session-A', botAppId: 'cli_fixture', timestamp: '2026-12-17T01:00:00.000Z', command: ['codebase', 'repo', 'get', 'org/repo'],
  executionIdentity: 'none', executionMode: 'user' };
function run(script: string, argv: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolveResult, reject) => {
    if (env.SESSION_DATA_DIR) withBytedcliAuditCommitLockSync(env.SESSION_DATA_DIR, () => {});
    const child = spawnTsScript(script, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout?.on('data', bytes => out += bytes); child.stderr?.on('data', bytes => err += bytes);
    child.once('error', reject); child.once('close', code => resolveResult({ code, out, err }));
  });
}
describe('actual session bytedcli invocation records', () => {
  it.each([0, 9])('preserves native stdout and exit %s, and records machine identity with a durable result', async exit => {
    const path = root(), cli = join(path, 'cli');
    writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$@"\nexit ${exit}\n`, { mode: 0o755 });
    const result = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'audit'), 'session-A', 'cli_fixture', 'native', cli, 'codebase', 'repo', 'list']);
    expect(result).toMatchObject({ code: exit, out: 'codebase\nrepo\nlist\n', err: '' });
    const records = queryBytedcliInvocations([join(path, 'audit')]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ sessionId: 'session-A', botAppId: 'cli_fixture', executionIdentity: 'machine',
      executionMode: 'native', dispatched: true, success: exit === 0, exitCode: exit, command: ['codebase', 'repo', 'list'] });
    for (const name of readdirSync(join(path, 'audit', 'records'))) expect(statSync(join(path, 'audit', 'records', name)).mode & 0o777).toBe(0o600);
  });
  it('follows each user snapshot through the installed wrapper and logs denied calls without borrowing the next identity', async () => {
    const path = root(), bin = join(path, 'bin'), data = join(path, 'data'); mkdirSync(bin); mkdirSync(data);
    const real = join(bin, 'bytedcli'); writeFileSync(real, '#!/bin/sh\nprintf "ok\\n"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SESSION_DATA_DIR: data, BOTMUX_SESSION_ID: 'session-A' };
    prepareTriggerUserCliEnv(env, data, 'session-A', { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] }, () => {}, 'single', { appId: 'cli_fixture' });
    const wrapper = join(data, 'cli-identity', 'session-A.bin', 'bytedcli');
    for (const [turnId, openId] of [['turn-A', 'ou_A'], ['turn-B', 'ou_B']]) {
      writeSessionIdentity(data, 'session-A', { tool: 'bytedcli', cloudJwt: 'private-fixture-jwt', turnId, openId }, 'single');
      publishActiveTurn(data, 'session-A', turnId!, undefined, openId!);
      const result = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'outer'), 'outer', '', 'native', wrapper, 'codebase', 'repo', 'list'], env);
      expect(result).toMatchObject({ code: 0, out: 'ok\n', err: '' });
    }
    writeSessionIdentity(data, 'session-A', { tool: 'bytedcli', mode: 'denied', message: 'fixture denied', turnId: 'turn-B', openId: 'ou_B' }, 'single');
    const refused = await run(resolve('src/bytedcli-audit-runner.ts'), [join(path, 'outer'), 'outer', '', 'native', wrapper, 'codebase', 'repo', 'list'], env);
    expect(refused.code).toBe(77);
    const records = queryBytedcliInvocations([bytedcliInvocationRoot(data, 'session-A')]);
    expect(records).toHaveLength(3);
    expect(records.filter(record => record.success).map(record => record.actorOpenId).sort()).toEqual(['ou_A', 'ou_B']);
    expect(records.find(record => !record.success)).toMatchObject({ executionIdentity: 'none', dispatched: false, outcome: 'rejected' });
    expect(JSON.stringify(records)).not.toContain('private-fixture-jwt');
  });
  it('retains an intent as unknown when no result survives and ignores uncommitted files', () => {
    const path = root(); appendBytedcliInvocation(path, row);
    writeFileSync(join(path, 'records', 'deadbeef.pending'), JSON.stringify({ ...row, phase: 'result', success: true }));
    expect(queryBytedcliInvocations([path])).toEqual([expect.objectContaining({ outcome: 'unknown', success: null })]);
  });
  it('refuses non-primitive optional scalars on write and sanitizes crafted legacy records on read', () => {
    const path = root();
    const bad: any = { ...row, phase: 'result', actorOpenId: { unexpected: true } };
    expect(() => appendBytedcliInvocation(path, bad)).toThrow('unsafe_audit_record');

    // Counterexample 1: only command is an object, every scalar valid — the
    // early-return path must still normalize command to a string[].
    const commandOnly = root();
    writeFileSync(join(commandOnly, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-cmd', botAppId: 'app', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', command: { bad: true },
    }) + '\n');
    const cmdRows = queryBytedcliInvocations([commandOnly]);
    expect(cmdRows).toHaveLength(1);
    expect(cmdRows[0]?.command).toEqual([]);

    // Counterexample 2: a required rendered field (botAppId) is an object — the
    // row must be dropped, never reach React as an object child.
    const botAppObject = root();
    writeFileSync(join(botAppObject, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-bot', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', botAppId: { unexpected: true },
    }) + '\n');
    expect(queryBytedcliInvocations([botAppObject])).toHaveLength(0);

    // Optional scalar + numeric malformed values are stripped but the row survives.
    const legacy = root();
    writeFileSync(join(legacy, 'audit.jsonl'), JSON.stringify({
      phase: 'result', requestId: 'legacy-bad', botAppId: 'app', sessionId: 'session-A', timestamp: row.timestamp,
      outcome: 'completed', actorOpenId: { unexpected: true }, exitCode: 'not-a-number', command: ['x'],
    }) + '\n');
    const rows = queryBytedcliInvocations([legacy]);
    expect(rows).toHaveLength(1);
    expect((rows[0] as any).actorOpenId).toBeUndefined();
    expect((rows[0] as any).exitCode).toBeUndefined();
    expect(rows[0].command).toEqual(['x']);
    expect(JSON.stringify(rows)).not.toContain('unexpected');
  });
  it('refuses unsafe audit storage before executing a command', async () => {
    const path = root(), other = root(), audit = join(path, 'audit'), executed = join(path, 'executed'), cli = join(path, 'cli');
    writeFileSync(cli, `#!/bin/sh\ntouch '${executed}'\n`, { mode: 0o755 }); symlinkSync(other, audit);
    const result = await run(resolve('src/bytedcli-audit-runner.ts'), [audit, 'session', 'app', 'native', cli]);
    expect(result.code).toBe(77); expect(readdirSync(path)).not.toContain('executed'); expect(readdirSync(other)).toEqual([]);
  });
  it('redacts credential flags, payloads, JWTs and URL passwords without changing the executed argv', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwZXJzb24ifQ.c2ln';
    const argv = ['codebase', 'mr', 'create', '--repo', 'org/repo', '--body', 'private description', '--password=secret', '--jwt', jwt, 'https://user:secret@example.test/repo'];
    const command = bytedcliAuditCommand(argv);
    expect(command.slice(0, 5)).toEqual(argv.slice(0, 5));
    expect(JSON.stringify(command)).not.toMatch(/private description|secret|eyJhb/);
    expect(argv[6]).toBe('private description');
  });
  it('queries legacy broker history and folds later corrections independently of file order', async () => {
    const path = root(), audit = new BytedcliBrokerAudit(path);
    const base = { daemonBootId: 'boot', botAppId: 'app', sessionId: 'session-A', turnId: 'turn', identityTurnId: 'turn',
      workerGeneration: 1, dispatchAttempt: 0, policyFingerprint: 'sha256:policy', requestId: 'write', operationId: 'codebase.mr.close',
      catalogVersion: '2026-11-27.2', effect: 'write' as const, accountFingerprint: 'sha256:account', source: 'local' as const,
      resources: { repo: 'org/repo', mr: '1' }, inputDigest: 'sha256:input', timestamp: row.timestamp, executionIdentity: 'actor' as const, actorOpenId: 'ou_A' };
    await audit.append({ ...base, phase: 'result', resultRevision: 3, outcome: 'write_outcome_unknown', success: false });
    await audit.append({ ...base, source: 'platform', dispatched: true, phase: 'result', resultRevision: 1, outcome: 'completed', success: true });
    expect(queryBytedcliInvocations([path])).toHaveLength(1);
    expect(queryBytedcliInvocations([path])[0]).toMatchObject({ executionIdentity: 'actor', actorOpenId: 'ou_A', source: 'platform', dispatched: true,
      success: null, outcome: 'write_outcome_unknown' });
    const legacy = root(); writeFileSync(join(legacy, 'audit.jsonl'), JSON.stringify({ ...base, phase: 'result', outcome: 'completed' }) + '\n{partial');
    expect(queryBytedcliInvocations([legacy])[0]).toMatchObject({ success: true, command: ['codebase.mr.close'] });
  });
  it('shares session, bot, identity and result filters between Dashboard and CLI', () => {
    const data = root(), audit = bytedcliInvocationRoot(data, 'session-A');
    mkdirSync(audit, { recursive: true, mode: 0o700 });
    appendBytedcliInvocation(audit, { ...row, phase: 'result', executionIdentity: 'actor', actorOpenId: 'ou_A', success: true, outcome: 'completed' });
    appendBytedcliInvocation(audit, { ...row, requestId: 'failed-machine', phase: 'result', executionIdentity: 'machine', success: false, outcome: 'failed' });
    const url = new URL('http://fixture/api/bytedcli-audit?session=session-A&bot=cli_fixture&identity=user&result=success');
    expect(readDashboardBytedcliAudit(url, data, join(data, 'missing')).records).toHaveLength(1);
    let output = ''; expect(runBytedcliAuditCommand(['--session', 'session-A', '--identity', 'user', '--result', 'success', '--json'],
      text => output += text, { dataDir: data, brokerRoot: join(data, 'missing') })).toBe(0);
    expect(JSON.parse(output)).toHaveLength(1);
    expect(JSON.parse(output)[0]).toMatchObject({ actorOpenId: 'ou_A', success: true });
    expect(() => readDashboardBytedcliAudit(new URL('http://fixture/?session=../escape'), data)).toThrow();
    const response: any = { setHeader() {}, writeHead: (code: number) => response.status = code, end: (body: string) => response.body = JSON.parse(body) };
    handleBytedcliAuditApi(response, url, data, false); expect(response.status).toBe(403);
  });
  it('grants sandboxes only their own audit root and the shared commit-lock directory', () => {
    const data = root(), own = bytedcliInvocationRoot(data, 'session-A');
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).toEqual([]);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    withBytedcliAuditCommitLockSync(data, () => {});
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).toEqual([
      realpathSync(own), realpathSync(bytedcliAuditCommitLockRoot(data)),
    ]);
    expect(existingBytedcliAuditSandboxRoots(data, 'session-A')).not.toContain(bytedcliInvocationRoot(data, 'session-B'));
    const unrelated = root(); withBytedcliAuditCommitLockSync(unrelated, () => {});
    expect(existingBytedcliAuditSandboxRoots(unrelated, 'missing-session')).toEqual([]);
  });
  it('publishes native invocation records while holding the registration-visible audit lock', () => {
    const path = root(); let lockedWrite = false;
    appendBytedcliInvocation(path, row, {
      fsyncSync,
      writeFileSync: (...args: Parameters<typeof writeFileSync>) => {
        const holder = JSON.parse(readFileSync(bytedcliAuditLockTarget(path) + '.lock', 'utf8'));
        lockedWrite = holder.pid === process.pid;
        return writeFileSync(...args);
      },
    });
    expect(lockedWrite).toBe(true);
  });

  it('verifies a precreated commit lock root without opening ancestor directories and still rejects unsafe roots', () => {
    const data = root(), commitRoot = bytedcliAuditCommitLockRoot(data);
    expect(() => verifyExistingBytedcliPrivateDirectory(commitRoot)).toThrow('unsafe_private_root');
    expect(() => withBytedcliAuditCommitLockSync(data, () => {}, { requireExistingRoot: true })).toThrow('unsafe_private_root');
    expect(existsSync(commitRoot)).toBe(false);

    // Non-private permissions on .registration must be rejected.
    const loose = root(), looseCommit = bytedcliAuditCommitLockRoot(loose);
    mkdirSync(looseCommit, { recursive: true, mode: 0o755 });
    chmodSync(looseCommit, 0o755);
    expect(() => verifyExistingBytedcliPrivateDirectory(looseCommit)).toThrow('unsafe_private_root');

    // Symlink at .registration must be rejected.
    const linked = root(), target = root();
    chmodSync(target, 0o700);
    mkdirSync(join(linked, 'bytedcli-audit'), { recursive: true, mode: 0o700 });
    symlinkSync(target, bytedcliAuditCommitLockRoot(linked));
    expect(() => verifyExistingBytedcliPrivateDirectory(bytedcliAuditCommitLockRoot(linked))).toThrow('unsafe_private_root');

    // Traverse-only (0o111) ancestor mimics macOS Seatbelt file-read-metadata-only
    // ancestors: lstat succeeds while open(O_RDONLY|O_DIRECTORY) fails with EACCES.
    const base = root(), restricted = join(base, 'locked-data');
    const own = bytedcliInvocationRoot(restricted, 'session-A');
    ensureBytedcliPrivateDirectory(own);
    ensureBytedcliPrivateDirectory(bytedcliAuditCommitLockRoot(restricted));
    const auditDir = join(restricted, 'bytedcli-audit');
    chmodSync(auditDir, 0o111);
    chmodSync(restricted, 0o111);
    try {
      if (process.getuid?.() !== 0) {
        expect(() => ensureBytedcliPrivateDirectory(bytedcliAuditCommitLockRoot(restricted))).toThrow(/EACCES|EPERM/);
      }
      let ran = false;
      withBytedcliAuditCommitLockSync(restricted, () => { ran = true; }, { requireExistingRoot: true });
      expect(ran).toBe(true);
      appendBytedcliInvocation(own, row, undefined, restricted, true);
      appendBytedcliInvocation(own, { ...row, phase: 'result', outcome: 'completed', success: true, exitCode: 0, dispatched: true }, undefined, restricted, true);
    } finally {
      chmodSync(restricted, 0o700);
      chmodSync(auditDir, 0o700);
    }
    const records = queryBytedcliInvocations([own]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ sessionId: 'session-A', success: true, exitCode: 0 });
  });

  it.skipIf(process.platform !== 'darwin')('runs audited bytedcli under macOS Seatbelt while ancestor directory open returns EPERM', () => {
    const base = root();
    const botmuxHome = join(base, 'botmux-home');
    const dataDir = join(botmuxHome, 'data');
    const project = join(base, 'work');
    const outsideSecret = join(base, 'outside-secret.txt');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(project, { recursive: true });
    writeFileSync(outsideSecret, 'top-secret', { mode: 0o600 });

    const sessionId = 'seatbelt-audit-session';
    const own = bytedcliInvocationRoot(dataDir, sessionId);
    ensureBytedcliPrivateDirectory(own);
    ensureBytedcliPrivateDirectory(bytedcliAuditCommitLockRoot(dataDir));

    const cli = join(project, 'fake-bytedcli');
    const marker = join(project, 'executed-marker');
    writeFileSync(cli, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nprintf "0.225.0-fixture\\n"\n`, { mode: 0o755 });

    const runtime = resolveBytedcliAuditRunnerRuntime(resolve('src/core'));
    const policy = buildFsPolicy({
      platform: 'darwin',
      homeDir: homedir(),
      botmuxHome,
      sessionDataDir: dataDir,
      workingDir: project,
      currentAppId: 'cli_fixture',
      botHome: join(botmuxHome, 'bots', 'cli_fixture'),
      net: false,
      execPaths: [],
      writeRegexes: [],
    });
    for (const roPath of runtime.readOnlyPaths) {
      policy.rules.push({ path: roPath, access: 'readOnly', source: 'internal' });
    }
    for (const auditRoot of existingBytedcliAuditSandboxRoots(dataDir, sessionId)) {
      policy.rules.push({ path: auditRoot, access: 'readWrite', source: 'internal' });
    }
    policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
    const profile = join(base, 'policy.sb');
    writeFileSync(profile, compileToSeatbelt(policy), { mode: 0o600 });

    // Confirm the Seatbelt profile actually blocks opening ancestor dirs and reading outside files.
    const probe = spawnSync('/usr/bin/sandbox-exec', [
      '-f', profile, process.execPath, '-e',
      `const fs = require("node:fs");
       let ancestorErr = "";
       try { fs.closeSync(fs.openSync(${JSON.stringify(join(dataDir, "bytedcli-audit"))}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)); }
       catch (e) { ancestorErr = e.code; }
       let outsideErr = "";
       try { fs.readFileSync(${JSON.stringify(outsideSecret)}, "utf8"); }
       catch (e) { outsideErr = e.code; }
       process.stdout.write(JSON.stringify({ ancestorErr, outsideErr }));`,
    ], { encoding: 'utf8' });
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({ ancestorErr: 'EPERM', outsideErr: 'EPERM' });

    // Audited invocation must succeed inside Seatbelt and persist intent + result.
    const env = { ...process.env, SESSION_DATA_DIR: dataDir, TMPDIR: '/tmp' };
    const ok = spawnSync('/usr/bin/sandbox-exec', [
      '-f', profile, runtime.spawn.command, ...runtime.spawn.args,
      own, sessionId, 'cli_fixture', 'native', cli, '--version',
    ], { encoding: 'utf8', cwd: project, env });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe('0.225.0-fixture\n');
    expect(existsSync(marker)).toBe(true);
    const rawFiles = readdirSync(join(own, 'records')).filter(name => name.endsWith('.json'));
    expect(rawFiles).toHaveLength(2);
    const phases = rawFiles.map(name => JSON.parse(readFileSync(join(own, 'records', name), 'utf8')).phase).sort();
    expect(phases).toEqual(['intent', 'result']);

    // If the precreated commit root is missing, fail closed without running the real CLI.
    rmSync(marker, { force: true });
    rmSync(bytedcliAuditCommitLockRoot(dataDir), { recursive: true, force: true });
    const refused = spawnSync('/usr/bin/sandbox-exec', [
      '-f', profile, runtime.spawn.command, ...runtime.spawn.args,
      own, sessionId, 'cli_fixture', 'native', cli, '--version',
    ], { encoding: 'utf8', cwd: project, env });
    expect(refused.status).toBe(77);
    expect(refused.stderr).toContain('bytedcli: invocation audit unavailable; command was not executed');
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('rejects an opened commit root whose dev or ino changed after lstat (TOCTOU)', () => {
    const data = root();
    const commitRoot = bytedcliAuditCommitLockRoot(data);
    ensureBytedcliPrivateDirectory(commitRoot);
    const leafStat = lstatSync(commitRoot);
    const fd = openSync(commitRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      expect(() => assertOpenedBytedcliPrivateDirectory(fd, leafStat)).not.toThrow();
      const devChanged = { ...leafStat, dev: leafStat.dev + 1 } as Stats;
      const inoChanged = { ...leafStat, ino: leafStat.ino + 1 } as Stats;
      expect(() => assertOpenedBytedcliPrivateDirectory(fd, devChanged)).toThrow('unsafe_private_root');
      expect(() => assertOpenedBytedcliPrivateDirectory(fd, inoChanged)).toThrow('unsafe_private_root');
    } finally { closeSync(fd); }
  });
});
