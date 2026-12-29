import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { readSecureHostFileSync } from '../../../platform/secure-host-file.js';
import { publicText, type Action, type TaskOrigin } from '../../guest-governance/policy.js';

export type GuestWorkspace = ReadonlyMap<string, string>;

// Host-published text only. A repository reference is an opaque dictionary
// key, never an OS path. Even a valid request cannot enumerate the host cwd.
const filename = z.string().min(1).max(160).regex(/^[a-zA-Z0-9_-]+(?:\/[\p{L}\p{N}_-][\p{L}\p{N}_.-]*)+$/u)
  .refine(name => !/(?:^|\/)(?:auth\.json|credentials(?:\.json)?|id_(?:rsa|ed25519)|private[_-]key|[^/]+\.(?:key|pem|pfx|p12))(?:\/|$)/i.test(name)
    && publicText(name) === name);
const schema = z.object({
  appId: z.string().min(1), chatIds: z.array(z.string().min(1)).min(1).max(256),
  files: z.record(filename, z.string().max(12_000)),
}).strict();

export function publishedWorkspace(path: string) {
  if (!isAbsolute(path)) throw new Error('guest_workspace_invalid');
  const raw = readSecureHostFileSync(path, 4 * 1024 * 1024);
  if (!raw) throw new Error('guest_workspace_missing');
  const input = schema.safeParse(JSON.parse(raw));
  if (!input.success || Object.keys(input.data.files).length > 1000) throw new Error('guest_workspace_invalid');
  const { appId, chatIds, files } = input.data;
  const snapshot = new Map(Object.entries(files).map(([key, value]) => [key, publicText(value)]));
  const revision = createHash('sha256').update(raw).digest('hex');
  return {
    revision,
    forOrigin(origin: Pick<TaskOrigin, 'appId' | 'chatId'>): GuestWorkspace | undefined {
      return origin.appId === appId && chatIds.includes(origin.chatId) ? snapshot : undefined;
    },
  };
}

export const workspaceTools = ['workspace_list', 'workspace_read', 'workspace_search'];
export const workspaceGuide = [
  'workspace_list 的 target 为 current 或仓库名，列出授权公开快照中的文件。',
  'workspace_read 的 target 为清单中的 仓库名/相对路径。workspace_search 的 target 为 current 或仓库名，参数 query 为非空字面量。',
  'shell 或 python 的固定分析配方可用 source=清单中的 仓库名/相对路径 代替 input，沙箱只读已发布的文本。',
].join('\n');

export function readPublished(workspace: GuestWorkspace, action: Action) {
  const { tool, target, parameters } = action;
  if (tool === 'workspace_read') return workspace.get(target);
  if (!workspaceTools.includes(tool)) return;
  const query = parameters.query;
  if (tool === 'workspace_search' && (typeof query !== 'string' || !query.trim())) return;
  const records: unknown[] = [];
  for (const [path, text] of workspace) {
    if (target !== 'current' && !path.startsWith(target + '/')) continue;
    if (tool === 'workspace_list') records.push(path);
    else if (typeof query === 'string') {
      for (const [index, line] of text.split('\n').entries()) {
        if (line.includes(query)) records.push({ path, line: index + 1, text: line.slice(0, 320) });
        if (records.length >= 100) break;
      }
    }
    if (records.length >= 100) break;
  }
  return JSON.stringify(records);
}
