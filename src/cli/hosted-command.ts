import { readPlatformBinding, readPlatformBindingByUrl } from '../platform/binding.js';
import { isManagedAgentHostCommandContext } from '../platform/host-command-context.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import {
  HostedEnrollmentError,
  HostedEnrollmentService,
  type HostedBotEnrollmentRequest,
  type HostedBotEnrollmentResult,
} from '../im/lark/hosted/hosted-enrollment.js';

const USAGE = '用法: botmux hosted enroll --app-id <cli_...> --hosted-bot-id <id> --generation <n> --incarnation <n> [--platform-url <url>] [--brand feishu|lark] [--auth-mode client_assertion|app_secret] [--open-api-base-url <url>] [--enrollment-code <code>] [--replace-other-platform] [--force-replace] [--json]\n一次性接入码也可经 BOTMUX_HOSTED_ENROLLMENT_CODE 提供，避免进入 shell 历史。\n跨平台切换默认拒绝；--replace-other-platform 会先要求旧平台确认解绑，--force-replace 则在旧平台解绑失败时仍强制覆盖本地配置。';

interface LifecycleResult { ok: boolean; message?: string }

class HostedCommandUsageError extends Error {}

export interface HostedCommandDeps {
  isRunning(appId: string): boolean;
  startBot(appId: string): Promise<LifecycleResult>;
  stopBot(appId: string): Promise<LifecycleResult>;
  managedContext?: boolean;
  botsJsonPath?: string;
  env?: NodeJS.ProcessEnv;
  serviceFactory?: (botsJsonPath: string) => { apply(request: HostedBotEnrollmentRequest): Promise<HostedBotEnrollmentResult> };
  log?: (message: string) => void;
  error?: (message: string) => void;
}

const FLAGS: Record<string, string> = {
  '--app-id': 'appId',
  '--hosted-bot-id': 'hostedBotId',
  '--platform-url': 'platformUrl',
  '--brand': 'brand',
  '--auth-mode': 'authMode',
  '--open-api-base-url': 'openApiBaseUrl',
  '--enrollment-code': 'enrollmentCode',
  '--code': 'enrollmentCode',
  '--generation': 'generation',
  '--incarnation': 'incarnation',
};

const BOOLEAN_FLAGS: Record<string, 'allowCrossPlatformOverride' | 'forceCrossPlatformOverride'> = {
  '--replace-other-platform': 'allowCrossPlatformOverride',
  '--force-replace': 'forceCrossPlatformOverride',
};

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Record<string, any> & { json: boolean } {
  const out: Record<string, any> & { json: boolean } = { json: false };
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--json') {
      if (out.json) throw new HostedCommandUsageError('--json 不能重复');
      out.json = true;
      continue;
    }
    const booleanKey = BOOLEAN_FLAGS[arg];
    if (booleanKey) {
      if (seen.has(booleanKey)) throw new HostedCommandUsageError(`${arg} 不能重复`);
      seen.add(booleanKey);
      out[booleanKey] = true;
      continue;
    }
    const equal = arg.indexOf('=');
    const flag = equal >= 0 ? arg.slice(0, equal) : arg;
    const key = FLAGS[flag];
    if (!key) throw new HostedCommandUsageError(`未知参数 ${flag}`);
    if (seen.has(key)) throw new HostedCommandUsageError(`${flag} 不能重复`);
    seen.add(key);
    const value = equal >= 0 ? arg.slice(equal + 1) : argv[++index];
    if (value === undefined || !value.trim()) throw new HostedCommandUsageError(`${flag} 缺少数值`);
    out[key] = value.trim();
  }
  if (!out.enrollmentCode && env.BOTMUX_HOSTED_ENROLLMENT_CODE?.trim()) {
    out.enrollmentCode = env.BOTMUX_HOSTED_ENROLLMENT_CODE.trim();
  }
  return out;
}

function positiveInteger(raw: string | undefined, field: string): number {
  const value = Number(raw);
  if (!raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new HostedCommandUsageError(`${field} 必须是正整数`);
  }
  return value;
}

export async function runHostedCommand(argv: string[], deps: HostedCommandDeps): Promise<number> {
  const log = deps.log ?? (message => console.log(message));
  const errorOut = deps.error ?? (message => console.error(message));
  let json = argv.includes('--json');
  try {
    // UX/consumption guard only; the OS credential boundary remains authoritative.
    if (deps.managedContext ?? isManagedAgentHostCommandContext()) {
      throw new HostedCommandUsageError('botmux 托管接入不能在受管 AI 会话内执行，请在宿主终端运行');
    }
    if (argv.includes('--help') || argv.includes('-h')) {
      log(USAGE);
      return 0;
    }
    if (argv[0] !== 'enroll') throw new HostedCommandUsageError(USAGE);
    const args = parseArgs(argv.slice(1), deps.env ?? process.env);
    json = args.json;
    const platformUrl = args.platformUrl ?? readPlatformBinding()?.platformUrl;
    if (!platformUrl) throw new HostedCommandUsageError('本机未绑定平台，请先执行 botmux bind <平台地址>');
    const request: HostedBotEnrollmentRequest = {
      platformUrl,
      hostedBotId: args.hostedBotId ?? '',
      appId: args.appId ?? '',
      brand: (args.brand ?? 'feishu') as 'feishu' | 'lark',
      ...(args.openApiBaseUrl ? { openApiBaseUrl: args.openApiBaseUrl } : {}),
      enrollmentCode: args.enrollmentCode ?? '',
      generation: positiveInteger(args.generation, 'generation'),
      incarnation: positiveInteger(args.incarnation, 'incarnation'),
      mode: 'ws',
      authMode: (args.authMode ?? 'client_assertion') as 'client_assertion' | 'app_secret',
      ...(args.allowCrossPlatformOverride === true ? { allowCrossPlatformOverride: true } : {}),
      ...(args.forceCrossPlatformOverride === true ? { forceCrossPlatformOverride: true } : {}),
    };
    const botsJsonPath = deps.botsJsonPath ?? resolveBotsConfigFile();
    const service = deps.serviceFactory?.(botsJsonPath) ?? new HostedEnrollmentService({
      botsJsonPath,
      readBinding: readPlatformBindingByUrl,
      isRunning: deps.isRunning,
      startBot: deps.startBot,
      stopBot: deps.stopBot,
    });
    const result = await service.apply(request);
    if (json) log(JSON.stringify(result));
    else log(`托管接入完成：${result.appId} → ${result.hostedBotId}（${result.restarted ? '已重启' : '配置已保存'}）`);
    return 0;
  } catch (error) {
    // Do not print arbitrary platform/Node errors: they can reflect the request
    // code or credential. Controlled errors contain fixed or normalized-origin,
    // secret-free text.
    const previousPlatformUrl = error instanceof HostedEnrollmentError ? error.previousPlatformUrl : undefined;
    const message = (error instanceof HostedEnrollmentError || error instanceof HostedCommandUsageError
      ? error.message
      : '托管接入失败') + (previousPlatformUrl ? `；旧平台：${previousPlatformUrl}` : '');
    if (json) log(JSON.stringify({
      ok: false,
      error: error instanceof HostedEnrollmentError ? error.code : 'hosted_command_failed',
      message,
      ...(previousPlatformUrl ? { previousPlatformUrl } : {}),
    }));
    else errorOut(message);
    return 1;
  }
}
