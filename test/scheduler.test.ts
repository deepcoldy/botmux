/**
 * Unit tests for scheduler: parseNaturalSchedule().
 *
 * Covers Chinese natural language time expressions parsed into cron,
 * including daily, weekly, monthly, hourly, minute-based patterns,
 * workday schedules, various time formats, and edge cases.
 *
 * Run:  pnpm vitest run test/scheduler.test.ts
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addTask, parseNaturalSchedule, parseSchedule, computeNextRun, extractDeliveryMode, extractSilentMode, extractScheduleModifiers, planCronRealign, updateTask } from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';

// ─── Helper ──────────────────────────────────────────────────────────────────

/** Shorthand: assert a successful parse returns expected cron + prompt. */
function expectParse(input: string, cron: string, prompt: string) {
  const result = parseNaturalSchedule(input);
  expect(result).not.toBeNull();
  expect(result!.parsed.kind).toBe('cron');
  expect(result!.parsed.expr).toBe(cron);
  expect(result!.prompt).toBe(prompt);
}

// ─── 每天 / 每日 (daily) ─────────────────────────────────────────────────────

describe('Daily schedules (每天/每日)', () => {
  it('每天 with HH:MM colon format', () => {
    expectParse('每天9:00 检查服务状态', '0 9 * * *', '检查服务状态');
  });

  it('每日 with HH:MM colon format', () => {
    // 给我 is stripped but 帮我 remains (regex only removes one leading [给帮]我)
    expectParse('每日17:50给我帮我看看AI新闻', '50 17 * * *', '帮我看看AI新闻');
  });

  it('每天 with full-width colon', () => {
    expectParse('每天17：50 检查状态', '50 17 * * *', '检查状态');
  });

  it('每天 with X点Y分 format', () => {
    expectParse('每天9点30分 发日报', '30 9 * * *', '发日报');
  });

  it('每天 with X点Y (no 分)', () => {
    expectParse('每天9点30 开会提醒', '30 9 * * *', '开会提醒');
  });

  it('每天 with whole hour X点', () => {
    expectParse('每天9点 检查邮件', '0 9 * * *', '检查邮件');
  });

  it('每日 midnight edge case', () => {
    expectParse('每日0:00 清理缓存', '0 0 * * *', '清理缓存');
  });

  it('每天 23:59 end-of-day edge case', () => {
    expectParse('每天23:59 备份数据', '59 23 * * *', '备份数据');
  });
});

// ─── 工作日 (weekday / Mon-Fri) ──────────────────────────────────────────────

describe('Workday schedules (工作日)', () => {
  it('每个工作日 HH:MM', () => {
    expectParse('每个工作日9:00 检查邮件', '0 9 * * 1-5', '检查邮件');
  });

  it('工作日每天 HH:MM', () => {
    expectParse('工作日每天9:00 检查邮件', '0 9 * * 1-5', '检查邮件');
  });

  it('工作日每日 HH:MM', () => {
    expectParse('工作日每日18:00 写日报', '0 18 * * 1-5', '写日报');
  });

  it('每工作日 HH:MM', () => {
    expectParse('每工作日9:30 站会', '30 9 * * 1-5', '站会');
  });
});

// ─── 每周X (weekly) ──────────────────────────────────────────────────────────

describe('Weekly schedules (每周X)', () => {
  it('每周一', () => {
    expectParse('每周一10:30 生成周报', '30 10 * * 1', '生成周报');
  });

  it('每周二', () => {
    expectParse('每周二14:00 代码审查', '0 14 * * 2', '代码审查');
  });

  it('每周三', () => {
    expectParse('每周三9:00 团队会议', '0 9 * * 3', '团队会议');
  });

  it('每周四', () => {
    expectParse('每周四15:00 复盘', '0 15 * * 4', '复盘');
  });

  it('每周五', () => {
    expectParse('每周五17:00 提交周报', '0 17 * * 5', '提交周报');
  });

  it('每周六', () => {
    expectParse('每周六10:00 学习', '0 10 * * 6', '学习');
  });

  it('每周日 (maps to 0)', () => {
    expectParse('每周日8:00 整理', '0 8 * * 0', '整理');
  });

  it('每周天 (alias for 日, maps to 0)', () => {
    expectParse('每周天8:00 整理', '0 8 * * 0', '整理');
  });

  it('weekly with X点Y分 time format', () => {
    expectParse('每周一9点30分 站会提醒', '30 9 * * 1', '站会提醒');
  });
});

// ─── 每月X号 (monthly) ───────────────────────────────────────────────────────

describe('Monthly schedules (每月X号)', () => {
  it('每月1号', () => {
    expectParse('每月1号9:00 生成月报', '0 9 1 * *', '生成月报');
  });

  it('每月15号', () => {
    expectParse('每月15号10:00 发工资提醒', '0 10 15 * *', '发工资提醒');
  });

  it('每月31号 boundary', () => {
    expectParse('每月31号23:59 月末统计', '59 23 31 * *', '月末统计');
  });

  it('每月X日 (日 variant)', () => {
    expectParse('每月5日9:00 检查', '0 9 5 * *', '检查');
  });
});

// ─── 每小时 / 每N小时 (hourly) ──────────────────────────────────────────────

