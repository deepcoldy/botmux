/**
 * `botmux setup <list|add|configure|edit|remove>` 非 TUI（脚本化）模式：argv 解析 + 纯映射。
 *
 * 动机：给 coding agent / 脚本一个**字段级**的稳定接口。以前脚本化 setup 只能
 * 对交互问答「管道喂数字」，TUI 问题序列一变（比如新增一问）答案就静默错位；
 * flag 形式不依赖问题顺序，天然稳定。
 *
 * 本模块保持纯函数（不碰 fs / 网络 / process），可单测；目录存在性校验、
 * 凭证校验（tenant_access_token）、bots.json 读写等副作用留在 cli.ts 执行层。
 */
import {
  applyBotConfigEdits,
  assertOwnerWhenChatGroups,
  hasOwnerEntry,
  type BotConfigEditInput,
} from './bot-config-editor.js';
import { resolveCliSelection } from './cli-selection.js';
import type { CliRuntimeConfig } from '../adapters/cli/runtime.js';

/** add / edit 共用的 bot 字段 flag（原始字符串，'-' 表示清空，语义同 TUI 编辑）。 */
export interface SetupBotFlags {
  name?: string;
  /** 仅 add --create-app：飞书开放平台应用名称；留空由执行层生成 botmux-N。 */
  appName?: string;
  /** 仅 add --create-app：新建飞书应用的图标（本地 PNG 路径）；缺省用 botmux 默认图标。 */
  appIcon?: string;
  appId?: string;
  appSecret?: string;
  /** CLI 选择键：cliId 或网关键（aiden-x-claude / ttadk-x-codex …），见 CLI_SELECT_OPTIONS。 */
  cli?: string;
  cliPath?: string;
  /** JSON CliRuntimeConfig, or '-' to clear it. */
  cliRuntime?: string;
  wrapperCli?: string;
  model?: string;
  backend?: string;
  /** 仓库选择卡片的扫描根目录（逗号分隔多个）。 */
  workingDir?: string;
  /** 固定默认目录：新话题直接在此目录启动、不弹仓库选择卡片；'-' 清空回弹卡模式。 */
  defaultWorkingDir?: string;
  allowedUsers?: string;
  allowedChatGroups?: string;
  showInTeam?: string;
  /** AI 在后台盯长任务时将等待期间的中间进展收进折叠区（默认 true；仅显式 false 落盘）。 */
  foldBackgroundUpdates?: string;
  /** 实时卡片标题优先展示手动重命名或 CLI 自动总结的会话标题（默认 false）。 */
  streamingCardAutoTitle?: string;
  /** 共享会话新话题异步 AI 总结标题（默认 false）。 */
  streamingCardSharedTopicAiTitle?: string;
  /** 仅 add：feishu | lark。 */
  brand?: string;
  /** UI 语言：zh | en。 */
  lang?: string;
  /** 首次上线后私聊 owner 的欢迎语原文；'-' 清空。 */
  welcomeMessage?: string;
  /** 从文件读欢迎语，与 welcomeMessage 二选一；由执行层经 resolveWelcomeMessageFile 读成 welcomeMessage。 */
  welcomeMessageFile?: string;
}

export type SetupCommand =
  | { action: 'help' }
  | { action: 'list'; json: boolean }
  | { action: 'add'; json: boolean; createApp: boolean; local: boolean; compatibilityMode: boolean; switchAccount: boolean; openPlatformAuto: boolean; flags: SetupBotFlags; extraScopesFile?: string }
  /** extraScopesFile：undefined 是没传，null 是 `--extra-scopes-file -`（清除已记录的路径）。 */
  | { action: 'configure'; json: boolean; selector: string; switchAccount: boolean; extraScopesFile?: string | null }
  | { action: 'edit'; json: boolean; selector: string; flags: SetupBotFlags }
  | { action: 'remove'; json: boolean; selector: string; yes: boolean };

/**
 * `botmux setup` 后面第一个参数是否触发脚本化模式：任何**非 flag** 首参数都算
 * （未知子命令由 parseSetupCommand 报错，而不是掉进交互 TUI 把脚本挂住）。
 * 空参数 / 纯 flag（如 --no-open-platform-auto）仍走原交互 TUI，保持向后兼容。
 */
