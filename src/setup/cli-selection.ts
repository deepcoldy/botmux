/**
 * cli-selection.ts
 *
 * 单一事实源：把「用户可选的 CLI 形态」从「原始 cliId 列表」抽象成一层
 * **可级联的选择项**。除了原生 CLI，额外提供若干网关形态：
 *   - Aiden × Claude → 底层 cliId=claude-code，启动前缀 `aiden x claude`
 *   - Aiden × Codex  → 底层 cliId=codex，启动前缀 `aiden x codex`
 *   - CJADK × Claude → 底层 cliId=claude-code，启动前缀 `cjadk claude`
 *   - CJADK × Codex  → 底层 cliId=codex，启动前缀 `cjadk codex`
 *
 * 这些形态**不生成任何 wrapper 脚本**：通过 bot 配置的 `wrapperCli`（通用启动前缀）
 * 实现——worker 在 spawn 时把启动命令拼成 `<wrapperCli> <CLI 参数>`（纯 argv，跨系统）。
 * `wrapperCli` 是通用机制（也能承载 ccr / claude-w 等），不止 aiden / cjadk。见 worker.ts 的
 * wrapperCli 处理与 {@link buildWrappedLaunch} / {@link stripSettingsArgs}。
 *
 * aiden 与 cjadk 的差异：`aiden x claude` 不收 `--settings`（要剥掉），而 cjadk
 * （`allowUnknownOption`）把全部 passthrough 参数原样转发给真正的 claude/codex，
 * `--settings`（承载 bypass 键）必须保留，故不走剥离分支。
 *
 * 三处入口（终端 setup / 终端 bot 编辑 / dashboard 网页添加机器人）共用本模块：
 *   - 展示：`CLI_SELECT_OPTIONS`（扁平，web 下拉 + 非 TTY 回退）/ `CLI_SELECT_TREE`（级联，终端 TUI）
 *   - 解析：`resolveCliSelection(key)` → `{ cliId, wrapperCli? }`（纯映射，无副作用）
 */
import { CLI_ID_CHOICES, CLI_OPTIONS } from './bot-config-editor.js';
import type { CliId } from '../adapters/cli/types.js';
import type { CliLaunchMode } from '../core/cli-launch-mode.js';
import { CODEX_REASONING_EFFORTS } from '../services/codex-reasoning-effort.js';
import { AIDEN_CODEX_SHELL_CONFIG_FILE_ENV } from '../services/aiden-codex-shim.shared.js';
import { parseLauncherCommand } from '../core/cli-launcher-command.js';

/** 一个用户可选项；wrapperCli 不为空时表示它以该前缀启动（如 `aiden x claude`）。 */
export interface CliSelectOption {
  /** 唯一选择键：合法 CliId，或 'aiden-x-claude' / 'aiden-x-codex'。 */
  readonly key: string;
  /** 展示名。 */
  readonly label: string;
  /** 底层适配器 cliId。 */
  readonly cliId: CliId;
  /** 通用启动前缀，如 'aiden x claude'；普通 CLI 无此项。 */
  readonly wrapperCli?: string;
  /** 特殊启动模式；目前仅 Forge 以 `--agent-args` 字符串启动 TraeX。 */
  readonly cliLaunchMode?: CliLaunchMode;
}

/** 级联树节点：顶层 CLI；children 非空表示选中后进二级菜单。 */
export interface CliSelectGroup {
  readonly key: string;
  readonly label: string;
  /** 叶子项：直接可选；children：进二级菜单。两者必居其一。 */
  readonly option?: CliSelectOption;
  readonly children?: ReadonlyArray<CliSelectOption>;
}

/** 解析结果：落进 bot 配置的 cliId（+ 可选 wrapperCli）。 */
export interface ResolvedCliSelection {
  readonly cliId: CliId;
  readonly wrapperCli?: string;
  readonly cliLaunchMode?: CliLaunchMode;
}

// ─── aiden 选项 ──────────────────────────────────────────────────────────────

const AIDEN_NATIVE: CliSelectOption = { key: 'aiden', label: 'Aiden（原生 agent）', cliId: 'aiden' };
const AIDEN_X_CLAUDE: CliSelectOption = { key: 'aiden-x-claude', label: 'Aiden × Claude', cliId: 'claude-code', wrapperCli: 'aiden x claude' };
const AIDEN_X_CODEX: CliSelectOption = { key: 'aiden-x-codex', label: 'Aiden × Codex', cliId: 'codex', wrapperCli: 'aiden x codex' };

const AIDEN_VARIANTS: ReadonlyArray<CliSelectOption> = [AIDEN_NATIVE, AIDEN_X_CLAUDE, AIDEN_X_CODEX];

// ─── Mira 选项 ───────────────────────────────────────────────────────────────
// Mira 有两种形态（都是原生 cliId，无 wrapperCli），合并成一个「Mira」二级菜单：
//   - Mira App  → cliId `mira`：直连 Mira Web API（云端编排 + 远程沙盒，聊天/搜索）
//   - Mir CLI   → cliId `mir` ：本地 `mircli -p`（在用户机器上执行、操作工作区）
const MIRA_APP: CliSelectOption = { key: 'mira', label: 'Mira App（Web API）', cliId: 'mira' };
const MIRA_CLI: CliSelectOption = { key: 'mir', label: 'Mir CLI（本地 mircli）', cliId: 'mir' };

const MIRA_VARIANTS: ReadonlyArray<CliSelectOption> = [MIRA_APP, MIRA_CLI];

// ─── Codex 选项 ──────────────────────────────────────────────────────────────
// 两种形态合并成一个「Codex」二级菜单（都是原生 cliId，无 wrapperCli）：
//   - Codex     → cliId `codex`     ：标准 codex CLI
//   - Codex App → cliId `codex-app` ：Codex 桌面 app 的 app-server runner
const CODEX_NATIVE: CliSelectOption = { key: 'codex', label: 'Codex', cliId: 'codex' };
const CODEX_APP: CliSelectOption = { key: 'codex-app', label: 'Codex App', cliId: 'codex-app' };
const CODEX_VARIANTS: ReadonlyArray<CliSelectOption> = [CODEX_NATIVE, CODEX_APP];

// ─── TRAE 选项 ───────────────────────────────────────────────────────────────
// 新旧两代 TRAE CLI 是不同协议的 adapter，合并展示但不能混用 cliId：
//   - TRAE CLI 2.0 → cliId `traex`：当前版本；共存期用不冲突的 `traex` 启动，
//                    面向用户的正式命令名 `traecli` 作为选择 alias 接受
//   - TRAE CLI 1.0 → cliId `coco` ：旧版 Coco，保留用于已有配置与历史 session
// 新版必须排在前面，避免安装当前 TRAE CLI 后误选 legacy adapter。
const TRAE_X: CliSelectOption = {
  key: 'traex',
  label: 'TRAE CLI 2.0（推荐；traex / traecli）',
  cliId: 'traex',
};
const FORGE_X_TRAEX: CliSelectOption = {
  key: 'forge-x-traex',
  label: 'Forge x TraeX',
  cliId: 'traex',
  cliLaunchMode: 'forge-traex',
};
const TRAE_COCO: CliSelectOption = {
  key: 'coco',
  label: 'TRAE CLI 1.0 / Coco（旧版，已停止维护）',
  cliId: 'coco',
};
const TRAE_VARIANTS: ReadonlyArray<CliSelectOption> = [TRAE_X, TRAE_COCO];
const FORGE_VARIANTS: ReadonlyArray<CliSelectOption> = [FORGE_X_TRAEX];