describe('Hourly schedules', () => {
  it('每小时', () => {
    expectParse('每小时 检查服务', '0 * * * *', '检查服务');
  });

  it('每1小时 (same as 每小时)', () => {
    expectParse('每1小时 检查服务', '0 * * * *', '检查服务');
  });

  it('每2小时', () => {
    expectParse('每2小时 巡检', '0 */2 * * *', '巡检');
  });

  it('每6小时', () => {
    expectParse('每6小时 同步数据', '0 */6 * * *', '同步数据');
  });

  it('每12小时', () => {
    expectParse('每12小时 备份', '0 */12 * * *', '备份');
  });
});

// ─── 每N分钟 (minute-based) ──────────────────────────────────────────────────

describe('Minute-based schedules', () => {
  it('每30分钟', () => {
    expectParse('每30分钟 ping', '*/30 * * * *', 'ping');
  });

  it('每5分钟', () => {
    expectParse('每5分钟 健康检查', '*/5 * * * *', '健康检查');
  });

  it('每1分钟', () => {
    expectParse('每1分钟 心跳', '*/1 * * * *', '心跳');
  });

  it('每15分钟', () => {
    expectParse('每15分钟 刷新缓存', '*/15 * * * *', '刷新缓存');
  });
});

// ─── Prompt cleaning (给我/帮我 prefix removal, quote stripping) ─────────────

describe('extractDeliveryMode (新话题 keyword)', () => {
  it('strips leading 新话题 and resolves new-topic', () => {
    expect(extractDeliveryMode('新话题 帮我看AI新闻')).toEqual({ deliver: 'new-topic', prompt: '帮我看AI新闻' });
  });

  it('accepts 每次新话题 variant', () => {
    expect(extractDeliveryMode('每次新话题：生成日报')).toEqual({ deliver: 'new-topic', prompt: '生成日报' });
  });

  it('accepts 新开话题 variant', () => {
    expect(extractDeliveryMode('新开话题 跑构建')).toEqual({ deliver: 'new-topic', prompt: '跑构建' });
  });

  it('accepts 开新话题 (开 before 新)', () => {
    expect(extractDeliveryMode('开新话题 生成日报')).toEqual({ deliver: 'new-topic', prompt: '生成日报' });
  });

  it('accepts 每次开新话题 (Codex P2 missed variant)', () => {
    expect(extractDeliveryMode('每次开新话题 生成日报')).toEqual({ deliver: 'new-topic', prompt: '生成日报' });
  });

  it('accepts 每次开一个新话题 (Codex P2 missed variant)', () => {
    expect(extractDeliveryMode('每次开一个新话题 生成日报')).toEqual({ deliver: 'new-topic', prompt: '生成日报' });
  });

  it('accepts 新开一个话题 variant', () => {
    expect(extractDeliveryMode('新开一个话题 跑构建')).toEqual({ deliver: 'new-topic', prompt: '跑构建' });
  });

  it('accepts 每天/每日 prefix variants', () => {
    expect(extractDeliveryMode('每天新话题 早报')).toEqual({ deliver: 'new-topic', prompt: '早报' });
    expect(extractDeliveryMode('每日开新话题 晚报')).toEqual({ deliver: 'new-topic', prompt: '晚报' });
  });

  it('does NOT match 新闻话题 (新 not immediately tied to 话题)', () => {
    expect(extractDeliveryMode('新闻话题汇总')).toEqual({ deliver: 'origin', prompt: '新闻话题汇总' });
  });

  it('accepts english new-topic / new topic', () => {
    expect(extractDeliveryMode('new-topic: daily report')).toEqual({ deliver: 'new-topic', prompt: 'daily report' });
    expect(extractDeliveryMode('new topic - run build')).toEqual({ deliver: 'new-topic', prompt: 'run build' });
  });

  it('accepts the new group-top-level wording while keeping the compatibility token', () => {
    expect(extractDeliveryMode('群消息顶层 执行日报')).toEqual({ deliver: 'new-topic', prompt: '执行日报' });
    expect(extractDeliveryMode('群顶层运行：检查服务')).toEqual({ deliver: 'new-topic', prompt: '检查服务' });
    expect(extractDeliveryMode('top-level: run build')).toEqual({ deliver: 'new-topic', prompt: 'run build' });
  });

  it('leaves normal prompt as origin, unchanged', () => {
    expect(extractDeliveryMode('帮我看AI新闻')).toEqual({ deliver: 'origin', prompt: '帮我看AI新闻' });
  });

  it('does not treat a prompt that merely mentions 话题 mid-sentence as new-topic', () => {
    expect(extractDeliveryMode('总结这个话题的讨论')).toEqual({ deliver: 'origin', prompt: '总结这个话题的讨论' });
  });

  it('keyword with nothing after it stays origin (degenerate)', () => {
    expect(extractDeliveryMode('新话题')).toEqual({ deliver: 'origin', prompt: '新话题' });
  });
});

