/**
 * Claude Code hook adapter。
 *
 * Claude Code 通过 PreToolUse hook 发起 AskUserQuestion，
 * payload 形状：
 *   {
 *     hook_event_name: 'PreToolUse',
 *     tool_name: 'AskUserQuestion',
 *     tool_input: {
 *       questions: [
 *         {
 *           question: '问题文本',
 *           multiSelect: boolean,
 *           options: [{ label: '选项文本' }, ...]
 *         }
 *       ]
 *     }
 *   }
 *
 * Claude Code 期望的 answer directive（hookSpecificOutput）形状：
 *   {
 *     hookSpecificOutput: {
 *       hookEventName: 'PreToolUse',
 *       permissionDecision: 'allow',
 *       updatedInput: {
 *         questions: <原始 questions 数组>,
 *         answers: {
 *           '问题文本': '选项label1, 选项label2',
 *           ...
 *         }
 *       }
 *     }
 *   }
 *
 * passthrough（放行）directive 形状：
 *   {
 *     hookSpecificOutput: {
 *       hookEventName: 'PreToolUse',
 *       permissionDecision: 'allow',
 *       updatedInput: { questions: [...], answers: {} }
 *     }
 *   }
 *
 * 参考来源：x-desktop-app/src/island/main/bridge/adapters/ClaudeAdapter.ts
 *           x-desktop-app/src/island/main/bridge/BridgeServer.ts buildClaudeAnswerDirective
 */

import type { AskQuestion } from '../ask-types.js';
import {
  PERMISSION_ALLOW_ALWAYS_KEY,
  PERMISSION_ALLOW_KEY,
  PERMISSION_DENY_KEY,
  type HookAskAdapter,
  type ParsedAsk,
} from './types.js';
import { createClaudePermissionWatcher } from './claude-permission-watch.js';
import { answerWithNote } from '../ask-notes.js';
import type { Locale } from '../../i18n/types.js';

/** 从 payload 中提取原始 questions 数组（用于写回 updatedInput.questions）。 */
function extractRawQuestions(payload: unknown): Array<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as Record<string, unknown>;
  const toolInput = p.tool_input;
  if (!toolInput || typeof toolInput !== 'object') return [];
  const ti = toolInput as Record<string, unknown>;
  const qs = ti.questions;
  if (!Array.isArray(qs)) return [];
  return qs as Array<Record<string, unknown>>;
}

const claudeCodeAdapter: HookAskAdapter = {
  parseQuestions(payload: unknown): ParsedAsk | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Record<string, unknown>;

    // 处理 PreToolUse + AskUserQuestion。PermissionRequest 保留为迁移期兼容。
    if (p.hook_event_name !== 'PreToolUse' && p.hook_event_name !== 'PermissionRequest') return null;
    if (p.tool_name !== 'AskUserQuestion') return null;

    const rawQuestions = extractRawQuestions(payload);
    if (rawQuestions.length === 0) return null;

    const questions: AskQuestion[] = rawQuestions.map((q) => {
      const qText = typeof q.question === 'string' ? q.question : String(q.question ?? '');
      const multiSelect = !!q.multiSelect;
      const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
      const options = rawOpts.map((opt) => {
        const label = typeof opt.label === 'string' ? opt.label : String(opt.label ?? '');
        // option 无独立 key 时，用 label 作为 key
        const key = typeof opt.key === 'string' && opt.key.length > 0 ? opt.key : label;
        // Claude 把选项的详细解释放在 options[].description；不透传就只剩按钮、看不到问题上下文。
        const description = typeof opt.description === 'string' && opt.description.trim()
          ? opt.description
          : undefined;
        return description ? { key, label, description } : { key, label };
      });
      return { prompt: qText, options, multiSelect };
    });

    return { questions, raw: payload };
  },

  formatAnswer(
    answersByQuestion: ReadonlyArray<ReadonlyArray<string>>,
    parsed: ParsedAsk,
    comment?: string | null,
    customAnswers?: ReadonlyArray<string | null>,
    notes?: ReadonlyArray<string | null>,
    locale?: Locale,
  ): string {
    const rawPayload = parsed.raw;
    const rawQuestions = extractRawQuestions(rawPayload);
    const eventName = hookEventName(rawPayload);
    const customText = (comment ?? '').trim();

    // Claude updatedInput.answers: { 问题文本: 'label1, label2' }；缺席的 question 不写 key。
    const answers: Record<string, string> = {};
    parsed.questions.forEach((q, i) => {
      const selectedKeys = answersByQuestion[i];
      if (customAnswers?.[i]) { answers[q.prompt] = customAnswers[i]!; return; }
      if (selectedKeys && selectedKeys.length > 0) {
        // 把 key 映射回 label（用于人类可读的 answers 值）
        const labels = selectedKeys.map((k) => {
          const opt = q.options.find((o) => o.key === k);
          return opt ? opt.label : k;
        });
        // A note written next to the options rides on the same answer string.
        answers[q.prompt] = answerWithNote(labels.join(', '), notes?.[i], locale);
      } else if (customText) {
        // 自定义回复（替代语义）：该问无选中项 → 回落到用户的自定义文字。
        // Claude Code 的 AskUserQuestion 原生支持任意文本答案（即"Other"路径）。
        answers[q.prompt] = customText;
      }
    });

    const directive = buildAllowDirective(eventName, rawQuestions, answers);

    return JSON.stringify(directive);
  },

  passthrough(_payload: unknown): string {
    // 真放行：空 stdout（+ exit 0）。Claude Code 无 hook decision 时工具照常执行，
    // AskUserQuestion 在终端原生提问。
    // 绝不能输出 allow + updatedInput：那会用空 answers 顶替 tool input，把这次提问
    // 错误地"答空"掉（非 botmux 会话 / daemon 不可达时尤其有害）。
    return '';
  },

  parsePermissionRequest(payload: unknown, env?: Record<string, string | undefined>): ParsedAsk | null {
    const toolName = permissionToolName(payload);
    if (!toolName) return null;
    const p = payload as Record<string, unknown>;

    const prompt = [
      `Claude 请求执行一个需要人工确认的操作（终端已弹出确认框，会话在等待）。`,
      ...autoDenyNotice(p, toolName, env),
      `工具：${toolName}`,
      ...describeToolInput(p.tool_input),
    ].join('\n');
    return {
      questions: [{
        prompt,
        multiSelect: false,
        allowCustom: false,
        options: isBypassPermissionsMode(p)
          ? [
              { key: PERMISSION_ALLOW_KEY, label: '允许执行' },
              { key: PERMISSION_ALLOW_ALWAYS_KEY, label: '允许，以后本 Bot 自动允许' },
              { key: PERMISSION_DENY_KEY, label: '拒绝' },
            ]
          : [
              { key: PERMISSION_ALLOW_KEY, label: '允许执行' },
              { key: PERMISSION_DENY_KEY, label: '拒绝' },
            ],
      }],
      raw: payload,
    };
  },

  formatPermissionDecision(allow: boolean, message?: string): string {
    const decision: Record<string, unknown> = { behavior: allow ? 'allow' : 'deny' };
    if (!allow && message) decision.message = message;
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
  },

  createPermissionOutcomeWatcher(payload: unknown) {
    return permissionToolName(payload) ? createClaudePermissionWatcher(payload) : null;
  },
};

