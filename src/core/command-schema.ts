/**
 * 命令 schema —— botmux 自有斜杠命令的**唯一事实源**（设计
 * docs/design/2026-09-11-command-router.md R4 / §4）。
 *
 * 今天命令的"注册"散在五个裸集合里（`DAEMON_COMMANDS`、`SESSIONLESS_DAEMON_COMMANDS`、
 * `EXISTING_SESSION_ONLY_DAEMON_COMMANDS`、`MULTILINE_COMMANDS`、`FORCE_TOPIC_COMMANDS`），
 * 外加 daemon 两条入口里逐个 `if (cmd === '/xxx')` 的前置特判，没有任何一处声明子命令与
 * 参数形状。这里把它们收成一张表；那五个集合从表**推导**（下方导出，名字不变，消费方无感），
 * 路由器（command-router.ts）与 `/help`、doc-sync 守卫都读这张表。
 *
 * 表里只放**有消费者、被测试钉住**的字段：名字/别名、会话政策、前置特判、多行豁免、help 键。
 * 参数形状（整行 / 按空白切 / 子命令）今天仍由 `handleCommand` 各 case 自己解析，这里刻意
 * **不**登记——没有消费者的字段只会悄悄过期（2026-09-16 删掉了 PR-2 留下的 `argShape` /
 * `subcommands`）；将来若把参数解析收进解析器，届时按 case 逐条建表并同时接上消费者与守卫。
 * `notes` 是自由文本备注，不装成数据。
 *
 * 依赖：零 import（leaf）。`passthrough-commands.ts`、`command-handler.ts`、
 * `command-trigger.ts` 都从这里取集合，card-builder 等更下游的模块经它们再拿，依赖方向不变。
 */

/** 无会话时路由怎么处理这条命令（设计 §5 矩阵的 `none` 列）。 */
export type CommandSessionPolicy =
  /** 无会话则先预建一条 worker:null 会话再交给 handleCommand（今天的通用分支）。 */
  | 'default'
  /** 从不建会话：`/group` `/sessions` 这类只作用于群/机器本身的命令。 */
  | 'sessionless'
  /** 只对已有会话有意义：无会话时直接进 handleCommand 的 `!ds` 分支回 no_active_session。 */
  | 'existingOnly';

/** 路由入口在 `parseSlashCommandInvocation` 之后、透传闸之前/之内的前置特判处理器。 */
export type CommandSpecialHandler = 'sessions' | 'vc-auth' | 'card' | 'cot' | 'term';

