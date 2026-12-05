import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const pool = readFileSync(new URL('../src/core/worker-pool.ts', import.meta.url), 'utf8');

describe('credentialsSourceDir daemon → worker cold-spawn wiring', () => {
  // 源码结构护栏(K2)：credentialsSourceDir 是「一台机器多账号」的凭据隔离，设计上 fail-closed、
  // 绝不回退共享登录（bfada7e10，docs/file-sandbox.md）。检查散在 worker.ts 冷启动巨型闭包与
  // worker-pool 的 initMsg 组装里，没有可调用的 seam（纯判定 planCredentialSource /
  // readCredentialSource 已由 test/cli-credential-source.test.ts 行为覆盖），只能钉住：daemon 把
  // 字段送进 init、计划先于任何 provisioning 且 refuse / 来源不可读即抛、共享登录 seed 被抑制、
  // 拷贝与「无残留认证覆盖」复查都在 per-bot 锁内且复查失败即抛。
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
    const order = [
      body.indexOf('provisionIsolatedBotHome('),
      body.indexOf('Object.entries(credentialSourceFiles)'),
      body.search(/if \(overrides\.length\)\s*\{\s*throw\b/),
    ];
    expect(order.every(i => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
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
  // 源码结构护栏(K2)：macOS 上非沙箱 claude 会把凭证文件搬进钥匙串并优先读它，冷启动只覆盖文件
  // 不换号（旧号 / 已轮换的 RT → Login expired）。清钥匙串必须只对非沙箱生效、在 per-bot 锁内、
  // 先于写入凭证文件，且 key 必须与传给子进程的 CLAUDE_CONFIG_DIR 同值（非沙箱不 realpath）。
  // 判定在 worker.ts 冷启动闭包里无 seam；purge 本身由 cli-credential-source.test.ts 行为覆盖。
  it('drops the unsandboxed keychain login before copying the source credential', () => {
    const start = worker.indexOf('const provisionBotHome = (): void => {');
    const locked = worker.indexOf('withFileLockSync(provisionLock, provisionBotHome)', start);
    const body = worker.slice(start, locked);
    const purge = body.indexOf('purgeClaudeKeychainCredential(claudeDataDir, {');
    expect(purge).toBeGreaterThan(-1);
    expect(purge).toBeLessThan(body.indexOf('Object.entries(credentialSourceFiles)'));
    // 钥匙串条目按子进程的 $USER 归档（per-bot env 可覆盖），按它挑要保留的那条。
    expect(body).toMatch(/const childUser = typeof cfg\.env\?\.USER === 'string'/);
    expect(body).toMatch(/cfg\.envUnset\?\.includes\('USER'\)/);
    const gate = body.lastIndexOf('if (!sandboxRequested) {', purge);
    expect(gate).toBeGreaterThan(-1);
    expect(body.slice(gate, purge)).not.toMatch(/\n {8}\}\n/); // still inside that block
    // 删不掉一个确实存在的条目 = 旧登录仍可能生效 → 拒启（在写完文件之后、无残留覆盖复查之前，
    // 免得已读出的 mcpOAuth 随部分删除丢失）；只有钥匙串读不了（CLI 同样读不了）才放行。
    expect(body).toMatch(/if \(!purge\.unreachable\)\s*\{\s*keychainRefusal =/);
    const refuse = body.indexOf('if (keychainRefusal) throw');
    expect(refuse).toBeGreaterThan(body.indexOf('Object.entries(credentialSourceFiles)'));
    expect(refuse).toBeLessThan(body.search(/if \(overrides\.length\)/));
    // 非账号字段（mcpOAuth 等）从现有文件 + 钥匙串条目带回写入的凭证文件：兄弟会话 reattach 时
    // 条目已被前一次清掉，只剩文件里有。
    expect(body).toMatch(/nonAccountClaudeCredentialKeys\(current\)/);
    expect(body).toMatch(/purge\.preserved/);
    expect(body).toMatch(/mergePreservedClaudeCredentialKeys\(raw, keychainPreserved\)/);
    expect(worker).toMatch(/const canonicalizeForSandbox = \(p: string\) => \{\s*if \(!sandboxRequested\) return p;/);
  });
});