// ─── OpenCode 选项 ──────────────────────────────────────────────────────────
// OpenCode 与 OpenCode 2 合并成一个「OpenCode」二级菜单（都是原生 cliId，无
// wrapperCli）：
//   - OpenCode     → cliId `opencode`  ：OpenCode 1.x
//   - OpenCode 2   → cliId `opencode2` ：OpenCode 2.0（beta，二进制 opencode2）
const OPENCODE_NATIVE: CliSelectOption = { key: 'opencode', label: 'OpenCode', cliId: 'opencode' };
const OPENCODE2_OPTION: CliSelectOption = { key: 'opencode2', label: 'OpenCode 2（beta）', cliId: 'opencode2' };
const OPENCODE_VARIANTS: ReadonlyArray<CliSelectOption> = [OPENCODE_NATIVE, OPENCODE2_OPTION];

// ─── Pi 选项 ─────────────────────────────────────────────────────────────────
// Pi 与 Oh My Pi 不合并，但在菜单里相邻摆放（在 Pi 的位置成对发出）。
const PI_OPTION: CliSelectOption = { key: 'pi', label: 'Pi', cliId: 'pi' };
const OHMYPI_OPTION: CliSelectOption = { key: 'oh-my-pi', label: 'Oh My Pi', cliId: 'oh-my-pi' };

// ─── cjadk 选项 ──────────────────────────────────────────────────────────────
// cjadk 没有「原生 agent」模式，只是个装配启动器（`cjadk <agent>`），故只有 × 变体。

const CJADK_X_CLAUDE: CliSelectOption = { key: 'cjadk-x-claude', label: 'CJADK × Claude', cliId: 'claude-code', wrapperCli: 'cjadk claude' };
const CJADK_X_CODEX: CliSelectOption = { key: 'cjadk-x-codex', label: 'CJADK × Codex', cliId: 'codex', wrapperCli: 'cjadk codex' };

const CJADK_VARIANTS: ReadonlyArray<CliSelectOption> = [CJADK_X_CLAUDE, CJADK_X_CODEX];

// ─── ttadk 选项 ──────────────────────────────────────────────────────────────
// ttadk（@byted/ttadk）跟 cjadk 一样是网关装配启动器：`ttadk <子命令>` 是
// `ttadk code -t <tool>` 的快捷写法，启动真实 CLI 前注入网关鉴权 env。与 cjadk
// 的关键差异：ttadk 默认会弹「交互式选模型菜单」卡住 PTY，靠 **`-m <model>`** 跳过
// （而非 cjadk 的 CJADK_INTERACTIVE env 开关），故模型对 managed 模型类 CLI 必填。
// CoCo 例外（ttadk 内部 requiresManagedModel=false，不弹菜单、不接受 -m）。
//
// 模型不写死在 wrapperCli，而是复用 bot 的通用 `model` 字段（dashboard 可动态改）：
// 启动期由 worker 检测 ttadk 前缀，把 `model` 注入成 ttadk 的 `-m`（见
// {@link buildWrappedLaunch} 的 `ttadkModel` 形参），并**不**把 model 透给底层适配器
// （否则真实 CLI 会再吃一个 --model 重复）。ttadk 的 code 命令用
// `allowUnknownOption + enablePositionalOptions`，故 botmux 适配器的其余参数
// （--settings/--dangerously-skip-permissions/--session-id…）原样 bare 透传给真实 CLI，
// 无需 `--` 分隔（与 cjadk 同）。Cursor 走 ttadk 的 `cursor-cli` 子命令（cliId 仍是 cursor）。

/** ttadk 默认模型（dashboard 占位 / 启动期空值兜底，CoCo 不适用）。 */
export const TTADK_DEFAULT_MODEL = 'glm-5.1';

/** dashboard 模型框候选（账号不同会变，仅作建议，仍可自由填任意模型 id）。 */
export const TTADK_MODEL_SUGGESTIONS: ReadonlyArray<string> = [
  'glm-5.1',
  'glm-5',
  'kimi-k2.5',
  'gpt-5.3-codex',
  'gpt-5.2',
  'gpt-5.2-codex',
];

/** ttadk 子命令中**不接受 `-m`**（requiresManagedModel=false）的那些——目前仅 coco。 */
const TTADK_NO_MODEL_SUBCOMMANDS: ReadonlySet<string> = new Set(['coco']);

const TTADK_X_CLAUDE: CliSelectOption = { key: 'ttadk-x-claude', label: 'TTADK × Claude', cliId: 'claude-code', wrapperCli: 'ttadk claude' };
const TTADK_X_CODEX: CliSelectOption = { key: 'ttadk-x-codex', label: 'TTADK × Codex', cliId: 'codex', wrapperCli: 'ttadk codex' };
const TTADK_X_OPENCODE: CliSelectOption = { key: 'ttadk-x-opencode', label: 'TTADK × OpenCode', cliId: 'opencode', wrapperCli: 'ttadk opencode' };
const TTADK_X_COCO: CliSelectOption = { key: 'ttadk-x-coco', label: 'TTADK × CoCo', cliId: 'coco', wrapperCli: 'ttadk coco' };
const TTADK_X_CURSOR: CliSelectOption = { key: 'ttadk-x-cursor', label: 'TTADK × Cursor', cliId: 'cursor', wrapperCli: 'ttadk cursor-cli' };

const TTADK_VARIANTS: ReadonlyArray<CliSelectOption> = [
  TTADK_X_CLAUDE, TTADK_X_CODEX, TTADK_X_OPENCODE, TTADK_X_COCO, TTADK_X_CURSOR,
];

/** 顶层 CLI 之外、纯 wrapperCli 网关分组（不对应任何原生 cliId），追加到树/列表末尾。 */
const EXTRA_GATEWAY_GROUPS: ReadonlyArray<CliSelectGroup> = [
  { key: 'cjadk', label: 'CJADK', children: CJADK_VARIANTS },
  { key: 'ttadk', label: 'TTADK', children: TTADK_VARIANTS },
];

// ─── 扁平 / 级联 视图（均派生自 bot-config-editor 的 CLI_OPTIONS，避免再抄一份）──

/**
 * 级联树（终端 TUI 用）：顺序同 CLI_OPTIONS；'aiden' 一项展开成 children；
 * 末尾追加无原生 cliId 的网关分组（CJADK / TTADK）。
 */
