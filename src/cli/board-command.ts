/**
 * `botmux board …`：管家写决策看板的 CLI。只在管家 bot 的会话里可用；请求经会话鉴权 IPC
 * 发给本 bot 的 daemon（看板唯一写入方）。选项和关联原样传 spec 字符串，由 daemon 统一解析，
 * 两边的报错口径一致。
 */
import { closeSync, constants, fstatSync, openSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import {
  DASHBOARD_IMAGE_MAX_BYTES,
  DASHBOARD_IMAGE_MAX_COUNT,
  DASHBOARD_IMAGE_MAX_TOTAL_BYTES,
} from '../core/dashboard-images.js';
import {
  BOARD_EXPLAINER_MIME_BY_EXT,
  BOARD_EXPLAINERS_PER_ATTACH,
  BOARD_HTML_MAX_BYTES,
  BOARD_VIDEO_MAX_BYTES,
  boardExplainerMaxBytes,
  boardExplainerTooLargeText,
} from '../core/decision-board/files.js';
import { boardCheckStatus, boardIdleTooLong, boardLastActivity, nestBoardList, readyToWrapUp, type ChildStats } from '../core/decision-board/overview.js';
import { summarizeBoardSteps, type BoardStep, type BoardStepSummary } from '../core/decision-board/steps.js';
import { t } from '../i18n/index.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';

const MB = 1024 * 1024;

export const BOARD_CLI_USAGE = `botmux board — 决策看板（只在管家 bot 的会话里可用）

用法:
  botmux board guide                                    打印管家规则（预置 + owner 自定义）
  botmux board list [--view decide|active|all] [--json] 列事项（默认 all），每行带主群和飞书里打开的链接；缺群的标出来
  botmux board show <编号|key> [--json]                  一项的全部字段、关联、最近历史、未执行的决定
  botmux board add <标题> --link chat=oc_… [字段…]        新建，必须带群（或 --no-chat "<原因>"）；带 --key 且已存在时按 set 更新（已完成 / 已关闭的不改，重开用 set）
  botmux board set <编号|key> [字段…] [--clear-ask]      改字段；改状态和待拍板内容会自动进历史
  botmux board history <编号|key> <一句话> [--handled|--receipt]
     追加历史。--handled 标记这一批决定已执行。--receipt 仅记录已上报，保留原进展和未读状态。
  botmux board attach <编号|key> <文件>... [--note 说明] 附截图（png / jpg / gif / webp）或图文说明（.html 说明页 / .mp4 / .webm 视频）
  botmux board pending [--json]                         owner 已提交、还没标记执行的决定

字段:
  --key <去重键>          如 pr:owner/repo#12；同 key 重复 add 不会重复建
  --state <状态>          decide 待拍板 | accept 待验收 | active 进行中 | waiting 等待中 | done 已完成 | closed 已关闭
  --stage <阶段>          自由文本，如 在审 / 在修 / 可合 / 等作者
  --kind <类型>  --repo <仓库>  --summary <一句话>  --progress <当前进展>
  --ask <要 owner 定的问题>
  --option "A=做法 → 结果和风险"   可重复；给 --option 就整组替换原有选项
  --recommend <选项键>  --reason <推荐理由>
  --link kind=ref[|标签]  可重复，只追加：pr=owner/repo#12 | issue=owner/repo#3 | commit=owner/repo@sha
                          | chat=oc_… | thread=oc_…/omt_… | session=<会话id> | doc=https://… | url=https://…
                          最后一个 | 之后是标签；网址里本身有 | 时写成 %7C
                          chat 写入前会用本机 bot 查群：查到了用群名当默认标签，查不到就拒绝写入；
                          已有的群再 --link 一遍 = 重新核实并补上群名
  --primary-chat oc_…     主群（看板上「进群」打开的群）；默认是第一个群。必须是这一项关联的群之一
  --no-chat "<原因>"       确实没有群时写明原因（只有 issue、还没开工、管家自己处理…），看板上显示「无群：<原因>」
  --allow-unverified-chat 查不到的群也写上，看板上标「未核实」
  --unlink kind=ref       可重复，仅 set：删掉一条关联（照 show 里的 kind=ref 写）；
                          先删后加，--unlink 旧 --link 新 = 替换
  --close-when <条件>     什么时候可以关："pr:owner/repo#12 merged" | "item:66 done" | manual（只由你判断）
                          | auto（去掉，回到默认）。没写时挂了 PR 的项按「挂的 PR 全部合入」判断
  --depends-on <编号…>    依赖的事项，如 66,70（整组替换；none 清空）。都结束后提示推进
  --next-check <时间>     下次复查：+2h / +3d / +1w，或带时区的 2026-11-10T09:30+08:00；none 清空
  --parent <编号>         挂到另一项下面当子任务（它是那一项的一部分），可以多层；none 取消。
                          和 --depends-on 不同：依赖是「等它先做完」，父子是「它是我的一部分」；不能依赖自己的上级
  --waiting-on <谁>       在等谁：PR 作者 / 评审群 / 外部团队…（等待中的项写上，看板总览里显示；改成别的状态时自动清掉）；none 清空
  --step "标题[=状态[:备注]]" 可重复：整组设置显式步骤，缺省状态 pending；状态 pending / active / done / blocked / skipped
  --steps-json <JSON数组>  整组设置步骤（每项 {id?,label,status,note?}，最多 20 步）；与 --step 二选一
  --step-status "目标=状态[:备注]" 可重复，仅 set：按 id、精确标题或 1-based 序号局部更新一步
  --clear-steps            仅 set：清空显式步骤（有子任务时看板回到自动派生进度）
  --dismiss-hint          仅 set：收起这一项当前的提示（「建议关闭 / 建议推进 / 该看一眼」），同一条不再出现
  --note <一句话>         同时往历史里记一句
  --title <新标题>        仅 set

图文说明（attach）:
  .html                   单个文件，图片内嵌成 data URL，UTF-8，不超过 ${BOARD_HTML_MAX_BYTES / MB}MB。看板上不跑脚本、不加载外链
                          （网址图片、CDN 样式 / 字体），只显示 data: 图片和内联样式
  .mp4 / .webm            不超过 ${BOARD_VIDEO_MAX_BYTES / MB}MB；mp4 请用 H.264 编码、加 -movflags +faststart（手机上边下边播）
  一次最多 ${BOARD_EXPLAINERS_PER_ATTACH} 个说明页 / 视频，可以和截图一起附；同一条命令只记一条历史

编号写 12 或 #12 都行。所有子命令加 --json 输出完整 JSON。`;

const VALUE_FLAGS = new Set([
  '--view', '--key', '--state', '--stage', '--kind', '--repo', '--summary', '--progress', '--ask',
  '--option', '--recommend', '--reason', '--link', '--unlink', '--note', '--title', '--session-id',
  '--primary-chat', '--no-chat', '--close-when', '--depends-on', '--next-check', '--parent', '--waiting-on',
  '--step', '--steps-json', '--step-status',
]);
const BOOL_FLAGS = new Set(['--json', '--handled', '--receipt', '--clear-ask', '--clear-steps', '--allow-unverified-chat', '--dismiss-hint', '--help', '-h']);

/** 字段 flag → daemon 侧 patch 字段名。 */
const FIELD_FLAGS: Record<string, string> = {
  '--key': 'key', '--state': 'state', '--stage': 'stage', '--kind': 'kind', '--repo': 'repo',
  '--summary': 'summary', '--progress': 'progress', '--ask': 'question', '--recommend': 'recommend',
  '--reason': 'recommendReason', '--note': 'note', '--title': 'title',
};

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

export const BOARD_ACTIONS = ['guide', 'list', 'show', 'add', 'set', 'history', 'attach', 'pending'] as const;
export type BoardAction = typeof BOARD_ACTIONS[number];

export interface ParsedBoardCli {
  action: BoardAction;
  json: boolean;
  sessionId?: string;
  /** 发给 daemon 的请求体（attach 的图片在 {@link readBoardAttachFiles} 里补上）。 */
  request: Record<string, unknown>;
  attachPaths: string[];
}

interface Tokens { flags: Map<string, string[]>; bools: Set<string>; positionals: string[] }

function tokenize(args: string[]): Tokens | { error: string } {
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (arg.startsWith('-') && arg !== '-') {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      if (BOOL_FLAGS.has(name)) {
        if (eq > 0) return { error: `${name} 不接受值` };
        bools.add(name);
        continue;
      }
      if (!VALUE_FLAGS.has(name)) return { error: `未知参数: ${name}` };
      const value = eq > 0 ? arg.slice(eq + 1) : args[++i];
      if (value === undefined) return { error: `${name} 缺少值` };
      flags.set(name, [...(flags.get(name) ?? []), value]);
      continue;
    }
    positionals.push(arg);
  }
  return { flags, bools, positionals };
}

