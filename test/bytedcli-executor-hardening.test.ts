import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor, redactBytedcliOutput } from '../src/core/bytedcli-executor.js';
import { BytedcliBrokerError } from '../src/core/bytedcli-broker-process.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliExecResponse } from '../src/cli/bytedcli-exec-protocol.js';

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePrivateRoot(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  roots.push(dir);
  return dir;
}

function findFilesNamed(dir: string, targetName: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === targetName) found.push(full);
    }
  };
  walk(dir);
  return found;
}

const readOp = () => parseBytedcliOperation(['codebase', 'repo', 'get', 'org/repo']);
const writeOp = () => parseBytedcliOperation(['codebase', 'mr', 'close', '1', '--repo', 'org/repo']);
const gitPushOp = () => parseBytedcliOperation(['botmux-git', 'push', '--repo', 'ecom/mix', '--branch', 'topic/hardening', '--commit', 'b'.repeat(40)]);

function setup(options: Record<string, any> = {}) {
  const root = makePrivateRoot('bytedcli-hardening-');
  const dispatches: any[] = [];
  const audit: any[] = [];
  const leaseCalls: string[] = [];
  const baseLease = {
    jwt: 'active-lease-secret',
    kind: 'machine' as const,
    region: 'cn' as const,
    expiresAt: Date.now() + 120_000,
    accountFingerprint: 'sha256:machine',
    source: 'machine' as const,
    stillCurrent: async () => undefined,
  };
  const executor = new BytedcliExecutor({
    privateRoot: root,
    sync: () => undefined,
    trustedCli: async () => ({
      executable: '/trusted/bytedcli',
      path: '/usr/bin:/bin',
      version: '0.199.0',
      stillCurrent: () => true,
    }),
    leases: {
      machine: async req => {
        leaseCalls.push('machine');
        if (options.onMachineLease) return options.onMachineLease(req, { ...baseLease, ...options.lease });
        return { ...baseLease, ...options.lease };
      },
      actor: async req => {
        leaseCalls.push('actor');
        const actorLease = { ...baseLease, kind: 'actor' as const, source: 'local' as const, accountFingerprint: 'sha256:actor', ...options.lease };
        if (options.onActorLease) return options.onActorLease(req, actorLease);
        return actorLease;
      },
    },
    audit: {
      append: async (record: any) => {
        audit.push(record);
        if (options.onAudit) await options.onAudit(record);
      },
    },
    run: options.rawRun ?? (async (invocation: any) => {
      dispatches.push(invocation);
      if (options.run) return options.run(invocation);
      return { stdout: Buffer.from('ok'), stderr: Buffer.alloc(0), exitCode: 0 };
    }),
    ...options.dependencies,
  });
  const authority = {
    daemonBootId: 'boot',
    botAppId: 'app',
    sessionId: 'session',
    turnId: 'turn',
    identityTurnId: 'identity',
    workerGeneration: 1,
    dispatchAttempt: 1,
    policyFingerprint: 'policy-v1',
    gitHost: 'code.example.com',
    actor: {
      verifiedEmail: 'person@example.test',
      credentialOpenId: 'ou_person',
      source: 'local' as const,
    },
    recheck: async () => options.recheck?.(),
  };
  const request = (operation = writeOp(), requestId = 'req-1', extra: Record<string, any> = {}) => ({
    operation,
    requestId,
    authority,
    ...extra,
  });
  return { executor, request, dispatches, audit, leaseCalls, root, authority };
}

