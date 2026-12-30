/**
 * `botmux secretary ...` 参数解析（SPEC r6 §2.4）。只做语法层校验并产出动作体；
 * 权限、范围与幂等全部由 daemon 侧 host.ts 判定。
 */

import { readFileSync } from 'node:fs';
import type { SecretaryV2Action } from './host.js';

export const SECRETARY_V2_ROUTE = '/api/secretary-v2/action';

export const SECRETARY_V2_USAGE = [
  '用法：',
  '  botmux secretary node show [<nodeId>]',
  '  botmux secretary node summary [<nodeId>] (--text <摘要> | --text-file -) [--name <名称>]',
  '  botmux secretary node attach --parent <nodeId> [<nodeId>]',
  '  botmux secretary node archive [<nodeId>]',
  '  botmux secretary task new --title <标题> --assignee <cli_appId> [--chat <oc_id>] [--topic <om_id>] [--node <nodeId>] [--note … | --note-file -]',
  '  botmux secretary task <ref> [--status doing|waiting_you|delivered|done|failed|cancelled] [--title …] [--note … | --note-file -] [--artifact repo|branch|commit|deployed|url=<值>]',
  '  botmux secretary task <ref> --reopen [--note …]',
  '  botmux secretary inbox [--chat <oc_id>] [--only-unread] [--limit N]',
  '  botmux secretary quoted <om_id>（只读本轮群消息实际引用的内容，不下载附件）',
  '  botmux secretary deliver [--mention <ou_id|Bot名>]… [--confirm]（本轮主人私聊「告诉 群全名：原文」）',
  '  botmux secretary deliver --chat <oc_id> [--mention <ou_id|Bot名>]… [--confirm] (--text … | --text-file -)',
  '  仅按主人明确要求投送。内部群默认直发；敏感内容加 --confirm，外部或受众未知强制确认。通知执行 Bot 先 read 查名单，再用 --mention 触发，不能只写名字。',
  '  botmux secretary read (<ref|nodeId> | --chat <oc_id> [--topic <om_id>]) [--limit N] [--page-token <token>]',
  '  botmux secretary nudge <ref> [--mention <ou_id>]… (--text … | --text-file -)',
  '  botmux secretary find <关键词> [--week YYYY-Www] [--limit N]',
  'deliver 每条主人请求只允许一次投送，群内只投原群原话题；派活用 deliver --mention 写清分工，nudge 默认提醒任务执行者。其他写命令可加 --request-id <id> 避免重复记账或重复发送。',
].join('\n');

const VALUE_FLAGS = new Set([
  '--text', '--text-file', '--name', '--parent', '--title', '--assignee', '--chat', '--topic', '--node',
  '--note', '--note-file', '--status', '--artifact', '--limit', '--mention', '--week', '--request-id', '--page-token',
]);
const BOOL_FLAGS = new Set(['--reopen', '--only-unread']);
const REPEATABLE = new Set(['--artifact', '--mention']);

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  bools: Set<string>;
}

function parseArgs(argv: string[], delivery = false): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (BOOL_FLAGS.has(arg) || (delivery && arg === '--confirm')) { bools.add(arg); continue; }
    const eq = arg.indexOf('=');
    const name = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    if (VALUE_FLAGS.has(name)) {
      const value = eq > 0 && arg.startsWith('--') ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || (delivery && eq < 0 && value.startsWith('--'))) throw new Error(`${name} 需要一个值`);
      const list = flags.get(name) ?? [];
      if (list.length > 0 && !REPEATABLE.has(name)) throw new Error(`${name} 只能写一次`);
      list.push(value);
      flags.set(name, list);
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`不认识的参数 ${arg}`);
    positionals.push(arg);
  }
  return { positionals, flags, bools };
}

function one(p: ParsedArgs, name: string): string | undefined {
  return p.flags.get(name)?.[0];
}

function body(p: ParsedArgs, inline: string, file: string, readStdin: () => string): string | undefined {
  const text = one(p, inline);
  const path = one(p, file);
  if (text !== undefined && path !== undefined) throw new Error(`${inline} 与 ${file} 只能二选一`);
  if (path === undefined) return text;
  return path === '-' ? readStdin() : readFileSync(path, 'utf8');
}

function limitOf(p: ParsedArgs): number | undefined {
  const raw = one(p, '--limit');
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error('--limit 需要正整数');
  return n;
}

