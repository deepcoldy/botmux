/**
 * Unit tests for built-in skill definitions.
 *
 * Run: pnpm vitest run test/builtin-skills.test.ts
 */
import { describe, it, expect } from 'vitest';
import { ASK_SKILL, BUILTIN_SKILLS, RETIRED_SKILL_NAMES, WHITEBOARD_SKILL, WHITEBOARD_SKILL_NAME, WORKFLOW_FEATURE_SKILLS } from '../src/skills/definitions.js';

/** The v3 Workflow skill family is factored out of BUILTIN_SKILLS into a
 *  feature-gated group (WORKFLOW_FEATURE_SKILLS); these content assertions look
 *  across both so they keep pinning the SKILL.md text regardless of which array
 *  a skill lives in. */
const ALL_DEFINED_SKILLS = [...BUILTIN_SKILLS, ...WORKFLOW_FEATURE_SKILLS];

describe('built-in botmux-send skill', () => {
  it('teaches safe multiline sends across Unix and Windows shells', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-send');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain("botmux send <<'EOF'");
    expect(skill!.content).toContain('Windows/PowerShell');
    expect(skill!.content).toContain('--content-file');
    expect(skill!.content).toContain('Set-Content -LiteralPath $msg -Encoding utf8');
    expect(skill!.content).toContain('不要把中文直接通过 here-string');
    expect(skill!.content).toContain('botmux send [content]` 接收原始正文');
    expect(skill!.content).toContain('只有 `--card-json` / `--card-file` 的卡片输入才按 JSON 解析');
    expect(skill!.content).toContain('JSON.stringify');
    expect(skill!.content).toContain('外层工具协议会自行编码命令字符串');
    expect(skill!.content).toContain('字面量 `\\n\\n` 还原为段落空行');
    expect(skill!.content).toContain('字面量 `\\n` 反解成换行');
    expect(skill!.content).toContain('正文包含反引号（`code`）');
    expect(skill!.content).toContain('禁止放进双引号 `botmux send "..."`');
    expect(skill!.content).toContain('命令替换');
    expect(skill!.content).toContain('apostrophe');
    expect(skill!.content).toContain('unmatched quote');
    expect(skill!.content).toContain("botmux send '分析完成，核心问题是 `service_name` 配置缺失'");
    expect(skill!.content).not.toContain('（\\`code\\`）');
  });

  it('warns that mention-back/no-mention are switches without values', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-send');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('--mention-back');
    expect(skill!.content).toContain('--no-mention');
    expect(skill!.content).toContain('是开关，后面不跟任何参数');
    expect(skill!.content).toContain('--mention <open_id:名字>');
    expect(skill!.content).toContain('--content-file > 位置参数 > stdin');
    expect(skill!.content).toContain('多行正文推荐只放在 heredoc/stdin 中');
  });

  it('teaches complexity-adaptive layout that matches the schema-v2 renderer', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-send');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('普通回复统一用飞书卡片（schema 2.0）');
    expect(skill!.content).toContain('单句确认 / 简短状态');
    expect(skill!.content).toContain('复杂结果 / 方案 / 风险');
    expect(skill!.content).toContain('独立标题组件（最多提升前 6 个');
    expect(skill!.content).toContain('下一步 / 需要你确认');
    expect(skill!.content).toContain('可选排版配方（参考，不是强制模板）');
    expect(skill!.content).toContain('结果摘要');
    expect(skill!.content).toContain('进度更新');
    expect(skill!.content).toContain('方案对比');
    expect(skill!.content).toContain('风险 / 待确认');
    expect(skill!.content).toContain('交接说明');
    expect(skill!.content).toContain('默认使用自由 Markdown');
    expect(skill!.content).toContain('语义信号');
    expect(skill!.content).toContain('两个以上方案需要比较');
    expect(skill!.content).toContain('任务失败或被硬阻塞（需要人介入）');
    expect(skill!.content).toContain('发送时加 `--attention`');
    expect(skill!.content).toContain('对不上这五类时继续用自由 Markdown');
    expect(skill!.content).toContain('仅有可靠数据时附 N%');
    expect(skill!.content).toContain('可以改名、删减、重排或组合');
    expect(skill!.content).toContain('不要输出没有内容的占位区块');
    expect(skill!.content).toContain('配方只影响 Markdown 写法');
    expect(skill!.content).toContain('使用 `botmux ask`');
    expect(skill!.content).toContain('不要在普通回复里画不能点击的按钮');
    expect(skill!.content).not.toContain('纯文本走普通消息');
  });

  it('keeps attachments/cards/cross-chat/collaboration in botmux-send without banning progress sends or calling auto-forward the default', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-send');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('--images');
    expect(skill!.content).toContain('--files');
    expect(skill!.content).toContain('--card-json');
    expect(skill!.content).toContain('--mention');
    // 自动转发的工具边界是操作契约：先发附件/卡片，再写工具后的尾部最终答复。
    expect(skill!.content).toMatch(/附件或卡片时先执行发送工具，再写最终答复/);
    expect(skill!.content).toContain('最后一次工具调用之后');
    expect(skill!.content).toContain('工具调用前写出的分析不会被转发');
    expect(skill!.content).toContain('自动转发最终回复');
    expect(skill!.content).not.toContain('转写回复');
    expect(skill!.content).not.toContain('进度播报');
    expect(skill!.content).not.toContain('不要用 botmux send 发进度');
    expect(skill!.content).not.toContain('「收到」「在看」');
    expect(ASK_SKILL).not.toContain('转写回复（默认）');
    expect(WHITEBOARD_SKILL).not.toContain('转写回复（默认）');
  });
});

