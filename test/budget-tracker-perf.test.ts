import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const counters = vi.hoisted(() => ({
  readdirPaths: [] as string[],
  statPaths: [] as string[],
  openPaths: [] as string[],
  atomicWriteTargets: [] as string[],
  reset() {
    this.readdirPaths.length = 0;
    this.statPaths.length = 0;
    this.openPaths.length = 0;
    this.atomicWriteTargets.length = 0;
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      counters.readdirPaths.push(String(args[0]));
      return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdirSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      counters.statPaths.push(String(args[0]));
      return (actual.statSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.statSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      counters.openPaths.push(String(args[0]));
      return (actual.openSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.openSync,
  };
});

vi.mock('../src/utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: ((...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      counters.atomicWriteTargets.push(String(args[0]));
      return actual.atomicWriteFileSync(...args);
    }) as typeof actual.atomicWriteFileSync,
  };
});

vi.mock('../src/utils/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  trackBudgetSpend,
  getBudgetStatus,
  isBudgetHardStopped,
  _resetBudgetTrackerForTest,
  type BudgetConfig,
} from '../src/services/budget-tracker.js';

const AUG_25 = new Date('2026-08-25T10:00:00Z');
const SEP_02 = new Date('2026-09-02T10:00:00Z');

function budget(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
  return { monthlyCny: 100, alertThresholdPercent: [80], hardStop: false, ...overrides };
}

function stateFile(dir: string, appId = 'cli_a'): string {
  return join(dir, `budget-state-${appId}.json`);
}

function ledgerRow(recordId: string, larkAppId: string, costCny: number): string {
  return JSON.stringify({ recordId, larkAppId, costCny }) + '\n';
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'budget-tracker-perf-'));
  _resetBudgetTrackerForTest();
  counters.reset();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('budget-tracker 无变更去双写与持久化收敛', () => {
  it('reconcile 重建新记录后 trackBudgetSpend 仅执行 1 次原子落盘而非双写', () => {
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');
    const cfg = budget({ monthlyCny: 100, alertThresholdPercent: [80] });

    // 首次建账（state 文件尚不存在）：rebuild + track 合并为 1 次原子写
    writeFileSync(todayPath, ledgerRow('r1', 'cli_a', 30));
    counters.reset();
    expect(trackBudgetSpend('cli_a', 30, { now: AUG_25, ledgerDir: dir, budget: cfg, recordId: 'r1', occurredAt: AUG_25 }))
      .toBeNull();
    expect(counters.atomicWriteTargets).toHaveLength(1);
    expect(JSON.parse(readFileSync(stateFile(dir), 'utf8')).spentCny).toBe(30);

    // 后续追加新记录并越过 80% 阈值：reconcile + alertedThresholds 合并为 1 次原子写
    appendFileSync(todayPath, ledgerRow('r2', 'cli_a', 55));
    counters.reset();
    const alert = trackBudgetSpend('cli_a', 55, { now: AUG_25, ledgerDir: dir, budget: cfg, recordId: 'r2', occurredAt: AUG_25 });
    expect(alert).toMatchObject({ threshold: 80, spentCny: 85 });
    expect(counters.atomicWriteTargets).toHaveLength(1);
    expect(JSON.parse(readFileSync(stateFile(dir), 'utf8'))).toMatchObject({
      spentCny: 85,
      alertedThresholds: [80],
    });
  });

  it('状态已同步且无新阈值触发时，重复 trackBudgetSpend 触发 0 次原子写且不改文件 inode', () => {
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');
    const cfg = budget({ monthlyCny: 100, alertThresholdPercent: [80] });

    writeFileSync(todayPath, ledgerRow('r1', 'cli_a', 40));
    // 先由 getBudgetStatus 完成对账落盘
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })?.spentCny).toBe(40);
    const inoBefore = statSync(stateFile(dir)).ino;

    counters.reset();
    expect(trackBudgetSpend('cli_a', 40, { now: AUG_25, ledgerDir: dir, budget: cfg, recordId: 'r1', occurredAt: AUG_25 }))
      .toBeNull();
    expect(counters.atomicWriteTargets).toHaveLength(0);
    expect(statSync(stateFile(dir)).ino).toBe(inoBefore);

    // 无 recordId 的 0 金额空调用同样不触发冗余落盘
    expect(trackBudgetSpend('cli_a', 0, { now: AUG_25, ledgerDir: dir, budget: cfg })).toBeNull();
    expect(counters.atomicWriteTargets).toHaveLength(0);
    expect(statSync(stateFile(dir)).ino).toBe(inoBefore);
  });

  it('getBudgetStatus 先对账跨线后，trackBudgetSpend 仍补发告警并落盘一次，重复投递不重发不重盘', () => {
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');
    const cfg = budget({ monthlyCny: 100, alertThresholdPercent: [50, 80] });

    writeFileSync(todayPath, ledgerRow('r1', 'cli_a', 85));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })?.spentCny).toBe(85);

    // 首次 trackBudgetSpend：spentCny 未变但 alertedThresholds 由 [] -> [50, 80]，必须落盘 1 次并告警
    counters.reset();
    const alert = trackBudgetSpend('cli_a', 85, { now: AUG_25, ledgerDir: dir, budget: cfg, recordId: 'r1', occurredAt: AUG_25 });
    expect(alert).toMatchObject({ threshold: 80, spentCny: 85 });
    expect(counters.atomicWriteTargets).toHaveLength(1);

    // 再次投递相同 recordId：无任何状态变化 -> 0 次写盘，不重复告警
    counters.reset();
    expect(trackBudgetSpend('cli_a', 85, { now: AUG_25, ledgerDir: dir, budget: cfg, recordId: 'r1', occurredAt: AUG_25 }))
      .toBeNull();
    expect(counters.atomicWriteTargets).toHaveLength(0);
  });
});