describe('extractSilentMode (静默 keyword)', () => {
  it('strips leading 静默 and resolves silent', () => {
    expect(extractSilentMode('静默 检查服务状态，挂了才报警')).toEqual({ silent: true, prompt: '检查服务状态，挂了才报警' });
  });

  it('accepts 静默执行 / 静默运行 variants', () => {
    expect(extractSilentMode('静默执行 检查构建')).toEqual({ silent: true, prompt: '检查构建' });
    expect(extractSilentMode('静默运行：ping 服务')).toEqual({ silent: true, prompt: 'ping 服务' });
  });

  it('accepts 悄悄 variant and punctuation separators', () => {
    expect(extractSilentMode('悄悄，看看磁盘水位')).toEqual({ silent: true, prompt: '看看磁盘水位' });
  });

  it('accepts english silent / silently', () => {
    expect(extractSilentMode('silent: check the service')).toEqual({ silent: true, prompt: 'check the service' });
    expect(extractSilentMode('silently - poll CI status')).toEqual({ silent: true, prompt: 'poll CI status' });
  });

  it('does NOT match 静默 glued into a longer phrase without separator', () => {
    expect(extractSilentMode('静默模式下测试应用')).toEqual({ silent: false, prompt: '静默模式下测试应用' });
  });

  it('does not treat mid-sentence 静默 as the keyword', () => {
    expect(extractSilentMode('检查服务是否静默失败')).toEqual({ silent: false, prompt: '检查服务是否静默失败' });
  });

  it('keyword with nothing after it stays non-silent (degenerate)', () => {
    expect(extractSilentMode('静默')).toEqual({ silent: false, prompt: '静默' });
  });
});

describe('extractScheduleModifiers (combined keywords)', () => {
  it('plain prompt: no modifiers', () => {
    expect(extractScheduleModifiers('帮我看AI新闻')).toEqual({ deliver: 'origin', silent: false, prompt: '帮我看AI新闻' });
  });

  it('silent only', () => {
    expect(extractScheduleModifiers('静默 检查服务')).toEqual({ deliver: 'origin', silent: true, prompt: '检查服务' });
  });

  it('new-topic only', () => {
    expect(extractScheduleModifiers('新话题 生成日报')).toEqual({
      deliver: 'new-topic',
      executionPosition: 'new-topic',
      silent: false,
      prompt: '生成日报',
    });
  });

  it('both keywords, either order (conflict is rejected by callers)', () => {
    const expected = {
      deliver: 'new-topic' as const,
      executionPosition: 'new-topic' as const,
      silent: true,
      prompt: '检查服务',
    };
    expect(extractScheduleModifiers('静默 新话题 检查服务')).toEqual(expected);
    expect(extractScheduleModifiers('新话题 静默 检查服务')).toEqual(expected);
  });

  it('distinguishes group top-level from a fresh topic', () => {
    expect(extractScheduleModifiers('群消息顶层 执行日报')).toEqual({
      deliver: 'new-topic',
      executionPosition: 'top-level',
      silent: false,
      prompt: '执行日报',
    });
  });
});

describe('extractScheduleModifiers (dedicated task-topic keyword)', () => {
  it('strips leading 独立话题 / 专属话题 and resolves the task position', () => {
    expect(extractScheduleModifiers('独立话题 检查服务状态')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: '检查服务状态',
    });
    expect(extractScheduleModifiers('每次专属话题：生成日报')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: '生成日报',
    });
    expect(extractScheduleModifiers('每日独立的话题 跑构建')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: '跑构建',
    });
  });

  it('accepts english dedicated/task/own topic wording and keeps deliver origin', () => {
    expect(extractScheduleModifiers('dedicated topic: check the queue')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: 'check the queue',
    });
    expect(extractScheduleModifiers('task topic - run build')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: 'run build',
    });
    expect(extractScheduleModifiers('own topic: poll CI status')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: 'poll CI status',
    });
    expect(extractScheduleModifiers('every run in its own topic: send the digest')).toEqual({
      deliver: 'origin',
      executionPosition: 'task',
      silent: false,
      prompt: 'send the digest',
    });
  });

  it('combines with silent in either order (task position supports silent lazy materialization)', () => {
    const expected = {
      deliver: 'origin' as const,
      executionPosition: 'task' as const,
      silent: true,
      prompt: '检查服务',
    };
    expect(extractScheduleModifiers('静默 独立话题 检查服务')).toEqual(expected);
    expect(extractScheduleModifiers('专属话题 静默 检查服务')).toEqual(expected);
  });

  it('does not confuse the new-topic keyword with the task keyword', () => {
    expect(extractScheduleModifiers('新话题 生成日报').executionPosition).toBe('new-topic');
    expect(extractScheduleModifiers('独立话题 生成日报').executionPosition).toBe('task');
    // 独立新话题 matches neither leading pattern — prompt stays untouched.
    expect(extractScheduleModifiers('独立新话题汇总')).toEqual({
      deliver: 'origin',
      silent: false,
      prompt: '独立新话题汇总',
    });
  });

  it('task keyword with nothing after it is a no-op (degenerate)', () => {
    expect(extractScheduleModifiers('独立话题')).toEqual({
      deliver: 'origin',
      silent: false,
      prompt: '独立话题',
    });
  });
});