describe('write & manual operation concurrent dispatch fencing', () => {
  it('blocks a concurrent same-(execution, requestId) write retry after policy change while the first write is still in-flight before dispatch', async () => {
    const leaseEntered = deferred();
    const leaseRelease = deferred();
    let actorCalls = 0;
    const s = setup({
      onActorLease: async (_req: any, lease: any) => {
        actorCalls++;
        if (actorCalls === 1) {
          leaseEntered.resolve();
          await leaseRelease.promise;
        }
        return lease;
      },
    });

    const first = s.executor.execute(s.request(writeOp(), 'dup-write-id'));
    await leaseEntered.promise;

    // Policy fingerprint changes while R1 is still waiting on lease resolution (not yet dispatched).
    const second = await s.executor.execute(
      s.request(writeOp(), 'dup-write-id', {
        authority: { ...s.authority, policyFingerprint: 'policy-v2' },
      }),
    );

    expect(second).toMatchObject({
      outcome: 'rejected',
      errorCode: 'policy_changed',
      stdoutBase64: '',
    });
    expect(s.audit.some(row => row.phase === 'result' && row.errorCode === 'policy_changed' && row.dispatched === false)).toBe(true);
    expect(actorCalls).toBe(1);

    leaseRelease.resolve();
    const firstResult = await first;
    expect(firstResult.outcome).toBe('completed');
    expect(s.dispatches).toHaveLength(1);
    await s.executor.close();
  });

  it('blocks a concurrent manual read command retry across policy change while the first attempt is in-flight before dispatch', async () => {
    const leaseEntered = deferred();
    const leaseRelease = deferred();
    const makePolicy = (effect: 'read' | 'write', rev: string) => {
      const customRule = {
        path: ['byteconf', 'conf', 'get'],
        rule: 'machine' as const,
        effect,
        parameters: {
          flags: [{ name: '--version', type: 'integer' as const, required: true, min: 1, max: 100 }],
          positionals: [],
        },
      };
      const botPolicy = parseBytedcliOperationPolicy({
        schema: BYTEDCLI_OPERATION_POLICY_SCHEMA,
        cliVersion: BYTEDCLI_AUDITED_RELEASE,
        catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION,
        rules: {},
        customCommands: [customRule],
      });
      return {
        policy: Object.freeze({ globalRevision: rev, botPolicy }),
        customCommands: botPolicy.customCommands,
      };
    };

    const p1 = makePolicy('read', 'rev-1');
    const p2 = makePolicy('write', 'rev-2');
    const op1 = parseBytedcliOperation(['byteconf', 'conf', 'get', '--version', '1'], undefined, p1.customCommands);
    const op2 = parseBytedcliOperation(['byteconf', 'conf', 'get', '--version', '1'], undefined, p2.customCommands);

    let machineCalls = 0;
    const s = setup({
      // Custom-declared commands execute isolated-native; the default fake
      // /trusted/bytedcli path cannot be validated by the bwrap layout gate.
      dependencies: {
        trustedCli: async () => ({
          executable: '/usr/bin/true',
          path: '/usr/bin',
          protectedPaths: ['/usr/bin/true'],
          version: '0.199.0',
          stillCurrent: () => true,
        }),
      },
      onMachineLease: async (_req: any, lease: any) => {
        machineCalls++;
        if (machineCalls === 1) {
          leaseEntered.resolve();
          await leaseRelease.promise;
        }
        return lease;
      },
    });

    const first = s.executor.execute(
      s.request(op1, 'manual-inflight', {
        authority: {
          ...s.authority,
          executionIdentity: 'machine',
          policyFingerprint: 'fp-1',
          operationPolicy: p1.policy,
        },
      }),
    );
    await leaseEntered.promise;

    const second = await s.executor.execute(
      s.request(op2, 'manual-inflight', {
        authority: {
          ...s.authority,
          executionIdentity: 'machine',
          policyFingerprint: 'fp-2',
          operationPolicy: p2.policy,
        },
      }),
    );

    expect(second).toMatchObject({ outcome: 'rejected', errorCode: 'policy_changed', stdoutBase64: '' });
    expect(machineCalls).toBe(1);
    leaseRelease.resolve();
    const firstResult = await first;
    if (process.platform === 'linux') {
      expect(firstResult.outcome).toBe('completed');
      expect(s.dispatches).toHaveLength(1);
    } else {
      expect(['completed', 'rejected']).toContain(firstResult.outcome);
      expect(s.dispatches.length).toBeLessThanOrEqual(1);
    }
    await s.executor.close();
  });

  it('allows a policy-updated retry after an earlier write failed and settled without ever dispatching', async () => {
    let failIntent = true;
    const s = setup({
      onAudit: async (record: any) => {
        if (record.phase === 'intent' && failIntent) {
          throw new Error('transient-disk');
        }
      },
    });

    const first = await s.executor.execute(s.request(writeOp(), 'retry-after-pre-dispatch-fail'));
    expect(first).toMatchObject({ outcome: 'rejected', errorCode: 'audit_unavailable' });
    expect(s.dispatches).toHaveLength(0);

    failIntent = false;
    const second = await s.executor.execute(
      s.request(writeOp(), 'retry-after-pre-dispatch-fail', {
        authority: { ...s.authority, policyFingerprint: 'policy-v2' },
      }),
    );
    expect(second.outcome).toBe('completed');
    expect(s.dispatches).toHaveLength(1);
    await s.executor.close();
  });

  it('keeps idempotent replay for identical in-flight tuple and write_outcome_unknown fence after dispatch', async () => {
    const runEntered = deferred();
    const runRelease = deferred();
    const s = setup({
      run: async () => {
        runEntered.resolve();
        await runRelease.promise;
        return { stdout: Buffer.from('done'), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    });

    const req = s.request(writeOp(), 'same-tuple-id');
    const first = s.executor.execute(req);
    await runEntered.promise;
    const replay = s.executor.execute(req);

    // Different policy after dispatch must yield write_outcome_unknown with policy_changed failureCode
    const changed = await s.executor.execute({
      ...req,
      authority: { ...s.authority, policyFingerprint: 'policy-v2' },
    });
    expect(changed).toMatchObject({
      outcome: 'write_outcome_unknown',
      errorCode: 'write_outcome_unknown',
      failureCode: 'policy_changed',
      effectiveIdentity: { kind: 'actor' },
    });

    runRelease.resolve();
    const [r1, r2] = await Promise.all([first, replay]);
    expect(r1.outcome).toBe('completed');
    expect(r2).toEqual(r1);
    expect(s.dispatches).toHaveLength(1);
    await s.executor.close();
  });
});

describe('credential redaction & structured upstream diagnostics', () => {
  it('redacts multi-segment Authorization / Proxy-Authorization schemes without leaking credentials after the scheme word', () => {
    const input = [
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'Proxy-Authorization: Basic cHJveHk6c2VjcmV0',
      'Authorization: Token tok_secret_xyz_999',
      'Authorization: Digest username="alice", realm="api", nonce="abc", response="digest_secret_42"',
      'Authorization: AWS4-HMAC-SHA256 Credential=id123/20260101/cn/s3/aws4_request, SignedHeaders=host, Signature=sig_secret_deadbeef',
      'Authorization: OAuth oauth_consumer_key="ck", oauth_token="ot_secret", oauth_signature="osig_secret"',
      'X-Safe-Header: keep-me-visible',
    ].join('\r\n');

    const output = redactBytedcliOutput(Buffer.from(input, 'utf8'), []).toString('utf8');

    for (const leaked of [
      'dXNlcjpwYXNzMTIz',
      'cHJveHk6c2VjcmV0',
      'tok_secret_xyz_999',
      'digest_secret_42',
      'sig_secret_deadbeef',
      'ot_secret',
      'osig_secret',
    ]) {
      expect(output).not.toContain(leaked);
    }
    expect(output).toContain('X-Safe-Header: keep-me-visible');
  });

  it('redacts full multi-pair Cookie / Set-Cookie headers and single-quoted credential values while preserving valid JSON', () => {
    const headers = [
      'Cookie: a=1; session=super_secret_session; csrf=csrf_secret_xyz',
      'Set-Cookie: sid=top_secret_sid; Path=/; HttpOnly; Secure',
      'Host: api.example.test',
    ].join('\n');
    const redactedHeaders = redactBytedcliOutput(Buffer.from(headers, 'utf8'), []).toString('utf8');
    expect(redactedHeaders).not.toContain('super_secret_session');
    expect(redactedHeaders).not.toContain('csrf_secret_xyz');
    expect(redactedHeaders).not.toContain('top_secret_sid');
    expect(redactedHeaders).toContain('Host: api.example.test');

    const singleQuoted = "token='my secret token value' cookie='a=1; session=single_quote_secret' status=200";
    const redactedQuoted = redactBytedcliOutput(Buffer.from(singleQuoted, 'utf8'), []).toString('utf8');
    expect(redactedQuoted).not.toContain('my secret token value');
    expect(redactedQuoted).not.toContain('token value');
    expect(redactedQuoted).not.toContain('single_quote_secret');
    expect(redactedQuoted).toContain('status=200');

    const jsonPayload = JSON.stringify({
      Authorization: 'Basic dXNlcjpwYXNzMTIz',
      cookie: 'a=1; session=json_cookie_secret; csrf=json_csrf',
      token: 'json_token_secret',
      ok: true,
    });
    const parsed = JSON.parse(redactBytedcliOutput(Buffer.from(jsonPayload, 'utf8'), []).toString('utf8'));
    expect(parsed).toEqual({
      Authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      token: '[REDACTED]',
      ok: true,
    });
  });

  it('redacts base64url-encoded variants of active secrets in addition to raw, URI-encoded, and standard base64', () => {
    // Bytes producing `+`, `/`, and `=` in standard base64 so base64url differs (`-`, `_`, no `=`).
    const secret = 'sec?>/+\xff?val';
    const b64 = Buffer.from(secret).toString('base64');
    const b64url = Buffer.from(secret).toString('base64url');
    expect(b64url).not.toBe(b64);

    const payload = `raw=${secret} uri=${encodeURIComponent(secret)} b64=${b64} b64url=${b64url} ok=1`;
    const output = redactBytedcliOutput(Buffer.from(payload, 'utf8'), [secret]).toString('utf8');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(encodeURIComponent(secret));
    expect(output).not.toContain(b64);
    expect(output).not.toContain(b64url);
    expect(output).toContain('ok=1');
  });

  it('redacts upstream diagnostics structurally per string leaf without corrupting JSON or dropping valid closed metadata', async () => {
    const s = setup({
      run: async () => {
        throw new BytedcliBrokerError('upstream_failed', {
          httpStatus: 502,
          businessCode: 'token:leak_secret_123',
          logId: 'req-keep-42',
        });
      },
    });

    const response = parseBytedcliExecResponse(await s.executor.execute(s.request(readOp(), 'upstream-token-code')));
    expect(response.outcome).toBe('rejected');
    expect(response.errorCode).toBe('upstream_failed');
    expect(response.upstream).toEqual({
      httpStatus: 502,
      logId: 'req-keep-42',
    });
    expect(JSON.stringify([response, s.audit])).not.toContain('leak_secret_123');

    const resultAudit = s.audit.find(row => row.phase === 'result');
    expect(resultAudit?.upstream).toEqual({ httpStatus: 502, logId: 'req-keep-42' });
    await s.executor.close();
  });

  it('preserves clean upstream diagnostics intact and strips only lease-secret-tainted leaves', async () => {
    let mode: 'clean' | 'tainted' = 'clean';
    const s = setup({
      run: async () => {
        if (mode === 'clean') {
          throw new BytedcliBrokerError('upstream_failed', {
            httpStatus: 429,
            businessCode: 'RATE_LIMITED',
            logId: 'req-clean-1',
          });
        }
        throw new BytedcliBrokerError('upstream_failed', {
          httpStatus: 500,
          businessCode: 'prefix-active-lease-secret',
          logId: 'req-tainted-2',
        });
      },
    });

    const clean = parseBytedcliExecResponse(await s.executor.execute(s.request(readOp(), 'upstream-clean')));
    expect(clean.upstream).toEqual({ httpStatus: 429, businessCode: 'RATE_LIMITED', logId: 'req-clean-1' });

    mode = 'tainted';
    const tainted = parseBytedcliExecResponse(await s.executor.execute(s.request(readOp(), 'upstream-tainted')));
    expect(tainted.upstream).toEqual({ httpStatus: 500, logId: 'req-tainted-2' });
    expect(JSON.stringify([tainted, s.audit])).not.toContain('active-lease-secret');
    await s.executor.close();
  });
});

describe('minimal plaintext JWT staging lifecycle', () => {
  it('never writes request.jwt to disk before intent_audit and pre_dispatch_validation succeed', async () => {
    const jwtSeenAt: Record<string, number> = {};
    const s = setup({
      onAudit: async (record: any) => {
        if (record.phase === 'intent') {
          jwtSeenAt.intent = findFilesNamed(s.root, 'request.jwt').length;
          throw new Error('intent-failed');
        }
      },
    });

    const failedIntent = await s.executor.execute(s.request(writeOp(), 'jwt-no-stage-on-intent-fail'));
    expect(failedIntent.errorCode).toBe('audit_unavailable');
    expect(jwtSeenAt.intent).toBe(0);
    expect(findFilesNamed(s.root, 'request.jwt')).toHaveLength(0);

    // Also verify pre_dispatch_validation failure never stages request.jwt
    let jwtSeenInValidation = -1;
    const s2 = setup({
      lease: {
        stillCurrent: async () => {
          jwtSeenInValidation = findFilesNamed(s2.root, 'request.jwt').length;
          return 'authorization_revoked';
        },
      },
    });
    const failedValidation = await s2.executor.execute(s2.request(readOp(), 'jwt-no-stage-on-pre-dispatch-fail'));
    expect(failedValidation.errorCode).toBe('authorization_revoked');
    expect(jwtSeenInValidation).toBe(0);
    expect(findFilesNamed(s2.root, 'request.jwt')).toHaveLength(0);

    await s.executor.close();
    await s2.executor.close();
  });

  it('unlinks request.jwt immediately after childWork settles, before result_audit completes', async () => {
    const resultAuditEntered = deferred();
    const resultAuditRelease = deferred();
    let stagedJwtPath = '';
    let jwtExistsDuringRun = false;
    let jwtExistsDuringResultAudit: boolean | undefined;

    const s = setup({
      run: async (invocation: any) => {
        const idx = invocation.argv.indexOf('--bytecloud-user-jwt-file');
        stagedJwtPath = invocation.argv[idx + 1];
        jwtExistsDuringRun = existsSync(stagedJwtPath) && readFileSync(stagedJwtPath, 'utf8') === 'active-lease-secret';
        return { stdout: Buffer.from('ok'), stderr: Buffer.alloc(0), exitCode: 0 };
      },
      onAudit: async (record: any) => {
        if (record.phase === 'result') {
          jwtExistsDuringResultAudit = existsSync(stagedJwtPath);
          resultAuditEntered.resolve();
          await resultAuditRelease.promise;
        }
      },
    });

    const pending = s.executor.execute(s.request(readOp(), 'jwt-unlink-before-result-audit'));
    await resultAuditEntered.promise;
    expect(jwtExistsDuringRun).toBe(true);
    expect(jwtExistsDuringResultAudit).toBe(false);
    expect(findFilesNamed(s.root, 'request.jwt')).toHaveLength(0);

    resultAuditRelease.resolve();
    expect((await pending).outcome).toBe('completed');
    await s.executor.close();
  });

  it('unlinks request.jwt immediately when childWork rejects or runner throws synchronously', async () => {
    let jwtExistsOnErrorAudit: boolean | undefined;
    let stagedJwtPath = '';
    const s = setup({
      run: async (invocation: any) => {
        stagedJwtPath = invocation.argv[invocation.argv.indexOf('--bytecloud-user-jwt-file') + 1];
        expect(existsSync(stagedJwtPath)).toBe(true);
        throw new BytedcliBrokerError('upstream_failed');
      },
      onAudit: async (record: any) => {
        if (record.phase === 'result') {
          jwtExistsOnErrorAudit = existsSync(stagedJwtPath);
        }
      },
    });

    const failed = await s.executor.execute(s.request(readOp(), 'jwt-unlink-on-reject'));
    expect(failed.errorCode).toBe('upstream_failed');
    expect(jwtExistsOnErrorAudit).toBe(false);

    // Synchronous throw from runner itself
    let syncJwtExistsOnErrorAudit: boolean | undefined;
    const s2 = setup({
      rawRun: ((invocation: any) => {
        stagedJwtPath = invocation.argv[invocation.argv.indexOf('--bytecloud-user-jwt-file') + 1];
        expect(existsSync(stagedJwtPath)).toBe(true);
        throw new BytedcliBrokerError('executor_unavailable');
      }) as any,
      onAudit: async (record: any) => {
        if (record.phase === 'result') {
          syncJwtExistsOnErrorAudit = existsSync(stagedJwtPath);
        }
      },
    });

    const syncFailed = await s2.executor.execute(s2.request(readOp(), 'jwt-unlink-on-sync-throw'));
    expect(syncFailed.errorCode).toBe('executor_unavailable');
    expect(syncJwtExistsOnErrorAudit).toBe(false);

    await s.executor.close();
    await s2.executor.close();
  });
});

describe('deadline hard fence & reserveOutput terminal closure', () => {
  it('refuses native write dispatch with clean timeout instead of clamping expired budget to 1ms', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let dispatched = false;
    const s = setup({
      lease: {
        expiresAt: now + 60_000,
        stillCurrent: async () => {
          // Simulate pre_dispatch_validation consuming the entire 500ms budget
          // before the setTimeout callback has fired.
          now += 600;
          return undefined;
        },
      },
      run: async () => {
        dispatched = true;
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    });

    const result = await s.executor.execute(s.request({ ...writeOp(), timeoutMs: 500 }, 'expired-native-write'));
    expect(result).toMatchObject({
      outcome: 'rejected',
      errorCode: 'timeout',
      stdoutBase64: '',
    });
    expect(dispatched).toBe(false);
    expect(s.dispatches).toHaveLength(0);
    await s.executor.close();
  });

  it('refuses hostGit dispatch with clean timeout when deadline is already exhausted before execution', async () => {
    let now = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let gitCalls = 0;
    const s = setup({
      lease: {
        expiresAt: now + 60_000,
        stillCurrent: async () => {
          now += 800;
          return undefined;
        },
      },
      dependencies: {
        hostGit: async (input: any) => {
          gitCalls++;
          input.onDispatch();
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
        },
      },
    });

    const result = await s.executor.execute(s.request({ ...gitPushOp(), timeoutMs: 500 }, 'expired-git-write'));
    expect(result).toMatchObject({
      outcome: 'rejected',
      errorCode: 'timeout',
      stdoutBase64: '',
    });
    expect(gitCalls).toBe(0);
    await s.executor.close();
  });

  it('rejects non-integer/negative reserveOutput calls and closes reserveOutput after settlement to prevent budget drift', async () => {
    let capturedReserve: ((bytes: number) => boolean) | undefined;
    const invalidResults: boolean[] = [];

    const s = setup({
      run: async (invocation: any) => {
        capturedReserve = invocation.reserveOutput;
        invalidResults.push(
          invocation.reserveOutput(-1),
          invocation.reserveOutput(Number.NaN),
          invocation.reserveOutput(Number.POSITIVE_INFINITY),
          invocation.reserveOutput(1.5),
        );
        expect(invocation.reserveOutput(1024)).toBe(true);
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    });

    const first = await s.executor.execute(s.request(readOp(), 'reserve-first'));
    expect(first.outcome).toBe('completed');
    expect(invalidResults).toEqual([false, false, false, false]);

    // Delayed call after settlement must be rejected and must not leak global output budget.
    expect(capturedReserve!(64 * 1024 * 1024)).toBe(false);
    expect(capturedReserve!(1)).toBe(false);

    // Verify full 128 MiB global budget is still intact for a subsequent request.
    let fullBudgetReserved = false;
    const sFull = s.executor.execute(s.request(readOp(), 'reserve-second', {
      authority: { ...s.authority, sessionId: 'session-2' },
    }));
    // Re-check via a second invocation on the same executor with full 128 MiB reservation.
    await sFull;
    const s2 = setup({
      run: async (invocation: any) => {
        if (!capturedReserve) {
          capturedReserve = invocation.reserveOutput;
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
        }
        fullBudgetReserved = invocation.reserveOutput(128 * 1024 * 1024);
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
      },
    });
    capturedReserve = undefined;
    expect((await s2.executor.execute(s2.request(readOp(), 'budget-1'))).outcome).toBe('completed');
    expect(capturedReserve!(64 * 1024 * 1024)).toBe(false);
    expect((await s2.executor.execute(s2.request(readOp(), 'budget-2'))).outcome).toBe('completed');
    expect(fullBudgetReserved).toBe(true);

    await s.executor.close();
    await s2.executor.close();
  });
});