export interface CommandSpec {
  /** Payload commands accept literal angle brackets and slash-prefixed body lines. */
  readonly literalBody?: true;
  /** 主名，含前导 `/`，小写。 */
  readonly name: string;
  /** 别名（fallthrough case），含前导 `/`。 */
  readonly aliases?: readonly string[];
  /** 仅指定 CLI 由 daemon 处理；不加入全局命令集合，保留其它 CLI 的透传行为。 */
  readonly cliId?: string | readonly string[];
  /** CLI 限定变体还需调用方显式开启对应路由面；缺省输入继续走冻结的旧路由。 */
  readonly routingOptIn?: 'piDmReset';
  /**
   * 仅在**无会话**时由 botmux 认领；话题/群里已有会话时按未知命令原样转发给 CLI（保留 CLI
   * 自带同名命令）。同 `cliId` 命令一样不进全局集合：不遮蔽自定义透传、不进 canTalk 名单。
   */
  readonly claimWithoutSessionOnly?: boolean;
  /**
   * 权限门槛。缺省 = 需要 canOperate（可被 bot 的 canTalkDaemonCommands 逐条降到 canTalk）；
   * `'talk'` = 有对话权限即可执行（`canRunDaemonCommand` 直接按 canTalk 判）。
   */
  readonly permission?: 'talk';
  /**
   * 群里免 @ 也能寻址本 bot（普通群、话题群、话题回复全部生效）。与用户配置的
   * commandTriggers 不同，这是**内置白名单**，只给只读、无副作用、自带管理员闸的
   * 控制命令开放（`/dash`）。dispatcher 只凭它放开群 @ 寻址，调用者仍需通过
   * canTalk 入口闸，daemon 侧再按命令自身权限（canOperate 及命令内 owner 闸）结算。
   */
  readonly mentionless?: true;
  readonly sessionPolicy: CommandSessionPolicy;
  /**
   * 前置特判：不进 `handleCommand` 的 switch，而由路由入口直接派给专属处理器，从不建会话。
   * 两条入口同一张表（`/card` `/cot` 在 PR-2 收敛：此前 thread 入口无特判、无会话时会预建
   * 幽灵会话，§9 有意变化；`/term` 此前在 thread 入口位于透传闸之后，但透传集与 daemon 命令
   * 恒不相交，先后不可观测，故不再区分位置）。
   */
  readonly special?: CommandSpecialHandler;
  /**
   * 命令在任何参数形状下都不消费入口快照：`/adopt` 接管既有外部会话（新会话行用
   * `source: 'external'`，不带 `cliLaunchSnapshot`）。`/cli` 不同——只有「恰好一个
   * 可解析 CLI 参数」的显式选择会在处理器里替换快照（由 command-router 的
   * `isExplicitCliSelection` 判定并放行）；裸 `/cli`、未知/歧义参数只回 usage，
   * 必须保留入口 Agent。
   */
  readonly entryAgentIndependent?: true;
  /** 允许多行正文（`parseSlashCommandInvocation` 的多行豁免）。 */
  readonly multiline?: boolean;
  /** `/help` 组装用的 i18n 键；空数组 = `/help` 不展示（今天只有 `/cli`）。 */
  readonly help: readonly string[];
  /** 备注：今天解析上的怪异处，收进解析器时要逐条决定保留还是列为有意变化。 */
  readonly notes?: string;
}