describe('Multiline /schedule instructions', () => {
  it.each([
    '工作日每天9:30', '每日17：50', '每周一9点', '每月1号9点30分',
    '每小时', '每2小时', '每30分钟', '30分钟后', '2小时后', '明天9:00',
  ])('keeps instructions after the first line for %s', (rule) => {
    const prompt = '检查服务状态\n\n  仅在异常时通知\n  附上失败原因';
    const result = parseNaturalSchedule(`${rule} 帮我${prompt}`);
    expect(result?.prompt).toBe(prompt);
    expect(result?.name).toBe('检查服务状态');
  });

  it('keeps line breaks between modifiers and the instruction', () => {
    const result = parseNaturalSchedule('每30分钟 静默\r\n独立话题 检查服务\r\n只在异常时通知');
    expect(result?.parsed.expr).toBe('*/30 * * * *');
    expect(extractScheduleModifiers(result!.prompt)).toMatchObject({
      silent: true, executionPosition: 'task', prompt: '检查服务\r\n只在异常时通知',
    });
  });

  it('keeps a task body that starts on the next line and still rejects a missing body', () => {
    expectParse('每天9:00\n汇总周报\n不要发送原文', '0 9 * * *', '汇总周报\n不要发送原文');
    expect(parseNaturalSchedule('每天9:00\n  ')).toBeNull();
  });

  it('keeps quotes on separate instruction lines', () => {
    const prompt = '「检查主服务」\n「检查备用服务」';
    expectParse(`每天9:00 ${prompt}`, '0 9 * * *', prompt);
  });

  it('keeps English prompts intact and their generated names on one line', () => {
    const prompt = 'Check health.\nNotify only on failures.';
    expect(parseNaturalSchedule(`daily at 9am ${prompt}`)).toMatchObject({ prompt, name: 'Check health.' });
  });
});

describe('Prompt cleaning', () => {
  it('removes 给我 prefix', () => {
    expectParse('每天9:00 给我查看状态', '0 9 * * *', '查看状态');
  });

  it('removes 帮我 prefix', () => {
    expectParse('每天9:00 帮我检查日志', '0 9 * * *', '检查日志');
  });

  it('removes 给我帮我 combined prefix (from regex)', () => {
    // The regex removes leading 给我 or 帮我. "给我帮我看看" -> first removes "给我" -> "帮我看看" stays.
    // Actually the regex is /^[给帮]我\s*/ which matches one of 给我 or 帮我 at the start.
    const result = parseNaturalSchedule('每天9:00 给我 看看新闻');
    expect(result).not.toBeNull();
    expect(result!.prompt).toBe('看看新闻');
  });

  it('strips surrounding double quotes', () => {
    expectParse('每天9:00 "检查服务"', '0 9 * * *', '检查服务');
  });

  it('strips surrounding single quotes', () => {
    expectParse("每天9:00 '检查服务'", '0 9 * * *', '检查服务');
  });

  it('strips surrounding Chinese quotes 「」', () => {
    expectParse('每天9:00 「检查服务」', '0 9 * * *', '检查服务');
  });

  it('does NOT strip curly double quotes \u201c\u201d (not in regex)', () => {
    // The regex only handles ASCII quotes and 「」, not Unicode curly quotes
    expectParse('每天9:00 \u201c检查服务\u201d', '0 9 * * *', '\u201c检查服务\u201d');
  });

  it('does NOT strip curly single quotes \u2018\u2019 (not in regex)', () => {
    expectParse('每天9:00 \u2018检查服务\u2019', '0 9 * * *', '\u2018检查服务\u2019');
  });
});

// ─── Auto-generated name ─────────────────────────────────────────────────────

describe('Auto-generated name', () => {
  it('short prompt used as-is for name', () => {
    const result = parseNaturalSchedule('每天9:00 检查');
    expect(result).not.toBeNull();
    expect(result!.name).toBe('检查');
  });

  it('name truncated to 20 chars with ellipsis for long prompt', () => {
    const longPrompt = '这是一段超过二十个字符的很长的提示文本用来测试截断';
    const result = parseNaturalSchedule(`每天9:00 ${longPrompt}`);
    expect(result).not.toBeNull();
    expect(result!.name).toBe(longPrompt.substring(0, 20) + '...');
    expect(result!.name.length).toBe(23); // 20 chars + "..."
  });

  it('exactly 20-char prompt is not truncated', () => {
    const prompt20 = '12345678901234567890'; // exactly 20
    const result = parseNaturalSchedule(`每天9:00 ${prompt20}`);
    expect(result).not.toBeNull();
    expect(result!.name).toBe(prompt20);
  });

  it('21-char prompt is truncated', () => {
    const prompt21 = '123456789012345678901'; // 21 chars
    const result = parseNaturalSchedule(`每天9:00 ${prompt21}`);
    expect(result).not.toBeNull();
    expect(result!.name).toBe('12345678901234567890...');
  });
});

// ─── Edge cases & invalid input ──────────────────────────────────────────────

describe('Edge cases and invalid input', () => {
  it('returns null for empty string', () => {
    expect(parseNaturalSchedule('')).toBeNull();
  });

  it('returns null for whitespace only', () => {
    expect(parseNaturalSchedule('   ')).toBeNull();
  });

  it('returns null for unrecognized pattern', () => {
    expect(parseNaturalSchedule('明天下午三点开会')).toBeNull();
  });

  it('returns null for random text', () => {
    expect(parseNaturalSchedule('hello world')).toBeNull();
  });

  it('returns null for raw cron expression (not handled by parser)', () => {
    expect(parseNaturalSchedule('0 9 * * *')).toBeNull();
  });

  it('returns null when no prompt is provided after time', () => {
    expect(parseNaturalSchedule('每天9:00')).toBeNull();
  });

  it('returns null when prompt is empty after cleaning', () => {
    expect(parseNaturalSchedule('每天9:00 给我')).toBeNull();
  });

  it('returns null when only 帮我 after time (cleaned to empty)', () => {
    expect(parseNaturalSchedule('每天9:00 帮我')).toBeNull();
  });

  it('returns null for 每周 without valid weekday char', () => {
    expect(parseNaturalSchedule('每周9:00 测试')).toBeNull();
  });

  it('returns null for 每月 without 号/日', () => {
    expect(parseNaturalSchedule('每月9:00 测试')).toBeNull();
  });

  it('handles leading/trailing whitespace in input', () => {
    expectParse('  每天9:00 检查状态  ', '0 9 * * *', '检查状态');
  });

  it('handles prompt with extra spaces', () => {
    expectParse('每天9:00  检查状态', '0 9 * * *', '检查状态');
  });
});