export function isScriptedSetupInvocation(argv: string[]): boolean {
  const first = argv[0];
  if (first === undefined) return false;
  if (first === '--help' || first === '-h') return true;
  return !first.startsWith('-');
}

const BOT_FIELD_FLAGS: Record<string, keyof SetupBotFlags> = {
  '--name': 'name',
  '--app-name': 'appName',
  '--app-icon': 'appIcon',
  '--app-id': 'appId',
  '--app-secret': 'appSecret',
  '--cli': 'cli',
  '--cli-path': 'cliPath',
  '--cli-runtime': 'cliRuntime',
  '--wrapper-cli': 'wrapperCli',
  '--model': 'model',
  '--backend': 'backend',
  '--working-dir': 'workingDir',
  '--default-working-dir': 'defaultWorkingDir',
  '--allowed-users': 'allowedUsers',
  '--allowed-chat-groups': 'allowedChatGroups',
  '--show-in-team': 'showInTeam',
  '--fold-background-updates': 'foldBackgroundUpdates',
  '--streaming-card-auto-title': 'streamingCardAutoTitle',
  '--streaming-card-shared-topic-ai-title': 'streamingCardSharedTopicAiTitle',
  '--brand': 'brand',
  '--lang': 'lang',
  '--welcome-message': 'welcomeMessage',
  '--welcome-message-file': 'welcomeMessageFile',
};

