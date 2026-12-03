import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalDingtalkPath, dingtalkConfigId, dingtalkConfigPath, dingtalkPrivateDirectoryExists, dingtalkRoot } from '../../im/dingtalk/config/discovery.js';
import { dingtalkFleetMemberName } from '../../im/dingtalk/contract/fleet-member.js';
import { fleetLogDir } from '../../core/fleet-runtime.js';
import { detectSandboxContext, type SandboxContext } from '../sandbox-host-hint.js';
import { readDingtalkConfiguration } from '../../im/dingtalk/config/store.js';
import { readDingtalkSecret } from '../../im/dingtalk/config/config.js';
import { listDingtalkFleetConnections } from '../../im/dingtalk/config/fleet-members.js';
import { readDingtalkRuntime, inspectDingtalkRuntime } from '../../im/dingtalk/config/runtime.js';
import { runDingtalkGateway } from '../../im/dingtalk/gateway/command.js';
import { runDingtalkIdentify } from './identify.js';
import { runDingtalkLifecycle } from './lifecycle.js';
import { dingtalkCliFailure } from './errors.js';

export const DINGTALK_USAGE = `用法：
  botmux dingtalk --config <配置文件>             前台运行已配对连接
  botmux dingtalk start|stop|restart <成员名或配置ID>
  botmux dingtalk start|stop|restart --config <配置文件>
  botmux dingtalk status [--json]
  botmux dingtalk logs --config <配置文件> [--core] [--lines 100]
  botmux dingtalk identify --config <配置文件> --output <新文件>
  botmux dingtalk identify --client-id <ID> --secret-file <私有文件> --output <新文件>
首次接入请运行 botmux setup，在交互来源菜单选择钉钉。凭据不接受明文命令行参数。`;

function tailLog(file: string, lines: number): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error();
    const size = Math.min(stat.size, 256 * 1024), buffer = Buffer.alloc(size);
    const length = readSync(fd, buffer, 0, size, stat.size - size);
    return buffer.subarray(0, length).toString('utf8').split('\n').slice(-lines).join('\n');
  } finally { closeSync(fd); }
}