describe('built-in botmux-session-rename skill', () => {
  it('is registered and teaches the self-scoped rename command + naming rules', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-session-rename');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('botmux session rename');
    // No escape hatch to target another session.
    expect(skill!.content).toContain('--session-id');
    // Naming convention + examples + stability rules.
    expect(skill!.content).toContain('类型｜具体事项');
    expect(skill!.content).toContain('排障｜支付链路超时');
    expect(skill!.content).toContain('开发｜权限黑名单');
    expect(skill!.content).toMatch(/阶段/);
    // Distinct from the whole-chat rename skill.
    expect(skill!.content).toContain('botmux-chat-rename');
    expect(skill!.content).toContain('群名');
    // Feishu thread titles are not changeable; only the botmux/Dashboard title is.
    expect(skill!.content).toMatch(/omt|话题/);
    expect(skill!.content).toContain('Dashboard');
  });
});

describe('built-in botmux-history skill', () => {
  it('replaces botmux-thread-messages and documents普通群 / 话题群 dual behavior', () => {
    const history = BUILTIN_SKILLS.find(s => s.name === 'botmux-history');
    expect(history).toBeDefined();
    expect(history!.content).toContain('botmux history');
    // Description must mention 普通群 so普通群 bots actually trigger the skill.
    expect(history!.content).toContain('普通群');
    expect(history!.content).toContain('scope=chat');
    expect(history!.content).toContain('--scope ambient');
    expect(history!.content).toContain('thread 外的群聊上下文');
    expect(history!.content).toContain('仅在用户明确需要群聊背景时使用');
    expect(history!.content).toContain('sessionScope=thread');
  });

  it('retires the old botmux-thread-messages name', () => {
    expect(BUILTIN_SKILLS.find(s => s.name === 'botmux-thread-messages')).toBeUndefined();
    expect(RETIRED_SKILL_NAMES).toContain('botmux-thread-messages');
  });
});

describe('built-in botmux-quoted skill', () => {
  it('exists and references the daemon-injected quote-prefix marker', () => {
    const quoted = BUILTIN_SKILLS.find(s => s.name === 'botmux-quoted');
    expect(quoted).toBeDefined();
    expect(quoted!.content).toContain('botmux quoted');
    expect(quoted!.content).toContain('用户引用了消息');
  });
});