export const SETUP_CLI_USAGE = `botmux setup — 脚本化（非 TUI）用法

  botmux setup list [--json]
      列出已配置机器人（--json 输出完整字段，secret 脱敏）。

  botmux setup add --create-app --allowed-users <owner> [--app-name <name>] [选项]
      首次扫码创建飞书应用；后续有效登录态下确认账号/企业后免扫码添加。
      --app-name 留空自动使用 botmux-N；更换账号用 --switch-account。
      owner 请用完整邮箱、手机号或 union_id on_xxx；新应用尚不存在，不能
      预先拥有可用的 open_id ou_xxx。managed Agent 若传入 daemon 注入的
      当前 session owner，会由来源应用转换为 on_。
      默认继续完成权限、长连接事件、redirect 与发版；可用
      --no-open-platform-auto 跳过后半段自动配置。

  botmux setup add --create-app --compatibility-mode --allowed-users <owner> [选项]
      显式使用官方 SDK 兼容模式，可能需要额外扫码。兼容模式不支持
      --app-name，应用名称由平台决定。

  botmux setup add --app-id <cli_xxx> --app-secret <secret> --allowed-users <owner> [选项]
      使用已有凭证添加机器人。必填：--app-id / --app-secret / --allowed-users。
      owner 可用完整邮箱、手机号、union_id on_xxx，或该应用自己签发的
      open_id ou_xxx；写盘前会用凭证校验，失败不写盘。

  botmux setup add --local [--name <显示名>] [--cli <key>] [--default-working-dir <dir>] [--json]
      只在本机创建机器人：不扫码、不创建飞书应用、不需要 App ID / Secret。
      写入的 larkAppId 形如 local_<slug>，只是稳定的本地身份，不是飞书应用。
      配置带 apiOnly + localIdentity。随后 botmux start 会跳过飞书凭证校验。

  botmux setup configure <进程名|AppID> [--switch-account] [--extra-scopes-file <json|->] [--json]
      对已添加的机器人重跑开放平台权限、长连接事件、redirect 与发版。
      用于 add 返回 partial 后继续，不会重复创建应用；成功后自动尝试上线。
      登录账号不对时加 --switch-account 明确重新扫码。
      不传 --extra-scopes-file 时沿用 add / 上次 configure 记下的追加权限清单
      （文件读不了只警告、本次只申请内置清单，不改写配置）；传 - 清除记下的清单。

  botmux setup edit <进程名|AppID> [字段选项...]
      按字段修改机器人（如 botmux setup edit botmux-0 --cli codex）。
      至少给一个字段选项；值传 - 表示清空该字段。

  botmux setup remove <进程名|AppID> --yes
      删除机器人（非交互删除必须显式 --yes 确认）。

字段选项（add / edit 通用；edit 中未给出的字段保持不变）：
  --name <n>                 botmux status 显示名（进程名后缀）
  --app-name <n>             新建的飞书应用名称（仅 add --create-app）
  --app-icon <png>           新建的飞书应用图标，本地 PNG 路径（仅 add --create-app）
  --app-id <cli_xxx>         飞书应用 App ID（edit 时改绑另一个应用）
  --app-secret <secret>      App Secret
  --cli <key>                CLI 适配器：cliId 或网关键（claude-code / codex /
                             traecli / forge-x-traex / aiden-x-claude / ttadk-x-codex …；
                             traecli 映射到 TRAE CLI 2.0（内部 cliId=traex）
  --cli-path <path>          CLI 可执行文件路径覆盖
  --cli-runtime <JSON|->     Codex/Kimi-compatible runtime 描述；JSON 含 id、
                             displayName、executable、update，传 - 清空
  --wrapper-cli <prefix>     通用启动前缀（如 "aiden x claude"），覆盖 --cli 推导值
  --model <m>                CLI 模型名
  --backend <b>              会话后端 tmux | hc | herdr | zellij | zmx（pty 已移除；
                             旧 bots.json 里的 pty 读取时自动迁移为 hc）
                             hc 需 herdr-core >= 0.1.19；botmux 会自动准备固定版本（Linux / macOS）
  --working-dir <dirs>       仓库选择卡片的扫描根目录（逗号分隔多个）
  --default-working-dir <d>  固定默认目录：新话题直接在此目录启动、不弹仓库
                             选择卡片；传 - 清空、回到弹卡模式
  --allowed-users <a,b>      管理员名单（推荐完整邮箱 / 手机号 / on_xxx；
                             ou_xxx 仅限已有目标应用自身，勿跨 Bot 复制）
  --allowed-chat-groups <g>  可对话群 chat_id（oc_xxx，逗号分隔）
  --show-in-team <bool>      平台团队页是否展示（默认 true）
  --fold-background-updates <bool>
                             AI 在后台盯长任务时等待进展收进折叠区，不刷屏发新消息（默认 true）
  --streaming-card-auto-title <bool>
                             实时卡片标题优先展示手动重命名或 CLI 自动总结标题，并跟随更新（默认 false）
  --streaming-card-shared-topic-ai-title <bool>
                             普通群共享会话新话题后台 AI 总结标题（默认 false，需先开启 auto-title）
  --brand <feishu|lark>      租户类型（仅 add）
  --lang <zh|en>             Bot 语言（zh | en；edit 传 - 清空以继承全局语言）
  --welcome-message <text>   机器人首次成功上线后私聊 owner 的欢迎语，只发一次；
                             edit 传 - 清空。发送失败不影响启动，下次启动重试
  --welcome-message-file <f> 从文件读欢迎语（与 --welcome-message 二选一）

通用选项：
  --json                     输出机器可读 JSON（含 ok / error 字段）
  --local                    add 时创建不关联飞书的本地机器人（不要 App ID / Secret）
  --create-app               add 时扫码创建应用，不再要求 --app-id/--app-secret
  --compatibility-mode       显式使用 SDK 兼容模式（可能需要额外扫码）
  --switch-account           add --create-app / configure 时重新扫码并覆盖登录态
  --open-platform-auto       add 成功后执行开放平台自动配置（默认跳过；
                             --create-app 时默认开启）
  --no-open-platform-auto    跳过开放平台权限/发版自动配置
  --extra-scopes-file <json> add / configure 时在内置权限清单之外追加申请的权限（仅飞书租户）。
                             格式同内置清单 {"scopes":{"tenant":[],"user":[]}}，
                             或 {"scopes":[{"scope":"x:y"}]}（列表项一律按 user 权限
                             申请，tenant 权限请用前一种分桶格式）。
                             权限名先做语法校验；当前租户目录里没有的权限会被
                             跳过并在结果 skippedScopes 中列出，不中断流程。
                             文件路径会记到该机器人配置，configure 重跑时沿用；
                             configure 传 - 清除记下的路径。
`;