export function parseBoardArgs(argv: string[]): { ok: true; help: true } | { ok: true; help?: false; parsed: ParsedBoardCli } | { ok: false; error: string } {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') return { ok: true, help: true };
  if (!(BOARD_ACTIONS as readonly string[]).includes(sub)) return { ok: false, error: `不认识的子命令: ${sub}` };
  const action = sub as BoardAction;
  const t = tokenize(rest);
  if ('error' in t) return { ok: false, error: t.error };
  if (t.bools.has('--help') || t.bools.has('-h')) return { ok: true, help: true };
  const single = (flag: string): string | undefined => {
    const values = t.flags.get(flag);
    return values?.length ? values[values.length - 1] : undefined;
  };
  const request: Record<string, unknown> = { action };
  const attachPaths: string[] = [];
  const pos = t.positionals;
  const fieldsFromFlags = () => {
    const fields: Record<string, string> = {};
    for (const [flag, field] of Object.entries(FIELD_FLAGS)) {
      const v = single(flag);
      if (v !== undefined) fields[field] = v;
    }
    return fields;
  };
  const allowOnly = (allowed: string[]): string | undefined => {
    for (const flag of t.flags.keys()) if (!allowed.includes(flag)) return `${action} 不支持 ${flag}`;
    return undefined;
  };
  switch (action) {
    case 'guide':
    case 'pending': {
      const bad = allowOnly(['--session-id']);
      if (bad) return { ok: false, error: bad };
      if (pos.length) return { ok: false, error: `${action} 不接受位置参数` };
      break;
    }
    case 'list': {
      const bad = allowOnly(['--view', '--session-id']);
      if (bad) return { ok: false, error: bad };
      const view = single('--view');
      if (view && !['decide', 'active', 'all'].includes(view)) return { ok: false, error: '--view 只能是 decide / active / all' };
      if (view) request.view = view;
      break;
    }
    case 'show': {
      const bad = allowOnly(['--session-id']);
      if (bad) return { ok: false, error: bad };
      if (pos.length !== 1) return { ok: false, error: '用法: botmux board show <编号|key>' };
      request.ref = pos[0];
      break;
    }
    case 'add':
    case 'set': {
      if (action === 'add') {
        if (pos.length !== 1) return { ok: false, error: '用法: botmux board add <标题> [字段…]（标题含空格请加引号）' };
        request.title = pos[0];
        if (t.flags.has('--title')) return { ok: false, error: 'add 的标题写在位置参数里，不用 --title' };
        if (t.bools.has('--clear-ask')) return { ok: false, error: 'add 不支持 --clear-ask' };
        if (t.flags.has('--unlink')) return { ok: false, error: 'add 不支持 --unlink，删关联用 set <编号> --unlink' };
        if (t.flags.has('--step-status')) return { ok: false, error: 'add 不支持 --step-status，局部更新用 set <编号> --step-status' };
        if (t.bools.has('--clear-steps')) return { ok: false, error: 'add 不支持 --clear-steps' };
      } else {
        if (pos.length !== 1) return { ok: false, error: '用法: botmux board set <编号|key> [字段…]' };
        request.ref = pos[0];
        if (t.bools.has('--clear-ask')) request.clearAsk = true;
      }
      if (t.flags.has('--view')) return { ok: false, error: `${action} 不支持 --view` };
      request.fields = fieldsFromFlags();
      if (t.flags.get('--option')?.length) request.options = t.flags.get('--option');
      if (t.flags.get('--link')?.length) request.links = t.flags.get('--link');
      if (t.flags.get('--unlink')?.length) request.unlinks = t.flags.get('--unlink');
      const primaryChat = single('--primary-chat');
      if (primaryChat !== undefined) request.primaryChat = primaryChat;
      const noChat = single('--no-chat');
      if (noChat !== undefined) {
        if (!noChat.trim()) return { ok: false, error: '--no-chat 要写明为什么没有群，如 --no-chat "只有 issue，还没开工"' };
        if (t.flags.get('--link')?.some(spec => spec.trim().startsWith('chat='))) {
          return { ok: false, error: '--link chat= 和 --no-chat 只能二选一：有群就挂群，确实没有群才写原因' };
        }
        request.noChat = noChat;
      }
      if (t.bools.has('--allow-unverified-chat')) request.allowUnverifiedChat = true;
      const closeWhen = single('--close-when');
      if (closeWhen !== undefined) request.closeWhen = closeWhen;
      const dependsOn = single('--depends-on');
      if (dependsOn !== undefined) request.dependsOn = dependsOn;
      const nextCheck = single('--next-check');
      if (nextCheck !== undefined) request.nextCheck = nextCheck;
      const parent = single('--parent');
      if (parent !== undefined) request.parent = parent;
      const waitingOn = single('--waiting-on');
      if (waitingOn !== undefined) request.waitingOn = waitingOn;
      if (t.flags.has('--step') && t.flags.has('--steps-json')) return { ok: false, error: '--step 与 --steps-json 只能二选一' };
      if (t.bools.has('--clear-steps') && (t.flags.has('--step') || t.flags.has('--steps-json') || t.flags.has('--step-status'))) {
        return { ok: false, error: '--clear-steps 不能与 --step / --steps-json / --step-status 同用' };
      }
      if (t.flags.get('--step')?.length) request.steps = t.flags.get('--step');
      const stepsJson = single('--steps-json');
      if (stepsJson !== undefined) request.stepsJson = stepsJson;
      if (t.flags.get('--step-status')?.length) request.stepUpdates = t.flags.get('--step-status');
      if (t.bools.has('--clear-steps')) request.clearSteps = true;
      if (t.bools.has('--dismiss-hint')) {
        if (action === 'add') return { ok: false, error: 'add 不支持 --dismiss-hint，收起提示用 set <编号> --dismiss-hint' };
        request.dismissHint = true;
      }
      if (action === 'set' && Object.keys(request.fields as object).length === 0 && !request.options && !request.links && !request.unlinks
        && !request.clearAsk && request.primaryChat === undefined && request.noChat === undefined
        && request.closeWhen === undefined && request.dependsOn === undefined && request.nextCheck === undefined && !request.dismissHint
        && request.parent === undefined && request.waitingOn === undefined && request.steps === undefined && request.stepsJson === undefined
        && request.stepUpdates === undefined && !request.clearSteps) {
        return { ok: false, error: 'set 至少要改一个字段' };
      }
      break;
    }
    case 'history': {
      const bad = allowOnly(['--session-id']);
      if (bad) return { ok: false, error: bad };
      if (pos.length < 2) return { ok: false, error: '用法: botmux board history <编号|key> <一句话> [--handled|--receipt]' };
      if (t.bools.has('--handled') && t.bools.has('--receipt')) return { ok: false, error: '--handled 与 --receipt 不能同时使用' };
      request.ref = pos[0];
      request.text = pos.slice(1).join(' ');
      if (t.bools.has('--handled')) request.handled = true;
      // A daemon that predates receipts must reject this write instead of
      // silently treating it as an ordinary progress note.
      if (t.bools.has('--receipt')) request.action = 'history-receipt';
      break;
    }
    case 'attach': {
      const bad = allowOnly(['--note', '--session-id']);
      if (bad) return { ok: false, error: bad };
      if (pos.length < 2) return { ok: false, error: '用法: botmux board attach <编号|key> <文件>... [--note 说明]' };
      request.ref = pos[0];
      attachPaths.push(...pos.slice(1));
      const note = single('--note');
      if (note) request.note = note;
      break;
    }
  }
  if (t.bools.has('--handled') && action !== 'history') return { ok: false, error: `${action} 不支持 --handled` };
  if (t.bools.has('--receipt') && action !== 'history') return { ok: false, error: `${action} 不支持 --receipt` };
  if (t.bools.has('--clear-ask') && action !== 'set') return { ok: false, error: `${action} 不支持 --clear-ask` };
  if (t.bools.has('--clear-steps') && action !== 'set') return { ok: false, error: `${action} 不支持 --clear-steps` };
  if (t.bools.has('--dismiss-hint') && action !== 'set') return { ok: false, error: `${action} 不支持 --dismiss-hint` };
  if (t.bools.has('--allow-unverified-chat') && action !== 'add' && action !== 'set') {
    return { ok: false, error: `${action} 不支持 --allow-unverified-chat` };
  }
  const sessionId = single('--session-id');
  return {
    ok: true,
    parsed: { action, json: t.bools.has('--json'), ...(sessionId ? { sessionId } : {}), request, attachPaths },
  };
}

