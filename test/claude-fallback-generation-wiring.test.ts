/**
 * Production wiring guards for the Claude model-fallback live-proof fence.
 *
 * The deep spawn / crash-retry lifecycle lives in worker.ts closure functions
 * that cannot be imported without starting the IPC loop and are not seam-able
 * into behaviour tests. The state-machine semantics are covered behaviourally
 * in claude-effort-dropdown-after-restart.test.ts; these K3 tripwires pin the
 * two production接线 that, if removed, silently reintroduce the permanent empty
 * Effort dropdown (#5087) on a bypassed respawn.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');

/** Body of a top-level `function name(` up to the next top-level declaration. */
function topLevelFunction(name: string): string {
  const syncStart = source.indexOf(`\nfunction ${name}(`);
  const asyncStart = source.indexOf(`\nasync function ${name}(`);
  const start = syncStart >= 0 ? syncStart : asyncStart;
  expect(start, name).toBeGreaterThanOrEqual(0);
  const next = /\n(?:export )?(?:async )?(?:function|type|interface|class|const|let) /g;
  next.lastIndex = start + 1;
  const end = next.exec(source)?.index ?? source.length;
  return source.slice(start, end);
}

describe('Claude fallback live-proof generation wiring', () => {
  // 源码结构护栏(K3)：每次 spawn 都是新 CLI 进程；crash-loop 停车后下条消息的直
  // spawnCli 重试不经过 killCli/stopBridgeWatcher。若 spawnCliBody 不 reset
  // modelFallbackTracker，旧代已 live-confirmed 的去重状态会吞掉新代首条同模型
  // 证明，statuslineActiveModelStale 永久为 true、Effort 下拉永久为空（#5087）。
  it('every spawn body resets the model-fallback tracker for the new generation', () => {
    expect(topLevelFunction('spawnCliBody')).toMatch(/modelFallbackTracker\.reset\(\)/);
  });

  // 源码结构护栏(K3)：crash-diagnostic 直 spawn 前必须先停旧 bridge watcher，否则
  // startBridgeWatcher 再装一个 watcher/timer，旧 transcript 事件混入新代且重复 drain。
  it('crash-diagnostic retry tears down the bridge watcher before direct respawn', () => {
    const anchor = source.indexOf("Message received after crash-loop stop; retrying CLI start");
    expect(anchor).toBeGreaterThanOrEqual(0);
    const window = source.slice(anchor, anchor + 900);
    const stopIdx = window.indexOf('stopBridgeWatcher()');
    const spawnIdx = window.indexOf('await spawnCli(restartCfg)');
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(spawnIdx).toBeGreaterThan(stopIdx);
  });

  // 源码结构护栏(K3)：live-proof 地板必须来自可信的 generation/进程边界
  // （proofFloorMs），不能用 watcher attach 时刻的 Date.now()——CLI 可能在
  // spawn 后、attach 前已写出首答，attach 地板会把这条真实首证明挡掉且 offset
  // 已前进、无法恢复。
  it('startBridgeWatcher floors at the supplied generation boundary, not attach time', () => {
    const start = topLevelFunction('startBridgeWatcher');
    expect(start).toMatch(/proofFloorMs/);
    expect(start).not.toMatch(/advanceLiveProofFloor\(Math\.max\(opts\?\.liveCliStartedAtMs \?\? 0, Date\.now\(\)\)\)/);
    const spawn = topLevelFunction('spawnCliBody');
    expect(spawn).toMatch(/proofFloorMs:\s*liveCliStartedAtMs \?\? spawnStartedAtMs/);
  });
});