function parseBotFieldFlags(
  tokens: string[],
  opts: { allowFields: boolean; action: string },
): { flags: SetupBotFlags; json: boolean; yes: boolean; createApp: boolean; local: boolean; compatibilityMode: boolean; switchAccount: boolean; openPlatformAuto: boolean; openPlatformAutoSpecified: boolean; extraScopesFile?: string | null; positional: string[] } {
  const flags: SetupBotFlags = {};
  const positional: string[] = [];
  let json = false;
  let yes = false;
  let createApp = false;
  let local = false;
  let compatibilityMode = false;
  let switchAccount = false;
  let openPlatformAuto = false;
  let openPlatformAutoSpecified = false;
  let extraScopesFile: string | null | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--json') { json = true; continue; }
    if (token === '--yes' || token === '-y') { yes = true; continue; }
    if (token === '--create-app') { createApp = true; continue; }
    if (token === '--local') { local = true; continue; }
    if (token === '--compatibility-mode') { compatibilityMode = true; continue; }
    if (token === '--switch-account') { switchAccount = true; continue; }
    if (token === '--open-platform-auto') { openPlatformAuto = true; openPlatformAutoSpecified = true; continue; }
    if (token === '--no-open-platform-auto') { openPlatformAuto = false; openPlatformAutoSpecified = true; continue; }
    if (token === '--extra-scopes-file' || token.startsWith('--extra-scopes-file=')) {
      let value: string | undefined;
      if (token.includes('=')) {
        value = token.slice(token.indexOf('=') + 1);
      } else {
        value = tokens[i + 1];
        if (value === undefined || value.startsWith('--')) value = undefined;
        else i++;
      }
      if (!value?.trim()) throw new Error('--extra-scopes-file 缺少文件路径。查看用法：botmux setup help');
      extraScopesFile = value.trim() === '-' ? null : value.trim();
      continue;
    }

    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const flag = eq >= 0 ? token.slice(0, eq) : token;
      const field = BOT_FIELD_FLAGS[flag];
      if (!field) {
        throw new Error(`未知参数 ${flag}。查看用法：botmux setup help`);
      }
      if (!opts.allowFields) {
        throw new Error(`${opts.action} 不接受字段参数 ${flag}。查看用法：botmux setup help`);
      }
      let value: string;
      if (eq >= 0) {
        value = token.slice(eq + 1);
      } else {
        const next = tokens[i + 1];
        // '-' 是合法的清空值；以 '--' 开头的下一个 token 视为漏填了取值。
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`${flag} 缺少取值。查看用法：botmux setup help`);
        }
        value = next;
        i++;
      }
      flags[field] = value;
      continue;
    }
    positional.push(token);
  }
  return { flags, json, yes, createApp, local, compatibilityMode, switchAccount, openPlatformAuto, openPlatformAutoSpecified, extraScopesFile, positional };
}

/** Parse only the JSON envelope here; structural validation remains centralized
 * in applyBotConfigEdits -> normalizeCliRuntimeConfig so add/edit/TUI callers
 * cannot drift onto different runtime rules. */