type BoundedFileReadError = 'unreadable' | 'not-file' | 'empty' | 'too-large' | 'total-too-large' | 'changed';

/**
 * 单句柄非阻塞打开 + fstat 验普通文件 + 有界读取：消除 stat→readFile TOCTOU、
 * 目录 EISDIR 崩溃以及 POSIX FIFO / 字符设备同步阻塞或无界读取 OOM。
 */
function readRegularFileBounded(
  path: string,
  maxBytes: number,
  maxTotalRemaining?: number,
): { ok: true; bytes: Buffer } | { ok: false; kind: BoundedFileReadError } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EISDIR') return { ok: false, kind: 'not-file' };
    return { ok: false, kind: 'unreadable' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, kind: 'not-file' };
    if (stat.size === 0) return { ok: false, kind: 'empty' };
    if (stat.size > maxBytes) return { ok: false, kind: 'too-large' };
    if (maxTotalRemaining !== undefined && stat.size > maxTotalRemaining) {
      return { ok: false, kind: 'total-too-large' };
    }
    const limit = maxTotalRemaining === undefined ? maxBytes : Math.min(maxBytes, maxTotalRemaining);
    const bytes = readBoundedFileSync(fd, limit);
    if (!bytes) {
      const currentSize = fstatSync(fd).size;
      if (currentSize > maxBytes) return { ok: false, kind: 'too-large' };
      if (maxTotalRemaining !== undefined && currentSize > maxTotalRemaining) {
        return { ok: false, kind: 'total-too-large' };
      }
      return { ok: false, kind: 'changed' };
    }
    if (bytes.length === 0) return { ok: false, kind: 'empty' };
    return { ok: true, bytes };
  } catch {
    return { ok: false, kind: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

function formatImageReadError(kind: BoundedFileReadError, path: string): string {
  switch (kind) {
    case 'not-file': return `不是普通文件：${path}`;
    case 'empty': return `文件是空的：${path}`;
    case 'too-large': return `图片超过 ${DASHBOARD_IMAGE_MAX_BYTES / MB}MB：${path}`;
    case 'total-too-large': return `图片总大小超过 ${DASHBOARD_IMAGE_MAX_TOTAL_BYTES / MB}MB：${path}`;
    case 'changed': return `文件在读取时发生变化或超过大小限制：${path}`;
    default: return `读不到文件：${path}`;
  }
}

function formatExplainerReadError(kind: BoundedFileReadError, mime: string, path: string): string {
  switch (kind) {
    case 'not-file': return `不是普通文件：${path}`;
    case 'empty': return `文件是空的：${path}`;
    case 'too-large':
    case 'total-too-large': return boardExplainerTooLargeText(mime, path);
    case 'changed': return `文件在读取时发生变化或超过大小限制：${path}`;
    default: return `读不到文件：${path}`;
  }
}

/** 读截图文件 → `{name, mimeType, dataBase64}`；只认扩展名，文件头由 daemon 再验一次。 */
export function readBoardAttachFiles(
  paths: string[],
  read?: (p: string) => Buffer,
  size?: (p: string) => number,
): { ok: true; files: Array<{ name: string; mimeType: string; dataBase64: string }> } | { ok: false; error: string } {
  if (paths.length > DASHBOARD_IMAGE_MAX_COUNT) {
    return { ok: false, error: `一次最多附 ${DASHBOARD_IMAGE_MAX_COUNT} 张图片，分几次 attach` };
  }
  const useDefaultFs = read === undefined && size === undefined;
  const files: Array<{ name: string; mimeType: string; dataBase64: string }> = [];
  let totalBytes = 0;
  for (const p of paths) {
    const mimeType = IMAGE_MIME[extname(p).toLowerCase()];
    if (!mimeType) return { ok: false, error: `只支持 png / jpg / gif / webp：${p}` };
    const remaining = DASHBOARD_IMAGE_MAX_TOTAL_BYTES - totalBytes;
    let data: Buffer;
    let countedBytes: number;
    if (useDefaultFs) {
      const res = readRegularFileBounded(p, DASHBOARD_IMAGE_MAX_BYTES, remaining);
      if (!res.ok) return { ok: false, error: formatImageReadError(res.kind, p) };
      data = res.bytes;
      countedBytes = data.length;
    } else {
      let bytes: number;
      try {
        if (size) {
          bytes = size(p);
        } else {
          const st = statSync(p);
          if (!st.isFile()) return { ok: false, error: `不是普通文件：${p}` };
          bytes = st.size;
        }
      } catch {
        return { ok: false, error: `读不到文件：${p}` };
      }
      if (!Number.isFinite(bytes) || bytes < 0) return { ok: false, error: `读不到文件：${p}` };
      if (bytes === 0) return { ok: false, error: `文件是空的：${p}` };
      if (bytes > DASHBOARD_IMAGE_MAX_BYTES) {
        return { ok: false, error: `图片超过 ${DASHBOARD_IMAGE_MAX_BYTES / MB}MB：${p}` };
      }
      if (bytes > remaining) {
        return { ok: false, error: `图片总大小超过 ${DASHBOARD_IMAGE_MAX_TOTAL_BYTES / MB}MB：${p}` };
      }
      if (read) {
        data = read(p);
      } else {
        const res = readRegularFileBounded(p, DASHBOARD_IMAGE_MAX_BYTES, remaining);
        if (!res.ok) return { ok: false, error: formatImageReadError(res.kind, p) };
        data = res.bytes;
      }
      if (data.length === 0) return { ok: false, error: `文件是空的：${p}` };
      if (data.length > DASHBOARD_IMAGE_MAX_BYTES) {
        return { ok: false, error: `图片超过 ${DASHBOARD_IMAGE_MAX_BYTES / MB}MB：${p}` };
      }
      countedBytes = Math.max(bytes, data.length);
      if (countedBytes > remaining) {
        return { ok: false, error: `图片总大小超过 ${DASHBOARD_IMAGE_MAX_TOTAL_BYTES / MB}MB：${p}` };
      }
    }
    totalBytes += countedBytes;
    files.push({ name: basename(p), mimeType, dataBase64: data.toString('base64') });
  }
  return { ok: true, files };
}

/**
 * attach 的文件按扩展名分两类：截图走原来的 JSON 请求（{@link readBoardAttachFiles}），说明页 / 视频单独上传
 * （{@link readBoardExplainerFiles}）。两类都不认的直接报错。
 */
export function splitBoardAttachPaths(paths: string[]): { ok: true; images: string[]; explainers: string[] } | { ok: false; error: string } {
  const images: string[] = [];
  const explainers: string[] = [];
  for (const p of paths) {
    const ext = extname(p).toLowerCase();
    if (IMAGE_MIME[ext]) images.push(p);
    else if (BOARD_EXPLAINER_MIME_BY_EXT[ext]) explainers.push(p);
    else return { ok: false, error: `只支持截图（png / jpg / gif / webp）、说明页（.html）和视频（.mp4 / .webm）：${p}` };
  }
  if (images.length > DASHBOARD_IMAGE_MAX_COUNT) {
    return { ok: false, error: `一次最多附 ${DASHBOARD_IMAGE_MAX_COUNT} 张图片，分几次 attach` };
  }
  if (explainers.length > BOARD_EXPLAINERS_PER_ATTACH) {
    return { ok: false, error: `一次最多附 ${BOARD_EXPLAINERS_PER_ATTACH} 个说明页 / 视频，分几次 attach` };
  }
  return { ok: true, images, explainers };
}

export interface BoardExplainerFile { name: string; mime: string; bytes: Buffer }

/** 读说明页 / 视频：只认扩展名和大小，文件头和 HTML 写法由 daemon 再验。 */
export function readBoardExplainerFiles(
  paths: string[],
  read?: (p: string) => Buffer,
  size?: (p: string) => number,
): { ok: true; files: BoardExplainerFile[] } | { ok: false; error: string } {
  if (paths.length > BOARD_EXPLAINERS_PER_ATTACH) {
    return { ok: false, error: `一次最多附 ${BOARD_EXPLAINERS_PER_ATTACH} 个说明页 / 视频，分几次 attach` };
  }
  const useDefaultFs = read === undefined && size === undefined;
  const files: BoardExplainerFile[] = [];
  for (const p of paths) {
    const mime = BOARD_EXPLAINER_MIME_BY_EXT[extname(p).toLowerCase()];
    if (!mime) return { ok: false, error: `说明页只支持 .html，视频只支持 .mp4 / .webm：${p}` };
    const maxBytes = boardExplainerMaxBytes(mime);
    let data: Buffer;
    if (useDefaultFs) {
      const res = readRegularFileBounded(p, maxBytes);
      if (!res.ok) return { ok: false, error: formatExplainerReadError(res.kind, mime, p) };
      data = res.bytes;
    } else {
      let bytes: number;
      try {
        if (size) {
          bytes = size(p);
        } else {
          const st = statSync(p);
          if (!st.isFile()) return { ok: false, error: `不是普通文件：${p}` };
          bytes = st.size;
        }
      } catch {
        return { ok: false, error: `读不到文件：${p}` };
      }
      if (!Number.isFinite(bytes) || bytes < 0) return { ok: false, error: `读不到文件：${p}` };
      if (bytes > maxBytes) return { ok: false, error: boardExplainerTooLargeText(mime, p) };
      if (bytes === 0) return { ok: false, error: `文件是空的：${p}` };
      if (read) {
        data = read(p);
      } else {
        const res = readRegularFileBounded(p, maxBytes);
        if (!res.ok) return { ok: false, error: formatExplainerReadError(res.kind, mime, p) };
        data = res.bytes;
      }
      if (data.length > maxBytes) return { ok: false, error: boardExplainerTooLargeText(mime, p) };
      if (data.length === 0) return { ok: false, error: `文件是空的：${p}` };
    }
    files.push({ name: basename(p), mime, bytes: data });
  }
  return { ok: true, files };
}

interface MainChat { text: string; url?: string; chatCheck?: 'verified' | 'unverified' }
interface ListItem {
  seq: number; title: string; state?: string; stateLabel?: string; stage?: string; pendingDecisions?: number; appLink?: string; url?: string;
  mainChat?: MainChat; chatCount?: number; noChatReason?: string; missingChat?: boolean;
  hint?: { kind?: string; reason?: string };
  parentSeq?: number; childStats?: ChildStats; lastActivityAt?: number; ownActivityAt?: number; nextCheckAt?: number; waitingOn?: string;
  steps?: BoardStep[];
}

const ENDED_STATES = new Set(['done', 'closed']);

function formatStepSummary(summary: BoardStepSummary): string {
  const base = t('decisionBoard.steps.progress', { done: summary.completed, total: summary.total });
  if (summary.blocked) return t('decisionBoard.steps.currentBlocked', { summary: base, label: summary.blocked.label });
  if (summary.current) return t('decisionBoard.steps.current', { summary: base, label: summary.current.label });
  if (summary.allDone) return t('decisionBoard.steps.allDone', { summary: base });
  if (summary.allFinished) return t('decisionBoard.steps.allFinished', { summary: base });
  return base;
}

const STEP_ICONS: Record<BoardStep['status'], string> = { done: '✓', active: '●', blocked: '⏸', pending: '○', skipped: '⊘' };

function formatStepLines(steps: readonly BoardStep[]): string[] {
  return steps.map((step, index) => `  ${STEP_ICONS[step.status]} ${index + 1}. ${step.label}${step.note ? ` — ${step.note}` : ''}`);
}

/** 跟进状况：「步骤 2/5 · 当前：开发」「子任务 3/5（都已结束，可以收尾）」「在等：PR 作者」等。 */
function trackTag(i: ListItem, now: number): string {
  const ended = !!i.state && ENDED_STATES.has(i.state);
  const parts: string[] = [];
  if (i.steps?.length) parts.push(formatStepSummary(summarizeBoardSteps(i.steps)));
  if (i.childStats?.total) {
    const finished = i.childStats.done + i.childStats.closed;
    const ready = !!i.state && readyToWrapUp({ state: i.state as never, childStats: i.childStats });
    parts.push(`子任务 ${finished}/${i.childStats.total}${ready ? '（都已结束，可以收尾）' : ''}`);
  }
  if (!ended && i.waitingOn) parts.push(`在等：${i.waitingOn}`);
  // 和看板总览同一口径（overview.ts）：到点且之后没动才算过了复查时间；有子任务的按子树里最晚的进展算几天没动。
  if (!ended && i.lastActivityAt !== undefined) {
    const t = { state: (i.state ?? 'active') as never, nextCheckAt: i.nextCheckAt, lastActivityAt: i.lastActivityAt, ownActivityAt: i.ownActivityAt, updatedAt: 0, createdAt: 0 };
    if (boardCheckStatus(t, now) === 'due') parts.push('⏰过了复查时间');
    else if (boardIdleTooLong(t, now)) parts.push(`⏳${Math.floor((now - boardLastActivity(t)) / 86_400_000)} 天没动`);
  }
  return parts.join('  ');
}

const HINT_TAGS: Record<string, string> = { close: '建议关闭', advance: '建议推进', stale: '该看一眼' };

/** 巡检给的提示：「💡建议关闭：PR owner/repo#12 已合入」。没有提示（或旧 daemon）时空串。 */
function hintTag(i: ListItem): string {
  if (!i.hint?.kind || !HINT_TAGS[i.hint.kind]) return '';
  return `💡${HINT_TAGS[i.hint.kind]}${i.hint.reason ? `：${i.hint.reason}` : ''}`;
}

/** 一项的群：「💬 主群名（+2 个群）」/「无群：原因」/「⚠缺群」。旧 daemon 不给这些字段时返回空串。 */
function chatTag(i: ListItem): string {
  if (i.mainChat) {
    const more = (i.chatCount ?? 1) > 1 ? `（+${(i.chatCount ?? 1) - 1} 个群）` : '';
    return `💬${i.mainChat.text}${i.mainChat.chatCheck === 'unverified' ? '（未核实）' : ''}${more}`;
  }
  if (i.noChatReason) return `无群：${i.noChatReason}`;
  return i.missingChat ? '⚠缺群' : '';
}

/** 给人（和模型）读的输出；--json 时调用方直接打印原始 JSON。 */
export function formatBoardResult(action: BoardAction, body: Record<string, unknown>, now = Date.now()): string {
  const linkOf = (o: { appLink?: string; url?: string }) => o.appLink ?? o.url ?? '';
  switch (action) {
    case 'guide':
      return String(body.guide ?? '');
    case 'list': {
      const items = (body.items ?? []) as ListItem[];
      const counts = body.counts as { decide?: number; active?: number; all?: number } | undefined;
      const missing = Number(body.missingChat ?? 0);
      const head = [
        counts ? `待你拍板 ${counts.decide ?? 0} · 进行中 ${counts.active ?? 0} · 全部 ${counts.all ?? 0}` : '',
        missing ? `⚠ 本页 ${missing} 项缺群：botmux board set <编号> --link chat=oc_…，确实没有群写 --no-chat "<原因>"` : '',
      ].filter(Boolean).join('\n');
      if (!items.length) return [head, '（没有事项）'].filter(Boolean).join('\n');
      // 子任务排在上级后面、缩进一级（上级不在这一页时照常顶格，标出属于谁）。
      return [head, ...nestBoardList(items).map(({ item: i, depth }) => {
        const pending = i.pendingDecisions ? ` ⏳${i.pendingDecisions} 个决定待执行` : '';
        const chat = chatTag(i);
        const hint = hintTag(i);
        const track = trackTag(i, now);
        const link = linkOf(i);
        const indent = depth ? `${'  '.repeat(depth - 1)}└ ` : '';
        const orphan = !depth && i.parentSeq !== undefined ? `（属于 #${i.parentSeq}）` : '';
        return `${indent}#${i.seq} ${i.stateLabel ?? ''}${i.stage ? `·${i.stage}` : ''} ${i.title}${orphan}${pending}${track ? `  ${track}` : ''}${hint ? `  ${hint}` : ''}${chat ? `  ${chat}` : ''}${link ? `  ${link}` : ''}`;
      })].filter(Boolean).join('\n');
    }
    case 'add':
    case 'set': {
      const item = body.item as ListItem | undefined;
      if (!item) return JSON.stringify(body);
      const verb = action === 'add' ? (body.created === false ? '已存在，已更新' : '已创建') : '已更新';
      const link = linkOf(item);
      const chat = chatTag(item);
      const hint = hintTag(item);
      return `#${item.seq} ${verb}：${item.title}（${item.stateLabel ?? ''}${item.stage ? `·${item.stage}` : ''}）`
        + `${chat ? `\n${chat}${item.mainChat?.url ? ` ${item.mainChat.url}` : ''}` : ''}${hint ? `\n${hint}` : ''}${link ? `\n${link}` : ''}`;
    }
    case 'history': {
      const handled = Number(body.handledDecisions ?? 0);
      return `#${body.seq} 已记入历史${handled ? `，标记 ${handled} 个决定已执行` : ''}`;
    }
    case 'attach': {
      const files = (body.files ?? []) as Array<{ mime?: string }>;
      const explainers = files.filter(f => typeof f.mime === 'string' && !f.mime.startsWith('image/')).length;
      if (!explainers) return `#${body.seq} 已附 ${files.length} 张图`;
      const images = files.length - explainers;
      const link = linkOf(body as { appLink?: string; url?: string });
      return `#${body.seq} 已附图文说明 ${explainers} 个${images ? `、截图 ${images} 张` : ''}${link ? `
${link}` : ''}`;
    }
    case 'pending': {
      const decisions = (body.decisions ?? []) as Array<{ batchId: number; seq: number; title: string; choice?: string; choiceLabel?: string; text: string; images: number; itemChangedSinceDecision?: boolean }>;
      if (!decisions.length) return '没有待执行的决定';
      return decisions.map(d => {
        const lines = [`批次 #${d.batchId} · #${d.seq} ${d.title}`];
        lines.push(`  选：${d.choice ? `${d.choice}${d.choiceLabel ? ` ${d.choiceLabel}` : ''}` : '未选'}`);
        if (d.text.trim()) lines.push(`  说明：${d.text.trim().split('\n').join('\n    ')}`);
        if (d.images) lines.push(`  附图：${d.images} 张（随批次消息附上）`);
        if (d.itemChangedSinceDecision) lines.push('  注意：owner 提交后这项又被改过，执行前先 show 看最新内容');
        return lines.join('\n');
      }).join('\n');
    }
    case 'show': {
      const summary = body.stepSummary as BoardStepSummary | undefined;
      const item = body.item as ListItem | undefined;
      if (!summary || !item?.steps?.length) return JSON.stringify(body, null, 2);
      // 保留原有完整字段输出，同时在最前面给人一眼可读的进度摘要与逐步状态。
      return [formatStepSummary(summary), ...formatStepLines(item.steps), JSON.stringify(body, null, 2)].join('\n');
    }
    default:
      return JSON.stringify(body, null, 2);
  }
}