export const COMMANDS: readonly CommandSpec[] = [
  { name: '/close', sessionPolicy: 'default', help: ['help.close'] },
  {
    name: '/dismiss', sessionPolicy: 'sessionless', help: ['help.dismiss'],
    notes: '可选恰好一个 `--confirm=<sha256>`；主干会话群解散。无会话也可跑（操作已关闭的登记行）。rebase 2026-09-30 从主干同步',
  },
  { name: '/restart', sessionPolicy: 'default', help: ['help.restart'] },
  { name: '/status', sessionPolicy: 'default', help: ['help.status'] },
  { name: '/models', sessionPolicy: 'sessionless', help: ['help.models'] },
  { name: '/modelpin', sessionPolicy: 'existingOnly', help: ['help.modelpin'] },
  { name: '/tag', sessionPolicy: 'existingOnly', help: ['help.tag'],
    notes: '查询、重发或清空当前会话的归属卡；绝不预建 worker:null 会话' },
  { name: '/retry', sessionPolicy: 'default', help: ['help.retry'] },
  {
    name: '/rewind', sessionPolicy: 'existingOnly', help: ['help.rewind'],
    notes: '可选 `<n>` 预览、`<n> confirm` 执行；只对 Claude Code（append-only transcript）生效',
  },
  {
    name: '/idlecompact', sessionPolicy: 'existingOnly', help: ['help.idlecompact'],
    notes: '可选 `on` / `off` / `<分钟 1–59>`，不带参数看状态；只改本会话的闲置自动压缩设置，只对 Claude Code / tmux 后端 Codex 生效',
  },
  { name: '/queue', permission: 'talk', sessionPolicy: 'existingOnly', multiline: true, literalBody: true, help: ['help.queue'],
    notes: 'Codex App 活会话中的文字消息按原生 FIFO 新轮次执行；其它 CLI 明确拒绝，不创建会话' },
  { name: '/help', sessionPolicy: 'default', help: ['help.help'] },
  { name: '/insight', sessionPolicy: 'default', help: ['help.insight'] },
  { name: '/connections', sessionPolicy: 'sessionless', help: ['help.connections'] },
  { name: '/detach', aliases: ['/disconnect'], sessionPolicy: 'default', help: ['help.detach'] },
  { name: '/cd', sessionPolicy: 'default', help: ['help.cd'], notes: '剥命令名的正则大小写敏感' },
  {
    name: '/repo', sessionPolicy: 'default',
    help: ['help.repo_list', 'help.repo_n', 'help.repo_path', 'help.repo_wt'],
    notes: '贪婪是 form 级：裸 `/repo <参数>` 整行当路径（#1361 D7）；`/repo wt <目标> [分支]` 按空白切、1..2 个 token；无会话时任何参数形式都落到选仓卡路径',
  },
  { name: '/rename', sessionPolicy: 'existingOnly', help: ['help.rename'] },
  {
    name: '/lane', sessionPolicy: 'existingOnly', help: ['help.lane'],
    notes: '缺省子命令当 status，只认 status|close；只对已有会话有意义（XPI 独立 lane）。rebase 2026-09-30 从主干同步',
  },
  {
    name: '/stop', sessionPolicy: 'existingOnly', help: ['help.stop'],
    notes: '向活 worker 发 ctrlc，不关会话；无会话走 no_active_session。rebase 2026-09-30 从主干同步',
  },
  {
    name: '/schedule', sessionPolicy: 'default', multiline: true,
    help: ['help.schedule_create', 'help.schedule_list', 'help.schedule_remove', 'help.schedule_toggle', 'help.schedule_run', 'help.schedule_formats'],
    notes: '动词形只取一个 id，尾部多余文本静默忽略；其余整段（含换行）当自然语言排程',
  },
  {
    name: '/role', sessionPolicy: 'default', multiline: true,
    help: ['help.role_show', 'help.role_set', 'help.role_mode', 'help.role_raw', 'help.role_team', 'help.role_cap', 'help.role_profile'],
    notes: '`set` 吃多行 Markdown 正文',
  },
  {
    name: '/botconfig', sessionPolicy: 'sessionless',
    help: ['help.config_get', 'help.config_set'],
  },
  {
    name: '/skills', sessionPolicy: 'sessionless', help: ['help.skills'],
  },
  { name: '/pair', sessionPolicy: 'default', help: ['help.pair'] },
  {
    name: '/login', sessionPolicy: 'default', help: ['help.login', 'help.login_status'],
  },
  {
    name: '/logout', sessionPolicy: 'sessionless', permission: 'talk',
    help: ['help.logout'],
    notes: '只撤销发送者自己的触发人凭据；撤销他人走 dashboard IPC',
  },
  { name: '/adopt', sessionPolicy: 'default', entryAgentIndependent: true, help: ['help.adopt', 'help.adopt_pane', 'help.adopt_orca'] },
  {
    name: '/oncall', sessionPolicy: 'default',
    help: ['help.oncall_bind', 'help.oncall_unbind', 'help.oncall_status'],
  },
  {
    name: '/project', sessionPolicy: 'sessionless', help: ['help.project'],
    notes: '多一个 token 即 unexpected_arguments，是所有命令里 arity 最严的',
  },
  {
    name: '/context-sharing', sessionPolicy: 'sessionless', help: ['help.context_sharing'],
    notes: '群级后台上下文开关；严格 owner/allowedUsers 闸，不创建或唤醒会话',
  },
  // 多行只在这条 /g 会带任务开工时才接受（入口经 SlashRouteInput.multilineCommands 按条放行）。
  { name: '/group', aliases: ['/g'], sessionPolicy: 'sessionless', help: ['help.group'] },
  { name: '/relay', sessionPolicy: 'default', help: ['help.relay', 'help.relay_create'] },
  { name: '/quote', sessionPolicy: 'existingOnly', help: ['help.quote'] },
  { name: '/fork', sessionPolicy: 'existingOnly', multiline: true, help: ['help.fork'] },
  { name: '/forklist', sessionPolicy: 'existingOnly', help: ['help.forklist'] },
  {
    name: '/card', sessionPolicy: 'default', help: ['help.card'],
    special: 'card',
    notes: 'PR-2 收敛：thread 入口原先没有特判，无会话时会预建幽灵会话；`pin off` 类子命令按整串全等比较',
  },
  {
    name: '/cot', sessionPolicy: 'default', help: ['help.cot'],
    special: 'cot',
    notes: 'PR-2 收敛：thread 入口原先没有特判',
  },
  {
    name: '/term', sessionPolicy: 'default', help: ['help.term'],
    special: 'term',
  },
  { name: '/list-slash-command', aliases: ['/slash'], sessionPolicy: 'sessionless', help: ['help.list_slash'] },
  {
    name: '/subscribe-lark-doc', sessionPolicy: 'default', help: ['help.subscribe_doc'],
  },
  {
    name: '/watch-comment', sessionPolicy: 'sessionless', help: ['help.watch_comment'],
    notes: '按参数分叉：真正开始监听（kind=watch）时需要会话，其余子命令无会话（isSessionlessCommandInvocation）',
  },
  {
    name: '/vc', sessionPolicy: 'default', help: ['help.vc'],
  },
  {
    name: '/vc-auth', sessionPolicy: 'sessionless', help: ['help.vc_auth'],
    special: 'vc-auth',
    notes: '唯一没有 handleCommand case 的命令：只存在于两条入口的前置特判',
  },
  {
    name: '/dashboard', sessionPolicy: 'sessionless', help: ['help.dashboard'],
  },
  {
    name: '/dash', sessionPolicy: 'sessionless', mentionless: true, help: ['help.dash'],
    notes: '等价于 `/dashboard link`：daemon 直接私信/临时卡返回管理首页链接，不建会话、不建 worktree。',
  },
  {
    name: '/sessions', sessionPolicy: 'sessionless', help: ['help.sessions'],
    special: 'sessions',
    notes: '授权在 canTalk 级（canTalkForGroupSessions），不是 canOperate',
  },
  {
    name: '/issue', sessionPolicy: 'sessionless', help: ['help.issue'],
  },
  {
    name: '/cleanup-wt', sessionPolicy: 'sessionless', help: ['help.cleanup_wt'],
    notes: '恰好 1 个 token（清理任务 ID）；主干 #956 引入，rebase 时与 oracle 同步登记',
  },
  { name: '/cli', sessionPolicy: 'default', help: [], notes: '恰好 1 个 token；`/help` 不展示' },
  // qodercli 的 /effort 由 command-handler 走 updateQoderEffort 的 ACP 热切控制帧
  // （与 /modelpin 的 updateQoderConfig 同一条链路）；不登记会被路由器判成
  // unknown_slash 当普通正文注入，handler 里的 qoder 分支永远不可达。
  { name: '/effort', cliId: ['codex-app', 'codex', 'atomcode', 'qodercli', 'onlyloops'], sessionPolicy: 'existingOnly', multiline: true, literalBody: true, help: ['cmd.effort.usage'] },
  // OnlyLoops ACP has no raw TUI. Other CLIs keep their native slash handling.
  { name: '/new', aliases: ['/clear'], cliId: 'onlyloops', sessionPolicy: 'existingOnly', help: ['cmd.onlyloops.reset_usage'] },
  // Pi's controlled DM reset claims only /new, only when the caller enables its
  // eligible routing surface. Multiline/argument shapes still reach the handler
  // so it can reject them instead of forwarding them to the model.
  { name: '/new', cliId: 'pi', sessionPolicy: 'existingOnly', multiline: true, literalBody: true, routingOptIn: 'piDmReset', help: [] },
  { name: '/model', cliId: 'onlyloops', sessionPolicy: 'existingOnly', help: ['cmd.onlyloops.model_usage'] },
  { name: '/mode', cliId: 'qodercli', sessionPolicy: 'existingOnly', help: ['cmd.mode.qoder_usage'] },
  { name: '/btw', cliId: 'codex-app', permission: 'talk', sessionPolicy: 'existingOnly', multiline: true, literalBody: true, help: ['help.codex_app_btw'] },
  {
    name: '/resume', claimWithoutSessionOnly: true, permission: 'talk', sessionPolicy: 'sessionless', help: ['help.resume'],
    notes: '无会话时恢复本话题/本群已关闭的会话（不带参数 = 最近一个）；有会话时透传给 CLI 自带的 /resume。'
      + '有对话权限即可用；带别处 id 时凭会话 id 复制（信任模型同 /fork：id 只在原聊天可见、不可猜）',
  },
];