export function parseCliRuntimeFlag(raw: string | undefined): CliRuntimeConfig | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '-') return null;
  if (!value) throw new Error('--cli-runtime 必须是 JSON 对象或 -');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (err) {
    throw new Error(`--cli-runtime 不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null) throw new Error('--cli-runtime 必须是 JSON 对象或 -');
  return parsed as CliRuntimeConfig;
}

function isSettingWrapperCli(raw: string | undefined): boolean {
  const value = raw?.trim();
  return !!value && value !== '-';
}

function rejectExtraScopes(extraScopesFile: string | null | undefined): void {
  if (extraScopesFile !== undefined) throw new Error('--extra-scopes-file 仅适用于 add 或 configure。');
}

/** 解析 `botmux setup` 的脚本化子命令 argv。非法输入抛 Error（message 面向用户）。 */
export function parseSetupCommand(argv: string[]): SetupCommand {
  const [action, ...rest] = argv;
  if (action === 'help' || action === '--help' || action === '-h') return { action: 'help' };

  if (action === 'list') {
    const { json, switchAccount, extraScopesFile, positional } = parseBotFieldFlags(rest, { allowFields: false, action: 'list' });
    if (switchAccount) throw new Error('--switch-account 仅适用于 add --create-app 或 configure。');
    rejectExtraScopes(extraScopesFile);
    if (positional.length > 0) throw new Error(`list 不接受多余参数: ${positional.join(' ')}`);
    return { action: 'list', json };
  }

  if (action === 'add') {
    const { flags, json, createApp, local, compatibilityMode, switchAccount, openPlatformAuto, openPlatformAutoSpecified, extraScopesFile, positional } = parseBotFieldFlags(rest, { allowFields: true, action: 'add' });
    if (positional.length > 0) throw new Error(`add 不接受位置参数: ${positional.join(' ')}（字段一律用 --flag 形式）`);
    if (local && (createApp || compatibilityMode || switchAccount || flags.appId?.trim() || flags.appSecret?.trim()
      || flags.brand?.trim() || flags.appName?.trim() || flags.appIcon?.trim() || flags.allowedUsers?.trim()
      || flags.allowedChatGroups?.trim() || flags.welcomeMessage?.trim() || flags.welcomeMessageFile?.trim()
      || openPlatformAutoSpecified || extraScopesFile)) {
      throw new Error('--local 不关联飞书应用，不能与 --create-app / --app-id / --app-secret / --brand / --allowed-users / --open-platform-auto / --extra-scopes-file 同时使用。');
    }
    if (createApp && (flags.appId?.trim() || flags.appSecret?.trim())) {
      throw new Error('--create-app 不能与 --app-id/--app-secret 同时使用。');
    }
    if (!createApp && flags.appName !== undefined) {
      throw new Error('--app-name 必须与 add --create-app 一起使用。');
    }
    if (!createApp && flags.appIcon !== undefined) {
      throw new Error('--app-icon 必须与 add --create-app 一起使用。');
    }
    if (compatibilityMode && flags.appIcon?.trim()) {
      throw new Error('兼容模式不支持 --app-icon。');
    }
    if (compatibilityMode && !createApp) {
      throw new Error('--compatibility-mode 必须与 add --create-app 一起使用。');
    }
    if (switchAccount && !createApp) {
      throw new Error('--switch-account 必须与 add --create-app 一起使用。');
    }
    if (switchAccount && compatibilityMode) {
      throw new Error('--switch-account 不适用于 SDK 兼容模式。');
    }
    if (compatibilityMode && flags.appName?.trim()) {
      throw new Error('兼容模式不支持 --app-name；请移除该参数，应用名称将由平台决定。');
    }
    if (extraScopesFile === null) {
      throw new Error('add 没有已记录的追加权限清单可清除；--extra-scopes-file - 只用于 configure。');
    }
    const effectiveOpenPlatformAuto = openPlatformAutoSpecified ? openPlatformAuto : createApp;
    if (extraScopesFile && !effectiveOpenPlatformAuto) {
      throw new Error('--extra-scopes-file 需要开放平台自动配置（--create-app 默认开启，或显式 --open-platform-auto）。');
    }
    if (extraScopesFile && flags.brand?.trim().toLowerCase() === 'lark') {
      throw new Error('Lark 租户不支持开放平台自动配置，--extra-scopes-file 不会生效；请在开放平台「权限管理」手动添加这些权限。');
    }
    return {
      action: 'add',
      json,
      createApp,
      local,
      compatibilityMode,
      switchAccount,
      openPlatformAuto: local ? false : effectiveOpenPlatformAuto,
      flags,
      ...(extraScopesFile ? { extraScopesFile } : {}),
    };
  }

  if (action === 'configure') {
    const {
      json,
      yes,
      createApp,
      compatibilityMode,
      switchAccount,
      openPlatformAutoSpecified,
      extraScopesFile,
      positional,
    } = parseBotFieldFlags(rest, { allowFields: false, action: 'configure' });
    if (yes || createApp || compatibilityMode || openPlatformAutoSpecified) {
      throw new Error('configure 只接受机器人标识、--switch-account、--extra-scopes-file 和 --json。查看用法：botmux setup help');
    }
    if (positional.length === 0) throw new Error('configure 需要指定机器人（进程名 botmux-N 或 AppID）。');
    if (positional.length > 1) throw new Error(`configure 只接受一个机器人标识: ${positional.join(' ')}`);
    return { action: 'configure', json, selector: positional[0], switchAccount, ...(extraScopesFile !== undefined ? { extraScopesFile } : {}) };
  }

  if (action === 'edit') {
    const { flags, json, switchAccount, extraScopesFile, positional } = parseBotFieldFlags(rest, { allowFields: true, action: 'edit' });
    if (switchAccount) throw new Error('--switch-account 仅适用于 add --create-app 或 configure。');
    rejectExtraScopes(extraScopesFile);
    if (positional.length === 0) throw new Error('edit 需要指定机器人（进程名 botmux-N 或 AppID）。');
    if (positional.length > 1) throw new Error(`edit 只接受一个机器人标识: ${positional.join(' ')}`);
    return { action: 'edit', json, selector: positional[0], flags };
  }

  if (action === 'remove') {
    const { json, yes, switchAccount, extraScopesFile, positional } = parseBotFieldFlags(rest, { allowFields: false, action: 'remove' });
    if (switchAccount) throw new Error('--switch-account 仅适用于 add --create-app 或 configure。');
    rejectExtraScopes(extraScopesFile);
    if (positional.length === 0) throw new Error('remove 需要指定机器人（进程名 botmux-N 或 AppID）。');
    if (positional.length > 1) throw new Error(`remove 只接受一个机器人标识: ${positional.join(' ')}`);
    return { action: 'remove', json, selector: positional[0], yes };
  }

  throw new Error(`未知 setup 子命令 "${action}"。查看用法：botmux setup help`);
}

/**
 * add flags → 可落盘 bot 对象（纯映射，不做目录存在性 / 凭证校验）。
 * 必填缺失、CLI 选择键非法、owner 缺失等一律抛 Error。
 */
export function buildBotFromAddFlags(flags: SetupBotFlags): Record<string, any> {
  const missing: string[] = [];
  if (!flags.appId?.trim()) missing.push('--app-id');
  if (!flags.appSecret?.trim()) missing.push('--app-secret');
  if (!flags.allowedUsers?.trim()) missing.push('--allowed-users');
  if (missing.length > 0) throw new Error(`add 缺少必填参数: ${missing.join(' ')}`);

  const brand = (flags.brand ?? 'feishu').trim().toLowerCase();
  if (brand !== 'feishu' && brand !== 'lark') {
    throw new Error(`--brand 必须是 feishu 或 lark: ${flags.brand}`);
  }

  const sel = resolveCliSelection((flags.cli ?? 'claude-code').trim());
  if (sel.cliLaunchMode && isSettingWrapperCli(flags.wrapperCli)) {
    throw new Error('Forge x TraeX 不能与 --wrapper-cli 同时使用。');
  }
  const base: Record<string, any> = {
    larkAppId: flags.appId!.trim(),
    larkAppSecret: flags.appSecret!.trim(),
    cliId: sel.cliId,
    ...(sel.wrapperCli ? { wrapperCli: sel.wrapperCli } : {}),
    ...(sel.cliLaunchMode ? { cliLaunchMode: sel.cliLaunchMode } : {}),
    // 与 TUI 同口径：feishu 不落 brand 字段，bots.json 保持干净。
    ...(brand === 'lark' ? { brand: 'lark' } : {}),
  };

  const input: BotConfigEditInput = {
    name: flags.name,
    cliRuntime: parseCliRuntimeFlag(flags.cliRuntime),
    cliPathOverride: flags.cliPath,
    model: flags.model,
    backendType: flags.backend,
    // 固定默认目录模式（只给 --default-working-dir）不强写 workingDir，
    // 扫描根回退默认 ~；其余情况与 TUI 一致，总是落 workingDir（留空 → '~'）。
    workingDir: flags.workingDir ?? (flags.defaultWorkingDir ? undefined : '~'),
    defaultWorkingDir: flags.defaultWorkingDir,
    allowedUsers: flags.allowedUsers,
    allowedChatGroups: flags.allowedChatGroups,
    showInTeam: flags.showInTeam,
    foldBackgroundUpdates: flags.foldBackgroundUpdates,
    streamingCardAutoTitle: flags.streamingCardAutoTitle,
    streamingCardSharedTopicAiTitle: flags.streamingCardSharedTopicAiTitle,
    // 显式 --wrapper-cli 覆盖 --cli 推导出的前缀（undefined 时不动 base 里的值）。
    wrapperCli: flags.wrapperCli,
    lang: flags.lang,
    welcomeMessage: flags.welcomeMessage,
  };
  const bot = applyBotConfigEdits(base, input);
  if (!hasOwnerEntry(bot.allowedUsers)) {
    throw new Error('--allowed-users 至少需要一个完整邮箱、手机号（大陆号直填，海外带 + 区号）、union_id（on_xxx）或 open_id（ou_xxx）作为 owner。');
  }
  assertOwnerWhenChatGroups(bot);
  return bot;
}

/**
 * edit flags → BotConfigEditInput（纯映射）。--cli 走 resolveCliSelection：
 * 选普通 CLI 会清掉旧 wrapperCli（与 TUI 一致），显式 --wrapper-cli 再覆盖。
 */
export function editInputFromFlags(flags: SetupBotFlags): BotConfigEditInput {
  if (flags.appName !== undefined) {
    throw new Error('--app-name 仅与 add --create-app 一起使用。');
  }
  if (flags.appIcon !== undefined) {
    throw new Error('--app-icon 仅与 add --create-app 一起使用。');
  }
  if (flags.brand !== undefined) {
    throw new Error('--brand 仅在 add 时可指定（brand 绑定租户域名，换租户请 remove 后重新 add）。');
  }
  const input: BotConfigEditInput = {};
  if (flags.name !== undefined) input.name = flags.name;
  if (flags.appId !== undefined) input.larkAppId = flags.appId;
  if (flags.appSecret !== undefined) input.larkAppSecret = flags.appSecret;
  if (flags.cli !== undefined) {
    const sel = resolveCliSelection(flags.cli.trim());
    if (sel.cliLaunchMode && isSettingWrapperCli(flags.wrapperCli)) {
      throw new Error('Forge x TraeX 不能与 --wrapper-cli 同时使用。');
    }
    input.cliChoice = sel.cliId;
    input.wrapperCli = sel.wrapperCli ?? null;
    input.cliLaunchMode = sel.cliLaunchMode ?? null;
    // An explicit CLI selection means its built-in/wrapper distribution.
    // `--cli-runtime` below can replace this null with a custom descriptor.
    input.cliRuntime = null;
  }
  if (flags.wrapperCli !== undefined) {
    input.wrapperCli = flags.wrapperCli;
    if (flags.wrapperCli.trim() && flags.wrapperCli.trim() !== '-') input.cliLaunchMode = null;
  }
  if (flags.cliRuntime !== undefined) input.cliRuntime = parseCliRuntimeFlag(flags.cliRuntime);
  if (flags.cliPath !== undefined) input.cliPathOverride = flags.cliPath;
  if (flags.model !== undefined) input.model = flags.model;
  if (flags.backend !== undefined) input.backendType = flags.backend;
  if (flags.workingDir !== undefined) input.workingDir = flags.workingDir;
  if (flags.defaultWorkingDir !== undefined) input.defaultWorkingDir = flags.defaultWorkingDir;
  if (flags.allowedUsers !== undefined) input.allowedUsers = flags.allowedUsers;
  if (flags.allowedChatGroups !== undefined) input.allowedChatGroups = flags.allowedChatGroups;
  if (flags.showInTeam !== undefined) input.showInTeam = flags.showInTeam;
  if (flags.foldBackgroundUpdates !== undefined) input.foldBackgroundUpdates = flags.foldBackgroundUpdates;
  if (flags.streamingCardAutoTitle !== undefined) input.streamingCardAutoTitle = flags.streamingCardAutoTitle;
  if (flags.streamingCardSharedTopicAiTitle !== undefined) input.streamingCardSharedTopicAiTitle = flags.streamingCardSharedTopicAiTitle;
  if (flags.lang !== undefined) input.lang = flags.lang;
  if (flags.welcomeMessage !== undefined) input.welcomeMessage = flags.welcomeMessage;
  return input;
}

/**
 * 把 --welcome-message-file 读成 welcomeMessage。读文件由调用方注入（本模块不碰 fs），
 * --welcome-message 的值始终是原文，以 @ 开头也不当文件路径。
 */
export function resolveWelcomeMessageFile(
  flags: SetupBotFlags,
  readText: (path: string) => string,
): SetupBotFlags {
  const { welcomeMessageFile, ...rest } = flags;
  if (welcomeMessageFile === undefined) return flags;
  if (flags.welcomeMessage !== undefined) {
    throw new Error('--welcome-message 与 --welcome-message-file 只能二选一。');
  }
  const text = readText(welcomeMessageFile);
  if (!text.trim()) {
    throw new Error(`欢迎语文件 ${welcomeMessageFile} 是空的；要清空欢迎语请用 --welcome-message -。`);
  }
  return { ...rest, welcomeMessage: text };
}

/** list --json 输出前的 secret 脱敏（CLI 输出可能被贴进聊天/日志）。 */
export function maskAppSecret(secret: unknown): string {
  if (typeof secret !== 'string' || !secret) return '';
  if (secret.length <= 8) return '••••';
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}