describe('built-in botmux-workflow-create skill', () => {
  it('is retained only for read-only v2 migration and never teaches execution', () => {
    const skill = ALL_DEFINED_SKILLS.find(s => s.name === 'botmux-workflow-create');
    expect(skill).toBeDefined();
    const frontmatter = skill!.content.split('---')[1] ?? '';
    expect(frontmatter).toContain('v2 已下线');
    expect(frontmatter).toContain('仅迁移维护');
    expect(frontmatter).toContain('不要创建或运行 v2 流程');
    expect(skill!.content).toContain('新需求统一使用 **botmux-workflow**');
    expect(skill!.content).toContain('botmux template');
    expect(skill!.content).not.toContain('botmux template validate');
    expect(skill!.content).toContain('botmux template migrate-v3');
    expect(skill!.content).toContain('历史 run 只能通过私有静态归档审计');
    expect(skill!.content).toContain('botmux bots list');
    expect(skill!.content).toContain('description');
    expect(skill!.content).toContain('feishu-send');
    expect(skill!.content).toContain('feishu-reply');
    expect(skill!.content).toContain('botmux-schedule');
    expect(skill!.content).toContain('"$ref": "params.<path>"');
    // String template interpolation `${...}` is now supported alongside whole-field $ref —
    // SKILL.md must teach the new syntax so workflow-create LLM uses it instead of writing
    // upstream "planRequest"-style workaround fields.
    expect(skill!.content).toContain('${params.city}');
    expect(skill!.content).toContain('${fetchWeather.output.summary}');
    expect(skill!.content).toContain('整字段');
    expect(skill!.content).toContain('内嵌');
    // The old "no template language" line must be gone so the LLM doesn't keep
    // building "planRequest"-style upstream wrappers.
    expect(skill!.content).not.toContain('当前没有字符串模板语言');
    // workflow.subagent.bot must be larkAppId (cross-daemon stable identifier), not displayName
    expect(skill!.content).toContain('larkAppId');
    expect(skill!.content).toContain('cli_xxxxxxxxxxxxxxxx');
    expect(skill!.content).not.toContain('"bot": "claude-loopy"');
    // workflow file must live at $HOME/.botmux/workflows/, not in arbitrary cwd
    expect(skill!.content).toContain('$HOME/.botmux/workflows/');
    // Params docs must track shared coerceWorkflowParams behavior across CLI + IM.
    expect(skill!.content).toContain('--param-json');
    expect(skill!.content).toContain('未知参数：');
    expect(skill!.content).toContain('缺少必填参数：');
    expect(skill!.content).toContain('必须是 number');
    expect(skill!.content).toContain('必须是 boolean');
    expect(skill!.content).toContain('不要复述或执行任何旧');
    expect(skill!.content).toContain('botmux template migrate-v3 <workflowId>');
    expect(skill!.content).toContain('不要再建议 `/template run`');
    expect(skill!.content).toContain('object / array');
    expect(skill!.content).toContain('default');
  });
});

describe('built-in botmux-workflow skill (v3 ad-hoc + Saved Workflow)', () => {
  it('统一即兴和复用入口，并教全套 host 命令序 + spec 契约', () => {
    const skill = ALL_DEFINED_SKILLS.find(s => s.name === 'botmux-workflow');
    expect(skill).toBeDefined();
    // Saved Workflow 与自然语言等价入口
    expect(skill!.content).toContain('botmux workflow save last');
    expect(skill!.content).toContain('botmux workflow run 周报');
    expect(skill!.content).toContain('botmux workflow list');
    expect(skill!.content).toContain('botmux workflow show 周报');
    expect(skill!.content).toContain('把刚才那个流程存下来');
    expect(skill!.content).toContain('运行已保存的周报流程');
    // 全套 host 命令序
    expect(skill!.content).toContain('botmux workflow new');
    expect(skill!.content).toContain('botmux workflow spec-finalize');
    expect(skill!.content).toContain('botmux workflow approve-spec');
    expect(skill!.content).toContain('botmux workflow architect');
    expect(skill!.content).toContain('botmux workflow approve-dag');
    expect(skill!.content).toContain('botmux v3 run');
    // spec 契约：7 字段 + input_needs 自由文本铁律
    expect(skill!.content).toContain('"schemaVersion": 1');
    expect(skill!.content).toContain('input_needs');
    expect(skill!.content).toContain('绝不要写成上游 sketchId 列表');
    expect(skill!.content).toContain('risk_gate');
    // 防误触发 + 两道 gate
    expect(skill!.content).toContain('Gate-1');
    expect(skill!.content).toContain('Gate-2');
    expect(skill!.content).toContain('只有消息以 `/workflow` 显式发起时才跳过');
    expect(skill!.content).toContain('普通改代码');
    // 新工作不再分流到 v2；旧 namespace 只作为迁移提示存在。
    expect(skill!.content).toContain('v2 资产的离线迁移与归档');
    expect(skill!.content).toContain('botmux template');
    // 转义没出 bug：description 里不该出现裸反斜杠-反引号
    expect(skill!.content).not.toContain('\\`');
  });

  it('定义稳定的 workflow 边界，不绑定长期多 bot 方案名称', () => {
    const workflow = ALL_DEFINED_SKILLS.find(s => s.name === 'botmux-workflow')!.content;
    const orchestrate = BUILTIN_SKILLS.find(s => s.name === 'botmux-orchestrate')!.content;
    for (const phrase of ['有界 DAG', '跑完即散', '一个交付物']) {
      expect(workflow).toContain(phrase);
    }
    expect(workflow).toContain('不绑定具体方案名称');
    expect(workflow).not.toContain('使用 botmux-orchestrate');
    for (const phrase of ['多个 bot 分工', 'goal 群/多话题协调', '验收', 'botmux-workflow']) {
      expect(orchestrate).toContain(phrase);
    }
  });
});

