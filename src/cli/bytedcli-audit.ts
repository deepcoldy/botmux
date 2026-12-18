import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { bytedcliInvocationRoot, queryBytedcliInvocations } from '../core/bytedcli-invocation-audit.js';

export function runBytedcliAuditCommand(args: readonly string[], write: (text: string) => void = text => process.stdout.write(text),
  paths = { dataDir: resolveBotmuxDataDir(), brokerRoot: join(homedir(), '.botmux', 'host-authority', 'bytedcli-broker', 'audit') }): number {
  try {
    const { values } = parseArgs({ args: [...args], options: {
      session: { type: 'string' }, bot: { type: 'string' }, identity: { type: 'string' },
      result: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      write('用法: botmux bytedcli-audit [--session ID] [--bot APP_ID] [--identity machine|user|none] [--result success|failure] [--limit N] [--json]\n');
      return 0;
    }
    const limit = values.limit === undefined ? 100 : Number(values.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000
      || values.identity !== undefined && !['machine', 'user', 'none'].includes(values.identity)
      || values.result !== undefined && !['success', 'failure'].includes(values.result)) throw new Error('invalid_options');
    const roots = [paths.brokerRoot];
    if (values.session) roots.push(bytedcliInvocationRoot(paths.dataDir, values.session));
    else {
      let sessions: string[] = [];
      try { sessions = readdirSync(join(paths.dataDir, 'bytedcli-audit')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      for (const session of sessions) {
        if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(session) && session !== '.' && session !== '..') roots.push(bytedcliInvocationRoot(paths.dataDir, session));
      }
    }
    const rows = queryBytedcliInvocations(roots, { sessionId: values.session, botAppId: values.bot, limit,
      identity: values.identity === 'user' ? 'actor' : values.identity as 'machine' | 'none' | undefined,
      success: values.result === undefined ? undefined : values.result === 'success' });
    if (values.json) write(JSON.stringify(rows, null, 2) + '\n');
    else if (!rows.length) write('没有匹配的 bytedcli 调用记录。\n');
    else for (const row of rows) {
      const identity = row.executionIdentity === 'machine' ? '机器' : row.executionIdentity === 'actor' ? '用户' : '未使用身份';
      const account = [row.accountUsername, row.accountEmail, row.actorOpenId].filter(Boolean).join(' / ');
      const result = row.success === null || row.success === undefined ? '结果未知' : row.success ? '成功' : '失败';
      write(`${row.timestamp}  ${result}  ${identity}${account ? ` (${account})` : ''}  模式=${row.executionMode}  会话=${row.sessionId}\n`
        + `  bytedcli ${row.command.join(' ')}  requestId=${row.requestId}${row.exitCode === undefined ? '' : `  exit=${row.exitCode}`}${row.errorCode ? `  error=${row.errorCode}` : ''}\n`);
    }
    return 0;
  } catch {
    write('无法读取 bytedcli 调用记录或参数无效；运行 botmux bytedcli-audit --help 查看用法。\n');
    return 2;
  }
}