export const CLI_SELECT_TREE: ReadonlyArray<CliSelectGroup> = [
  ...CLI_OPTIONS.flatMap((o): CliSelectGroup[] => {
    if (o.id === 'aiden') return [{ key: 'aiden', label: 'Aiden', children: AIDEN_VARIANTS }];
    // mira + mir collapse into one「Mira」二级菜单 at mira's position.
    if (o.id === 'mira') return [{ key: 'mira', label: 'Mira', children: MIRA_VARIANTS }];
    if (o.id === 'mir') return []; // already a child of the Mira group above
    // codex + codex-app collapse into one「Codex」二级菜单 at codex's position.
    if (o.id === 'codex') return [{ key: 'codex', label: 'Codex', children: CODEX_VARIANTS }];
    if (o.id === 'codex-app') return [];
    // coco + traex collapse into one「TRAE CLI」submenu at coco's position;
    // Forge x TraeX stays a first-class top-level launch shape.
    // Keep the underlying CLI_OPTIONS / numeric cliId mapping untouched.
    if (o.id === 'coco') return [
      { key: 'trae', label: 'TRAE CLI', children: TRAE_VARIANTS },
      { key: 'forge-x-traex', label: 'Forge x TraeX', option: FORGE_X_TRAEX },
    ];
    if (o.id === 'traex') return [];
    // Pi and Oh My Pi are kept as adjacent leaves (emitted together at pi's spot).
    if (o.id === 'pi') return [
      { key: 'pi', label: 'Pi', option: PI_OPTION },
      { key: 'oh-my-pi', label: 'Oh My Pi', option: OHMYPI_OPTION },
    ];
    if (o.id === 'oh-my-pi') return [];
    // opencode + opencode2 collapse into one「OpenCode」二级菜单 at opencode's position.
    if (o.id === 'opencode') return [{ key: 'opencode', label: 'OpenCode', children: OPENCODE_VARIANTS }];
    if (o.id === 'opencode2') return [];
    return [{ key: o.id, label: o.label, option: { key: o.id, label: o.label, cliId: o.id } }];
  }),
  ...EXTRA_GATEWAY_GROUPS,
];

/**
 * 扁平选项（web 下拉 + 非 TTY 回退用）：'aiden' 之后紧跟两个 aiden×* 项，
 * 末尾依次追加 cjadk×* 与 ttadk×* 项。
 */
export const CLI_SELECT_OPTIONS: ReadonlyArray<CliSelectOption> = [
  ...CLI_OPTIONS.flatMap((o) => {
    if (o.id === 'aiden') return AIDEN_VARIANTS;
    if (o.id === 'mira') return MIRA_VARIANTS;   // expands to Mira App + Mir CLI
    if (o.id === 'mir') return [];               // already included via MIRA_VARIANTS
    if (o.id === 'codex') return CODEX_VARIANTS;  // expands to Codex + Codex App
    if (o.id === 'codex-app') return [];
    if (o.id === 'coco') return [...TRAE_VARIANTS, ...FORGE_VARIANTS]; // TRAE CLI 2.0 + legacy Coco + Forge x TraeX
    if (o.id === 'traex') return [];
    if (o.id === 'pi') return [PI_OPTION, OHMYPI_OPTION];  // Pi + Oh My Pi adjacent
    if (o.id === 'oh-my-pi') return [];
    if (o.id === 'opencode') return OPENCODE_VARIANTS;    // expands to OpenCode + OpenCode 2
    if (o.id === 'opencode2') return [];
    return [{ key: o.id, label: o.label, cliId: o.id }];
  }),
  ...CJADK_VARIANTS,
  ...TTADK_VARIANTS,
];

const OPTION_BY_KEY: ReadonlyMap<string, CliSelectOption> = new Map(
  CLI_SELECT_OPTIONS.map((o) => [o.key, o]),
);

/**
 * 用户文档中的命令名到稳定选择键的 alias。alias 只参与输入解析，不生成重复菜单项；
 * Bot 配置仍落已有 cliId，避免迁移 adapter 注册、配置和历史 session。
 */
export const CLI_SELECTION_ALIASES: Readonly<Record<string, string>> = {
  ...CLI_ID_CHOICES,
  traecli: 'traex',
};

/** 按 key 查选项；非法 key 返回 undefined。 */
export function lookupCliSelection(key: string): CliSelectOption | undefined {
  const normalized = key.trim();
  return OPTION_BY_KEY.get(CLI_SELECTION_ALIASES[normalized] ?? normalized);
}

/** 反查：由一个 bot 现有的 cliId + wrapperCli / cliLaunchMode 得到对应的选择键。 */
export function selectionKeyForBot(cliId: string, wrapperCli?: string, cliLaunchMode?: CliLaunchMode): string {
  if (cliLaunchMode) {
    const match = CLI_SELECT_OPTIONS.find((o) => o.cliId === cliId && o.cliLaunchMode === cliLaunchMode);
    if (match) return match.key;
  }
  if (wrapperCli && wrapperCli.trim()) {
    const match = CLI_SELECT_OPTIONS.find((o) => o.wrapperCli === wrapperCli.trim());
    if (match) return match.key;
  }
  return cliId;
}

/**
 * Strictly reverse-map a persisted launch shape to a registered option.
 * Unlike {@link selectionKeyForBot}, this never falls back to the bare cliId:
 * an unknown wrapper or launch mode is a distinct, untrusted shape.
 */
export function lookupCliSelectionForBotShape(
  cliId: string,
  wrapperCli?: string | null,
  cliLaunchMode?: CliLaunchMode | null,
): CliSelectOption | undefined {
  const normalizedWrapper = wrapperCli?.trim() || undefined;
  const normalizedLaunchMode = cliLaunchMode ?? undefined;
  return CLI_SELECT_OPTIONS.find(option =>
    option.cliId === cliId
    && option.wrapperCli === normalizedWrapper
    && option.cliLaunchMode === normalizedLaunchMode,
  );
}

/**
 * 把选择键解析成可落盘的 bot 配置片段（纯映射，无副作用）。非法 key 抛错。
 */
export function resolveCliSelection(key: string): ResolvedCliSelection {
  const opt = lookupCliSelection(key);
  if (!opt) {
    const legalKeys = [...CLI_SELECT_OPTIONS.map((o) => o.key), ...Object.keys(CLI_SELECTION_ALIASES)];
    throw new Error(
      `未知 CLI 选择项 "${key}"。合法值：${legalKeys.join(', ')}`,
    );
  }
  return {
    cliId: opt.cliId,
    ...(opt.wrapperCli ? { wrapperCli: opt.wrapperCli } : {}),
    ...(opt.cliLaunchMode ? { cliLaunchMode: opt.cliLaunchMode } : {}),
  };
}

// ─── 运行时：通用 wrapperCli 启动前缀（无 wrapper 脚本）────────────────────────

/** Split the launcher prefix into literal argv, including quoted paths/values. */
export function parseWrapperCli(wrapperCli: string): string[] {
  return parseLauncherCommand(wrapperCli);
}

function tokenBasename(token: string): string {
  const lastSlash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return token.slice(lastSlash + 1);
}

function identityFromTokens(tokens: ReadonlyArray<string>): string[] {
  if (tokens.length === 0) return [];
  return [tokenBasename(tokens[0]!), ...tokens.slice(1)];
}

/** 识别启动器用的前缀 token：首 token 只取文件名，写成绝对路径（`/opt/aiden/bin/aiden x claude`）
 *  与写成命令名一样识别为 aiden / cjadk / ttadk。只用于判断，spawn 仍用 {@link parseWrapperCli} 的原始首 token。 */
