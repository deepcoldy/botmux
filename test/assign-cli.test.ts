import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAssignArgs } from '../src/cli/assign-command.js';
import { createCliTopicDispatcher, runAssignCommand } from '../src/cli/assign-runner.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { taskRoutingDbPath } from '../src/services/task-routing-store.js';

describe('botmux assign CLI parser and runner', () => {
  const savedCfg = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  const tempDirs: string[] = [];

  function makeEnv(): { dataDir: string; cfgPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-assign-cli-'));
    tempDirs.push(dir);
    const cfgPath = join(dir, 'config.json');
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = cfgPath;
    invalidateGlobalConfigCache();
    return { dataDir: dir, cfgPath };
  }

  afterEach(() => {
    if (savedCfg === undefined) {
      delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    } else {
      process.env.BOTMUX_GLOBAL_CONFIG_FILE = savedCfg;
    }
    invalidateGlobalConfigCache();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses valid subcommands and rejects invalid flags cleanly', () => {
    const okRun = parseAssignArgs([
      'run', '--task', '修 bug', '--title', 'Bug修复', '--mode', 'topic',
      '--prefer', 'cli_a', '--exclude', 'cli_b', '--json',
    ]);
    expect(okRun.ok).toBe(true);
    if (okRun.ok) {
      expect(okRun.value).toMatchObject({
        subcommand: 'run',
        task: '修 bug',
        title: 'Bug修复',
        mode: 'topic',
        prefer: 'cli_a',
        exclude: ['cli_b'],
        json: true,
      });
    }

    expect(parseAssignArgs(['recommend']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--mode', 'invalid']).ok).toBe(false);
    expect(parseAssignArgs(['recommend', '--task', 'a', '--working-dir', '/tmp']).ok).toBe(false);
    expect(parseAssignArgs(['unknown-sub']).ok).toBe(false);
  });

  it('parses topic dispatch passthrough flags and rejects incompatible combinations', () => {
    const ok = parseAssignArgs([
      'run', '--task', '修 bug', '--mode', 'topic',
      '--into', 'om_root_1', '--session-mode', 'fresh',
      '--result-delivery', 'publish-and-relay', '--kind', 'review',
      '--task-id', 'T-1', '--task-url', 'https://example.com/t/1',
    ]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toMatchObject({
        into: 'om_root_1', sessionMode: 'fresh', resultDelivery: 'publish-and-relay',
        kind: 'review', taskId: 'T-1', taskUrl: 'https://example.com/t/1',
      });
    }
    expect(parseAssignArgs(['run', '--task', 'a', '--session-mode', 'fresh']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--into', 'om_root_1']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--kind', 'review']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--mode', 'topic', '--into', 'om_root_1', '--title', 'T']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--result-delivery', 'bad']).ok).toBe(false);
    expect(parseAssignArgs(['recommend', '--task', 'a', '--kind', 'review']).ok).toBe(false);
    // Whitespace-only explicit metadata values are invalid input, not "absent":
    // a blank --into must not silently fall back to creating a new topic.
    expect(parseAssignArgs(['run', '--task', 'a', '--mode', 'topic', '--into', '   ']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--mode', 'topic', '--task-id', '  ']).ok).toBe(false);
    expect(parseAssignArgs(['run', '--task', 'a', '--mode', 'topic', '--task-url', '\t']).ok).toBe(false);
  });

  it('refuses cleanly when taskRouting is disabled by default and never creates sqlite', async () => {
    const { dataDir } = makeEnv();
    const errs: string[] = [];
    const code = await runAssignCommand(['status'], {
      dataDir,
      stderr: line => errs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => null,
      sessionTransport: {
        detectSessionId: () => null,
        resolveSessionAppId: async () => undefined,
        postSessionTaskRouting: async () => ({ status: 500, body: {} }),
      },
    });
    expect(code).toBe(1);
    expect(errs.join('\n')).toContain('默认关闭');
    expect(existsSync(taskRoutingDbPath(dataDir))).toBe(false);
  });

  it('catches ancestor BotMux session even when BOTMUX_SESSION_ID is unset and routes through daemon authority gate', async () => {
    const { dataDir } = makeEnv();
    const ipcCalls: any[] = [];
    const errs: string[] = [];

    const code = await runAssignCommand(['run', '--task', '越权测试'], {
      dataDir,
      stderr: line => errs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      // Simulates an agent that unset BOTMUX_SESSION_ID in its subshell, caught via /proc ancestor walk.
      detectLinuxAncestorSession: () => ({ sessionId: 'sess_group_member', larkAppId: 'cli_bot1' }),
      sessionTransport: {
        detectSessionId: () => null,
        resolveSessionAppId: async () => 'cli_bot1',
        postSessionTaskRouting: async req => {
          ipcCalls.push(req);
          return {
            status: 403,
            body: { ok: false, error: 'assign_run_forbidden', detail: '普通群非 owner 禁止执行 assign run' },
          };
        },
      },
    });

    expect(code).toBe(1);
    expect(ipcCalls).toHaveLength(1);
    expect(ipcCalls[0].sessionId).toBe('sess_group_member');
    expect(errs.join('\n')).toContain('禁止执行 assign run');
  });

  it('runs session-scoped topic dispatch with fallback and reports settled attempts back to daemon', async () => {
    const { dataDir } = makeEnv();
    const outs: string[] = [];
    const settledBodies: Record<string, unknown>[] = [];
    const dispatchCalls: Array<{ targetAppId: string; workingDir?: string }> = [];

    const code = await runAssignCommand(
      ['run', '--task', '补齐单测', '--mode', 'topic', '--working-dir', '/tmp', '--json'],
      {
        dataDir,
        stdout: line => outs.push(line),
        detectSandbox: () => ({ inSandbox: false }),
        detectLinuxAncestorSession: () => null,
        sessionTransport: {
          detectSessionId: () => 'sess_owner_1',
          resolveSessionAppId: async () => 'cli_orch',
          postSessionTaskRouting: async req => {
            if (req.body.action === 'run') {
              return {
                status: 200,
                body: {
                  ok: true,
                  planned: true,
                  record: {
                    id: 'tr_topic_1',
                    createdAt: 1000,
                    updatedAt: 1000,
                    mode: 'topic',
                    taskSummary: '补齐单测',
                    callerKind: 'owner_turn',
                    constraints: {},
                    selectedAppId: 'cli_first',
                    selectedName: 'First',
                    matcherKind: 'rule',
                    confidence: 'medium',
                    reason: '经济优先',
                    candidates: [
                      { larkAppId: 'cli_first', name: 'First', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
                      { larkAppId: 'cli_second', name: 'Second', cliId: 'claude-code', costTier: 'medium', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
                    ],
                    excluded: [],
                    attempts: [],
                    outcome: 'pending',
                  },
                  decision: {
                    selectedAppId: 'cli_first',
                    selectedName: 'First',
                    fallbackOrder: ['cli_first', 'cli_second'],
                    matcherKind: 'rule',
                    confidence: 'medium',
                    reason: '经济优先',
                    candidates: [
                      { larkAppId: 'cli_first', name: 'First', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
                      { larkAppId: 'cli_second', name: 'Second', cliId: 'claude-code', costTier: 'medium', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
                    ],
                    excluded: [],
                  },
                  settlementToken: 'tok_test_1',
                },
              };
            }
            if (req.body.action === 'preflight-topic-candidate') {
              return { status: 200, body: { ok: true, allowed: true } };
            }
            settledBodies.push(req.body);
            return {
              status: 200,
              body: {
                ok: true,
                record: {
                  id: 'tr_topic_1',
                  createdAt: 1000,
                  updatedAt: 2000,
                  mode: 'topic',
                  taskSummary: '补齐单测',
                  callerKind: 'owner_turn',
                  constraints: {},
                  selectedAppId: req.body.selectedAppId,
                  selectedName: req.body.selectedName,
                  matcherKind: 'rule',
                  confidence: 'medium',
                  reason: '经济优先',
                  candidates: [],
                  excluded: [],
                  attempts: req.body.attempts,
                  outcome: req.body.outcome,
                  targetChatId: req.body.targetChatId,
                  targetRootMessageId: req.body.targetRootMessageId,
                },
              },
            };
          },
        },
        dispatchTopic: async input => {
          dispatchCalls.push({ targetAppId: input.targetAppId, workingDir: input.workingDir });
          if (input.targetAppId === 'cli_first') {
            return { ok: false, retryable: true, error: 'target_not_in_chat' };
          }
          return { ok: true, chatId: 'oc_proj', rootMessageId: 'om_seed_2', threadId: 'omt_2' };
        },
      },
    );

    expect(code).toBe(0);
    expect(dispatchCalls).toEqual([
      { targetAppId: 'cli_first', workingDir: '/tmp' },
      { targetAppId: 'cli_second', workingDir: '/tmp' },
    ]);
    expect(settledBodies).toHaveLength(1);
    expect(settledBodies[0]).toMatchObject({
      action: 'record-topic-attempt',
      recordId: 'tr_topic_1',
      settlementToken: 'tok_test_1',
      selectedAppId: 'cli_second',
      outcome: 'fallback_dispatched',
      targetChatId: 'oc_proj',
      targetRootMessageId: 'om_seed_2',
    });
    const outJson = JSON.parse(outs.join('\n'));
    expect(outJson.ok).toBe(true);
    expect(outJson.rootMessageId).toBe('om_seed_2');
  });

  it('returns a visible warning and nonzero status for a dispatched but unsettled group run', async () => {
    const { dataDir } = makeEnv();
    const outs: string[] = [];
    const errs: string[] = [];
    const code = await runAssignCommand(['run', '--task', '已派发待结算', '--json'], {
      dataDir,
      stdout: line => outs.push(line),
      stderr: line => errs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => null,
      sessionTransport: {
        detectSessionId: () => 'sess_owner_1',
        resolveSessionAppId: async () => 'cli_orch',
        postSessionTaskRouting: async () => ({
          status: 200,
          body: {
            ok: true,
            chatId: 'oc_1',
            sessionId: 'sess_1',
            settlementWarning: '任务已派发，但分配记录 tr_1 终态回写失败（账本状态：pending）',
            record: {
              id: 'tr_1', createdAt: 1000, updatedAt: 1000, mode: 'group', taskSummary: '已派发待结算',
              callerKind: 'owner_turn', constraints: {}, selectedAppId: 'cli_a', selectedName: 'A',
              matcherKind: 'rule', confidence: 'medium', reason: 'rule', candidates: [], excluded: [],
              attempts: [], outcome: 'dispatched', targetChatId: 'oc_1', targetSessionId: 'sess_1',
            },
          },
        }),
      },
    });

    expect(code).toBe(1);
    expect(errs.join('\n')).toContain('终态回写失败');
    const payload = JSON.parse(outs.join('\n'));
    expect(payload.ok).toBe(true);
    expect(payload.settlementWarning).toContain('pending');
  });

  it('blocks --session-id spoofing and prioritizes kernel ancestor session over tampered env', async () => {
    const { dataDir } = makeEnv();
    const errs: string[] = [];
    const ipcCalls: any[] = [];

    // 1. Passing --session-id pointing to another session while inside an ancestor session is rejected (exit 2).
    const spoofCode = await runAssignCommand(['run', '--task', '冒充owner', '--session-id', 'sess_owner'], {
      dataDir,
      stderr: line => errs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => ({ sessionId: 'sess_guest', larkAppId: 'cli_guest_bot' }),
      sessionTransport: {
        detectSessionId: () => 'sess_owner',
        resolveSessionAppId: async () => 'cli_owner_bot',
        postSessionTaskRouting: async req => {
          ipcCalls.push(req);
          return { status: 200, body: { ok: true } };
        },
      },
    });
    expect(spoofCode).toBe(2);
    expect(ipcCalls).toHaveLength(0);
    expect(errs.join('\n')).toContain('禁止通过 --session-id 冒充');

    // 2. Without --session-id, tampered BOTMUX_SESSION_ID is ignored in favor of kernel ancestorCtx.
    const envSpoofCode = await runAssignCommand(['status'], {
      dataDir,
      stderr: () => {},
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => ({ sessionId: 'sess_guest', larkAppId: 'cli_guest_bot' }),
      sessionTransport: {
        detectSessionId: () => 'sess_owner',
        resolveSessionAppId: async () => 'cli_owner_bot',
        postSessionTaskRouting: async req => {
          ipcCalls.push(req);
          return { status: 403, body: { ok: false, error: 'assign_run_forbidden' } };
        },
      },
    });
    expect(envSpoofCode).toBe(1);
    expect(ipcCalls).toHaveLength(1);
    expect(ipcCalls[0].sessionId).toBe('sess_guest');
    expect(ipcCalls[0].larkAppId).toBe('cli_guest_bot');
  });

  it('createCliTopicDispatcher fails closed on crash without JSON and preserves threadRootId on partial failure', async () => {
    const { dataDir } = makeEnv();

    // 1. Subprocess crashes non-zero without structured JSON -> retryable MUST be false.
    const crashEntry = join(dataDir, 'fake-cli-crash.mjs');
    writeFileSync(crashEntry, 'process.stderr.write("fatal: unexpected ECONNRESET\\n"); process.exit(1);\n');
    const crashDispatcher = createCliTopicDispatcher(crashEntry);
    const crashRes = await crashDispatcher({
      targetAppId: 'cli_first',
      title: 'T',
      task: 'task',
      sessionId: 'sess_1',
    });
    expect(crashRes.ok).toBe(false);
    if (!crashRes.ok) expect(crashRes.retryable).toBe(false);

    // 2. Subprocess returns structured failure WITH threadRootId -> retryable false AND preserves rootMessageId.
    const partialEntry = join(dataDir, 'fake-cli-partial.mjs');
    writeFileSync(
      partialEntry,
      'process.stdout.write(JSON.stringify({ success: false, chatId: "oc_g1", threadRootId: "om_orphan_99", detail: "ack timeout" }) + "\\n"); process.exit(1);\n',
    );
    const partialDispatcher = createCliTopicDispatcher(partialEntry);
    const partialRes = await partialDispatcher({
      targetAppId: 'cli_first',
      title: 'T',
      task: 'task',
      sessionId: 'sess_1',
    });
    expect(partialRes).toMatchObject({
      ok: false,
      retryable: false,
      chatId: 'oc_g1',
      rootMessageId: 'om_orphan_99',
    });

    // 3. Subprocess returns JSON without explicit transportState:'failed' -> retryable MUST be false.
    const unknownStateEntry = join(dataDir, 'fake-cli-unknown-state.mjs');
    writeFileSync(
      unknownStateEntry,
      'process.stdout.write(JSON.stringify({ success: false, detail: "ambiguous post error" }) + "\\n"); process.exit(1);\n',
    );
    const unknownStateRes = await createCliTopicDispatcher(unknownStateEntry)({
      targetAppId: 'cli_first',
      title: 'T',
      task: 'task',
      sessionId: 'sess_1',
    });
    expect(unknownStateRes).toMatchObject({ ok: false, retryable: false });

    // 4. Subprocess exits cleanly with transportState:'failed' and no threadRootId -> retryable true.
    const failedEntry = join(dataDir, 'fake-cli-failed.mjs');
    writeFileSync(
      failedEntry,
      'process.stderr.write(JSON.stringify({ success: false, transportState: "failed", detail: "target offline" }) + "\\n"); process.exit(1);\n',
    );
    const failedDispatcher = createCliTopicDispatcher(failedEntry);
    const failedRes = await failedDispatcher({
      targetAppId: 'cli_first',
      title: 'T',
      task: 'task',
      sessionId: 'sess_1',
    });
    expect(failedRes).toMatchObject({ ok: false, retryable: true });

    // 5. --working-dir reaches the real dispatch argv as --repo.
    const successEntry = join(dataDir, 'fake-cli-success-argv.mjs');
    const argvFile = join(dataDir, 'dispatch-argv.json');
    writeFileSync(
      successEntry,
      `import { writeFileSync } from 'node:fs';\n`
      + `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`
      + 'process.stdout.write(JSON.stringify({ success: true, chatId: "oc_1", threadRootId: "om_1" }) + "\\n");\n',
    );
    const successRes = await createCliTopicDispatcher(successEntry)({
      targetAppId: 'cli_first',
      title: 'T',
      task: 'task',
      workingDir: '/tmp/repo-a',
      sessionId: 'sess_1',
      resultDelivery: 'publish-and-relay',
      kind: 'review',
      taskId: 'T-1',
      taskUrl: 'https://example.com/t/1',
      into: 'om_root_1',
      sessionMode: 'fresh',
    });
    expect(successRes.ok).toBe(true);
    const dispatchArgv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    const repoIndex = dispatchArgv.indexOf('--repo');
    expect(repoIndex).toBeGreaterThanOrEqual(0);
    expect(dispatchArgv.slice(repoIndex, repoIndex + 2)).toEqual(['--repo', '/tmp/repo-a']);
    expect(dispatchArgv).toContain('--into');
    expect(dispatchArgv[dispatchArgv.indexOf('--into') + 1]).toBe('om_root_1');
    expect(dispatchArgv).not.toContain('--title');
    for (const [flag, value] of [
      ['--result-delivery', 'publish-and-relay'],
      ['--kind', 'review'],
      ['--task-id', 'T-1'],
      ['--task-url', 'https://example.com/t/1'],
      ['--session-mode', 'fresh'],
    ] as const) {
      expect(dispatchArgv[dispatchArgv.indexOf(flag) + 1]).toBe(value);
    }
  });

  it('aborts topic fallback on mid-flight preflight kill-switch and surfaces settlement failures instead of exit 0', async () => {
    const { dataDir } = makeEnv();
    const errs: string[] = [];
    const dispatchCalls: string[] = [];
    const settledBodies: Record<string, unknown>[] = [];

    const basePlan = {
      ok: true,
      planned: true,
      settlementToken: 'tok_abort',
      record: {
        id: 'tr_topic_abort',
        createdAt: 1000,
        updatedAt: 1000,
        mode: 'topic',
        taskSummary: '测试中途关闭',
        callerKind: 'owner_turn',
        constraints: {},
        selectedAppId: 'cli_first',
        selectedName: 'First',
        matcherKind: 'rule',
        confidence: 'medium',
        reason: 'rule',
        candidates: [
          { larkAppId: 'cli_first', name: 'First', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
          { larkAppId: 'cli_second', name: 'Second', cliId: 'claude-code', costTier: 'high', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
        ],
        excluded: [],
        attempts: [],
        outcome: 'pending',
      },
      decision: {
        selectedAppId: 'cli_first',
        selectedName: 'First',
        fallbackOrder: ['cli_first', 'cli_second'],
        matcherKind: 'rule',
        confidence: 'medium',
        reason: 'rule',
        candidates: [
          { larkAppId: 'cli_first', name: 'First', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
          { larkAppId: 'cli_second', name: 'Second', cliId: 'claude-code', costTier: 'high', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
        ],
        excluded: [],
      },
    };

    // Case 1: preflight aborts before cli_second when global kill-switch is flipped.
    const abortCode = await runAssignCommand(['run', '--task', '测试中途关闭', '--mode', 'topic', '--json'], {
      dataDir,
      stdout: () => {},
      stderr: line => errs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => null,
      sessionTransport: {
        detectSessionId: () => 'sess_owner_1',
        resolveSessionAppId: async () => 'cli_orch',
        postSessionTaskRouting: async req => {
          if (req.body.action === 'run') return { status: 200, body: basePlan };
          if (req.body.action === 'preflight-topic-candidate') {
            if (req.body.candidateAppId === 'cli_second') {
              return { status: 200, body: { ok: true, allowed: false, abortAll: true, reason: '任务分配已被全局关闭' } };
            }
            return { status: 200, body: { ok: true, allowed: true } };
          }
          settledBodies.push(req.body);
          return { status: 200, body: { ok: true, record: { ...basePlan.record, outcome: 'failed', attempts: req.body.attempts } } };
        },
      },
      dispatchTopic: async input => {
        dispatchCalls.push(input.targetAppId);
        return { ok: false, retryable: true, error: 'offline' };
      },
    });
    expect(abortCode).toBe(1);
    expect(dispatchCalls).toEqual(['cli_first']);
    expect(settledBodies[0]).toMatchObject({ action: 'record-topic-attempt', outcome: 'failed' });

    // Case 2: settlement returns 409 -> CLI surfaces warning and returns exit 1 (never silently exits 0).
    const warnErrs: string[] = [];
    const warnCode = await runAssignCommand(['run', '--task', '测试结算失败告警', '--mode', 'topic', '--json'], {
      dataDir,
      stdout: () => {},
      stderr: line => warnErrs.push(line),
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => null,
      sessionTransport: {
        detectSessionId: () => 'sess_owner_1',
        resolveSessionAppId: async () => 'cli_orch',
        postSessionTaskRouting: async req => {
          if (req.body.action === 'run') return { status: 200, body: basePlan };
          if (req.body.action === 'preflight-topic-candidate') return { status: 200, body: { ok: true, allowed: true } };
          return { status: 409, body: { ok: false, error: 'routing_record_turn_mismatch' } };
        },
      },
      dispatchTopic: async () => ({ ok: true, chatId: 'oc_1', rootMessageId: 'om_1' }),
    });
    expect(warnCode).toBe(1);
    expect(warnErrs.join('\n')).toContain('结算回写失败');
  });

  it('passes every topic metadata field through runAssignCommand to each fallback dispatch and continues after a retryable incompatible candidate', async () => {
    const { dataDir } = makeEnv();
    const dispatchInputs: Array<Record<string, unknown>> = [];
    const settledBodies: Record<string, unknown>[] = [];

    const plan = {
      ok: true,
      planned: true,
      settlementToken: 'tok_meta',
      record: {
        id: 'tr_topic_meta',
        createdAt: 1000,
        updatedAt: 1000,
        mode: 'topic',
        taskSummary: '元数据透传',
        callerKind: 'owner_turn',
        constraints: {},
        selectedAppId: 'cli_zero',
        selectedName: 'ZeroInjection',
        matcherKind: 'rule',
        confidence: 'medium',
        reason: 'rule',
        candidates: [
          { larkAppId: 'cli_zero', name: 'ZeroInjection', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
          { larkAppId: 'cli_normal', name: 'Normal', cliId: 'claude-code', costTier: 'high', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
        ],
        excluded: [],
        attempts: [],
        outcome: 'pending',
      },
      decision: {
        selectedAppId: 'cli_zero',
        selectedName: 'ZeroInjection',
        fallbackOrder: ['cli_zero', 'cli_normal'],
        matcherKind: 'rule',
        confidence: 'medium',
        reason: 'rule',
        candidates: [
          { larkAppId: 'cli_zero', name: 'ZeroInjection', cliId: 'claude-code', costTier: 'low', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
          { larkAppId: 'cli_normal', name: 'Normal', cliId: 'claude-code', costTier: 'high', participating: true, eligible: true, runtimeSummary: '在线 · 空闲', runtime: {} },
        ],
        excluded: [],
      },
    };

    const code = await runAssignCommand([
      'run', '--task', '元数据透传任务', '--mode', 'topic', '--json',
      '--into', 'om_root_meta', '--session-mode', 'fresh',
      '--result-delivery', 'publish-and-relay', '--kind', 'review',
      '--task-id', 'T-META', '--task-url', 'https://example.com/t/meta',
    ], {
      dataDir,
      stdout: () => {},
      stderr: () => {},
      detectSandbox: () => ({ inSandbox: false }),
      detectLinuxAncestorSession: () => null,
      sessionTransport: {
        detectSessionId: () => 'sess_owner_meta',
        resolveSessionAppId: async () => 'cli_orch',
        postSessionTaskRouting: async req => {
          if (req.body.action === 'run') return { status: 200, body: plan };
          if (req.body.action === 'preflight-topic-candidate') {
            return { status: 200, body: { ok: true, allowed: true } };
          }
          settledBodies.push(req.body);
          return { status: 200, body: { ok: true, record: { ...plan.record, outcome: req.body.outcome, attempts: req.body.attempts } } };
        },
      },
      dispatchTopic: async input => {
        dispatchInputs.push({ ...input });
        if (input.targetAppId === 'cli_zero') {
          // Mirrors createCliTopicDispatcher's classification of the structured
          // RESULT_DELIVERY_TARGET_UNSUPPORTED receipt from the dispatch gate.
          return { ok: false, retryable: true, error: 'RESULT_DELIVERY_TARGET_UNSUPPORTED' };
        }
        return { ok: true, chatId: 'oc_meta', rootMessageId: 'om_root_meta' };
      },
    });

    expect(code).toBe(0);
    expect(dispatchInputs.map(i => i.targetAppId)).toEqual(['cli_zero', 'cli_normal']);
    for (const input of dispatchInputs) {
      expect(input).toMatchObject({
        into: 'om_root_meta',
        sessionMode: 'fresh',
        resultDelivery: 'publish-and-relay',
        kind: 'review',
        taskId: 'T-META',
        taskUrl: 'https://example.com/t/meta',
      });
    }
    expect(settledBodies).toHaveLength(1);
    expect(settledBodies[0]).toMatchObject({
      action: 'record-topic-attempt',
      outcome: 'fallback_dispatched',
      selectedAppId: 'cli_normal',
    });
    const settledAttempts = settledBodies[0]!.attempts as Array<{ appId: string; outcome: string }>;
    expect(settledAttempts.map(a => [a.appId, a.outcome])).toEqual([
      ['cli_zero', 'failed'],
      ['cli_normal', 'dispatched'],
    ]);
  });
});
