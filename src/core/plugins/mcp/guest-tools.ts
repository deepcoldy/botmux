import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPublished, workspaceGuide, workspaceTools, type GuestWorkspace } from './guest-workspace.js';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { bwrapExecutable } from '../../system-bwrap.js';
import type { PublicMessage } from '../../guest-governance/ledger.js';
import { publicText, type Action, type ToolHost } from '../../guest-governance/policy.js';

const analysis = new Set(['shell', 'python']);
const local = ['history', ...analysis];
const recipes = ['counts', 'matches', 'join'];

function validRecipe({ target, parameters }: Action, workspace?: GuestWorkspace) {
  const input = typeof parameters.input === 'string' && parameters.source === undefined;
  const file = parameters.input === undefined && typeof parameters.source === 'string' && workspace?.has(parameters.source);
  return target === 'scratch' && recipes.includes(String(parameters.recipe))
    && (input || file) && (parameters.pattern === undefined || typeof parameters.pattern === 'string')
    && Object.keys(parameters).every(k => ['recipe', 'input', 'source', 'pattern'].includes(k));
}

// Fixed programs consume data only via stdin. Neither the request nor a tool
// result is executable code, an argv fragment, a file path or a search regex.
const python = [
  'import collections,json,sys',
  'p=json.load(sys.stdin)',
  'lines=(open("/workspace/repos/input.txt", encoding="utf8").read() if "source" in p else p["input"]).splitlines()',
  'if p["recipe"]=="counts": print(json.dumps(collections.Counter(lines),ensure_ascii=False))',
  'elif p["recipe"]=="join": print("\\n".join(sorted(set(lines))))',
  'else: print("\\n".join(line for line in lines if p.get("pattern","") in line))',
].join('\n');
const awk = 'NR==1{op=$0;next} NR==2{pattern=$0;next} op=="matches"{if(index($0,pattern))print;next} {n[$0]++} END{for(i in n)if(op=="counts")print i,n[i];else print i}';

export function analysisSandboxArgs(program: string[], readOnlyRepos?: string) {
  return ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', ...['bin','lib','lib64'].filter(name => existsSync('/usr/' + name))
      .flatMap(name => ['--symlink', 'usr/' + name, '/' + name]),
    '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/analysis-scratch',
    ...(readOnlyRepos ? ['--ro-bind', readOnlyRepos, '/workspace/repos'] : []),
    '--chdir', '/tmp/analysis-scratch', ...program];
}

async function analyze(action: Action, signal: AbortSignal, readOnlyRepos?: string, workspace?: GuestWorkspace): Promise<string> {
  const sandbox = process.platform === 'linux' && bwrapExecutable();
  if (!sandbox || !validRecipe(action, workspace)) throw new Error('guest_analysis_unsupported');
  const p = action.parameters;
  // Materialize only the selected, already-redacted publication. The model
  // never chooses the mount source or any path inside the sandbox.
  const source = typeof p.source === 'string' ? workspace?.get(p.source) : undefined;
  const stage = source !== undefined ? mkdtempSync(join(tmpdir(), 'guest-public-')) : undefined;
  try {
    if (stage) writeFileSync(join(stage, 'input.txt'), source!, { mode: 0o600, flag: 'wx' });
    const program = action.tool === 'python' ? ['/usr/bin/python3', '-ISB', '-c', python] : [realpathSync('/usr/bin/awk'), awk, ...(stage ? ['-', '/workspace/repos/input.txt'] : [])];
    const input = action.tool === 'python' ? JSON.stringify(p) : [p.recipe, String(p.pattern ?? '').replace(/[\r\n]/g, ''), p.input].join('\n');
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(sandbox, analysisSandboxArgs(program, stage ?? readOnlyRepos), {
        env: { HOME: '/tmp/analysis-scratch', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        cwd: '/', encoding: 'utf8', signal, timeout: 5000, maxBuffer: 64 * 1024,
      }, (error, stdout) => error ? reject(new Error('guest_analysis_failed')) : resolve(stdout));
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

/** Host extensions are installed by the operator. Never derive a tool binding
 * from an agent-supplied MCP server declaration or executable path. */
export function scopedGuestTools(history: PublicMessage[], extension?: ToolHost, readOnlyRepos?: string, workspace?: GuestWorkspace): ToolHost {
  const available = process.platform === 'linux' && bwrapExecutable() ? local : ['history'];
  const names = [...available, ...(workspace ? workspaceTools : []),
    ...(extension?.names ?? []).filter(name => !local.includes(name) && !workspaceTools.includes(name))];
  return {
    names, guide: [extension?.guide, workspace && workspaceGuide].filter(Boolean).join('\n'),
    async observe(event) {
      if (event.tool === 'inspect_tool_spec' && (local.includes(event.target) || workspaceTools.includes(event.target))) return;
      return extension?.observe?.(event);
    },
    describe(tool, origin) {
      if (!names.includes(tool)) return;
      if (!local.includes(tool) && !workspaceTools.includes(tool)) return extension?.describe?.(tool, origin);
      const description = analysis.has(tool)
        ? 'target=scratch，recipe 为 counts、matches 或 join，按行统计、按 pattern 字面匹配或去重。提供 input 文本'
          + (workspace ? ' 或 source 公开快照键。' : '。')
        : tool === 'history' ? 'target=current 或同话题消息 ID。' : workspaceGuide;
      return { effect: 'read', description, revision: 'scoped-v1' };
    },
    canonicalName: extension?.canonicalName?.bind(extension),
    inspect(action, origin) {
      if (!names.includes(action.tool)) return;
      if (local.includes(action.tool) || workspaceTools.includes(action.tool)) {
        const allowed = action.tool === 'history' || (workspaceTools.includes(action.tool)
          ? workspace && readPublished(workspace, action) !== undefined : validRecipe(action, workspace));
        return { effect: allowed ? 'read' : 'forbidden', description: action.tool,
          revision: 'scoped-v1' };
      }
      return extension?.inspect(action, origin);
    },
    async execute(action, context) {
      if (action.tool === 'history') {
        const messages = history.filter(m => action.target === 'current' || action.target === m.id);
        return { publicSummary: publicText(JSON.stringify(messages)) };
      }
      if (workspace && workspaceTools.includes(action.tool)) {
        const text = readPublished(workspace, action);
        if (text === undefined) throw new Error('guest_workspace_denied');
        return { publicSummary: publicText(text) };
      }
      if (analysis.has(action.tool)) return { publicSummary: await analyze(action, context.signal, readOnlyRepos, workspace) };
      if (!extension || !extension.names.includes(action.tool)) throw new Error('guest_tool_missing');
      return extension.execute(action, context);
    },
  };
}