export function wrapperIdentityTokens(wrapperCli: string | undefined): string[] {
  return identityFromTokens(parseWrapperCli(wrapperCli ?? ''));
}

/** wrapper 前缀首 token 是否为 aiden 网关（`aiden x <cli>`）。aiden 会拦截底层 CLI
 *  的 config 透传参数——`aiden x claude` 拒收 `--settings`、`aiden x codex` 自 1.8.38
 *  起直接报错拒收 `-c`；此外 aiden 自身已注入 codex 的 `--dangerously-bypass-hook-trust`，
 *  botmux 再透传一份会让 codex 收到两次而报错——故转发前要剥掉这几项 botmux 注入的参数
 *  （见 {@link stripWrapperUnsafeArgs}）。 */
function isAidenWrapper(identity: ReadonlyArray<string>): boolean {
  return identity[0] === 'aiden';
}

/**
 * Whether an Aiden wrapper prefix invokes Codex (standard `aiden x codex`, or
 * with extra flags before `x` / before `codex`, or a path-qualified `codex`
 * target such as `aiden x /usr/local/bin/codex`). Matching beyond rigid indices
 * 1/2 prevents Aiden Codex launches from silently falling through to
 * {@link stripWrapperUnsafeArgs} without the PATH shim.
 */
function isAidenCodexWrapper(identity: ReadonlyArray<string>): boolean {
  if (!isAidenWrapper(identity)) return false;
  const xIndex = identity.indexOf('x', 1);
  if (xIndex === -1) return false;
  for (let i = xIndex + 1; i < identity.length; i++) {
    const token = identity[i]!;
    if (token === '--') {
      const next = identity[i + 1];
      return !!next && tokenBasename(next) === 'codex';
    }
    if (token.startsWith('-')) continue;
    return tokenBasename(token) === 'codex';
  }
  return false;
}

/** wrapper 前缀首 token 是否为 cjadk 装配启动器（`cjadk <agent>`）。cjadk 的 `code` 子命令
 *  把 `-c, --command` 占为己用（commander 选项），会吞掉 botmux 给 codex 注入的
 *  `-c shell_environment_policy.set.BOTMUX_*=…`（绑到 cjadk 的 --command，当成"要运行的命令"
 *  → 报 `… is not installed. Please install it first.`）——故 cjadk codex 转发前要把它改写成
 *  codex 的长形式 `--config`（见 {@link rewriteCjadkCodexConfigArgs}）。 */
function isCjadkWrapper(identity: ReadonlyArray<string>): boolean {
  return identity[0] === 'cjadk';
}

/**
 * Botmux 注入的 `shell_environment_policy.*` 覆盖前缀——把会话/身份变量带进
 * Codex **执行命令的 shell**（Codex 默认不向 shell 子进程透传进程环境）。
 * 两类：
 *  - `shell_environment_policy.set.BOTMUX_*`（BOTMUX_SESSION_ID / BOTMUX_IDENTITY_BIN /
 *    BOTMUX_LARK_TOOL_BINDING / BOTMUX_DAEMON_IPC_PORT 等全部会话变量）；
 *  - 少量非 BOTMUX_ 前缀键（触发者身份的 SESSION_DATA_DIR / ZDOTDIR / BASH_ENV /
 *    GIT_ASKPASS）与读隔离的 inherit / ignore_default_excludes。
 * 这是 aiden（经 shim 回注）与 cjadk（改 --config 透传）两条 wrapper 路径共用的
 * 单一事实源，避免再出现"只识别 BOTMUX_ 前缀、漏掉非前缀身份键"的漂移。
 */
const BOTMUX_CODEX_SHELL_ENV_PREFIXES = [
  'shell_environment_policy.set.BOTMUX_',
  'shell_environment_policy.set.SESSION_DATA_DIR=',
  'shell_environment_policy.set.ZDOTDIR=',
  'shell_environment_policy.set.BASH_ENV=',
  'shell_environment_policy.set.GIT_ASKPASS=',
  'shell_environment_policy.inherit=',
  'shell_environment_policy.ignore_default_excludes=',
];

/** 是否为 botmux 注入、必须到达 Codex shell 子进程的 shell_environment_policy 覆盖。 */
function isBotmuxCodexShellEnvConfigValue(value: string | undefined): boolean {
  return !!value && BOTMUX_CODEX_SHELL_ENV_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * codex 适配器实际发射的 `service_tier` 覆盖（`-c service_tier=${JSON.stringify(tier)}`，
 * 见 codex.ts buildArgs）。精确锚定三个合法档位，避免误伤用户自带的 `-c service_tier=…`。
 * 注意 `'default'` 也会到达这里：sessionServiceTier 只消隐 undefined/inherit，显式
 * default 照常注入（用于覆盖 Codex 原生加速配置），所以它同样必须被转运。
 */
const BOTMUX_CODEX_SERVICE_TIER_RE = /^service_tier="(?:default|priority|ultrafast)"$/;

/** codex 适配器实际发射的 `tui.auto_recap` 覆盖（quietResume/自动升级 restoring 路径，
 * 值只可能是 true/false）。与 effort 正则同风格锚定，避免误伤用户自带 `-c`。 */
const BOTMUX_CODEX_AUTO_RECAP_RE = /^tui\.auto_recap=(?:true|false)$/;

/**
 * 是否为 botmux 注入、必须**转运**到真 Codex 的 root config 覆盖：
 *  - `shell_environment_policy.*` 会话/身份/读隔离覆盖（aiden 经 shim 文件回注，cjadk 改 --config）；
 *  - `service_tier` / `tui.auto_recap` 两条进程级 root 覆盖（aiden 网关拒收裸 `-c`，同样走 shim
 *    文件；cjadk 的 `code` 子命令会把裸 `-c` 吞成 `--command`，同样要改 `--config`）；
 *  - fresh 启动的 cwd 信任预置（aiden 同样走 shim；v3 禁止交互确认兜底，不能再剥掉）。
 * 与「可直接丢弃」的 botmux `-c`（更新检查/nudge）分开：这些值丢掉了会静默
 * 关掉用户选的加速档、恢复期弹窗抑制或目录预信任，故一律转运。
 */
function isBotmuxCodexTransportedConfigValue(value: string | undefined): boolean {
  return !!value && (
    isBotmuxCodexShellEnvConfigValue(value)
    || BOTMUX_CODEX_SERVICE_TIER_RE.test(value)
    || BOTMUX_CODEX_AUTO_RECAP_RE.test(value)
    || BOTMUX_CODEX_CWD_TRUST_RE.test(value)
  );
}

/** 是否为 botmux 自己给 Codex 注入的 config 覆盖。精确白名单避免误伤用户自带的
 * `-c key=val`；wrapper 层据此决定剥离（aiden）或改成长参数（cjadk）。 */
function isBotmuxCodexConfigValue(value: string | undefined): boolean {
  return !!value && (
    isBotmuxCodexTransportedConfigValue(value)
    || value === 'check_for_update_on_startup=false'
    // 关闭 codex 低额度切 luna 的模型 nudge 弹窗（见 codex 适配器 buildArgs），
    // 同属 botmux 注入的进程级 config 覆盖，须与上面的更新检查一并被 wrapper 识别，
    // 否则 aiden 网关会拒收裸 `-c` 直接启动失败。
    || value === 'notice.hide_rate_limit_model_nudge=true'
    // codex 适配器对 fresh 启动注入的 cwd 信任预置（projects 内联表，见
    // codex-family-trust.ts）。aiden 经 shim 文件回注；cjadk 改写成 --config
    // 透传给真 codex，二者都不经过网关的裸 -c 入口。
    || BOTMUX_CODEX_CWD_TRUST_RE.test(value)
  );
}

/** 匹配 codex 适配器注入的 cwd 信任预置值：projects={"<任意路径>"={trust_level="trusted"}}。 */
const BOTMUX_CODEX_CWD_TRUST_RE = /^projects=\{"(?:[^"\\]|\\.)*"=\{trust_level="trusted"\}\}$/;