function requestIdOf(p: ParsedArgs): { requestId?: string } {
  const id = one(p, '--request-id');
  if (id === undefined) return {};
  if (!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) throw new Error('--request-id 只能用字母数字和 ._:-，最长 80');
  return { requestId: id };
}

function noExtra(p: ParsedArgs, max: number): void {
  if (p.positionals.length > max) throw new Error(`多余的参数：${p.positionals.slice(max).join(' ')}`);
}

export function parseSecretaryV2Args(argv: string[], readStdin: () => string): SecretaryV2Action {
  const [group, ...rest] = argv;
  if (!group) throw new Error(SECRETARY_V2_USAGE);
  if (group === 'deliver') {
    if (!rest.length) return { action: 'deliver' };
    const parsed = parseArgs(rest, true);
    if (parsed.positionals.length || [...parsed.bools].some(flag => flag !== '--confirm')
      || [...parsed.flags.keys()].some(flag => !['--chat', '--text', '--text-file', '--mention'].includes(flag))) {
      throw new Error('deliver 只接受 --chat、--text/--text-file、--mention 和 --confirm');
    }
    const chat = one(parsed, '--chat');
    const text = body(parsed, '--text', '--text-file', readStdin);
    return normalizeSecretaryV2Action({ action: 'deliver', mentions: parsed.flags.get('--mention'),
      confirm: parsed.bools.has('--confirm') || undefined, proposal: chat === undefined && text === undefined ? undefined : { chat, text } });
  }
  if (group === 'quoted') {
    if (rest.length !== 1) throw new Error('用法：botmux secretary quoted <om_id>');
    return normalizeSecretaryV2Action({ action: 'quoted', messageId: rest[0] });
  }
  if (group === 'node') {
    const [sub, ...tail] = rest;
    const p = parseArgs(tail);
    const nodeId = p.positionals[0];
    noExtra(p, 1);
    switch (sub) {
      case 'show': return { action: 'node.show', ...(nodeId ? { nodeId } : {}) };
      case 'summary': {
        const text = body(p, '--text', '--text-file', readStdin);
        if (!text?.trim()) throw new Error('node summary 需要 --text 或 --text-file');
        const name = one(p, '--name');
        return { action: 'node.summary', text, ...(nodeId ? { nodeId } : {}), ...(name ? { name } : {}) };
      }
      case 'attach': {
        const parent = one(p, '--parent');
        if (!parent) throw new Error('node attach 需要 --parent');
        return { action: 'node.attach', parent, ...(nodeId ? { nodeId } : {}) };
      }
      case 'archive': return { action: 'node.archive', ...(nodeId ? { nodeId } : {}) };
      default: throw new Error(SECRETARY_V2_USAGE);
    }
  }
  if (group === 'task') {
    const [refOrNew, ...tail] = rest;
    if (!refOrNew) throw new Error(SECRETARY_V2_USAGE);
    const p = parseArgs(tail);
    noExtra(p, 0);
    const note = body(p, '--note', '--note-file', readStdin);
    if (refOrNew === 'new') {
      const title = one(p, '--title');
      const assignee = one(p, '--assignee');
      if (!title?.trim() || !assignee) throw new Error('task new 需要 --title 和 --assignee');
      const chat = one(p, '--chat');
      const topic = one(p, '--topic');
      const node = one(p, '--node');
      if (node && (chat || topic)) throw new Error('--node 不能和 --chat/--topic 同时使用');
      return {
        action: 'task.new', title, assignee,
        ...(chat ? { chat } : {}), ...(topic ? { topic } : {}), ...(node ? { node } : {}),
        ...(note ? { note } : {}), ...requestIdOf(p),
      };
    }
    if (p.bools.has('--reopen')) {
      return { action: 'task.reopen', ref: refOrNew, ...(note ? { note } : {}) };
    }
    const artifacts: Record<string, string> = {};
    for (const pair of p.flags.get('--artifact') ?? []) {
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error('--artifact 需要 key=value');
      artifacts[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const status = one(p, '--status');
    const title = one(p, '--title');
    return {
      action: 'task.update', ref: refOrNew,
      ...(status ? { status } : {}), ...(title ? { title } : {}), ...(note ? { note } : {}),
      ...(Object.keys(artifacts).length ? { artifacts } : {}), ...requestIdOf(p),
    };
  }
  const p = parseArgs(rest);
  if (group === 'inbox') {
    noExtra(p, 0);
    if (one(p, '--topic')) throw new Error('inbox 不支持 --topic；请用 --chat <oc_id> 查看该群话题');
    const chat = one(p, '--chat');
    if (chat !== undefined && !/^oc_[A-Za-z0-9_-]+$/.test(chat)) throw new Error('--chat 必须是 oc_ 开头的群 ID');
    const limit = limitOf(p);
    const onlyUnread = p.bools.has('--only-unread');
    return {
      action: 'inbox',
      ...(chat ? { chat } : {}),
      ...(onlyUnread ? { onlyUnread: true } : {}),
      ...(limit ? { limit } : {}),
    };
  }
  if (group === 'read') {
    const target = p.positionals[0];
    noExtra(p, 1);
    const chat = one(p, '--chat');
    const topic = one(p, '--topic');
    const pageTokenRaw = one(p, '--page-token');
    const pageToken = pageTokenRaw?.trim();
    if (target && (chat || topic)) throw new Error('read 的 <ref|nodeId> 不能与 --chat/--topic 同时使用');
    if (topic && !chat) throw new Error('read 的 --topic 需要同时指定 --chat');
    if (!target && !chat) throw new Error('read 需要 <ref|nodeId> 或 --chat <oc_id>');
    if (chat !== undefined && !/^oc_[A-Za-z0-9_-]+$/.test(chat)) throw new Error('--chat 必须是 oc_ 开头的群 ID');
    if (topic !== undefined && !/^om_[A-Za-z0-9_-]+$/.test(topic)) throw new Error('--topic 必须是 om_ 开头的话题根消息 ID');
    if (pageTokenRaw !== undefined && (!pageToken || pageToken.length > 8192)) throw new Error('--page-token 无效');
    const limit = limitOf(p);
    return {
      action: 'read',
      ...(target ? { target } : {}),
      ...(chat ? { chat } : {}),
      ...(topic ? { topic } : {}),
      ...(limit ? { limit } : {}),
      ...(pageToken ? { pageToken } : {}),
    };
  }
  if (group === 'nudge') {
    const ref = p.positionals[0];
    noExtra(p, 1);
    const text = body(p, '--text', '--text-file', readStdin);
    if (!ref || !text?.trim()) throw new Error('nudge 需要 <ref> 和 --text/--text-file');
    const mentions = p.flags.get('--mention') ?? [];
    return { action: 'nudge', ref, text, ...(mentions.length ? { mentions } : {}), ...requestIdOf(p) };
  }
  if (group === 'find') {
    const keyword = p.positionals.join(' ').trim();
    if (!keyword) throw new Error('find 需要关键词');
    const week = one(p, '--week');
    if (week && !/^\d{4}-W\d{2}$/.test(week)) throw new Error('--week 格式是 YYYY-Www');
    const limit = limitOf(p);
    return { action: 'find', keyword, ...(week ? { week } : {}), ...(limit ? { limit } : {}) };
  }
  throw new Error(SECRETARY_V2_USAGE);
}

/** daemon 侧再收一遍：只接受解析器产出的形状，丢弃宿主字段以外的一切。 */
export function normalizeSecretaryV2Action(raw: unknown): SecretaryV2Action {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_secretary_action');
  const r = raw as Record<string, unknown>;
  const str = (k: string, max = 4000): string | undefined => {
    const v = r[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length > max) throw new Error(`invalid_secretary_field:${k}`);
    return v;
  };
  const need = (k: string, max?: number): string => {
    const v = str(k, max);
    if (!v) throw new Error(`missing_secretary_field:${k}`);
    return v;
  };
  const num = (k: string): number | undefined => {
    const v = r[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`invalid_secretary_field:${k}`);
    return v;
  };
  const bool = (k: string): boolean | undefined => {
    const v = r[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw new Error(`invalid_secretary_field:${k}`);
    return v;
  };
  const strList = (k: string): string[] | undefined => {
    const v = r[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > 20 || v.some(x => typeof x !== 'string' || !x.trim() || x.length > 100)) throw new Error(`invalid_secretary_field:${k}`);
    return v as string[];
  };
  const opt = <T extends Record<string, unknown>>(o: T) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  switch (r.action) {
    case 'node.show': return opt({ action: 'node.show', nodeId: str('nodeId', 200) });
    case 'node.summary': return opt({ action: 'node.summary', text: need('text'), nodeId: str('nodeId', 200), name: str('name', 200) });
    case 'node.attach': return opt({ action: 'node.attach', parent: need('parent', 200), nodeId: str('nodeId', 200) });
    case 'node.archive': return opt({ action: 'node.archive', nodeId: str('nodeId', 200) });
    case 'task.new': return opt({
      action: 'task.new', title: need('title', 400), assignee: need('assignee', 100),
      chat: str('chat', 100), topic: str('topic', 100), node: str('node', 200), note: str('note'), requestId: str('requestId', 80),
    });
    case 'task.update': {
      const artifacts = r.artifacts;
      if (artifacts !== undefined && (typeof artifacts !== 'object' || artifacts === null || Array.isArray(artifacts)
        || Object.values(artifacts).some(v => typeof v !== 'string' || v.length > 500))) {
        throw new Error('invalid_secretary_field:artifacts');
      }
      return opt({
        action: 'task.update', ref: need('ref', 40), status: str('status', 20), title: str('title', 400), note: str('note'),
        artifacts: artifacts as Record<string, string> | undefined, requestId: str('requestId', 80),
      });
    }
    case 'task.reopen': return opt({ action: 'task.reopen', ref: need('ref', 40), note: str('note') });
    case 'deliver': {
      if (Object.keys(r).some(key => !['action', 'proposal', 'mentions', 'confirm'].includes(key))) throw new Error('invalid_secretary_field:deliver');
      const mentions = strList('mentions');
      if (mentions?.some(name => !name.trim() || /[\p{C}<>\u2028\u2029]/u.test(name))) throw new Error('invalid_secretary_field:mentions');
      const options = opt({ action: 'deliver' as const, mentions, confirm: bool('confirm') });
      if (r.proposal === undefined) return options;
      const proposal = r.proposal as Record<string, unknown>;
      if (!proposal || Object.keys(proposal).some(key => key !== 'chat' && key !== 'text')
        || typeof proposal.chat !== 'string' || !/^oc_[\w-]{1,97}$/.test(proposal.chat)
        || typeof proposal.text !== 'string' || !proposal.text.trim() || proposal.text.length > 4000) {
        throw new Error('投送草稿需要群 ID 和非空正文（最多 4000 字符）');
      }
      return { ...options, proposal: { chat: proposal.chat, text: proposal.text } };
    }
    case 'quoted': {
      const messageId = need('messageId', 100);
      if (!/^om_[\w-]+$/.test(messageId)) throw new Error('invalid_secretary_field:messageId');
      return { action: 'quoted', messageId };
    }
    case 'inbox': {
      const chat = str('chat', 100);
      if (chat !== undefined && !/^oc_[A-Za-z0-9_-]+$/.test(chat)) throw new Error('invalid_secretary_field:chat');
      return opt({ action: 'inbox', chat, onlyUnread: bool('onlyUnread'), limit: num('limit') });
    }
    case 'read': {
      const target = str('target', 200);
      const chat = str('chat', 100);
      const topic = str('topic', 100);
      const pageToken = str('pageToken', 8192);
      if ((target && (chat || topic)) || (!target && !chat) || (topic && !chat)) {
        throw new Error('invalid_secretary_field:target');
      }
      if (chat !== undefined && !/^oc_[A-Za-z0-9_-]+$/.test(chat)) throw new Error('invalid_secretary_field:chat');
      if (topic !== undefined && !/^om_[A-Za-z0-9_-]+$/.test(topic)) throw new Error('invalid_secretary_field:topic');
      if (pageToken !== undefined && !pageToken.trim()) throw new Error('invalid_secretary_field:pageToken');
      return opt({ action: 'read', target, chat, topic, limit: num('limit'), pageToken });
    }
    case 'nudge': return opt({ action: 'nudge', ref: need('ref', 40), text: need('text'), mentions: strList('mentions'), requestId: str('requestId', 80) });
    case 'find': return opt({ action: 'find', keyword: need('keyword', 200), week: str('week', 10), limit: num('limit') });
    default: throw new Error('invalid_secretary_action');
  }
}