describe('budget-tracker 目录扫盘与历史日文件 stat 收敛', () => {
  function seedMonthFiles(days: number): void {
    for (let d = 1; d <= days; d++) {
      const day = String(d).padStart(2, '0');
      writeFileSync(
        join(dir, `usage-2026-08-${day}.jsonl`),
        ledgerRow(`hist-${day}`, 'cli_a', 1),
      );
    }
    writeFileSync(join(dir, 'usage-2026-08-25.jsonl'), ledgerRow('today-1', 'cli_a', 5));
  }

  it('高频读取命中缓存时不再重复 readdirSync 且跳过历史非当日文件 statSync', () => {
    seedMonthFiles(20);
    const cfg = budget({ monthlyCny: 100, hardStop: true });

    counters.reset();
    for (let i = 0; i < 30; i++) {
      expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })?.spentCny).toBe(25);
      expect(isBudgetHardStopped('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })).toBe(false);
    }

    const dirReaddirs = counters.readdirPaths.filter((p) => p === dir);
    const historicalStats = counters.statPaths.filter((p) => /usage-2026-08-(?:0\d|1\d|20)\.jsonl$/.test(p));
    const todayStats = counters.statPaths.filter((p) => p.endsWith('usage-2026-08-25.jsonl'));

    // 60 次高频调用仅扫盘 1 次；20 个历史文件仅各 stat 1 次；当日文件保持每次实时校验
    expect(dirReaddirs).toHaveLength(1);
    expect(historicalStats).toHaveLength(20);
    expect(todayStats).toHaveLength(60);
  });

  it('高频当日追加 + trackBudgetSpend 突发写入不因自身 persistState 触发重复扫盘与历史重 stat', () => {
    seedMonthFiles(20);
    const cfg = budget({ monthlyCny: 500, alertThresholdPercent: [80] });
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');

    // 先冷启动对齐一次
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })?.spentCny).toBe(25);

    counters.reset();
    for (let i = 1; i <= 10; i++) {
      appendFileSync(todayPath, ledgerRow(`burst-${i}`, 'cli_a', 2));
      expect(trackBudgetSpend('cli_a', 2, {
        now: AUG_25,
        ledgerDir: dir,
        budget: cfg,
        recordId: `burst-${i}`,
        occurredAt: AUG_25,
      })).toBeNull();
    }

    const dirReaddirs = counters.readdirPaths.filter((p) => p === dir);
    const historicalStats = counters.statPaths.filter((p) => /usage-2026-08-(?:0\d|1\d|20)\.jsonl$/.test(p));

    expect(dirReaddirs).toHaveLength(0);
    expect(historicalStats).toHaveLength(0);
    expect(counters.atomicWriteTargets).toHaveLength(10);
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })?.spentCny).toBe(45);
  });

  it('冷启动 state.ledgerStamp 未变更时短路跳过 JSONL 重读', () => {
    seedMonthFiles(5);
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);

    // 模拟进程重启后冷缓存
    _resetBudgetTrackerForTest();
    counters.reset();

    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);
    const jsonlOpens = counters.openPaths.filter((p) => p.endsWith('.jsonl'));
    expect(jsonlOpens).toHaveLength(0);
  });
});

