import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const TEST_DIR = join(tmpdir(), `botmux-lowpri-test-${process.pid}`);
const CONFIG_PATH = join(TEST_DIR, 'low-priority-queue.json');
// 模块在 import 时解析 CONFIG_PATH——env 必须先于动态 import 设置。
process.env.BOTMUX_LOW_PRIORITY_QUEUE_CONFIG = CONFIG_PATH;
const { __testOnly_reset, __testOnly_state, maybeHoldLowPriorityNewTopic, parseEngineMetrics } =
  await import('../src/core/low-priority-queue.js');

beforeAll(() => {
  mkdirSync(TEST_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  delete process.env.BOTMUX_LOW_PRIORITY_QUEUE_CONFIG;
});

function writeConfig(cfg: Record<string, unknown>): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg), 'utf8');
}

describe('parseEngineMetrics', () => {
  it('parses running/waiting gauges', () => {
    const t = [
      '# HELP x',
      'vllm:num_requests_running 12',
      'vllm:num_requests_waiting 3.0',
      'vllm:gpu_cache_usage 0.95',
    ].join('\n');
    expect(parseEngineMetrics(t)).toEqual({ running: 12, waiting: 3 });
  });

  it('missing gauges → 0 (fail-soft)', () => {
    expect(parseEngineMetrics('# nothing\nother 1')).toEqual({ running: 0, waiting: 0 });
  });
});

describe('maybeHoldLowPriorityNewTopic', () => {
  const CFG = {
    enabled: true,
    groupChatIds: ['oc_test_group'],
    saturateRunning: 18,
    saturateWaiting: 3,
    releaseRunning: 10,
    releaseProbes: 1,
    probeIntervalMs: 10,
    maxQueue: 5,
    ack: false,
    releaseBatch: 2,
  };

  it('不饱和/非低优群直接放行（返回 false 且无挂起）', async () => {
    __testOnly_reset();
    writeConfig(CFG);
    const fetchText = async () => 'vllm:num_requests_running 4\nvllm:num_requests_waiting 0';
    const r = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_test_group', chatType: 'group', anchor: 'a1' },
      { fetchText },
    );
    expect(r).toBe(false);
    const r2 = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_other', chatType: 'group', anchor: 'a2' },
      { fetchText },
    );
    expect(r2).toBe(false);
  });

  it('饱和时挂起，压力回落后放行（返回 true）', async () => {
    __testOnly_reset();
    writeConfig(CFG);
    let running = 24;
    const fetchText = async () => `vllm:num_requests_running ${running}\nvllm:num_requests_waiting 5`;
    const p = maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_test_group', chatType: 'group', anchor: 'a1' },
      { fetchText },
    );
    await new Promise(r => setTimeout(r, 20));
    expect(__testOnly_state().held).toBe(1);
    running = 4;
    const r = await p;
    expect(r).toBe(true);
    expect(__testOnly_state().held).toBe(0);
  });

  it('sender 维度：命中 senderOpenIds 且 bot 身份 → 挂起；user 身份永不因 sender 挂起', async () => {
    __testOnly_reset();
    writeConfig({ ...CFG, groupChatIds: [], senderOpenIds: ['ou_bot_zen'] }); // 群名单清空，只靠 sender
    let running = 24;
    const fetchText = async () => `vllm:num_requests_running ${running}\nvllm:num_requests_waiting 5`;
    // user 身份：永不挂起
    const rUser = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_other', chatType: 'group', anchor: 'a0',
        senderOpenId: 'ou_bot_zen', senderType: 'user' },
      { fetchText },
    );
    expect(rUser).toBe(false);
    // bot 身份：挂起→放行
    const p1 = maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_any_group', chatType: 'group', anchor: 'a1',
        senderOpenId: 'ou_bot_zen', senderType: 'app' },
      { fetchText },
    );
    await new Promise(r => setTimeout(r, 20));
    expect(__testOnly_state().held).toBe(1);
    running = 2;
    expect(await p1).toBe(true);
  });

  it('探针全挂 → fail-open 放行', async () => {
    __testOnly_reset();
    writeConfig(CFG);
    const fetchText = async () => {
      throw new Error('probe down');
    };
    const r = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_test_group', chatType: 'group', anchor: 'a1' },
      { fetchText },
    );
    expect(r).toBe(false);
  });

  it('配置禁用 → 永不挂起；p2p 消息永不挂起', async () => {
    __testOnly_reset();
    writeConfig({ ...CFG, enabled: false });
    const fetchText = async () => 'vllm:num_requests_running 24\nvllm:num_requests_waiting 9';
    const r = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_test_group', chatType: 'group', anchor: 'a1' },
      { fetchText },
    );
    expect(r).toBe(false);
    writeConfig(CFG);
    const r2 = await maybeHoldLowPriorityNewTopic(
      { larkAppId: 'app', chatId: 'oc_test_group', chatType: 'p2p', anchor: 'a1' },
      { fetchText },
    );
    expect(r2).toBe(false);
  });
});
