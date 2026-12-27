/**
 * `botmux board` 的参数解析、截图读取与人读输出。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BOARD_ACTIONS, formatBoardResult, parseBoardArgs, readBoardAttachFiles } from '../src/cli/board-command.js';
import { DASHBOARD_IMAGE_MAX_BYTES, DASHBOARD_IMAGE_MAX_COUNT, DASHBOARD_IMAGE_MAX_TOTAL_BYTES } from '../src/core/dashboard-images.js';
import { stewardGuidePreset } from '../src/core/decision-board/model.js';
import { validateMentionDecision } from '../src/services/send-policy.js';

function parsed(argv: string[]) {
  const r = parseBoardArgs(argv);
  if (!r.ok || r.help) throw new Error(`unexpected: ${JSON.stringify(r)}`);
  return r.parsed;
}

describe('parseBoardArgs', () => {
  it('无子命令或 --help 给帮助', () => {
    expect(parseBoardArgs([])).toEqual({ ok: true, help: true });
    expect(parseBoardArgs(['add', '--help'])).toEqual({ ok: true, help: true });
  });

  it('add：标题是位置参数，字段 flag 映射到 patch 字段，选项与关联原样传 spec', () => {
    const p = parsed(['add', 'PR #12 合不合', '--key', 'pr:o/r#12', '--ask', '合不合？',
      '--option', 'A=合 → 无风险', '--option', 'B=不合', '--recommend', 'A', '--reason', '双审过了',
      '--link', 'pr=o/r#12', '--link', 'chat=oc_x', '--state', 'decide', '--stage=在审']);
    expect(p.action).toBe('add');
    expect(p.request).toEqual({
      action: 'add',
      title: 'PR #12 合不合',
      fields: { key: 'pr:o/r#12', state: 'decide', stage: '在审', question: '合不合？', recommend: 'A', recommendReason: '双审过了' },
      options: ['A=合 → 无风险', 'B=不合'],
      links: ['pr=o/r#12', 'chat=oc_x'],
    });
  });

  it('set：至少改一个字段；--clear-ask 只给 set', () => {
    expect(parseBoardArgs(['set', '12'])).toMatchObject({ ok: false });
    expect(parsed(['set', '#12', '--clear-ask']).request).toEqual({ action: 'set', ref: '#12', clearAsk: true, fields: {} });
    expect(parseBoardArgs(['add', 't', '--clear-ask'])).toMatchObject({ ok: false });
    expect(parsed(['set', '3', '--title', '新标题', '--json']).json).toBe(true);
  });

  it('--unlink：只给 set，可重复，原样传 spec；只有 --unlink 也算改了字段', () => {
    expect(parsed(['set', '3', '--unlink', 'doc=https://x/d.md|看板文档', '--unlink=pr=o/r#1', '--link', 'pr=o/r#2']).request)
      .toEqual({ action: 'set', ref: '3', fields: {}, links: ['pr=o/r#2'], unlinks: ['doc=https://x/d.md|看板文档', 'pr=o/r#1'] });
    expect(parseBoardArgs(['add', 't', '--unlink', 'pr=o/r#1'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['history', '3', 'x', '--unlink', 'pr=o/r#1'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['set', '3', '--unlink'])).toMatchObject({ ok: false });
  });

  it('步骤：add/set 支持重复 --step 与 --steps-json，set 支持局部更新和清空，冲突与越界子命令拒绝', () => {
    expect(parsed(['add', '多步骤', '--no-chat', '测试', '--step', '设计=done', '--step', '开发=active:实现中']).request)
      .toEqual({ action: 'add', title: '多步骤', fields: {}, noChat: '测试', steps: ['设计=done', '开发=active:实现中'] });
    expect(parsed(['set', '3', '--steps-json', '[{"label":"设计","status":"done"}]', '--step-status', '2=active']).request)
      .toEqual({ action: 'set', ref: '3', fields: {}, stepsJson: '[{"label":"设计","status":"done"}]', stepUpdates: ['2=active'] });
    expect(parsed(['set', '3', '--clear-steps']).request).toEqual({ action: 'set', ref: '3', fields: {}, clearSteps: true });
    expect(parsed(['set', '3', '--step-status', '设计=done']).request).toMatchObject({ stepUpdates: ['设计=done'] });
    expect(parseBoardArgs(['add', 't', '--step-status', '1=done'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['add', 't', '--clear-steps'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['set', '3', '--step', 'a', '--steps-json', '[]'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['set', '3', '--clear-steps', '--step-status', '1=done'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['show', '3', '--step', 'a'])).toMatchObject({ ok: false });
  });

  it('群：--no-chat / --primary-chat / --allow-unverified-chat 只给 add、set，原样传给 daemon', () => {
    expect(parsed(['add', '整理 issue', '--no-chat', '只有 issue，还没开工']).request)
      .toEqual({ action: 'add', title: '整理 issue', fields: {}, noChat: '只有 issue，还没开工' });
    expect(parsed(['add', 't', '--link', 'chat=oc_a', '--link', 'chat=oc_b', '--primary-chat', 'oc_b', '--allow-unverified-chat']).request)
      .toEqual({ action: 'add', title: 't', fields: {}, links: ['chat=oc_a', 'chat=oc_b'], primaryChat: 'oc_b', allowUnverifiedChat: true });
    // 只换主群 / 只补无群原因也算改了字段。
    expect(parsed(['set', '3', '--primary-chat=oc_b']).request).toEqual({ action: 'set', ref: '3', fields: {}, primaryChat: 'oc_b' });
    expect(parsed(['set', '3', '--no-chat', '管家自己处理']).request).toEqual({ action: 'set', ref: '3', fields: {}, noChat: '管家自己处理' });
    expect(parseBoardArgs(['add', 't', '--no-chat', '  '])).toMatchObject({ ok: false, error: expect.stringContaining('--no-chat 要写明') });
    // 有群又写无群原因：解析时就拒，不去 daemon 查群。
    expect(parseBoardArgs(['add', 't', '--link', 'pr=o/r#1', '--link', ' chat=oc_a', '--no-chat', '没有'])).toMatchObject({ ok: false, error: expect.stringContaining('二选一') });
    expect(parsed(['add', 't', '--link', 'pr=o/r#1', '--no-chat', '只有 PR']).request).toMatchObject({ links: ['pr=o/r#1'], noChat: '只有 PR' });
    expect(parseBoardArgs(['list', '--allow-unverified-chat'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['history', '3', 'x', '--no-chat', 'r'])).toMatchObject({ ok: false });
  });

  it('管家规则里写的 botmux board 命令都是 CLI 认得的写法，建项示例带着群', () => {
    for (const locale of ['zh', 'en'] as const) {
      // 占位符（<dedupe key> 这种带空格的）先换成一个词，再按 shell 的引号规则粗切。
      const commands = [...stewardGuidePreset(locale).matchAll(/`(botmux board [^`]+)`/g)].map(m => m[1]!.replace(/<[^>]*>/g, 'X'));
      expect(commands.length).toBeGreaterThan(5);
      for (const command of commands) {
        const argv = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]!).slice(2);
        // 正文里只点名子命令（「已经有的用 `botmux board set` 更新」）：子命令认得就行。
        if (argv.length === 1) {
          expect(BOARD_ACTIONS, `${locale}: ${command}`).toContain(argv[0]);
          continue;
        }
        const res = parseBoardArgs(argv);
        expect(res, `${locale}: ${command}`).toMatchObject({ ok: true });
      }
      const adds = commands.filter(c => c.startsWith('botmux board add '));
      expect(adds.length).toBeGreaterThan(0);
      for (const add of adds) {
        const argv = [...add.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]!).slice(2);
        const res = parseBoardArgs(argv) as { parsed: { request: { links?: string[]; noChat?: string } } };
        expect(res.parsed.request.links?.some(l => l.startsWith('chat=')) || res.parsed.request.noChat, `${locale}: ${add}`).toBeTruthy();
      }
    }
  });

  it('guide 里 botmux send 示例都过得了 @ 决策门禁：巡检节是定时回合、没有触发发送者，--mention-back 必被拒', () => {
    for (const locale of ['zh', 'en'] as const) {
      const sections = stewardGuidePreset(locale).split(/^## /m);
      for (const section of sections) {
        const isPatrol = /定时巡检|Scheduled patrol/.test(section.split('\n')[0] ?? '');
        const commands = [...section.matchAll(/`(botmux send [^`]+)`/g)].map(m => m[1]!);
        for (const command of commands) {
          const flags = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]!).slice(2);
          // 真人回合（「要 owner 拍板」等）有触发消息发送者；巡检是 --silent 定时
          // chat 级回合，daemon 不发 banner、不播种 reply-target，没有可 @ 回的人。
          const decision = validateMentionDecision({
            enabled: true,
            sendTopLevel: flags.includes('--top-level'),
            hasMentionArgs: flags.includes('--mention'),
            mentionBack: flags.includes('--mention-back'),
            noMention: flags.includes('--no-mention'),
            hasQuoteTargetSender: !isPatrol,
          });
          expect(decision.ok, `${locale} ${isPatrol ? 'patrol' : 'human'}: ${command}\n${decision.error ?? ''}`).toBe(true);
        }
      }
      // 巡检节必须真有一条 decision 上报；它用哪种合法写法（--no-mention 或显式
      // --mention）由上面的真实门禁校验，这里只钉硬不变量：定时回合没有触发发送者，
      // 巡检节不能出现 --mention-back（它在这种回合确定性 exit 2）。
      const patrol = sections.find(s => /定时巡检|Scheduled patrol/.test(s.split('\n')[0] ?? ''));
      expect(patrol, `${locale}: guide 缺巡检节`).toBeTruthy();
      const patrolDecisionSends = [...patrol!.matchAll(/`(botmux send [^`]*--attention=decision[^`]*)`/g)].map(m => m[1]!);
      expect(patrolDecisionSends.length).toBeGreaterThan(0);
      for (const command of patrolDecisionSends) {
        expect(command).not.toContain('--mention-back');
      }
    }
  });

  it('history：一句话可以不加引号；--handled 只给 history', () => {
    expect(parsed(['history', '5', '已按', 'A', '合了', '--handled']).request)
      .toEqual({ action: 'history', ref: '5', text: '已按 A 合了', handled: true });
    expect(parseBoardArgs(['show', '5', '--handled'])).toMatchObject({ ok: false });
  });

  it('history 可显式记录上报回执，回执不能标决定已执行', () => {
    expect(parsed(['history', '5', '已报 owner', '--receipt']).request)
      .toEqual({ action: 'history-receipt', ref: '5', text: '已报 owner' });
    expect(parseBoardArgs(['history', '5', '已报', '--receipt', '--handled'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['show', '5', '--receipt'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['history', '5', '已报', '--receipt=false'])).toMatchObject({ ok: false });
  });

  it('attach：图片路径进 attachPaths，不进请求体', () => {
    const p = parsed(['attach', '5', 'a.png', 'b.jpg', '--note', '复现截图']);
    expect(p.attachPaths).toEqual(['a.png', 'b.jpg']);
    expect(p.request).toEqual({ action: 'attach', ref: '5', note: '复现截图' });
  });

  it('未知参数、不支持的组合、缺值都拒绝', () => {
    expect(parseBoardArgs(['list', '--verbose'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['list', '--all=foo'])).toEqual({ ok: false, error: '未知参数: --all' });
    expect(parseBoardArgs(['list', '--view', 'nope'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['show'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['add', 't', '--key'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['pending', '--key', 'x'])).toMatchObject({ ok: false });
    expect(parseBoardArgs(['frobnicate'])).toMatchObject({ ok: false });
  });

  it.each([
    ['--json=false', ['list', '--json=false']],
    ['--json=', ['list', '--json=']],
    ['--help=false', ['list', '--help=false']],
    ['-h=1', ['list', '-h=1']],
    ['--clear-ask=false', ['set', '3', '--clear-ask=false']],
    ['--clear-steps=0', ['set', '3', '--clear-steps=0']],
    ['--dismiss-hint=false', ['set', '3', '--dismiss-hint=false']],
    ['--allow-unverified-chat=0', ['add', 't', '--no-chat', 'r', '--allow-unverified-chat=0']],
    ['--handled=false', ['history', '5', '已处理', '--handled=false']],
    ['--receipt=true', ['history', '5', '已报', '--receipt=true']],
  ] as const)('布尔标志拒绝非法赋值：%s', (expr, argv) => {
    const flag = expr.split('=')[0]!;
    expect(parseBoardArgs([...argv])).toEqual({ ok: false, error: `${flag} 不接受值` });
  });
});

describe('readBoardAttachFiles', () => {
  const MB = 1024 * 1024;

  it('按扩展名定 MIME，超过 10MB、空文件或不是图片的拒绝', () => {
    const ok = readBoardAttachFiles(['/x/a.PNG'], () => Buffer.from('abc'), () => 3);
    expect(ok).toEqual({ ok: true, files: [{ name: 'a.PNG', mimeType: 'image/png', dataBase64: Buffer.from('abc').toString('base64') }] });
    expect(readBoardAttachFiles(['/x/a.svg'], () => Buffer.alloc(0), () => 1)).toMatchObject({ ok: false });
    expect(readBoardAttachFiles(['/x/a.png'], () => Buffer.alloc(0), () => DASHBOARD_IMAGE_MAX_BYTES + 1)).toMatchObject({ ok: false });
    const neverRead = () => { throw new Error('空文件不该被读'); };
    expect(readBoardAttachFiles(['/x/empty.png'], neverRead, () => 0)).toEqual({ ok: false, error: '文件是空的：/x/empty.png' });
  });

  it('超过 8 张图片立即中止，不触发任何读盘', () => {
    const eight = Array.from({ length: DASHBOARD_IMAGE_MAX_COUNT }, (_, i) => `/x/${i}.png`);
    expect(readBoardAttachFiles(eight, () => Buffer.from('x'), () => 1).ok).toBe(true);

    const nine = [...eight, '/x/8.png'];
    const never = () => { throw new Error('超数量不该触碰文件'); };
    expect(readBoardAttachFiles(nine, never, never)).toEqual({
      ok: false,
      error: `一次最多附 ${DASHBOARD_IMAGE_MAX_COUNT} 张图片，分几次 attach`,
    });
  });

  it('总大小超过 25MB 立即中止，超限及后续图片均不再读盘', () => {
    const readCalls: string[] = [];
    const sizeCalls: string[] = [];
    const sizes: Record<string, number> = {
      'a.png': 10 * MB,
      'b.png': 10 * MB,
      'c.png': 5 * MB,
      'd.png': 6 * MB,
      'e.png': 1,
    };
    const readStub = (p: string) => { readCalls.push(p); return Buffer.from('img'); };
    const sizeStub = (p: string) => { sizeCalls.push(p); return sizes[p]!; };

    // 10 + 10 + 5 = 25MB 正好放行。
    expect(readBoardAttachFiles(['a.png', 'b.png', 'c.png'], readStub, sizeStub).ok).toBe(true);
    expect(readCalls).toEqual(['a.png', 'b.png', 'c.png']);

    // 10 + 10 + 6 = 26MB > 25MB：第 3 张被拦截且不读内容，第 4 张连 size 都不调。
    readCalls.length = 0;
    sizeCalls.length = 0;
    const over = readBoardAttachFiles(['a.png', 'b.png', 'd.png', 'e.png'], readStub, sizeStub);
    expect(over).toEqual({
      ok: false,
      error: `图片总大小超过 ${DASHBOARD_IMAGE_MAX_TOTAL_BYTES / MB}MB：d.png`,
    });
    expect(readCalls).toEqual(['a.png', 'b.png']);
    expect(sizeCalls).toEqual(['a.png', 'b.png', 'd.png']);
  });

  it('默认文件系统路径：正常读普通文件，拒绝空文件、超限、目录与真实 POSIX FIFO 且不挂死', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-board-attach-'));
    try {
      const normal = join(dir, 'ok.png');
      writeFileSync(normal, Buffer.from('png-bytes'));
      expect(readBoardAttachFiles([normal])).toEqual({
        ok: true,
        files: [{ name: 'ok.png', mimeType: 'image/png', dataBase64: Buffer.from('png-bytes').toString('base64') }],
      });

      const empty = join(dir, 'empty.png');
      writeFileSync(empty, Buffer.alloc(0));
      expect(readBoardAttachFiles([empty])).toEqual({ ok: false, error: `文件是空的：${empty}` });

      const missing = join(dir, 'missing.png');
      expect(readBoardAttachFiles([missing])).toEqual({ ok: false, error: `读不到文件：${missing}` });

      const tooLarge = join(dir, 'huge.png');
      writeFileSync(tooLarge, Buffer.alloc(0));
      truncateSync(tooLarge, DASHBOARD_IMAGE_MAX_BYTES + 1);
      expect(readBoardAttachFiles([tooLarge])).toEqual({ ok: false, error: `图片超过 10MB：${tooLarge}` });

      // 真实磁盘总字节超 25MB（10MB + 10MB + 6MB 稀疏文件）：第 3 张在 fstat 阶段被拦截。
      const p1 = join(dir, 'p1.png');
      const p2 = join(dir, 'p2.png');
      const p3 = join(dir, 'p3.png');
      for (const [p, sz] of [[p1, 10 * MB], [p2, 10 * MB], [p3, 6 * MB]] as const) {
        writeFileSync(p, Buffer.alloc(0));
        truncateSync(p, sz);
      }
      expect(readBoardAttachFiles([p1, p2, p3])).toEqual({ ok: false, error: `图片总大小超过 25MB：${p3}` });

      // 目录不能抛未捕获 EISDIR，应返回清晰错误。
      const subDir = join(dir, 'folder.png');
      mkdirSync(subDir);
      expect(readBoardAttachFiles([subDir])).toEqual({ ok: false, error: `不是普通文件：${subDir}` });

      // 真实 POSIX FIFO（无写端）：必须以 O_NONBLOCK 立即拒绝而非同步阻塞挂死。
      if (process.platform !== 'win32') {
        const fifo = join(dir, 'pipe.png');
        const mk = spawnSync('mkfifo', [fifo]);
        expect(mk.status).toBe(0);
        const start = Date.now();
        const res = readBoardAttachFiles([fifo]);
        expect(Date.now() - start).toBeLessThan(1000);
        expect(res).toEqual({ ok: false, error: `不是普通文件：${fifo}` });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('formatBoardResult', () => {
  it('list：计数一行，每项一行带飞书里打开的链接和待执行决定数', () => {
    const out = formatBoardResult('list', {
      counts: { decide: 1, active: 0, all: 1 },
      items: [{ seq: 3, title: '合不合', stateLabel: '待拍板', stage: '在审', pendingDecisions: 1, appLink: 'https://applink/x' }],
    });
    expect(out).toBe('待你拍板 1 · 进行中 0 · 全部 1\n#3 待拍板·在审 合不合 ⏳1 个决定待执行  https://applink/x');
  });

  it('list：每项带主群（几个群、是否未核实）/ 无群原因 / 缺群，缺群的计数和补法写在表头', () => {
    const out = formatBoardResult('list', {
      counts: { decide: 0, active: 3, all: 3 }, missingChat: 1,
      items: [
        { seq: 5, title: '有群', stateLabel: '进行中', mainChat: { text: '任务群', url: 'https://a/oc_1' }, chatCount: 3, missingChat: false, appLink: 'L5' },
        { seq: 4, title: '未核实', stateLabel: '进行中', mainChat: { text: '群 oc_placehol…', chatCheck: 'unverified' }, chatCount: 1, missingChat: false },
        { seq: 3, title: '无群', stateLabel: '进行中', noChatReason: '只有 issue', chatCount: 0, missingChat: false },
        { seq: 2, title: '缺群', stateLabel: '进行中', chatCount: 0, missingChat: true },
      ],
    });
    expect(out.split('\n')).toEqual([
      '待你拍板 0 · 进行中 3 · 全部 3',
      '⚠ 本页 1 项缺群：botmux board set <编号> --link chat=oc_…，确实没有群写 --no-chat "<原因>"',
      '#5 进行中 有群  💬任务群（+2 个群）  L5',
      '#4 进行中 未核实  💬群 oc_placehol…（未核实）',
      '#3 进行中 无群  无群：只有 issue',
      '#2 进行中 缺群  ⚠缺群',
    ]);
    // 旧 daemon 不给群字段：照旧输出。
    expect(formatBoardResult('list', { items: [{ seq: 1, title: 't', stateLabel: '进行中' }] })).toBe('#1 进行中 t');
  });

  it('add / set 回显主群和进群链接', () => {
    expect(formatBoardResult('add', { created: true, item: { seq: 7, title: 't', stateLabel: '进行中',
      mainChat: { text: '任务群', url: 'https://applink/oc_1' }, chatCount: 1, url: 'u' } }))
      .toBe('#7 已创建：t（进行中）\n💬任务群 https://applink/oc_1\nu');
    expect(formatBoardResult('set', { item: { seq: 7, title: 't', stateLabel: '进行中', noChatReason: '只有 issue' } }))
      .toBe('#7 已更新：t（进行中）\n无群：只有 issue');
  });

  it('add 区分新建与已存在', () => {
    expect(formatBoardResult('add', { created: true, item: { seq: 1, title: 't', stateLabel: '进行中' } })).toBe('#1 已创建：t（进行中）');
    expect(formatBoardResult('add', { created: false, item: { seq: 1, title: 't', stateLabel: '进行中', url: 'u' } })).toBe('#1 已存在，已更新：t（进行中）\nu');
  });

  it('show / list：显式步骤有紧凑摘要和逐步状态，完整 JSON 字段仍保留', () => {
    const body = {
      item: { seq: 8, title: '多步骤', stateLabel: '进行中', steps: [
        { label: '设计', status: 'done' }, { label: '开发', status: 'active', note: '补测试' }, { label: '验收', status: 'pending' },
      ] },
      stepSummary: { completed: 1, finished: 1, total: 3, allDone: false, allFinished: false, current: { label: '开发', status: 'active' } },
    };
    const show = formatBoardResult('show', body);
    expect(show).toContain('步骤 1/3 · 当前：开发');
    expect(show).toContain('✓ 1. 设计');
    expect(show).toContain('● 2. 开发 — 补测试');
    expect(show).toContain('"stepSummary"');
    expect(formatBoardResult('list', { items: [body.item] })).toBe('#8 进行中 多步骤  步骤 1/3 · 当前：开发');
  });

  it('pending：没有时说没有；提交后事项又被改过时提醒先 show', () => {
    expect(formatBoardResult('pending', { decisions: [] })).toBe('没有待执行的决定');
    expect(formatBoardResult('pending', { decisions: [{ batchId: 2, seq: 3, title: 't', choice: 'A', choiceLabel: '合', text: '尽快', images: 1, itemChangedSinceDecision: true }] }))
      .toBe('批次 #2 · #3 t\n  选：A 合\n  说明：尽快\n  附图：1 张（随批次消息附上）\n  注意：owner 提交后这项又被改过，执行前先 show 看最新内容');
  });
});
