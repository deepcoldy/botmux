import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// 源码结构护栏(K4)：scratch #5410 兼容别名的 worker→reattach-gate 交接埋在
// 巨型 spawnCliBody 闭包里，无法廉价地整体执行；纯函数契约已由
// read-isolation 测试经真实 isolatedPaneReattachSafe 验证。这里只钉一个机器
// 可校验的一致性：闸门选项必须经 isolationReattachPolicyDigestFields 传入
// 完整 digestSet（含 additional），删掉别名交接会立即变红。
describe('worker reattach digest alias wiring (K4)', () => {
  it('passes the full digest set through the helper at the marker reattach gate', () => {
    const worker = readFileSync(join(repoRoot, 'src', 'worker.ts'), 'utf8');
    const start = worker.indexOf('const isolationMarkerMatches');
    const end = worker.indexOf('const relayReattach = decideSandboxPaneRelayReattachSafety({');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const gateBlock = worker.slice(start, end);
    expect(gateBlock).toContain('isolatedPaneReattachSafe(marker');
    expect(gateBlock).toContain('...isolationReattachPolicyDigestFields({');
    expect(gateBlock).toMatch(/digestSet:\s*darwinIsolationPolicyDigestSet/);
  });
});