/**
 * 剥掉 aiden x claude 拒收的 `--settings`（含其值），支持 `--settings <v>` 与
 * `--settings=<v>` 两种写法。其余参数原样保留。改用纯 argv 处理（跨系统、无 shell）。
 */
export function stripSettingsArgs(args: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--settings') { i++; continue; }     // 跳过 flag + 紧随其后的值
    if (a.startsWith('--settings=')) continue;       // 跳过 --settings=<v>
    out.push(a);
  }
  return out;
}

/**
 * 剥掉 aiden `aiden x <cli>` 网关拒收的、**botmux 注入的**底层 CLI config 覆盖参数：
 *   - `--settings <v>` / `--settings=<v>`（claude 携带 hook/bypass，aiden x claude 历来就剥）
 *   - botmux 自己注入的 Codex `-c`（session 环境、关闭启动更新选择器，以及关闭低额度
 *     切 luna 的模型 nudge 弹窗）；
 *     aiden 1.8.38+ 会直接报错拒收 `aiden x codex` 透传的 `-c`/`--config`。
 *   - `--dangerously-bypass-hook-trust`（codex 家族的 hook-trust 绕过 flag）：aiden 网关
 *     自身已管理底层 codex 的 hook-trust，botmux 再透传一份会让 codex 收到两次 →
 *     `error: the argument '--dangerously-bypass-hook-trust' cannot be used multiple times`
 *     直接启动失败。故经 aiden 网关时一律剥掉这份冗余副本（bare flag，无值）；aiden x claude
 *     路径底层 claude 从不注入此 flag，剥除是 no-op。
 * 这些参数里，更新/额度提醒的覆盖在 aiden 路径无法传递（launcher 本身禁止 config）；
 * worker 会在极少数仍出现选择器的启动中自动选择非升级项，host 侧仍会做每日只读检查。
 * session 环境的 shell_environment_policy 覆盖不能一剥了之——Codex 默认不把进程 env
 * 透传给它 spawn 的工具 shell，这条 -c 是唯一通道；`aiden x codex` 由
 * {@link rewriteAidenCodexArgs} 单遍分类并经 PATH shim 回注（见该函数），本函数仍用于
 * `aiden x claude` 等不经过该分类器的形态。
 * `-c` 按 botmux 注入白名单精确识别，用户自带的
 * `-c key=val` 一律不动；`--settings` 则沿用 aiden x claude 历来的兼容策略
 * 整体剥离（复用 {@link stripSettingsArgs}，不区分来源）。原生启动及 ttadk 等「裸透传」网关
 * 不走本函数，仍保留 `-c`（它们的 launcher 接受并转发给真 CLI，照常生效）。cjadk 走单独的
 * {@link rewriteCjadkCodexConfigArgs}（它的 `code` 子命令把 `-c` 占为 `--command`，要改写成
 * `--config` 才能透传，而非剥离——故不复用本函数）。
 *
 * 关键：识别按 botmux 注入特征（`--settings` 的语义 + Codex config 白名单）而非按某个具体 CLI——
 * 任何适配器将来注入**同形态**的 config 覆盖，经 aiden 网关时都会被一并剥掉，不会重蹈 codex 覆辙。
 * 注意范围仅限上述两种 botmux 注入形态：coco 的 `--config model.name=…`（承载 model、非 session
 * 管线，且无内置 `aiden x coco` 选项）等不同形态的 config 覆盖**有意不在此剥离**。
 */
function readCodexConfigArg(
  args: ReadonlyArray<string>,
  index: number,
): { value: string | undefined; consumed: number } | undefined {
  const arg = args[index]!;
  if (arg === '-c' || arg === '--config') {
    return { value: args[index + 1], consumed: 2 };
  }
  if (arg.startsWith('-c=')) {
    return { value: arg.slice(3), consumed: 1 };
  }
  if (arg.startsWith('--config=')) {
    return { value: arg.slice(9), consumed: 1 };
  }
  return undefined;
}

export function stripWrapperUnsafeArgs(args: ReadonlyArray<string>): string[] {
  // 先剥 claude 的 --settings（单一事实源 stripSettingsArgs），再剥 codex 注入的 -c/--config override。
  const afterSettings = stripSettingsArgs(args);
  const out: string[] = [];
  for (let i = 0; i < afterSettings.length; i++) {
    const a = afterSettings[i]!;
    const configArg = readCodexConfigArg(afterSettings, i);
    if (configArg && isBotmuxCodexConfigValue(configArg.value)) {
      i += configArg.consumed - 1;
      continue;
    }
    // aiden 网关自身已管理底层 codex 的 hook-trust；再透传 botmux 注入的这份
    // 会让 codex 收到两次 → clap 报 "cannot be used multiple times" 启动失败。
    if (a === '--dangerously-bypass-hook-trust') continue;
    out.push(a);
  }
  return out;
}

const AIDEN_CODEX_REASONING_CONFIG = new RegExp(
  `^model_reasoning_effort="(${CODEX_REASONING_EFFORTS.join('|')})"$`,
);

/**
 * Aiden owns the Codex provider configuration and rejects passthrough `-c`.
 * Single-pass classification of the codex argv for `aiden x codex`:
 *  - the exact Botmux reasoning config → extracted for the shim env;
 *  - shell_environment_policy overrides (BOTMUX_* session vars, identity
 *    ZDOTDIR/BASH_ENV/SESSION_DATA_DIR, read-isolation inherit) AND the
 *    service_tier / tui.auto_recap / cwd-trust root overrides → extracted for
 *    the shim config FILE so they still reach the REAL codex;
 *  - other Botmux-injected `-c` (update/nudge suppressions) and
 *    `--dangerously-bypass-hook-trust` / `--settings` → dropped (Aiden cannot
 *    carry them and has its own handling/fallbacks);
 *  - everything else (including any user-owned `-c key=val`) → forwarded as-is.
 * Unrelated user-owned `-c` values retain their existing behavior.
 */