// ─── Time format variants ────────────────────────────────────────────────────

describe('Time format variants', () => {
  it('single-digit hour with colon', () => {
    expectParse('每天9:00 测试', '0 9 * * *', '测试');
  });

  it('double-digit hour with colon', () => {
    expectParse('每天09:00 测试', '0 9 * * *', '测试');
  });

  it('full-width colon ：', () => {
    expectParse('每天9：30 测试', '30 9 * * *', '测试');
  });

  it('X点 whole hour', () => {
    expectParse('每天9点 测试', '0 9 * * *', '测试');
  });

  it('X点Y分', () => {
    expectParse('每天9点30分 测试', '30 9 * * *', '测试');
  });

  it('X点Y without 分', () => {
    expectParse('每天9点30 测试', '30 9 * * *', '测试');
  });
});

// ─── WEEKDAY_MAP coverage ────────────────────────────────────────────────────

describe('WEEKDAY_MAP: all Chinese weekday names', () => {
  const weekdays: [string, number][] = [
    ['一', 1],
    ['二', 2],
    ['三', 3],
    ['四', 4],
    ['五', 5],
    ['六', 6],
    ['日', 0],
    ['天', 0],
  ];

  for (const [char, num] of weekdays) {
    it(`每周${char} maps to weekday ${num}`, () => {
      expectParse(`每周${char}10:00 测试`, `0 10 * * ${num}`, '测试');
    });
  }
});

// ─── Return shape ────────────────────────────────────────────────────────────

describe('Return value shape', () => {
  it('includes all expected fields', () => {
    const result = parseNaturalSchedule('每天9:00 检查服务');
    expect(result).not.toBeNull();
    expect(result!.parsed.kind).toBe('cron');
    expect(result!.parsed.expr).toBe('0 9 * * *');
    expect(result!.prompt).toBe('检查服务');
    expect(result!.name).toBe('检查服务');
  });

  it('recurring patterns are cron', () => {
    const result = parseNaturalSchedule('每30分钟 ping');
    expect(result).not.toBeNull();
    expect(result!.parsed.kind).toBe('cron');
    expect(result!.parsed.expr).toBe('*/30 * * * *');
  });
});

// ─── New: Chinese one-shot patterns (N分钟后 / N小时后 / 明天X点) ─────────────

describe('One-shot Chinese patterns', () => {
  it('N分钟后 produces once schedule', () => {
    const result = parseNaturalSchedule('30分钟后 提醒我喝水');
    expect(result).not.toBeNull();
    expect(result!.parsed.kind).toBe('once');
    expect(result!.parsed.runAt).toBeTruthy();
    const runAt = new Date(result!.parsed.runAt!).getTime();
    const expected = Date.now() + 30 * 60_000;
    expect(Math.abs(runAt - expected)).toBeLessThan(5_000);
    expect(result!.prompt).toBe('提醒我喝水');
  });

  it('N小时后 produces once schedule', () => {
    const result = parseNaturalSchedule('2小时后 检查部署');
    expect(result).not.toBeNull();
    expect(result!.parsed.kind).toBe('once');
    const runAt = new Date(result!.parsed.runAt!).getTime();
    const expected = Date.now() + 2 * 3600_000;
    expect(Math.abs(runAt - expected)).toBeLessThan(5_000);
  });

  it('明天X点 produces once schedule at the pinned host-zone wall clock', () => {
    // scheduleTimeZone() resolves env → global config → host. This test pins the
    // ambient schedule zone to the JS runtime host zone and asserts the resulting
    // wall clock under THAT explicit override — it is a consumer-behavior check,
    // not the "no-config host fallback" (that path is covered by timezone.test.ts).
    // Pinning also stops a machine whose ~/.botmux/config.json sets scheduleTimeZone
    // (e.g. Asia/Shanghai on a non-+8 box) from making the wall clock disagree with
    // getHours() and failing this spuriously.
    const prev = process.env.BOTMUX_SCHEDULE_TIMEZONE;
    process.env.BOTMUX_SCHEDULE_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
      const result = parseNaturalSchedule('明天9:00 看下邮件');
      expect(result).not.toBeNull();
      expect(result!.parsed.kind).toBe('once');
      const runAt = new Date(result!.parsed.runAt!);
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      expect(runAt.getDate()).toBe(tomorrow.getDate());
      expect(runAt.getHours()).toBe(9);
      expect(runAt.getMinutes()).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
      else process.env.BOTMUX_SCHEDULE_TIMEZONE = prev;
    }
  });

  it('明天X点 honors an explicit schedule timezone (host-independent wall clock)', () => {
    // The one-shot「明天HH:MM」path now resolves to scheduleTimeZone() (env →
    // config → host), NOT host-local setHours(). With an explicit override the
    // wall clock must land at HH:MM in THAT zone regardless of the host TZ — the
    // exact bug being fixed (on a non-+8 host, cron used Asia/Shanghai while
    // one-shot used host-local, so they disagreed).
    const prev = process.env.BOTMUX_SCHEDULE_TIMEZONE;
    process.env.BOTMUX_SCHEDULE_TIMEZONE = 'Asia/Shanghai';
    try {
      const result = parseNaturalSchedule('明天9:00 看下邮件');
      expect(result).not.toBeNull();
      const runAt = new Date(result!.parsed.runAt!);
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
      }).formatToParts(runAt);
      expect(parts.find(p => p.type === 'hour')!.value).toBe('09');
      expect(parts.find(p => p.type === 'minute')!.value).toBe('00');
      expect(runAt.getTime()).toBeGreaterThan(Date.now());
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
      else process.env.BOTMUX_SCHEDULE_TIMEZONE = prev;
    }
  });
});