describe('built-in botmux-bots skill (collaboration roster)', () => {
  it('documents the enhanced roster fields and the mentionable rule', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-bots');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('capability');
    expect(skill!.content).toContain('mentionable');
    expect(skill!.content).toContain('hasTeamRole');
    expect(skill!.content).toContain('/introduce');
    expect(skill!.content).toContain('botmux-handoff');
  });

  it('documents the dispatch/collaboration decision fields and the inline help', () => {
    // Guards against doc drift: the CLI output carries dispatch/collaboration
    // blocks + a top-level collaborationHelp. An agent that reads this skill
    // (not just the injected inline help) must learn those fields exist and
    // that `unknown` means "no evidence", not "offline".
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-bots');
    expect(skill!.content).toContain('dispatch');
    expect(skill!.content).toContain('collaboration');
    expect(skill!.content).toContain('collaborationHelp');
    expect(skill!.content).toContain('operate');
    expect(skill!.content).toContain('unknown');
  });

  it('documents team-scope discovery + cross-machine group creation and their opt-in gate', () => {
    // Team维度 Agent 互查: --scope team discovery + create-group --team, plus the
    // opt-in (team.bots) gate and the boundary vs the Feishu /invite slash.
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-bots');
    expect(skill!.content).toContain('--scope team');
    expect(skill!.content).toContain('create-group --team');
    expect(skill!.content).toContain('bots invite');
    expect(skill!.content).toContain('--agent');
    expect(skill!.content).toContain('specialties');
    expect(skill!.content).toContain('opt-in');
    // Self-reported → not a trusted credential; CLI does no authorization.
    expect(skill!.content).toContain('不是可信凭据');
    expect(skill!.content).toContain('/invite');
  });
});

describe('built-in botmux-handoff skill', () => {
  it('is registered and teaches the 5-part structured handoff', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-handoff');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('交给谁');
    expect(skill!.content).toContain('当前结论');
    expect(skill!.content).toContain('相关上下文');
    expect(skill!.content).toContain('期望下一步');
    expect(skill!.content).toContain('完成标准');
    expect(skill!.content).toContain('botmux bots list');
    expect(skill!.content).toContain('mentionable');
    expect(skill!.content).toContain('/introduce');
    expect(skill!.content).toContain('botmux send --mention');
    expect(skill!.content).toContain('单 bot 接力留在当前话题');
    expect(skill!.content).toContain('botmux dispatch --into');
    expect(skill!.content).toContain('不要为单个接手者运行不带 `--into` 的 `botmux dispatch`');
  });
});

describe('built-in botmux-orchestrate skill', () => {
  it('keeps a single-specialist handoff in the current topic', () => {
    const skill = BUILTIN_SKILLS.find(s => s.name === 'botmux-orchestrate');
    expect(skill).toBeDefined();
    expect(skill!.content).toContain('单个专项交给一个 bot');
    expect(skill!.content).toContain('botmux-handoff');
    expect(skill!.content).toContain('留在当前话题');
  });
});