export function rewriteAidenCodexArgs(args: ReadonlyArray<string>): {
  reasoningEffort?: string;
  shellConfigs: string[];
  forwardedArgs: string[];
} {
  const afterSettings = stripSettingsArgs(args);
  let reasoningEffort: string | undefined;
  const shellConfigs: string[] = [];
  const forwardedArgs: string[] = [];
  for (let i = 0; i < afterSettings.length; i++) {
    const arg = afterSettings[i]!;
    if (arg === '--dangerously-bypass-hook-trust') continue;
    const configArg = readCodexConfigArg(afterSettings, i);
    if (configArg) {
      const next = configArg.value;
      const effortMatch = next?.match(AIDEN_CODEX_REASONING_CONFIG);
      if (effortMatch) {
        reasoningEffort = effortMatch[1]!;
        i += configArg.consumed - 1;
        continue;
      }
      // MUST precede the generic botmux-config check: the transported overrides
      // are a subset of isBotmuxCodexConfigValue, and their channel on the
      // aiden path is the shim rather than drop.
      if (isBotmuxCodexTransportedConfigValue(next)) {
        shellConfigs.push(next!);
        i += configArg.consumed - 1;
        continue;
      }
      if (isBotmuxCodexConfigValue(next)) {
        i += configArg.consumed - 1;
        continue;
      }
    }
    forwardedArgs.push(arg);
  }
  return { reasoningEffort, shellConfigs, forwardedArgs };
}

/**
 * cjadk codex 专用改写：把 botmux 给 codex 注入的 `-c <config>` 改写成 Codex 的
 * 长形式 `--config <config>`。
 *
 * 起因：cjadk 的 `code` 子命令用 commander 定义了 `-c, --command <cmd>`（"运行自定义命令而非默认
 * agent 命令"），即便 `allowUnknownOption(true)`，**已定义**的 `-c` 仍被 cjadk 自己吃掉绑到
 * `--command`，不会透传给真 codex——于是 cjadk 把 `shell_environment_policy.set.BOTMUX_SESSION_ID="…"`
 * 当成"要运行的命令"，报 `… is not installed. Please install it first.`（本次只在 cjadk codex 复现的根因；
 * cjadk claude 不受影响是因为 claude 注入的是 `--settings` 而非 `-c`）。
 *
 * codex 的 `--config` 是 `-c` 的长形式（`-c, --config <key=value>`），而 cjadk 的 `code` 子命令**未定义**
 * `--config`，故 `--config …` 落入 cjadk 的 passthrough（`allowUnknownOption`）原样转发给真 codex，效果与 `-c`
 * 完全一致。相比 aiden 路径的整条剥离，改写**保留**了把 BOTMUX_SESSION_ID 注入 codex shell 工具环境的通道。
 *
 * 只改写 botmux 自己注入的 config 白名单，用户自带的 `-c key=val` 一律不动。
 * 非 codex 的 cjadk 形态（cjadk claude 带 `--settings`、不带这些值）经此函数是 no-op，
 * `--settings` 照常保留透传。
 */
export function rewriteCjadkCodexConfigArgs(args: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' && isBotmuxCodexConfigValue(args[i + 1])) {
      out.push('--config', args[i + 1]!);
      i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** 该前缀是否为 ttadk 网关（`ttadk <子命令> …`）。 */
export function isTtadkWrapper(wrapperCli: string | undefined): boolean {
  return wrapperIdentityTokens(wrapperCli)[0] === 'ttadk';
}

/**
 * Whether `wrapperCli` names a built-in managed gateway launcher
 * (`aiden`, `ttadk`, `cjadk`) rather than a user-supplied custom
 * local wrapper (e.g. `codex-w -c model_provider=llmgw`). Managed gateways may
 * replace child env or rewrite/strip CLI args, so per-bot home redirection
 * cannot assume transparent env propagation through them.
 */
export function isManagedGatewayWrapper(
  _cliId: string | undefined,
  wrapperCli: string | undefined,
): boolean {
  const trimmed = wrapperCli?.trim();
  if (!trimmed) return false;
  const identity = wrapperIdentityTokens(trimmed);
  return isAidenWrapper(identity)
    || isTtadkWrapper(trimmed)
    || isCjadkWrapper(identity);
}

/** ttadk 该子命令是否接受 `-m <model>`（CoCo 等 requiresManagedModel=false 的不接受）。非 ttadk 前缀返回 false。 */
export function ttadkAcceptsModel(wrapperCli: string | undefined): boolean {
  const tokens = wrapperIdentityTokens(wrapperCli);
  return tokens[0] === 'ttadk' && !!tokens[1] && !TTADK_NO_MODEL_SUBCOMMANDS.has(tokens[1]);
}

/** buildWrappedLaunch 的可选项。 */
export interface WrappedLaunchOptions {
  /**
   * ttadk 网关专用：注入到 `ttadk <子命令> -m <model>` 的模型 id。空/未传时
   * 用 {@link TTADK_DEFAULT_MODEL} 兜底；不接受 -m 的子命令（CoCo）忽略此项。
   */
  readonly ttadkModel?: string;
  /**
   * When true and {@link ttadkModel} is unset/blank, emit `--default-model`
   * instead of pinning `-m TTADK_DEFAULT_MODEL` (`glm-5.1`). Callers probe
   * host `ttadk code --help` so older `ttadk` binaries keep the `-m` fallback.
   */
  readonly ttadkUseDefaultModelFlag?: boolean;
  /** Effective PATH inherited by the wrapper process. */
  readonly childPath?: string;
  /** Resolved underlying Codex executable, used by the Aiden reasoning shim. */
  readonly aidenCodexRealBin?: string;
  /** Directory containing Botmux's `codex` PATH shim. */
  readonly aidenCodexShimDir?: string;
  /**
   * Fail closed when the shim cannot deliver a session-identity launch: set by
   * the worker when trigger-user auth / Lark tool binding injects non-prefixed
   * identity keys that have NO channel other than the shim. Without it, a
   * missing shim degrades to a stripped launch (WARN) — which silently runs
   * tool shells as the machine owner.
   */
  readonly requireAidenCodexShim?: boolean;
  /**
   * Receives the transported config overrides extracted from the codex argv
   * (one complete key=value per item), persists them wherever the caller
   * chooses (the worker writes a file in the session identity dir) and
   * returns the path handed to the shim via the corresponding env var.
   * Required to route shell-environment/root overrides through the shim;
   * without it they are stripped like before and the session-env forwarding
   * (or the chosen service tier / recap suppression) is lost.
   */
  readonly writeAidenShellConfigs?: (configs: readonly string[]) => string;
  /** Platform PATH delimiter supplied by the server-side caller. */
  readonly pathDelimiter?: string;
}

export interface WrappedLaunch {
  readonly bin: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
}

const SHELL_CONTROL_CHAR_RE = /[\0\r\n]/;
const SHELL_SAFE_BARE_ARG_RE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote a single literal argv token for safe inclusion in a POSIX shell command
 * string. Tokens containing only safe bare characters stay unquoted to preserve
 * card readability; tokens with whitespace or any shell metacharacter use POSIX
 * single-quoting (`'` escaped as `'\''`). Rejects NUL / CR / LF control chars.
 */
export function shellQuoteArg(token: string): string {
  if (SHELL_CONTROL_CHAR_RE.test(token)) {
    throw new Error('Shell argument must not contain NUL or newline characters');
  }
  if (SHELL_SAFE_BARE_ARG_RE.test(token)) return token;
  return `'${token.replace(/'/g, "'\\''")}'`;
}

/**
 * Strip the leading shell token (executable path, including single/double-quoted
 * or backslash-escaped paths with spaces) and following whitespace from a raw
 * resume command, preserving the remainder verbatim.
 */
function stripLeadingShellToken(cmd: string): string {
  let i = 0;
  const len = cmd.length;
  while (i < len && /\s/.test(cmd[i]!)) i++;
  let quote: '' | "'" | '"' = '';
  while (i < len) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = '';
      i++;
    } else if (quote === '"') {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
      } else if (ch === '"') {
        quote = '';
        i++;
      } else {
        i++;
      }
    } else {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        i++;
      }
    }
  }
  if (quote) {
    throw new Error('Resume command has an unclosed quote');
  }
  while (i < len && /\s/.test(cmd[i]!)) i++;
  return cmd.slice(i);
}

