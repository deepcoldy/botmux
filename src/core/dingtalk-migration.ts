import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readPluginRegistrySnapshot } from '../services/plugin-registry-store.js';
import {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_ID,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_MARKET_URL,
  DINGTALK_PLUGIN_PACKAGE,
  DINGTALK_PLUGIN_SERVICE_START_COMMAND,
} from './dingtalk-plugin-contract.js';

export {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_ID,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_MARKET_URL,
  DINGTALK_PLUGIN_PACKAGE,
  DINGTALK_PLUGIN_SERVICE_START_COMMAND,
} from './dingtalk-plugin-contract.js';

export type LegacyDingtalkConfigPresence = 'absent' | 'present' | 'unknown';
export type DingtalkPluginPresence = 'missing' | 'installed' | 'unknown';

export interface DingtalkPluginRegistryProbe {
  plugins: Record<string, {
    packageName?: unknown;
    manifest?: { service?: { nativeGateway?: unknown } };
  }>;
}

/** The data root is a compatibility contract of @botmux-ai/plugin-dingtalk. */
export function legacyDingtalkRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOTMUX_DINGTALK_ROOT ?? join(env.HOME ?? homedir(), '.botmux', 'dingtalk');
}

/**
 * Detect registered legacy connections without opening config.json or a secret.
 * Presence, not validity, triggers migration guidance: malformed input must not
 * make an existing configuration disappear silently. This function never writes.
 */
export function detectLegacyDingtalkConfig(
  root = legacyDingtalkRoot(),
): LegacyDingtalkConfigPresence {
  try {
    const directory = join(root, 'connections');
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
      // A hashed non-directory is a broken registry, not an empty one.
      if (!entry.isDirectory()) return 'unknown';
      try {
        lstatSync(join(directory, entry.name, 'config.json'));
        return 'present';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return 'unknown';
      }
    }
    return 'absent';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

export function hasLegacyDingtalkConfig(root = legacyDingtalkRoot()): boolean {
  return detectLegacyDingtalkConfig(root) === 'present';
}

/** Do not mistake an unrelated package that happens to claim the id for the official channel. */
export function hasOfficialDingtalkPlugin(registry: DingtalkPluginRegistryProbe): boolean {
  const record = registry.plugins[DINGTALK_PLUGIN_ID];
  return record?.packageName === DINGTALK_PLUGIN_PACKAGE
    && record.manifest?.service?.nativeGateway === 1;
}

export function inspectDingtalkMigration(options: {
  env?: NodeJS.ProcessEnv;
  root?: string;
  readRegistry?: () => DingtalkPluginRegistryProbe;
} = {}): { legacy: LegacyDingtalkConfigPresence; plugin: DingtalkPluginPresence } {
  const legacy = detectLegacyDingtalkConfig(options.root ?? legacyDingtalkRoot(options.env));
  if (legacy !== 'present') return { legacy, plugin: 'unknown' };
  try {
    const registry = (options.readRegistry ?? readPluginRegistrySnapshot)();
    return { legacy, plugin: hasOfficialDingtalkPlugin(registry) ? 'installed' : 'missing' };
  } catch {
    return { legacy, plugin: 'unknown' };
  }
}

const INSTALL_GUIDANCE = [
  `安装官方插件：${DINGTALK_PLUGIN_INSTALL_COMMAND}`,
  `启用并启动：${DINGTALK_PLUGIN_ENABLE_COMMAND} && ${DINGTALK_PLUGIN_SERVICE_START_COMMAND}`,
  `也可在 Dashboard 插件市场安装：${DINGTALK_PLUGIN_MARKET_URL}`,
];

/** Log-safe, actionable guidance. No config values, credential references or secrets. */
export function dingtalkMigrationMessages(
  status: ReturnType<typeof inspectDingtalkMigration>,
): string[] {
  if (status.legacy !== 'present') return [];
  if (status.plugin === 'installed') return [
    '检测到旧版内置钉钉配置；配置与凭据引用保持原位，已由官方插件接管，主仓不会再启动内置 gateway。',
    '可用 botmux dingtalk-plugin status --json 核对连接；确认前不要同时运行旧版 gateway。',
  ];
  if (status.plugin === 'unknown') return [
    '检测到旧版内置钉钉配置，但无法确认官方插件安装状态；配置未做修改。',
    ...INSTALL_GUIDANCE,
  ];
  return [
    '检测到旧版内置钉钉配置；内置通道已移除，原有配置与凭据引用均已保留，尚未由插件接管。',
    ...INSTALL_GUIDANCE,
    '插件复用原 ~/.botmux/dingtalk 数据根；启动后运行 botmux dingtalk-plugin status --json 核对，不要同时运行旧版 gateway。',
  ];
}

/** Fallback after generic plugin CLI dispatch found no enabled DingTalk command. */
export function runDingtalkMigrationCli(args: readonly string[], options: {
  env?: NodeJS.ProcessEnv;
  root?: string;
  readRegistry?: () => DingtalkPluginRegistryProbe;
  print?: (line: string) => void;
} = {}): number {
  const print = options.print ?? console.log;
  print('内置钉钉通道已迁移到官方插件 @botmux-ai/plugin-dingtalk；旧配置和凭据引用不会被删除或改写。');
  let plugin: DingtalkPluginPresence;
  try {
    plugin = hasOfficialDingtalkPlugin((options.readRegistry ?? readPluginRegistrySnapshot)())
      ? 'installed' : 'missing';
  } catch {
    plugin = 'unknown';
  }
  if (plugin === 'installed') {
    print(`插件已安装。若此命令尚未交给插件，请执行：${DINGTALK_PLUGIN_ENABLE_COMMAND}`);
    print(`启动或核对插件服务：${DINGTALK_PLUGIN_SERVICE_START_COMMAND}`);
  } else {
    if (plugin === 'unknown') print('暂时无法确认插件安装状态；如已安装，请检查插件注册表后再执行下列启用命令。');
    for (const line of INSTALL_GUIDANCE) print(line);
  }
  print('安装后可使用 botmux dingtalk-plugin setup 配置新连接，或用 botmux dingtalk-plugin status --json 核对旧连接。');
  return args.includes('--help') || args.includes('-h') ? 0 : 1;
}