describe('built-in botmux-whiteboard skill', () => {
  it('is NOT in BUILTIN_SKILLS — installed conditionally on the whiteboard toggle', () => {
    // The whiteboard feature is off by default, so its skill must not be written
    // unconditionally. It is materialised only when enabled, via
    // ensureWhiteboardSkill (see ensure-whiteboard-skill.test.ts).
    expect(BUILTIN_SKILLS.find(s => s.name === WHITEBOARD_SKILL_NAME)).toBeUndefined();
    expect(WHITEBOARD_SKILL_NAME).toBe('botmux-whiteboard');
  });

  it('teaches disabled/default-safe usage', () => {
    expect(WHITEBOARD_SKILL).toContain('botmux whiteboard status');
    expect(WHITEBOARD_SKILL).toContain('默认关闭');
    expect(WHITEBOARD_SKILL).toContain('botmux whiteboard update');
    expect(WHITEBOARD_SKILL).not.toContain('botmux whiteboard post');
    expect(WHITEBOARD_SKILL).toContain('write --yes');
    expect(WHITEBOARD_SKILL).toContain('不要写');
    expect(WHITEBOARD_SKILL).toContain('botmux send');
  });
});

describe('botmux-worker-budget skill retired (moved to per-bot dashboard field)', () => {
  it('is no longer a standalone skill and is pruned on upgrade', () => {
    expect(BUILTIN_SKILLS.find(s => s.name === 'botmux-worker-budget')).toBeUndefined();
    expect(RETIRED_SKILL_NAMES).toContain('botmux-worker-budget');
  });
});

describe('agent raise-hand folded into botmux-send (--attention)', () => {
  it('botmux-needs-help is retired, not a standalone skill', () => {
    expect(BUILTIN_SKILLS.find(s => s.name === 'botmux-needs-help')).toBeUndefined();
    expect(RETIRED_SKILL_NAMES).toContain('botmux-needs-help');
  });

  it('botmux-send description mentions --attention so a blocked agent discovers it', () => {
    const send = BUILTIN_SKILLS.find(s => s.name === 'botmux-send');
    expect(send).toBeDefined();
    // Skills are matched by DESCRIPTION — the blocked-scenario trigger must live
    // in the frontmatter, or a stuck agent won't realize send has --attention.
    const fm = send!.content.split('---')[1] ?? '';
    expect(fm).toContain('--attention');
    expect(fm).toMatch(/硬阻碍|需要人|授权/);
  });

  it('botmux-send body teaches --attention usage + abuse boundaries', () => {
    const send = BUILTIN_SKILLS.find(s => s.name === 'botmux-send')!;
    expect(send.content).toContain('botmux send --attention');
    expect(send.content).toContain('--attention=decision');
    // non-blocking + auto-clear contract, and steer to ask for option-choices
    expect(send.content).toContain('非阻塞');
    expect(send.content).toContain('自动撤下');
    expect(send.content).toContain('botmux ask');
    // guards documented: not with --top-level/--chat-id/--into
    expect(send.content).toContain('--top-level');
  });
});

describe('botmux-ask skill 条件兜底（hook 优先 + 非 hook CLI 保留）', () => {
  it('不在 BUILTIN_SKILLS（不再无条件装到所有 CLI）', () => {
    expect(BUILTIN_SKILLS.find(s => s.name === 'botmux-ask')).toBeUndefined();
  });

  it('不在 RETIRED_SKILL_NAMES（改为按 CLI 条件管理，非全量退役）', () => {
    expect(RETIRED_SKILL_NAMES).not.toContain('botmux-ask');
  });

  it('明确说明 ask 只返回 stdout，需要用户可见回复时必须接 botmux send', () => {
    expect(ASK_SKILL).toContain('不会自动把 stdout 发回飞书');
    expect(ASK_SKILL).toContain('botmux send --mention-back');
    expect(ASK_SKILL).toContain('需要用户可见回复时');
    expect(ASK_SKILL).toContain('choice=$(...)');
  });

  it('默认保留自定义回复输入框，只有明确点选才关闭', () => {
    expect(ASK_SKILL).toContain('--no-custom');
    expect(ASK_SKILL).toContain('--quick');
    expect(ASK_SKILL).toContain('--layout row');
    expect(ASK_SKILL).toContain('默认不要传');
    expect(ASK_SKILL).toContain('只有用户明确要求只能一键点选');
    expect(ASK_SKILL).toContain('自定义回复输入框');
  });

  it('说明 mention-back @ 的是会话触发者，@ 点选者要用 --json by + 显式 --mention', () => {
    expect(ASK_SKILL).toContain('不一定是点按钮的人');
    expect(ASK_SKILL).toContain('botmux send --mention <open_id>');
  });
});