/** 取真值时 Claude Code 不再对危险删除检查倒计时自动拒绝：bypass 模式下确认框一直等，auto 模式下
 *  改由分类器裁决、不再问人。后者是放松，进程级开关又没法只给 bypass 模式用，botmux 不替用户设它。 */
const CLAUDE_DISABLE_RM_TIMEOUT_ENV = 'CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT';
/** Claude Code 2.1.x 只给危险删除检查（Bash，bypassPermissions / auto 模式）开自动拒绝倒计时，
 *  默认 120 秒，只有 Anthropic 远端开关能改。倒计时与 PermissionRequest hook 同时开始。 */
const CLAUDE_RM_AUTO_DENY_MS = 120_000;
const AUTO_DENY_MODES = new Set(['bypassPermissions', 'auto']);

function isEnvTruthy(value: string | undefined): boolean {
  return !!value && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** payload 不说是哪种安全检查，只能写成条件句；时间按卡片截止时间同样的本机时区展示。 */
function autoDenyNotice(
  p: Record<string, unknown>,
  toolName: string,
  env: Record<string, string | undefined> | undefined,
): string[] {
  if (!env || toolName !== 'Bash' || !AUTO_DENY_MODES.has(String(p.permission_mode))) return [];
  if (isEnvTruthy(env[CLAUDE_DISABLE_RM_TIMEOUT_ENV])) return [];
  const at = new Date(Date.now() + CLAUDE_RM_AUTO_DENY_MS).toLocaleTimeString('zh-CN', { hour12: false });
  return [`⚠️ 若这是 Claude Code 内置的危险删除检查，约 2 分钟内（${at} 前）没人确认会被 Claude Code 自动拒绝、命令不执行；结果会同步到这张卡。`];
}

/** PermissionRequest 的工具名；AskUserQuestion 的 PermissionRequest 由 parseQuestions 走提问卡片
 *  （迁移期兼容），不当成权限确认，避免一次提问被拆成「允许/拒绝」。 */
function permissionToolName(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (p.hook_event_name !== 'PermissionRequest') return null;
  const toolName = typeof p.tool_name === 'string' ? p.tool_name : '';
  return toolName && toolName !== 'AskUserQuestion' ? toolName : null;
}

/** 卡片问题正文会被截到 512 字，这里给每段留足余量，优先保住命令本体。 */
const PERMISSION_INPUT_MAX = 360;

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function describeToolInput(toolInput: unknown): string[] {
  if (!toolInput || typeof toolInput !== 'object') return [];
  const ti = toolInput as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof ti.description === 'string' && ti.description.trim()) {
    lines.push(`说明：${clip(ti.description, 120)}`);
  }
  if (typeof ti.command === 'string') {
    lines.push(`命令：${clip(ti.command, PERMISSION_INPUT_MAX)}`);
  } else if (typeof ti.file_path === 'string') {
    lines.push(`文件：${clip(ti.file_path, PERMISSION_INPUT_MAX)}`);
  } else {
    let json = '';
    try { json = JSON.stringify(ti); } catch { /* 不可序列化 → 不展示参数 */ }
    if (json && json !== '{}') lines.push(`参数：${clip(json, PERMISSION_INPUT_MAX)}`);
  }
  return lines;
}

function hookEventName(payload: unknown): 'PreToolUse' | 'PermissionRequest' {
  if (payload && typeof payload === 'object') {
    const eventName = (payload as Record<string, unknown>).hook_event_name;
    if (eventName === 'PermissionRequest') return 'PermissionRequest';
  }
  return 'PreToolUse';
}

function buildAllowDirective(
  eventName: 'PreToolUse' | 'PermissionRequest',
  questions: Array<Record<string, unknown>>,
  answers: Record<string, string>,
): Record<string, unknown> {
  if (eventName === 'PermissionRequest') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: { questions, answers },
        },
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { questions, answers },
    },
  };
}

export function isBypassPermissionsMode(payload: unknown): boolean {
  return !!payload && typeof payload === 'object'
    && (payload as Record<string, unknown>).permission_mode === 'bypassPermissions';
}

export default claudeCodeAdapter;
