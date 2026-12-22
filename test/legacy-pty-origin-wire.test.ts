import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 源码结构护栏(K4)：legacy-pty 迁移来源横跨 daemon 解析 → init IPC → worker
// 消费。init 对象在 forkWorker 的超大函数内联构造，没有可单测的行为 seam；
// 真实集成测试只手工注入 flag，无法发现 worker-pool 漏传。本护栏钉住这条 wire
// 契约，摘掉任一环节（resolver 取值 / init 透传 / worker 消费）都会变红。
describe('legacy-pty origin wire contract', () => {
  const poolSrc = readFileSync(join(process.cwd(), 'src/core/worker-pool.ts'), 'utf8');
  const workerSrc = readFileSync(join(process.cwd(), 'src/worker.ts'), 'utf8');

  it('derives the origin from the paired precedence resolver, not an OR across sources', () => {
    expect(poolSrc).toMatch(/resolvePairedSpawnWithOrigin\(\s*agentCfg\.cliId,/);
    expect(poolSrc).toMatch(/const legacyPtyBackend = spawnBackend\.legacyPty;/);
  });

  it('persists the marker in the same provisional session stamp write (crash window)', () => {
    // A crash between the provisional hc write and the worker target ACK must not
    // leave a marker-less hc stamp that outranks the still-legacy Bot source.
    expect(poolSrc).toMatch(
      /if \(legacyPtyBackend && !isRemoteBackendType\(resolvedBackendType\)\) \{\s*ds\.session\.backendTypeMigratedFrom = 'pty';\s*\}/,
    );
  });

  it('passes the origin into the worker init payload', () => {
    expect(poolSrc).toMatch(/\.\.\.\(legacyPtyBackend \? \{ legacyPtyBackend: true as const \} : \{\}\)/);
  });

  it('worker honors the propagated flag for the OSC-CLI tmux redirect', () => {
    expect(workerSrc).toMatch(/cfg\.legacyPtyBackend === true/);
    expect(workerSrc).toContain('Legacy pty configuration requires reliable hidden OSC delivery');
  });
});
