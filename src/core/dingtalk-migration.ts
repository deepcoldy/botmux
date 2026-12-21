import { lstatSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readPluginRegistryStrictSnapshot } from '../services/plugin-registry-store.js';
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

/** An ENOENT from readdir is not enough to prove a fresh host: a dangling root,
 * connections symlink, or dangling existing ancestor produces the same error. */
function legacyDingtalkMissingPresence(root: string, directory: string): LegacyDingtalkConfigPresence {
  try {
    lstatSync(directory);
    return 'unknown';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
  }

  // Walk to the first existing ancestor. A normal missing tree below a real
  // directory is absent; an existing non-directory or a symlink whose target
  // cannot be resolved as a directory makes the old state unknown instead.
  let candidate = root;
  for (;;) {
    try {
      const entry = lstatSync(candidate);
      if (entry.isSymbolicLink()) {
        try {
          return statSync(candidate).isDirectory() ? 'absent' : 'unknown';
        } catch {
          return 'unknown';
        }
      }
      return entry.isDirectory() ? 'absent' : 'unknown';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
      const parent = dirname(candidate);
      if (parent === candidate) return 'unknown';
      candidate = parent;
    }
  }
}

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
  root = resolve(root);
  const directory = join(root, 'connections');
  let present = false;
  let incomplete = false;
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
      // A hashed non-directory is a broken registry, not an empty one.
      if (!entry.isDirectory()) return 'unknown';
      try {
        lstatSync(join(directory, entry.name, 'config.json'));
        present = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // The old writer publishes config.json after creating the connection
          // and its secret/state. A half-published registry is not a fresh host.
          incomplete = true;
          continue;
        }
        return 'unknown';
      }
    }
    // Damage or a half-published item dominates complete siblings; the answer
    // must not depend on readdir order.
    if (incomplete) return 'unknown';
    return present ? 'present' : 'absent';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    return legacyDingtalkMissingPresence(root, directory);
  }
}

export function hasLegacyDingtalkConfig(root = legacyDingtalkRoot()): boolean {
  // Unknown is recovery-required configuration, not proof of a fresh host.
  return detectLegacyDingtalkConfig(root) !== 'absent';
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
    const registry = (options.readRegistry ?? readPluginRegistryStrictSnapshot)();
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

const REGISTRY_UNKNOWN_GUIDANCE = [
  '请先备份并检查 ~/.botmux/plugins-registry.json；修复前不要执行 plugin install，以免把未知注册状态当成空表覆盖。',
  '恢复注册表后重新执行当前命令，获取与确认状态一致的操作指引。',
];

/** Log-safe, actionable guidance. No config values, credential references or secrets. */
export function dingtalkMigrationMessages(
  status: ReturnType<typeof inspectDingtalkMigration>,
): string[] {
  if (status.legacy === 'unknown') return [
    '无法检查旧版内置钉钉配置目录；未修改任何文件，也不能把此状态当作从未配置。',
    '请检查 BOTMUX_DINGTALK_ROOT 或 ~/.botmux/dingtalk 的目录类型与权限；不要删除旧数据，恢复后重启以获取迁移指引。',
  ];
  if (status.legacy !== 'present') return [];
  if (status.plugin === 'installed') return [
    '检测到旧版内置钉钉配置；官方插件已安装，配置与凭据引用保持原位，将由插件 service 接管，主仓不会再启动内置 gateway。',
    `可用 botmux dingtalk-plugin status --json 核对；如 service 未运行，执行 ${DINGTALK_PLUGIN_SERVICE_START_COMMAND}。确认前不要同时运行旧版 gateway。`,
  ];
  if (status.plugin === 'unknown') return [
    '检测到旧版内置钉钉配置，但插件注册表不可信，无法确认安装状态；配置未做修改。',
    ...REGISTRY_UNKNOWN_GUIDANCE,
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
    plugin = hasOfficialDingtalkPlugin((options.readRegistry ?? readPluginRegistryStrictSnapshot)())
      ? 'installed' : 'missing';
  } catch {
    plugin = 'unknown';
  }
  if (plugin === 'unknown') {
    print('插件注册表不可信，暂时无法确认安装状态；不会给出可能覆盖现有记录的安装指引。');
    for (const line of REGISTRY_UNKNOWN_GUIDANCE) print(line);
    return args.includes('--help') || args.includes('-h') ? 0 : 1;
  }
  if (plugin === 'installed') {
    print(`插件已安装。若此命令尚未交给插件，请执行：${DINGTALK_PLUGIN_ENABLE_COMMAND}`);
    print(`启动或核对插件服务：${DINGTALK_PLUGIN_SERVICE_START_COMMAND}`);
  } else {
    for (const line of INSTALL_GUIDANCE) print(line);
  }
  print('安装后可使用 botmux dingtalk-plugin setup 配置新连接，或用 botmux dingtalk-plugin status --json 核对旧连接。');
  return args.includes('--help') || args.includes('-h') ? 0 : 1;
}
