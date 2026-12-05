import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/core/worker-pool.ts', import.meta.url), 'utf8');

describe('credentialsSourceDir daemon → worker cold-spawn wiring', () => {
  // 源码结构护栏(K2)：credentialsSourceDir 是「一台机器多账号」的凭据隔离，设计上 fail-closed、
  // 绝不回退共享登录（bfada7e10，docs/file-sandbox.md）。检查散在 worker.ts 冷启动巨型闭包与
  // worker-pool 的 initMsg 组装里，没有可调用的 seam（纯判定 planCredentialSource /
  // readCredentialSource 已由 test/cli-credential-source.test.ts 行为覆盖），只能钉住：daemon 把
  // 字段送进 init、计划先于任何 provisioning 且 refuse / 来源不可读即抛、共享登录 seed 被抑制。
  // 真正的 cold-only 拷贝、purge 与只读预检由 provisionClaudeCredentialSourceForColdSpawn 行为覆盖。
  it('fails closed before provisioning the per-bot home and never falls back to the shared login', () => {
    const initStart = pool.indexOf('initMsg = {');
    const init = pool.slice(initStart, pool.indexOf('worker.send(initMsg)', initStart));
    expect(initStart).toBeGreaterThan(-1);
    expect(init).toContain('credentialsSourceDir');

    const plan = worker.indexOf('planCredentialSource({');
    const gate = worker.indexOf('if (willRedirectCliData) {', plan);
    expect(plan).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(plan);
    const planBlock = worker.slice(plan, gate);
    expect(planBlock).toMatch(/kind === 'refuse'\)\s*\{\s*throw\b/);
    expect(planBlock).toMatch(/readCredentialSource\([^)]*\);\s*\}\s*catch\b[^{]*\{\s*throw\b/);

    // provisionIsolatedBotHome must not seed the shared (or profile) login over a configured source.
    expect(worker).toMatch(/=\s*claudeCredFromSource\s*\?\s*null\s*:/);

    const start = worker.indexOf('const provisionBotHome = (): void => {');
    const locked = worker.indexOf('withFileLockSync(provisionLock, provisionBotHome)', start);
    expect(start).toBeGreaterThan(gate);
    expect(locked).toBeGreaterThan(start);
    const body = worker.slice(start, locked);
    expect(body.indexOf('provisionIsolatedBotHome(')).toBeGreaterThan(-1);
    // The early general lock must no longer purge/copy before reattach is known.
    expect(body).not.toContain('provisionClaudeCredentialSourceForColdSpawn(');
    // Static source/settings/state refusals must happen before pane teardown.
    expect(body).toContain('preflightClaudeCredentialSource({');
    expect(body).toContain('credentialSourceFiles = credentialSourcePreflight.sourceFiles');
  });

  // 源码结构护栏(K2)：持久 pane 保留它启动时的登录。来源戳不一致时必须杀 pane 冷启，且在
  // 「确认已杀 / 不再 reattach」之前拒启——否则配置了账号 B 的 bot 会继续跑在账号 A 的 pane 里
  // （bfada7e10）。判定在 worker.ts spawn 闭包里，无行为 seam。
  it('never reattaches a persistent pane launched with a different credential source', () => {
    const gate = worker.indexOf('readCredentialSourceStamp(');
    const stamp = worker.indexOf('writeCredentialSourceStamp(', gate);
    expect(gate).toBeGreaterThan(-1);
    expect(stamp).toBeGreaterThan(gate);
    const block = worker.slice(gate, stamp);
    expect(block).toContain('credentialSourceDir');
    expect(block).toContain('credentialSourcePreflight?.requiresColdStart');
    // Kill → confirmed missing → re-select lives in one closure, shared with the
    // Codex App unauthenticated-pane gate (whose integration test runs it).
    expect(block).toContain('retireSelectedPersistentPane(');
    const helper = worker.indexOf('const retireSelectedPersistentPane = ');
    expect(helper).toBeGreaterThan(-1);
    expect(helper).toBeLessThan(gate);
    const body = worker.slice(helper, gate);
    expect(body).toMatch(/postKillProbe !== 'missing'\)\s*\{\s*throw\b/);
    expect(body).toMatch(/if \(willReattachPersistent\)\s*\{\s*throw\b/);
    // The stamp is written only for a cold spawn.
    expect(worker.slice(stamp - 120, stamp)).toContain('if (!willReattachPersistent) {');
  });
  // 源码结构护栏(K2)：不开沙箱的 claude-code bot 配了 credentialsSourceDir 时，worker 必须把它的
  // CLI 数据目录重定向到 BOT_HOME，否则没地方复制凭证、静默跑在全局登录上。判定在 worker.ts
  // spawn 闭包里，无行为 seam；判定函数 credentialSourceForcesBotHome 与 daemon 侧镜像
  // （prompt hook 配置路径）各有行为测试。
  it('redirects an unsandboxed bot with a credential source before planning the copy', () => {
    const force = worker.indexOf('credentialSourceForcesBotHome({');
    const redirect = worker.indexOf('shouldRedirectCliData({', force);
    const plan = worker.indexOf('planCredentialSource({', redirect);
    expect(force).toBeGreaterThan(-1);
    expect(redirect).toBeGreaterThan(force);
    expect(plan).toBeGreaterThan(redirect);
    expect(worker.slice(force, plan)).toMatch(
      /forcePerBotHome:\s*isolatedCodexHomeRequested\s*\|\|\s*credentialSourceHomeRequested/,
    );
  });
  // 源码结构护栏(K2)：purge/copy 若在最终 reattach 判定之前执行，会在 daemon restart 的
  // warm reattach 中删掉存活 CLI 的新 RT 并写回旧来源。完整 spawn 闭包没有可调用 seam；
  // provisionClaudeCredentialSourceForColdSpawn 的 warm/cold、锁内顺序和预检由行为测试覆盖，
  // 这里只钉 worker 的调用时机、最终 reattach 实参与同一把 per-bot 锁。
  it('runs the credential purge/copy only after the final cold-spawn decision', () => {
    const decision = worker.indexOf('let willReattachPersistent = selectedBackend.isReattach === true;');
    const stampGate = worker.indexOf('readCredentialSourceStamp(', decision);
    const call = worker.indexOf('provisionClaudeCredentialSourceForColdSpawn({', stampGate);
    const stampWrite = worker.indexOf('writeCredentialSourceStamp(', call);
    expect(decision).toBeGreaterThan(-1);
    expect(stampGate).toBeGreaterThan(decision);
    expect(call).toBeGreaterThan(stampGate);
    expect(stampWrite).toBeGreaterThan(call);

    const end = worker.indexOf('});', call);
    const args = worker.slice(call, end);
    expect(args).toContain('willReattachPersistent,');
    expect(args).toContain('sourceFiles: credentialSourceFiles');
    expect(args).toContain('state: credentialSourcePreflight!.state');
    expect(args).toContain('sourceDir: credentialSourceDir!');
    expect(args).toContain('sandboxRequested,');
    expect(args).toContain('stripRefreshTokenInCopy: assistantUserHomeDir !== undefined');
    const lock = "join(config.session.dataDir, 'credentials-source', `${cfg.larkAppId}.provision`)";
    expect(args).toContain(`provisionLock: ${lock}`);

    // General BOT_HOME provisioning still uses that same lock, but the new
    // cold-only stage cannot run inside its earlier closure.
    const start = worker.indexOf('const provisionBotHome = (): void => {');
    const locked = worker.indexOf('withFileLockSync(provisionLock, provisionBotHome)', start);
    expect(worker.slice(start, locked)).toContain(lock);
    expect(call).toBeGreaterThan(locked);
    const spawn = worker.indexOf('backend.spawn(spawnBin, spawnArgs, {', call);
    expect(spawn).toBeGreaterThan(call);
    expect(worker.slice(spawn, worker.indexOf('});', spawn))).toContain(
      '...(credentialSourceFiles ? { expectedReattach: willReattachPersistent } : {})',
    );
    expect(worker).toMatch(/const canonicalizeForSandbox = \(p: string\) => \{\s*if \(!sandboxRequested\) return p;/);
  });
});