// ─── New: parseSchedule() — bare schedule parser for CLI ─────────────────────

describe('parseSchedule (bare schedule strings)', () => {
  it('cron expression', () => {
    const p = parseSchedule('0 9 * * *');
    expect(p.kind).toBe('cron');
    expect(p.expr).toBe('0 9 * * *');
  });

  it('english "every 30m" → interval', () => {
    const p = parseSchedule('every 30m');
    expect(p.kind).toBe('interval');
    expect(p.minutes).toBe(30);
  });

  it('english "every 2h" → interval 120m', () => {
    const p = parseSchedule('every 2h');
    expect(p.kind).toBe('interval');
    expect(p.minutes).toBe(120);
  });

  it('duration "30m" → once in 30min', () => {
    const p = parseSchedule('30m');
    expect(p.kind).toBe('once');
    const runAtMs = new Date(p.runAt!).getTime();
    expect(Math.abs(runAtMs - (Date.now() + 30 * 60_000))).toBeLessThan(5_000);
  });

  it('ISO timestamp → once', () => {
    const p = parseSchedule('2099-01-01T10:00:00');
    expect(p.kind).toBe('once');
    expect(new Date(p.runAt!).getFullYear()).toBe(2099);
  });

  it('chinese "每日17:50" → cron', () => {
    const p = parseSchedule('每日17:50');
    expect(p.kind).toBe('cron');
    expect(p.expr).toBe('50 17 * * *');
  });

  it('throws on invalid', () => {
    expect(() => parseSchedule('not a schedule')).toThrow();
  });

  it.each([
    '每90分钟',
    '每61分钟',
    '每0分钟',
    '每25小时',
    '每0小时',
    '每天25:00',
    '每日10:65',
    '每周一24:00',
    '每月0号9:00',
    '每月32号9:00',
    '明天25:00',
    'every 0m',
    'every 0h',
    '0 9 31 2 *',
  ])('rejects out-of-range or never-firing schedule %s', (input) => {
    expect(() => parseSchedule(input)).toThrow(/invalid/i);
  });

  it.each([
    ['每90分钟 ping'],
    ['每61分钟 ping'],
    ['每0分钟 ping'],
    ['每25小时 巡检'],
    ['每0小时 巡检'],
    ['每天25:00 检查'],
    ['每日10:65 检查'],
    ['每月0号9:00 月报'],
    ['每月32号9:00 月报'],
    ['明天25:00 提醒'],
  ])('parseNaturalSchedule rejects out-of-range Chinese schedule %s', (input) => {
    expect(parseNaturalSchedule(input)).toBeNull();
  });

  it('keeps valid Chinese minute/hour step boundaries computable across timezones', () => {
    const prev = process.env.BOTMUX_SCHEDULE_TIMEZONE;
    try {
      for (const tz of ['Asia/Shanghai', 'UTC', 'America/New_York']) {
        process.env.BOTMUX_SCHEDULE_TIMEZONE = tz;
        for (const [input, expr] of [
          ['每1分钟', '*/1 * * * *'],
          ['每7分钟', '*/7 * * * *'],
          ['每30分钟', '*/30 * * * *'],
          ['每59分钟', '*/59 * * * *'],
          ['每60分钟', '*/60 * * * *'],
          ['每小时', '0 * * * *'],
          ['每1小时', '0 * * * *'],
          ['每2小时', '0 */2 * * *'],
          ['每23小时', '0 */23 * * *'],
          ['每24小时', '0 */24 * * *'],
        ] as const) {
          const parsed = parseSchedule(input);
          expect(parsed.kind).toBe('cron');
          expect(parsed.expr).toBe(expr);
          expect(computeNextRun(parsed)).toBeTruthy();
        }
      }
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
      else process.env.BOTMUX_SCHEDULE_TIMEZONE = prev;
    }
  });
});

