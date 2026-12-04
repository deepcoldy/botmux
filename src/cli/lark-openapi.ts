import {
  readGlobalOpenApiBaseUrls,
  writeGlobalLarkOpenApiBaseUrls,
} from '../global-config.js';
import { larkHosts, type Brand } from '../im/lark/lark-runtime-hosts.js';
import { isManagedAgentHostCommandContext } from '../platform/host-command-context.js';

export interface LarkOpenApiCommandDeps {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Best-effort local IPC broadcast; returns acknowledged/failed counts. */
  notifyDaemons?: () => Promise<{ notified: number; failed: number }>;
  /** Authority gate override for tests; defaults to the host-context detector. */
  isManagedAgentContext?: () => boolean;
}

const USAGE = '用法：botmux lark-openapi [show [feishu|lark]] | set <feishu|lark> <https-origin> | clear <feishu|lark>';

function parseBrand(value: string | undefined): Brand | null {
  return value === 'feishu' || value === 'lark' ? value : null;
}

/** `botmux lark-openapi` — strict locked user-config writes plus live reload. */
export async function runLarkOpenApiCommand(args: string[], deps: LarkOpenApiCommandDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? console.log;
  const stderr = deps.stderr ?? console.error;
  const action = args[0] ?? 'show';
  if (action === 'show' || action === 'get') {
    if (args.length > 2 || (args[1] !== undefined && !parseBrand(args[1]))) {
      stderr(USAGE);
      return 2;
    }
    const configured = readGlobalOpenApiBaseUrls();
    const brands = args[1] ? [parseBrand(args[1])!] : ['feishu', 'lark'] as const;
    const view = Object.fromEntries(brands.map(brand => [brand, {
      configured: configured[brand] ?? null,
      effective: larkHosts(brand).openApi,
    }]));
    stdout(JSON.stringify(args[1] ? view[args[1] as Brand] : view, null, 2));
    return 0;
  }

  const brand = parseBrand(args[1]);
  if (!brand || (action !== 'set' && action !== 'clear') || (action === 'set' ? args.length !== 3 : args.length !== 2)) {
    stderr(USAGE);
    return 2;
  }

  // 与 `botmux bind|unbind` 同一道宿主终端边界：set/clear 会改写「应用凭证发往
  // 哪个网关」并广播热切，托管 AI 会话不得修改宿主机全网关；show 只读，保持可用。
  const managedContext = deps.isManagedAgentContext ?? isManagedAgentHostCommandContext;
  if (managedContext()) {
    stderr('❌ botmux lark-openapi set|clear 只能在宿主终端执行；托管 AI 会话不能修改宿主机 OpenAPI 基址。');
    return 2;
  }

  try {
    writeGlobalLarkOpenApiBaseUrls({ [brand]: action === 'clear' ? null : args[2] });
    const configured = readGlobalOpenApiBaseUrls()[brand] ?? null;
    stdout(JSON.stringify({ ok: true, brand, configured, effective: larkHosts(brand).openApi }));
  } catch (error) {
    stderr(`OpenAPI 基址写入失败: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (deps.notifyDaemons) {
    try {
      const result = await deps.notifyDaemons();
      if (result.notified > 0) stdout(`已通知 ${result.notified} 个在线 daemon 热切；无需重启或中断会话。`);
      else stdout('当前没有在线 daemon 确认；下次启动或 30 秒周期核对时生效。');
      if (result.failed > 0) stderr(`有 ${result.failed} 个 daemon 未确认，将由其 30 秒周期核对兜底。`);
    } catch {
      stderr('在线 daemon 通知失败；配置已保存，将由 30 秒周期核对兜底。');
    }
  }
  return 0;
}