/**
 * ttadk 前缀参数（不含 bin `ttadk` 本身）：`<子命令> [-m <model>] --skip-check`。
 *   - `-m <model>`：跳过 ttadk 交互式选模型菜单（CoCo 等 requiresManagedModel=false 的子命令不注入）
 *   - `--skip-check`：跳过 ttadk preflight，避免交互/卡顿
 * 单一事实源：spawn（{@link buildTtadkLaunch}）与 session-closed 卡片的手动 resume
 * 命令（{@link decorateResumeForWrapper}）都用它，保证两处的 ttadk 启动形态一致。
 */
function ttadkPrefixArgs(
  tokens: ReadonlyArray<string>,
  ttadkModel: string | undefined,
  ttadkUseDefaultModelFlag = false,
): string[] {
  // tokens = ['ttadk', '<子命令>', ...(罕见的额外前缀 token)]
  const sub = tokens[1];
  const out: string[] = [];
  if (sub) out.push(sub);
  if (sub && !TTADK_NO_MODEL_SUBCOMMANDS.has(sub)) {
    const rawModel = ttadkModel ?? '';
    if (SHELL_CONTROL_CHAR_RE.test(rawModel)) {
      throw new Error('Invalid ttadk model: must not contain NUL or newline characters');
    }
    const explicit = rawModel.trim();
    if (explicit) {
      if (explicit.startsWith('-')) {
        throw new Error(`Invalid ttadk model "${explicit}": must not start with "-"`);
      }
      out.push('-m', explicit);
    } else if (ttadkUseDefaultModelFlag) {
      out.push('--default-model');
    } else {
      out.push('-m', TTADK_DEFAULT_MODEL);
    }
  }
  out.push('--skip-check');
  return [...out, ...tokens.slice(2)];
}

/**
 * ttadk 启动构造：`ttadk <子命令> [-m <model>|--default-model] --skip-check <CLI 参数…>`。
 * CLI 参数 bare 透传（ttadk code 命令 allowUnknownOption + enablePositionalOptions），无需 `--`。
 * 模型由调用方从 bot.model 传入（见 worker.ts），故不写死在 wrapperCli 里、可在 dashboard 动态改。
 */
function buildTtadkLaunch(
  tokens: ReadonlyArray<string>,
  cliArgs: ReadonlyArray<string>,
  binResolver: (bin: string) => string,
  ttadkModel: string | undefined,
  ttadkUseDefaultModelFlag = false,
): { bin: string; args: string[] } {
  return {
    bin: binResolver(tokens[0]),
    args: [...ttadkPrefixArgs(tokens, ttadkModel, ttadkUseDefaultModelFlag), ...cliArgs],
  };
}

/**
 * /botconfig 等配置卡的 ttadk 模型候选：ttadk 网关 bot 返回 ttadk 模型候选
 * （{@link TTADK_MODEL_SUGGESTIONS}；CoCo 等不接受 -m 的返回 `[]` = 不渲染模型下拉）；
 * 非 ttadk 返回 `null`，调用方据此回落底层适配器自己的 modelChoices。
 */
export function ttadkConfigModelChoices(wrapperCli: string | undefined): string[] | null {
  if (!isTtadkWrapper(wrapperCli)) return null;
  return ttadkAcceptsModel(wrapperCli) ? [...TTADK_MODEL_SUGGESTIONS] : [];
}

/**
 * 由 wrapperCli 前缀 + 底层 CLI 的 args 构造实际 spawn 的 `{ bin, args }`。
 *   - bin = 前缀首 token（经 binResolver 走 PATH 解析）
 *   - args = 前缀其余 token + CLI 参数（aiden `aiden x <cli>` 形态会先经
 *     {@link stripWrapperUnsafeArgs} 剥掉 botmux 注入、aiden 拒收的 `--settings`/`-c`；
 *     `aiden x codex` 由 {@link rewriteAidenCodexArgs} 单遍分类：reasoning 与
 *     shell_environment_policy / service_tier / auto_recap / cwd-trust 覆盖抽出后经 PATH shim
 *     回注，其余 botmux `-c` 丢弃，用户 `-c` 原样透传；
 *     cjadk `cjadk <agent>` 形态走 {@link rewriteCjadkCodexConfigArgs} 把 codex 注入的 `-c`
 *     改写成 cjadk 不会吞掉的 `--config`）
 *   - ttadk 网关走专门分支注入 `-m <model> --skip-check`（见 {@link buildTtadkLaunch}）
 * 前缀为空时返回 `{ bin: '', args }`，调用方据此跳过（不改写 spawn）。
 */
/**
 * Wrapper-specific launch ENVIRONMENT — the single source of truth shared by
 * the worker spawn branch and one-shot child processes (session-group AI
 * titling). cjadk launches its agent inside an interactive wrapper (startup
 * selector + terminal quirks) unless CJADK_INTERACTIVE=0; without it a
 * non-TTY one-shot call can hang on the selector.
 */
export function wrapperLaunchEnv(wrapperCli: string | undefined): Record<string, string> | undefined {
  if (!wrapperCli?.trim()) return undefined;
  if (isCjadkWrapper(wrapperIdentityTokens(wrapperCli))) return { CJADK_INTERACTIVE: '0' };
  return undefined;
}