export async function runDingtalkCli(args: string[], options: {
  signal?: AbortSignal;
  print?: (line: string) => void;
  note?: (line: string) => void;
  root?: string;
  logDir?: string;
  sandbox?: SandboxContext;
  inspectRuntime?: typeof inspectDingtalkRuntime;
} = {}): Promise<number> {
  const print = options.print ?? console.log;
  const context = options.sandbox ?? detectSandboxContext();
  const requireHost = () => { if (context.inSandbox) throw new Error('dingtalk_host_required'); };
  try {
    const root = canonicalDingtalkPath(options.root ?? dingtalkRoot());
    const { values, positionals } = parseArgs({
      args, strict: true, allowPositionals: true,
      options: {
        config: { type: 'string' }, output: { type: 'string' }, 'client-id': { type: 'string' },
        'secret-file': { type: 'string' }, 'secret-env': { type: 'string' },
        lines: { type: 'string' }, core: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) { print(DINGTALK_USAGE); return 0; }
    const [op, target, ...extra] = positionals;
    if (extra.length) throw new Error('usage');
    const only = (...keys: string[]) => {
      if (Object.keys(values).some(key => !keys.includes(key))) throw new Error('usage');
    };
    if (op === 'status') {
      only('json'); if (target) throw new Error('usage');
      let connections;
      try { connections = listDingtalkFleetConnections(root); }
      catch { throw new Error('dingtalk_status_unavailable'); }
      const rows = connections.map(connection => {
        let phase = 'unknown';
        try {
          const runtime = readDingtalkRuntime(join(dirname(connection.file), 'runtime.json'), root);
          // A private PID namespace can report a healthy host process missing
          // (or reuse its PID). Never probe/infer offline across that boundary.
          if (context.hostProcessesHidden) { /* keep unknown */ }
          else if (!runtime) phase = context.inSandbox ? 'unknown' : 'offline';
          else if (runtime.configId === connection.configId) {
            const inspection = (options.inspectRuntime ?? inspectDingtalkRuntime)(runtime);
            phase = inspection.status === 'exact' ? runtime.phase : inspection.status === 'stale' ? 'offline' : 'unknown';
          }
        } catch { /* unknown is not offline */ }
        return { member: connection.memberName, configId: connection.configId, desired: connection.desired, phase };
      });
      print(values.json ? JSON.stringify(rows) : rows.map(row => `${row.member}  ${row.desired}  ${row.phase}`).join('\n') || '尚无钉钉连接。');
      if (context.inSandbox) (options.note ?? console.error)('当前为沙盒只读视图；宿主状态可能不可见。请在宿主终端执行 botmux dingtalk status 确认，不要据此重启。');
      return 0;
    }
    if (op === 'start' || op === 'stop' || op === 'restart') {
      only('config','json');
      if (Boolean(target) === Boolean(values.config)) throw new Error('usage');
      requireHost();
      const result = await runDingtalkLifecycle({ op, target: values.config ? resolve(values.config) : target!, root });
      print(values.json ? JSON.stringify(result) : result.message);
      return result.ok ? 0 : 1;
    }
    if (op === 'identify') {
      only('config','output','client-id','secret-file','secret-env');
      if (!values.output || target) throw new Error('usage');
      let clientId: string, robotCode: string | undefined, corpId: string | undefined;
      let secret: () => string;
      if (values.config) {
        if (values['client-id'] || values['secret-file'] || values['secret-env']) throw new Error('usage');
        requireHost();
        const config = readDingtalkConfiguration(resolve(values.config), root).config;
        ({ clientId, robotCode, corpId } = config);
        secret = () => readDingtalkSecret(config);
      } else {
        clientId = values['client-id'] ?? '';
        if (!clientId || Boolean(values['secret-file']) === Boolean(values['secret-env'])
          || (values['secret-env'] && !/^DINGTALK_[A-Z0-9_]+$/.test(values['secret-env']))) throw new Error('usage');
        requireHost();
        const reference = { secretFile: values['secret-file'] ? resolve(values['secret-file']) : undefined, secretEnv: values['secret-env'] };
        secret = () => readDingtalkSecret(reference);
      }
      await runDingtalkIdentify({
        clientId, robotCode, corpId, secret,
        botRoot: dirname(dingtalkConfigPath(clientId, root)),
        output: resolve(values.output), signal: options.signal,
        onChallenge: code => print(`请在机器人单聊发送完整验证码：${code}`),
      });
      print(`身份验证结果已写入私有文件：${resolve(values.output)}（未修改权限名单）`);
      return 0;
    }
    if (op === 'logs') {
      only('config','lines','core');
      if (!values.config || target) throw new Error('usage');
      const lines = values.lines ? Number(values.lines) : 100;
      if (!Number.isInteger(lines) || lines < 1 || lines > 2000) throw new Error('usage');
      // Check the raw path before canonicalization so private-tree symlinks
      // cannot disappear from the validation walk.
      dingtalkPrivateDirectoryExists(dirname(resolve(values.config)), root);
      const file = canonicalDingtalkPath(values.config);
      const parts = relative(resolve(root), file).split(sep);
      if (parts.length !== 3 || parts[0] !== 'connections' || !/^[a-f0-9]{64}$/.test(parts[1]!)
        || parts[2] !== 'config.json') throw new Error('dingtalk_log_target_invalid');
      // Diagnose broken/missing config and desired-state files too: do not
      // parse either just to find logs. Still reject user symlink ancestors.
      dingtalkPrivateDirectoryExists(dirname(file), root);
      const base = values.core ? join(dirname(file), 'core')
        : join(options.logDir ?? fleetLogDir(), dingtalkFleetMemberName(dingtalkConfigId(file)));
      let found = false, failed = false;
      for (const kind of ['out', 'err']) {
        const log = `${base}-${kind}.log`;
        try { const text = tailLog(log, lines); found = true; print(`--- ${log} ---\n${text}`); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            failed = true; print(`无法安全读取日志：${log}，请检查文件类型和权限。`);
          }
        }
      }
      if (!found && !failed) print(`尚无日志文件：${base}-{out,err}.log。前台网关输出在启动终端。`);
      if (context.inSandbox) (options.note ?? console.error)('沙盒可能无法读取宿主日志；请在宿主终端执行同一 logs 命令核查。');
      return failed ? 1 : 0;
    }
    if (!op && values.config) {
      only('config');
      requireHost();
      return await runDingtalkGateway(resolve(values.config), { signal: options.signal });
    }
    throw new Error('usage');
  } catch (error) {
    const failure = dingtalkCliFailure(error);
    print(failure.message);
    if (failure.usage) print(DINGTALK_USAGE);
    return failure.exitCode;
  }
}