/** 话题路由元命令：由 `parseTopicHeader` 在命令表之前拦截，不在 `DAEMON_COMMANDS` 里。
 *  `/th` `/tw` 是生命周期别名（= `/t here` / `/t worktree`），同样是保留命令（触发 API 里须 @）。 */
export const FORCE_TOPIC_COMMANDS: ReadonlySet<string> = new Set(['/t', '/topic', '/th', '/tw']);

function namesOf(spec: CommandSpec): string[] {
  return [spec.name, ...(spec.aliases ?? [])];
}

const BY_NAME: ReadonlyMap<string, CommandSpec> = (() => {
  const byName = new Map<string, CommandSpec>();
  // CLI-specific variants may share a token when their CLI scopes are disjoint.
  // Keep the first declaration as the generic lookup compatibility view; routing
  // uses commandSpecForCli to select the matching variant explicitly.
  for (const spec of COMMANDS) {
    for (const name of namesOf(spec)) if (!byName.has(name)) byName.set(name, spec);
  }
  return byName;
})();

/** 按命令 token（含别名，小写）查兼容的默认 spec。 */
export function commandSpec(cmd: string): CommandSpec | undefined {
  return BY_NAME.get(cmd.trim().toLowerCase());
}

/** Select a CLI-specific variant before falling back to the generic lookup. */
export function commandSpecForCli(cmd: string, cliId: string | undefined): CommandSpec | undefined {
  const key = cmd.trim().toLowerCase();
  for (const spec of COMMANDS) {
    if (spec.cliId !== undefined && commandCliIdMatches(spec.cliId, cliId) && namesOf(spec).includes(key)) return spec;
  }
  return commandSpec(key);
}