export function buildWrappedLaunch(
  wrapperCli: string,
  cliArgs: ReadonlyArray<string>,
  binResolver: (bin: string) => string = (b) => b,
  opts: WrappedLaunchOptions = {},
): WrappedLaunch {
  if (SHELL_CONTROL_CHAR_RE.test(wrapperCli)) {
    throw new Error('Wrapper command must not contain NUL or newline characters');
  }
  const tokens = parseWrapperCli(wrapperCli);
  if (tokens.length === 0) return { bin: '', args: [...cliArgs] };
  const identity = identityFromTokens(tokens);
  if (identity[0] === 'ttadk') {
    return buildTtadkLaunch(tokens, cliArgs, binResolver, opts.ttadkModel, opts.ttadkUseDefaultModelFlag);
  }
  if (isAidenCodexWrapper(identity)) {
    const { reasoningEffort, shellConfigs, forwardedArgs } = rewriteAidenCodexArgs(cliArgs);
    // The PATH shim is required whenever something must reach the REAL codex
    // past Aiden's argv gate: a per-session reasoning effort, or shell-env
    // config overrides (trigger-user identity / lark tool binding / read
    // isolation). Aiden's `--env` only sets codex's own process env, which
    // codex does not forward to the shells it spawns, so it cannot replace
    // the shell_environment_policy channel.
    if (!reasoningEffort && shellConfigs.length === 0) {
      return { bin: binResolver(tokens[0]!), args: [...tokens.slice(1), ...forwardedArgs] };
    }
    const rawShimDir = opts.aidenCodexShimDir;
    const shimDir = rawShimDir?.trim();
    if (!shimDir || SHELL_CONTROL_CHAR_RE.test(rawShimDir ?? '')) {
      if (opts.requireAidenCodexShim || (rawShimDir !== undefined && SHELL_CONTROL_CHAR_RE.test(rawShimDir))) {
        throw new Error(
          'aiden x codex launch refused: session identity (trigger-user auth / Lark tool '
          + 'binding) requires the PATH shim to forward shell_environment_policy overrides, '
          + 'but the shim is unavailable',
        );
      }
      return { bin: binResolver(tokens[0]!), args: [...tokens.slice(1), ...forwardedArgs] };
    }
    const rawRealCodexBin = opts.aidenCodexRealBin !== undefined
      ? opts.aidenCodexRealBin
      : binResolver('codex');
    const realCodexBin = rawRealCodexBin?.trim();
    if (!realCodexBin || SHELL_CONTROL_CHAR_RE.test(rawRealCodexBin ?? '')) {
      if (opts.requireAidenCodexShim || SHELL_CONTROL_CHAR_RE.test(rawRealCodexBin ?? '')) {
        throw new Error(
          'aiden x codex launch refused: session identity requires a valid real codex '
          + 'executable path for the PATH shim, but none was resolved',
        );
      }
      return { bin: binResolver(tokens[0]!), args: [...tokens.slice(1), ...forwardedArgs] };
    }
    const resolvedWrapperBin = binResolver(tokens[0]!);
    if (!resolvedWrapperBin?.trim() || SHELL_CONTROL_CHAR_RE.test(resolvedWrapperBin)) {
      if (opts.requireAidenCodexShim || SHELL_CONTROL_CHAR_RE.test(resolvedWrapperBin ?? '')) {
        throw new Error(
          'aiden x codex launch refused: wrapper executable could not be resolved',
        );
      }
      return { bin: resolvedWrapperBin, args: [...tokens.slice(1), ...forwardedArgs] };
    }
    const shimEnv: Record<string, string> = {
      BOTMUX_AIDEN_CODEX_REAL_BIN: realCodexBin,
    };
    if (reasoningEffort) shimEnv.BOTMUX_AIDEN_CODEX_REASONING_EFFORT = reasoningEffort;
    if (shellConfigs.length > 0) {
      if (!opts.writeAidenShellConfigs) {
        // No persistence hook (should not happen in the worker path): do not
        // pretend the overrides were delivered — fall back to the stripped
        // launch and let the caller log the degraded case. Identity-bearing
        // launches must not degrade, so fail closed there instead.
        if (opts.requireAidenCodexShim) {
          throw new Error(
            'aiden x codex launch refused: session identity requires the shim config-file '
            + 'persistence hook, but none was supplied',
          );
        }
        return { bin: resolvedWrapperBin, args: [...tokens.slice(1), ...forwardedArgs] };
      }
      const shellConfigFile = opts.writeAidenShellConfigs(shellConfigs);
      if (typeof shellConfigFile !== 'string' || !shellConfigFile.trim() || SHELL_CONTROL_CHAR_RE.test(shellConfigFile)) {
        if (opts.requireAidenCodexShim || (typeof shellConfigFile === 'string' && SHELL_CONTROL_CHAR_RE.test(shellConfigFile))) {
          throw new Error(
            'aiden x codex launch refused: session identity requires a valid shim config-file '
            + 'path, but the persistence hook returned an invalid path',
          );
        }
        return { bin: resolvedWrapperBin, args: [...tokens.slice(1), ...forwardedArgs] };
      }
      shimEnv[AIDEN_CODEX_SHELL_CONFIG_FILE_ENV] = shellConfigFile;
    }
    const launchBin = shimDir.endsWith('/') ? `${shimDir}launch` : `${shimDir}/launch`;
    return {
      bin: launchBin,
      args: [resolvedWrapperBin, ...tokens.slice(1), ...forwardedArgs],
      env: shimEnv,
    };
  }
  let forwarded: string[];
  if (isAidenWrapper(identity)) {
    if (opts.requireAidenCodexShim && rewriteAidenCodexArgs(cliArgs).shellConfigs.length > 0) {
      throw new Error(
        'aiden launch refused: session identity requires the Codex PATH shim to forward '
        + 'shell_environment_policy overrides, but the wrapper prefix could not be routed '
        + 'through the shim',
      );
    }
    forwarded = stripWrapperUnsafeArgs(cliArgs);
  } else if (isCjadkWrapper(identity)) {
    forwarded = rewriteCjadkCodexConfigArgs(cliArgs);
  } else {
    forwarded = [...cliArgs];
  }
  return { bin: binResolver(tokens[0]!), args: [...tokens.slice(1), ...forwarded] };
}

/**
 * 把适配器给出的「裸 CLI 恢复命令」改写成 wrapperCli 形态，供 session-closed 卡片里
 * 展示给用户手动 resume。例：`claude --resume <id>` + 前缀 `aiden x claude` →
 * `aiden x claude --resume <id>`。wrapperCli 未设时原样返回。
 *
 * ttadk 特例：必须带上 `-m <model> --skip-check`（与 {@link buildTtadkLaunch} 同），
 * 否则用户复制粘贴这条 resume 命令会卡在 ttadk 的交互式选模型菜单。模型从
 * `opts.ttadkModel`（= bot.model）取，空则用默认值（CoCo 不带 -m）。
 */
export function decorateResumeForWrapper(
  cmd: string,
  wrapperCli: string | undefined,
  opts: { ttadkModel?: string; ttadkUseDefaultModelFlag?: boolean } = {},
): string {
  if (!wrapperCli) return cmd;
  if (SHELL_CONTROL_CHAR_RE.test(wrapperCli)) {
    throw new Error('Wrapper command must not contain NUL or newline characters');
  }
  if (!wrapperCli.trim()) return cmd;
  const tokens = parseWrapperCli(wrapperCli);
  if (tokens.length === 0) return cmd;
  const rest = stripLeadingShellToken(cmd);
  const identity = identityFromTokens(tokens);
  const prefixTokens = identity[0] === 'ttadk'
    ? [tokens[0]!, ...ttadkPrefixArgs(tokens, opts.ttadkModel, opts.ttadkUseDefaultModelFlag)]
    : tokens;
  const prefix = prefixTokens.map(shellQuoteArg).join(' ');
  return (rest ? `${prefix} ${rest}` : prefix).trimEnd();
}