describe('schedule persistence guards against never-firing recurring tasks', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    scheduleStore.__resetScheduleStoreForTest();
    vi.unstubAllEnvs();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  function setupTempStore(): string {
    tempDir = mkdtempSync(join(tmpdir(), 'scheduler-step-guard-'));
    vi.stubEnv('SESSION_DATA_DIR', join(tempDir, 'data'));
    scheduleStore.__resetScheduleStoreForTest();
    scheduleStore.setScheduleScope('cli_step_guard');
    return tempDir;
  }

  it('addTask rejects out-of-range Chinese steps and uncomputable recurring parsed schedules', () => {
    setupTempStore();
    const base = {
      name: 'guard-test',
      prompt: 'check',
      workingDir: '/workspace/project',
      chatId: 'oc_guard',
      larkAppId: 'cli_step_guard',
      owner: { kind: 'human' as const, openId: 'ou_guard' },
    };

    for (const schedule of ['每90分钟', '每25小时', '每0分钟', '每0小时', 'every 0m']) {
      expect(() => addTask({ ...base, schedule })).toThrow(/invalid/i);
    }

    // Even if a caller supplies a pre-built recurring ParsedSchedule that cannot compute a next run,
    // addTask must refuse to persist an enabled task with nextRunAt: undefined.
    expect(() => addTask({
      ...base,
      schedule: '每90分钟',
      parsed: { kind: 'cron', expr: '*/90 * * * *', display: '每 90 分钟' },
    })).toThrow(/invalid_schedule/i);

    expect(() => addTask({
      ...base,
      schedule: 'every 0m',
      parsed: { kind: 'interval', minutes: 0, display: 'every 0m' },
    })).toThrow(/invalid_schedule/i);

    expect(scheduleStore.listTasks('cli_step_guard')).toHaveLength(0);
  });

  it('updateTask rejects changing an existing task to an out-of-range Chinese step', () => {
    setupTempStore();
    const created = addTask({
      name: 'valid-task',
      schedule: '每30分钟',
      prompt: 'check',
      workingDir: '/workspace/project',
      chatId: 'oc_guard',
      larkAppId: 'cli_step_guard',
      owner: { kind: 'human', openId: 'ou_guard' },
    });
    expect(created.nextRunAt).toBeTruthy();

    for (const bad of ['每90分钟', '每25小时', '每0分钟', '每0小时', 'every 0m', '0 9 31 2 *']) {
      const res = updateTask(created.id, { schedule: bad });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/^invalid_schedule:/);
    }

    const stored = scheduleStore.getTask(created.id, 'cli_step_guard');
    expect(stored?.schedule).toBe('每30分钟');
    expect(stored?.nextRunAt).toBe(created.nextRunAt);
  });

  it('rejects overflowing interval steps instead of throwing RangeError', () => {
    setupTempStore();
    for (const bad of ['every 99999999d', 'every 999999999999999999999999999999d']) {
      expect(() => parseSchedule(bad)).toThrow(/invalid/i);
    }
    // A pre-built overflowing interval must surface as "no next run", not throw.
    const overflow = { kind: 'interval', minutes: 143_999_998_560, display: 'every huge' } as any;
    expect(computeNextRun(overflow)).toBeNull();
    expect(() => addTask({
      ...baseGuardParams(),
      schedule: 'every 99999999d',
    })).toThrow(/invalid_schedule|invalid schedule/i);
  });

  it('allows an unrelated edit when a legacy row differs only by surrounding whitespace', () => {
    setupTempStore();
    const id = 'legacy_ws_1';
    scheduleStore.createTask({
      id,
      name: 'legacy-ws',
      schedule: '每90分钟 ',
      parsed: { kind: 'cron', expr: '*/90 * * * *', display: '每 90 分钟' },
      prompt: 'check',
      workingDir: '/workspace/project',
      chatId: 'oc_guard',
      larkAppId: 'cli_step_guard',
      owner: { kind: 'human' as const, openId: 'ou_guard' },
      nextRunAt: undefined,
    });
    // The Dashboard trims the incoming value; meaning is unchanged but the raw
    // stored string has a trailing space. This must not block a prompt edit.
    const res = updateTask(id, { schedule: '每90分钟', prompt: 'check updated' });
    expect(res.ok).toBe(true);
    const stored = scheduleStore.getTask(id, 'cli_step_guard');
    expect(stored?.prompt).toBe('check updated');
  });

  it('calendar tasks keep the unchanged legacy invalid-schedule edit exemption', () => {
    setupTempStore();
    const seedCalendarLegacy = (id: string, schedule: string) => scheduleStore.createTask({
      id,
      name: 'calendar-legacy',
      schedule,
      calendar: 'demo',
      parsed: { kind: 'cron', expr: '*/90 * * * *', display: '每 90 分钟' },
      prompt: 'before',
      workingDir: '/workspace/project',
      chatId: 'oc_guard',
      larkAppId: 'cli_step_guard',
      owner: { kind: 'human' as const, openId: 'ou_guard' },
      nextRunAt: undefined,
    });

    // Exact unchanged invalid schedule submitted together with the calendar.
    seedCalendarLegacy('cal_legacy_1', '每90分钟');
    const r1 = updateTask('cal_legacy_1', { schedule: '每90分钟', prompt: 'after' });
    expect(r1.ok).toBe(true);
    expect(scheduleStore.getTask('cal_legacy_1', 'cli_step_guard')?.prompt).toBe('after');

    // Whitespace-padded stored value vs trimmed incoming (Dashboard trims).
    seedCalendarLegacy('cal_legacy_2', '每90分钟 ');
    const r2 = updateTask('cal_legacy_2', { schedule: '每90分钟', prompt: 'after2' });
    expect(r2.ok).toBe(true);
    expect(scheduleStore.getTask('cal_legacy_2', 'cli_step_guard')?.prompt).toBe('after2');
  });
});

function baseGuardParams() {
  return {
    name: 'guard-test',
    prompt: 'check',
    workingDir: '/workspace/project',
    chatId: 'oc_guard',
    larkAppId: 'cli_step_guard',
    owner: { kind: 'human' as const, openId: 'ou_guard' },
  };
}

// ─── New: computeNextRun() ───────────────────────────────────────────────────