describe('budget-tracker 外部写入、历史对账与跨月正确性', () => {
  it('外部进程向当日 ledger 文件追加记录时立即感知，不受缓存延迟影响', () => {
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');
    writeFileSync(todayPath, ledgerRow('r1', 'cli_a', 10));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);

    // 同一时刻（无时间推进、无缓存清理）外部直接追加当日文件
    appendFileSync(todayPath, ledgerRow('r2', 'cli_a', 25));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(35);
  });

  it('初始无当日文件时，外部新建当日 ledger 文件立即被探测并计入', () => {
    writeFileSync(join(dir, 'usage-2026-08-10.jsonl'), ledgerRow('h1', 'cli_a', 10));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);

    // 新建当日文件（即使粗粒度目录 mtime 未变化，主动探测也会立刻发现）
    writeFileSync(join(dir, 'usage-2026-08-25.jsonl'), ledgerRow('t1', 'cli_a', 15));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(25);
  });

  it('外部新增历史日 ledger 文件时准确对账', () => {
    writeFileSync(join(dir, 'usage-2026-08-10.jsonl'), ledgerRow('h1', 'cli_a', 10));
    // 将目录 mtime 回拨 2s，避免 Linux 粗粒度 mtime 同 tick 干扰新文件 mtime 变化
    const past = new Date(Date.now() - 2_000);
    utimesSync(dir, past, past);
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);

    writeFileSync(join(dir, 'usage-2026-08-12.jsonl'), ledgerRow('h2', 'cli_a', 20));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(30);
  });

  it('外部向已有历史日文件追加记录：通过 occurredAt 立即感知，静默追加在窗口刷新后准确对账', () => {
    const histPath = join(dir, 'usage-2026-08-10.jsonl');
    const histDate = new Date('2026-08-10T08:00:00Z');
    writeFileSync(histPath, ledgerRow('h1', 'cli_a', 10));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);

    // 路径 1：迟到记录带 occurredAt 指向历史日文件 -> 立即穿透历史缓存并精确对账
    appendFileSync(histPath, ledgerRow('h2', 'cli_a', 15));
    trackBudgetSpend('cli_a', 15, {
      now: AUG_25,
      ledgerDir: dir,
      recordId: 'h2',
      occurredAt: histDate,
    });
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(25);

    // 路径 2：纯静默外部追加历史日文件（无 occurredAt、无目录变更）-> 时间窗口刷新后准确合入
    appendFileSync(histPath, ledgerRow('h3', 'cli_a', 12));
    const later = new Date(AUG_25.getTime() + 31_000);
    expect(getBudgetStatus('cli_a', { now: later, ledgerDir: dir })?.spentCny).toBe(37);
  });

  it('跨月切换正确归零且阈值告警不漏不重、不泄露上月状态', () => {
    const cfg = budget({ monthlyCny: 100, alertThresholdPercent: [50, 80], hardStop: true });

    // 8 月消费 100 触发 100% 告警与 hardStop
    writeFileSync(join(dir, 'usage-2026-08-25.jsonl'), ledgerRow('aug-1', 'cli_a', 100));
    const augAlert = trackBudgetSpend('cli_a', 100, {
      now: AUG_25,
      ledgerDir: dir,
      budget: cfg,
      recordId: 'aug-1',
      occurredAt: AUG_25,
    });
    expect(augAlert).toMatchObject({ month: '2026-08', threshold: 100, hardStop: true });
    expect(isBudgetHardStopped('cli_a', { now: AUG_25, ledgerDir: dir, budget: cfg })).toBe(true);

    // 切到 9 月：立即归零、hardStop 解除，8 月文件不再计入
    expect(getBudgetStatus('cli_a', { now: SEP_02, ledgerDir: dir, budget: cfg }))
      .toEqual({ month: '2026-09', spentCny: 0, monthlyCny: 100, percent: 0, hardStop: true });
    expect(isBudgetHardStopped('cli_a', { now: SEP_02, ledgerDir: dir, budget: cfg })).toBe(false);

    // 9 月首次写入 60 -> 触发 50% 告警（不漏报），单次写盘
    writeFileSync(join(dir, 'usage-2026-09-02.jsonl'), ledgerRow('sep-1', 'cli_a', 60));
    counters.reset();
    const sepAlert1 = trackBudgetSpend('cli_a', 60, {
      now: SEP_02,
      ledgerDir: dir,
      budget: cfg,
      recordId: 'sep-1',
      occurredAt: SEP_02,
    });
    expect(sepAlert1).toMatchObject({ month: '2026-09', threshold: 50, spentCny: 60 });
    expect(counters.atomicWriteTargets).toHaveLength(1);

    // 9 月再追加 10（总计 70，仍在 50~80 区间）-> 不重报，单次写盘
    appendFileSync(join(dir, 'usage-2026-09-02.jsonl'), ledgerRow('sep-2', 'cli_a', 10));
    counters.reset();
    expect(trackBudgetSpend('cli_a', 10, {
      now: SEP_02,
      ledgerDir: dir,
      budget: cfg,
      recordId: 'sep-2',
      occurredAt: SEP_02,
    })).toBeNull();
    expect(counters.atomicWriteTargets).toHaveLength(1);
    expect(getBudgetStatus('cli_a', { now: SEP_02, ledgerDir: dir, budget: cfg })?.spentCny).toBe(70);
  });

  it('缓存的 ledger 文件被外部删除后能够优雅重扫而不抛错', () => {
    const histPath = join(dir, 'usage-2026-08-10.jsonl');
    const todayPath = join(dir, 'usage-2026-08-25.jsonl');
    writeFileSync(histPath, ledgerRow('h1', 'cli_a', 10));
    writeFileSync(todayPath, ledgerRow('t1', 'cli_a', 20));
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(30);

    unlinkSync(todayPath);
    expect(getBudgetStatus('cli_a', { now: AUG_25, ledgerDir: dir })?.spentCny).toBe(10);
  });
});