/**
 * Commands consumed before slash routing by `im/lark/event-dispatcher.ts` or
 * the daemon's admitted entries. They are not in the table above, but a plugin
 * declaring one would never receive it.
 */
const PRE_ROUTING_COMMANDS: ReadonlySet<string> = new Set([
  '/grant', '/revoke', '/introduce', '/summary', '/tabs', '/tab', '/mention-mode', '/secretary', '/assistant',
  '/substitute', '/reply-mode', '/workflow', '/template', '/invite',
]);

export interface NativeMenuPreRoutingCommandSpec {
  readonly name: string;
  readonly helpKey: string;
}

/**
 * High-frequency pre-routing commands (intercepted before slash routing) that
 * should also be exposed in Feishu's native `/` menu catalog. Every name here
 * must be registered in `PRE_ROUTING_COMMANDS` and have a bilingual `help.*` key.
 */
export const NATIVE_MENU_PRE_ROUTING_COMMANDS: readonly NativeMenuPreRoutingCommandSpec[] = [
  { name: '/grant', helpKey: 'help.grant' },
  { name: '/revoke', helpKey: 'help.revoke' },
  { name: '/summary', helpKey: 'help.summary' },
  { name: '/reply-mode', helpKey: 'help.reply_mode' },
  { name: '/mention-mode', helpKey: 'help.mention_mode' },
];