describe('computeNextRun', () => {
  it('interval: first run is now + minutes', () => {
    const next = computeNextRun({ kind: 'interval', minutes: 10, display: '每 10 分钟' });
    expect(next).toBeTruthy();
    const nextMs = new Date(next!).getTime();
    expect(Math.abs(nextMs - (Date.now() + 10 * 60_000))).toBeLessThan(5_000);
  });

  it('interval: subsequent run is lastRun + minutes', () => {
    const lastRun = new Date('2026-04-17T10:00:00Z').toISOString();
    const next = computeNextRun({ kind: 'interval', minutes: 30, display: '每 30 分钟' }, lastRun);
    expect(new Date(next!).toISOString()).toBe('2026-04-17T10:30:00.000Z');
  });

  it('once: returns runAt if still in future/grace', () => {
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const next = computeNextRun({ kind: 'once', runAt: future, display: 'once' });
    expect(next).toBe(future);
  });

  it('once: returns null once already run', () => {
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const next = computeNextRun({ kind: 'once', runAt: future, display: 'once' }, new Date().toISOString());
    expect(next).toBeNull();
  });

  it('once: returns null if runAt is past beyond grace', () => {
    const past = new Date(Date.now() - 3600_000).toISOString();
    const next = computeNextRun({ kind: 'once', runAt: past, display: 'once' });
    expect(next).toBeNull();
  });

  it('cron: next wall-clock occurrence under an explicit pinned schedule timezone', () => {
    // 0 9 * * * — daily at 09:00. computeNextRun uses scheduleTimeZone() (env →
    // config → host). Here we PIN BOTMUX_SCHEDULE_TIMEZONE to the JS runtime host
    // zone and assert the wall clock under that explicit override (a consumer-
    // behavior check; the no-config host fallback is covered by timezone.test.ts).
    // Pinning also stops a machine-level config override (~/.botmux/config.json
    // scheduleTimeZone) from making scheduleTimeZone() diverge from the getHours()
    // runtime zone and failing this spuriously.
    const prev = process.env.BOTMUX_SCHEDULE_TIMEZONE;
    process.env.BOTMUX_SCHEDULE_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
      const next = computeNextRun({ kind: 'cron', expr: '0 9 * * *', display: '每天 9:00' });
      expect(next).toBeTruthy();
      const nextDate = new Date(next!);
      expect(nextDate.getTime()).toBeGreaterThan(Date.now());
      expect(nextDate.getHours()).toBe(9);
      expect(nextDate.getMinutes()).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
      else process.env.BOTMUX_SCHEDULE_TIMEZONE = prev;
    }
  });
});

// ─── Timezone-change re-alignment (Codex review finding #1) ──────────────────

describe('planCronRealign — recompute cron nextRunAt on timezone change', () => {
  const STALE = '2020-01-01T00:00:00.000Z'; // clearly in the past & wrong-zone
  const mk = (over: Record<string, unknown>) => ({
    id: 'x', name: 'x', enabled: true, nextRunAt: STALE, ...over,
  } as any);

  it('recomputes an enabled cron task to a future instant; skips interval/once/disabled', () => {
    const tasks = [
      mk({ id: 'cron1', parsed: { kind: 'cron', expr: '0 9 * * *', display: '每天 9:00' } }),
      mk({ id: 'interval1', parsed: { kind: 'interval', minutes: 30, display: 'every 30m' } }),
      mk({ id: 'once1', parsed: { kind: 'once', runAt: STALE, display: 'once' } }),
      mk({ id: 'cronDisabled', enabled: false, parsed: { kind: 'cron', expr: '0 9 * * *', display: '每天 9:00' } }),
    ];
    const plan = planCronRealign(tasks);
    // Only the enabled cron task is re-planned.
    expect(plan.map(p => p.id)).toEqual(['cron1']);
    expect(new Date(plan[0].nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(plan[0].nextRunAt).not.toBe(STALE);
  });

  it('honors the ownership predicate (skips tasks another daemon owns)', () => {
    const tasks = [
      mk({ id: 'mine', parsed: { kind: 'cron', expr: '0 9 * * *', display: 'd' } }),
      mk({ id: 'theirs', parsed: { kind: 'cron', expr: '0 9 * * *', display: 'd' } }),
    ];
    const plan = planCronRealign(tasks, t => t.id === 'mine');
    expect(plan.map(p => p.id)).toEqual(['mine']);
  });

  it('is idempotent: a cron task already at the correct next-run is not re-planned', () => {
    const parsed = { kind: 'cron' as const, expr: '0 9 * * *', display: 'd' };
    const current = computeNextRun(parsed)!; // already the correct next occurrence
    const plan = planCronRealign([mk({ id: 'cron1', parsed, nextRunAt: current })]);
    expect(plan).toEqual([]);
  });

  it('startup future-only predicate skips PAST-DUE cron so catch-up is preserved', () => {
    // startScheduler() re-aligns only future-dated cron; a past-due nextRunAt is
    // left for the tick catch-up/fast-forward path (don't drop a missed run).
    const now = Date.now();
    const parsed = { kind: 'cron' as const, expr: '0 9 * * *', display: 'd' };
    const tasks = [
      mk({ id: 'future', parsed, nextRunAt: new Date(now + 3_600_000).toISOString() }),
      mk({ id: 'pastdue', parsed, nextRunAt: new Date(now - 3_600_000).toISOString() }),
    ];
    const plan = planCronRealign(tasks, t => !!t.nextRunAt && new Date(t.nextRunAt).getTime() > Date.now());
    expect(plan.map(p => p.id)).toEqual(['future']);
  });
});