/**
 * Every slash token Botmux itself owns: table names and aliases (including
 * CLI-specific ones such as `/effort`), the topic-header commands and the
 * pre-routing commands. Plugin commands may never claim one of these.
 */
export function isBuiltinSlashCommandName(cmd: string): boolean {
  const key = cmd.trim().toLowerCase();
  return BY_NAME.has(key) || FORCE_TOPIC_COMMANDS.has(key) || PRE_ROUTING_COMMANDS.has(key);
}

// ─── 从表推导的集合（名字与今天一致，消费方无感） ─────────────────────────────

/** 一条命令的 **CLI 限定值** 是否匹配当前会话 CLI：字符串精确相等，数组命中其一。
 *  调用方负责先判空——`cliId === undefined` 是全局命令（不排除任何 CLI），
 *  语义不是「匹配某 CLI」。路由闸与原生 slash 面板目录共用这一个口径。 */
export function commandCliIdMatches(
  specCliId: string | readonly string[],
  cliId: string | undefined,
): boolean {
  return typeof specCliId === 'string'
    ? specCliId === cliId
    : specCliId.includes(cliId ?? '');
}

const GLOBAL_COMMANDS = COMMANDS.filter(s => !s.cliId && !s.claimWithoutSessionOnly);

/** 所有 CLI 都由 botmux 自己处理（而非透传给 CLI）的斜杠命令，含别名。 */
export const DAEMON_COMMANDS: Set<string> = new Set(GLOBAL_COMMANDS.flatMap(namesOf));

/** 从不建会话的命令（`/watch-comment` 还按参数二次判定，见 isSessionlessCommandInvocation）。 */
export const SESSIONLESS_DAEMON_COMMANDS: Set<string> = new Set(
  GLOBAL_COMMANDS.filter(s => s.sessionPolicy === 'sessionless').flatMap(namesOf),
);

/** 只对已有会话有意义、路由绝不为它预建会话的命令。 */
export const EXISTING_SESSION_ONLY_DAEMON_COMMANDS: Set<string> = new Set(
  GLOBAL_COMMANDS.filter(s => s.sessionPolicy === 'existingOnly').flatMap(namesOf),
);

/** 允许多行正文的命令（`parseSlashCommandInvocation` 的豁免名单）。 */
export const MULTILINE_COMMANDS: Set<string> = new Set(
  GLOBAL_COMMANDS.filter(s => s.multiline).flatMap(namesOf),
);

/** 路由入口前置特判：命令 → 处理器。 */
export const ROUTE_SPECIAL_COMMANDS: ReadonlyMap<string, CommandSpecialHandler> = new Map(
  GLOBAL_COMMANDS.filter(s => s.special).flatMap(s => namesOf(s).map(n => [n, s.special!] as const)),
);

/** 群里免 @ 即可寻址本 bot 的内置保留命令（所有群形态；dispatcher 群闸消费）。 */
export const MENTIONLESS_DAEMON_COMMANDS: ReadonlySet<string> = new Set(
  GLOBAL_COMMANDS.filter(s => s.mentionless === true).flatMap(namesOf),
);

/**
 * 一条已剥前导 @ 的斜杠文本是否属于内置免 @ 控制命令。
 *
 * 命令级白名单（{@link MENTIONLESS_DAEMON_COMMANDS}）之外，`/dashboard` 命令组里
 * 只有 `link` 这一个无副作用、自带管理员闸的子命令免 @；其它子命令维持「必须 @」
 * 的历史语义，避免非管理员裸发任何 `/dashboard xxx` 都在群里收到拒绝回执。
 */
export function isBuiltinMentionlessInvocation(cmd: string | undefined, rawText: string): boolean {
  if (!cmd) return false;
  if (MENTIONLESS_DAEMON_COMMANDS.has(cmd)) return true;
  return cmd === '/dashboard' && /^\/dashboard\s+link\s*$/i.test(rawText.trim());
}
